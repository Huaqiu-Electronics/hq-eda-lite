// Builtin Ruler：Go WASM 常驻插件（菜单 + HQML 面板 + 画布两点测量）。
//
// plugin.yaml runtime=go_wasm；依赖 PCB_ENABLE_GOSCRIPT 与宿主 GoWasmPlugin。
// 面板 hqc.applyOptions / clearResults 经 inbox 进入本文件；测量叠加走 ApplyMeasurePrev。
package main

import (
	"fmt"
	"math"
	"strings"

	hqeda "github.com/Huaqiu-Electronics/hqpcb-go-sdk"
)

const (
	// topicOptions 为面板选项变更总线主题（与历史 C++ Ruler 一致）。
	topicOptions = "pcb.data.action.ruler.options"
	// topicClear 为清除测量结果总线主题。
	topicClear = "pcb.data.action.ruler.clear"
	// topicSnap 为测量快照发布主题（供 .hqs 回写字段）。
	topicSnap = "pcb.data.action.ruler.snapshot"
)

// init 在 wasip2 组件实例化时登记处理器，供桌面宿主直接调用 guest-events。
func init() {
	// 默认两点测量；字高 1mm；落新点前自动清上次结果。
	action := &rulerAction{
		measureType: "two_points",
		fontSize:    1.0,
		autoClear:   true,
	}
	// 本地 handler 须先于宿主 Register*，以便 inbox 到达即可分派。
	hqeda.HandleAction("ruler", action)
	hqeda.HandleCommand("builtin.ruler.open", func(string, []string) (string, error) {
		if err := action.open(); err != nil {
			return "", err
		}
		return "ok", nil
	})
	hqeda.HandleHqc("applyOptions", func(args map[string]interface{}) error {
		action.applyOptions(args)
		// 同步总线，便于其它订阅方（若有）感知选项。
		_ = hqeda.PostDataBus(topicOptions, args)
		return nil
	})
	hqeda.HandleHqc("clearResults", func(map[string]interface{}) error {
		action.clearMeasure()
		action.publishSnap()
		_ = hqeda.PostDataBus(topicClear, map[string]interface{}{})
		return nil
	})

	// 窗口就绪后登记菜单命令（plugin.yaml menus 已指向该 id）。
	hqeda.OnLifecycle("onWndInit", func() error {
		return hqeda.RegisterCommand("builtin.ruler.open", "Ruler",
			"Open ruler measure panel and start measure action")
	})
	// 工作区就绪后登记画布动作工厂（HostedEdaAction）。
	hqeda.OnLifecycle("onWorkspaceInit", func() error {
		return hqeda.RegisterAction("ruler", "Ruler", "Ruler measure", "RulerAction")
	})
	hqeda.OnLifecycle("onLoad", func() error {
		hqeda.Log("builtin.ruler go_wasm loaded")
		return nil
	})

}

// main 是浏览器 Worker 的 wasi:cli/run 入口，负责消费 host-pull 事件。
func main() {
	hqeda.Run()
}

// gPanelDlg 为当前尺子 HQML 面板对话框 id（ShowMpPanel 返回）；Esc/OnStop 时关闭。
var gPanelDlg string

// open 打开 HQML 面板并启动 ruler 动作。
//
// 面板失败仍尝试启动动作；动作 cmdlet 失败则返回 error。
func (a *rulerAction) open() error {
	// 未开工程不得进入 RulerAction（宿主 needsProject 的双保险）。
	board, err := hqeda.ProjectPath()
	if err != nil || strings.TrimSpace(board) == "" {
		_ = hqeda.ShowMessage("请先打开 PCB 工程。", 2, 4000)
		return err
	}
	// 重复打开前先关旧面板，避免叠多个对话框。
	if gPanelDlg != "" {
		_ = hqeda.CloseMpPanel(gPanelDlg)
		gPanelDlg = ""
	}
	if dlg, err := hqeda.ShowMpPanel("ruler"); err != nil {
		hqeda.Log("show_mp_panel ruler: %v", err)
		// 面板失败仍尝试启动动作，便于无 HQML 时测画布。
	} else {
		gPanelDlg = dlg
	}
	// 连点菜单时复用当前动作；替换动作会触发旧动作的 OnStop 并关闭刚打开的面板。
	if !a.active {
		if err := hqeda.ExecuteCmdletLine("ruler"); err != nil {
			return err
		}
		a.active = true
	}
	// 每次 open 都重置采点与快照，避免沿用上一轮橡皮筋。
	a.hasFirst = false
	a.clearMeasure()
	a.publishSnap()
	_ = hqeda.ShowMessage(a.hint(), 0, 2500)
	return nil
}

// rulerAction 实现两点测距交互与测量叠加绘制。
type rulerAction struct {
	// active 在动作启动成功时置位，切换工具或 Esc 停止动作时复位。
	active bool
	// measureType 为 two_points 或 shortest（后者目前仅改提示文案）。
	measureType string
	// fontSize 为标注字高，单位文档 mm。
	fontSize float64
	// autoClear 为 true 时落新首点前清空上次结果。
	autoClear bool
	// hasFirst 表示已采到第一点、等待第二点。
	hasFirst bool
	// firstX / firstY 为第一点文档坐标。
	firstX float64
	firstY float64
	// distanceText 为斜边长度格式化串。
	distanceText string
	// xText / yText 为直角边长度格式化串。
	xText string
	yText string
	// manhattanText 为曼哈顿距离格式化串。
	manhattanText string
}

// OnEvent 处理宿主转发的鼠标 / 按键事件。
//
// 左键两点成对；移动时更新橡皮筋；Esc 清预览。返回是否已消费。
func (a *rulerAction) OnEvent(ev hqeda.ActionEvent) (bool, error) {
	switch ev.Type {
	case "MouseMove":
		// 未采首点时不画橡皮筋，也不消费事件。
		if !a.hasFirst {
			return false, nil
		}
		x := hqeda.PayloadFloat(ev.Payload, "paper_x")
		y := hqeda.PayloadFloat(ev.Payload, "paper_y")
		a.postPreview(true, a.firstX, a.firstY, x, y)
		return true, nil
	case "MousePress":
		btn := hqeda.PayloadInt(ev.Payload, "button")
		// 仅响应 Qt::LeftButton(=1)。
		if btn != 1 {
			return false, nil
		}
		x := hqeda.PayloadFloat(ev.Payload, "paper_x")
		y := hqeda.PayloadFloat(ev.Payload, "paper_y")
		if !a.hasFirst {
			// 第一点：可选清旧结果后锚定。
			if a.autoClear {
				a.clearMeasure()
			}
			a.firstX, a.firstY = x, y
			a.hasFirst = true
			a.postPreview(true, x, y, x, y)
			return true, nil
		}
		// 第二点：结算并回到等待首点。
		a.finishPair(a.firstX, a.firstY, x, y)
		a.hasFirst = false
		return true, nil
	case "KeyPress":
		key := hqeda.PayloadInt(ev.Payload, "key")
		// Escape(=16777216)：宿主也会 stop；此处清预览。
		if key == 16777216 {
			a.hasFirst = false
			a.clearMeasure()
		}
		return false, nil
	default:
		return false, nil
	}
}

// OnStop 在动作停止时复位首点、清除叠加并关闭 HQML 面板。
//
// CloseMpPanel 经嵌入式宿主延后到 export 返回后再关（见 GoWasmEmbedded），
// 避免 QML 拆解重入 post-event 毒化实例导致关应用卡死。
func (a *rulerAction) OnStop(string) error {
	a.active = false
	a.hasFirst = false
	a.clearMeasure()
	// Esc / 切换工具：关掉命令面板（宿主侧延迟执行真正的 close）。
	if gPanelDlg != "" {
		_ = hqeda.CloseMpPanel(gPanelDlg)
		gPanelDlg = ""
	} else {
		_ = hqeda.CloseMpPanel("")
	}
	return nil
}

// applyOptions 应用面板选项（measureType / fontSize / autoClear）。
//
// args 来自 hqc.applyOptions 的 JSON 对象；非法值被夹到缺省。
func (a *rulerAction) applyOptions(args map[string]interface{}) {
	if v, ok := args["measureType"]; ok {
		t := strings.ToLower(strings.TrimSpace(fmt.Sprint(v)))
		// 兼容历史别名到 shortest。
		if t == "air_gap" || t == "short" || t == "shortest_distance" {
			t = "shortest"
		}
		if t != "shortest" && t != "two_points" {
			t = "two_points"
		}
		// 模式切换时丢掉未完成的第一点，避免斜边语义错乱。
		if t != a.measureType {
			a.measureType = t
			a.hasFirst = false
			a.postPreview(false, 0, 0, 0, 0)
		}
	}
	if v, ok := args["fontSize"]; ok {
		f := hqeda.PayloadFloat(map[string]interface{}{"v": v}, "v")
		if math.IsInf(f, 0) || math.IsNaN(f) || f <= 0 {
			// 非法字号忽略，保留原值。
		} else if f != a.fontSize {
			a.fontSize = f
		}
	}
	if v, ok := args["autoClear"]; ok {
		on := false
		// HQML 可能下发 bool 或 "true"/"1" 字符串。
		switch t := v.(type) {
		case bool:
			on = t
		default:
			on = strings.EqualFold(fmt.Sprint(v), "true") || fmt.Sprint(v) == "1"
		}
		a.autoClear = on
	}
	// 选项变更后刷快照与状态栏，供面板 .hqs 绑定。
	a.publishSnap()
	_ = hqeda.ShowMessage(a.hint(), 0, 2500)
}

// hint 返回当前测量模式下的状态栏提示文案。
func (a *rulerAction) hint() string {
	if a.measureType == "shortest" {
		return "Pick two objects for shortest distance (Esc to exit)"
	}
	return "Click two points to measure (Esc to exit)"
}

// publishSnap 将当前选项与测量结果发布到 snapshot 总线。
func (a *rulerAction) publishSnap() {
	// 字段名与 pages/ruler .hqs 订阅约定对齐，勿擅自改键。
	_ = hqeda.PostDataBus(topicSnap, map[string]interface{}{
		"measureType":   a.measureType,
		"fontSize":      a.fontSize,
		"autoClear":     a.autoClear,
		"distanceText":  a.distanceText,
		"xText":         a.xText,
		"yText":         a.yText,
		"manhattanText": a.manhattanText,
		"statusHint":    a.hint(),
	})
}

// clearMeasure 清空结果字符串并清除画布测量叠加。
func (a *rulerAction) clearMeasure() {
	// 本地文案与 GPU 叠加一并清掉，避免 Esc 后残留标注。
	a.distanceText = ""
	a.xText = ""
	a.yText = ""
	a.manhattanText = ""
	_ = hqeda.ClearMeasurePrev()
}

// postPreview 绘制或清除直角三角测量橡皮筋。
//
// visible 为 false 时仅清除；否则以 (x0,y0)-(x1,y1) 为斜边画轮廓与边标注。
func (a *rulerAction) postPreview(visible bool, x0, y0, x1, y1 float64) {
	if !visible {
		_ = hqeda.ClearMeasurePrev()
		return
	}
	// 肘点：水平腿终点 / 竖直腿起点。
	elbowX, elbowY := x1, y0
	outline := []hqeda.PointMm{
		{X: x0, Y: y0},
		{X: elbowX, Y: elbowY},
		{X: x1, Y: y1},
	}
	distText, xText, yText := a.distanceText, a.xText, a.yText
	// 橡皮筋跟手时用当前两点即时算边长；已结算结果则复用成员串。
	if a.hasFirst && (x0 != x1 || y0 != y1) {
		distText = fmtMm(math.Hypot(x1-x0, y1-y0))
		xText = fmtMm(math.Abs(x1 - x0))
		yText = fmtMm(math.Abs(y1 - y0))
	}
	var labels []hqeda.MeasureLabel
	if xText != "" {
		labels = append(labels, hqeda.MeasureLabel{X: (x0 + elbowX) * 0.5, Y: y0, Text: xText})
	}
	if yText != "" {
		labels = append(labels, hqeda.MeasureLabel{X: x1, Y: (elbowY + y1) * 0.5, Text: yText})
	}
	// 斜边标注锚在线段中点。
	if distText != "" {
		labels = append(labels, hqeda.MeasureLabel{X: (x0 + x1) * 0.5, Y: (y0 + y1) * 0.5, Text: distText})
	}
	// 失败打日志，避免宿主无画布/桥错误时静默「无测量线」。
	if err := hqeda.ApplyMeasurePrev(outline, labels, a.fontSize); err != nil {
		hqeda.Log("apply_measure_prev failed: %v", err)
	}
}

// finishPair 在第二点落下时结算距离并发布快照。
//
// (x0,y0)/(x1,y1) 为两点文档坐标，单位 mm。
func (a *rulerAction) finishPair(x0, y0, x1, y1 float64) {
	dx := x1 - x0
	dy := y1 - y0
	a.distanceText = fmtMm(math.Hypot(dx, dy))
	a.xText = fmtMm(math.Abs(dx))
	a.yText = fmtMm(math.Abs(dy))
	a.manhattanText = fmtMm(math.Abs(dx) + math.Abs(dy))
	a.postPreview(true, x0, y0, x1, y1)
	a.publishSnap()
}

// fmtMm 将毫米值格式化为三位小数；非有限值返回空串。
func fmtMm(v float64) string {
	if math.IsInf(v, 0) || math.IsNaN(v) {
		return ""
	}
	return fmt.Sprintf("%.3f", v)
}
