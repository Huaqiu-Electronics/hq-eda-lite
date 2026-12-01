# hqpcb-lite

Node.js **独立** HTTP + 会话网关：纯本机打开 `.hqpcb` / `.hqpcbx` / `.HQSch`（version-4 明文 sexpr），自带 PCB / Sch 2D 查看器。**仅 REST**，不依赖 `PCB_V5_Service` / Arrow / RPC / `AiAgentBase`。

## 目录层次

```text
lite/
  bin/hqpcb-lite.ts              # CLI 入口（源）
  dist/                          # tsc + 静态资源（web/pcbview/plugins；不含 samples）
  pcbview/                       # sync 副本；build 拷入 dist/；monorepo 优先读原始 pcbcloud_view
  web/app.ts                     # 精简 Canvas 回退（--assets web）；build 拷入 dist/
  samples/04_all_basics.hqpcbx   # 样例板（仅源码树；不进 dist）
  samples/music.HQSch            # 原理图样例 Music（version-4 明文 sexpr）
  schview/                       # HQSch Canvas 预览；build 拷入 dist/
  plugins/                       # sync 副本；build 拷入 dist/；monorepo 优先读 Plugins/Buildins
  openapi.json                   # OpenAPI 快照（sync 生成）
  client/python/hqpcb_lite/      # Python REST client（sync 由 OpenAPI 生成）
  scripts/sync.sh|.cmd           # 同步插件 + pcbview + Python client
  orm/                           # TypeScript ORM
  src/                           # HTTP / session / scene / sch
```

## 同步（插件 + Python client）

```bash
# macOS / Linux
./scripts/sync.sh

# Windows
scripts\sync.cmd

# 或
npm run sync
```

做三件事：

1. 从 `Plugins/Buildins` 复制 Ruler / LeftPanelDemo / Property / LayerStack / ConstraintsDemo / Sch LeftPanel / Sch Property → `lite/plugins`
2. 同步 `pcbcloud_view` → `lite/pcbview`（默认查看器，含 Left/Property HQML 宿主）
3. 根据 OpenAPI 写出 `openapi.json` 与 `client/python/hqpcb_lite/`

可选：`PCB_LITE_PLUGINS_SRC` 指定插件源根。运行时仍可用 `--plugins` / `PCB_WEB_PLUGINS` 覆盖插件目录。

### Python client 用法

```python
import sys
sys.path.insert(0, "client/python")
from hqpcb_lite import HqpcbLiteClient, SAMPLE_BOARD, SAMPLE_SCH

c = HqpcbLiteClient("http://127.0.0.1:PORT")
print(c.get_health())
s = c.create_session_sample()          # samples/04_all_basics.hqpcbx → /pcbview
scene = c.get_scene(session=s["session"]["id"], raw=True)
sch = c.create_session_sample_sch()    # samples/music.HQSch → /schview
sch_scene = c.get_sch_scene(session=sch["session"]["id"])
```

## 会话

| 模式 | 行为 |
|------|------|
| `multi`（默认） | 多会话并存；一会话 = 一板 + 一 `viewUrl` |
| `single` | 同时仅一会话；新建替换旧会话 |

```bash
curl -s -X POST localhost:$PORT/api/session \
  -H 'Content-Type: application/json' \
  -d "{\"board\":\"$(pwd)/samples/04_all_basics.hqpcbx\"}"
```

## 启动

默认端口 **18760**（可用 `--port` / `--listen` / `PCB_LITE_LISTEN` 覆盖；`:0` 仍可随机端口）。

```bash
cd lite && npm install && npm run sync
npm run build
npm start -- --session-mode multi
# 开发（tsx，无需先 build）
npm run lite -- --board samples/04_all_basics.hqpcbx --open-browser
```

`npm run build` 后 **`dist/` 自包含且已瘦身**（精简 `node_modules`；含 occt WASM；不含 samples），可单独拷走运行：

```bash
cd dist
node bin/hqpcb-lite.js --session-mode multi
# 或
npm start -- --session-mode multi
# Windows
hqpcb-lite.cmd --session-mode multi
# 亦可：node hqpcb-lite.js …
```

注意：不要写成 `node bin`（会把 `bin` 当成模块名）；正确是 `node bin/hqpcb-lite.js` 或 `node .\bin\hqpcb-lite.js`。

可选环境变量（build 时）：`PCB_DIST_OCCT=0` 去掉 occt WASM 以再瘦身。

| 参数 | 说明 |
|------|------|
| `--port N` | 监听 `127.0.0.1:N`（默认 18760） |
| `--session-mode` | `multi` \| `single` |
| `--board` | 启动时创建首个会话 |

### 走线 / 保存

```bash
# 增加走线（mm，须 H/V/45°；多段用 points）
curl -s -X POST localhost:18760/api/pcb/track -H 'Content-Type: application/json' \
  -d '{"session":"<id>","points":[[5,-5],[20,-5],[28,-13],[28,-25]],"width":0.25,"net":"GND","netId":1}'

# 保存（可选 path 另存）
curl -s -X POST localhost:18760/api/pcb/save -H 'Content-Type: application/json' \
  -d '{"session":"<id>"}'

# 导出 Gerber zip（无对话框；ORM 几何 → libgerbv → RS-274X/Drill）
curl -s -OJ "localhost:18760/api/pcb/gerber?path=$(pwd)/samples/04_all_basics.hqpcbx"
# 或 session：curl -s -OJ "localhost:18760/api/pcb/gerber?session=<id>"
```

查看器菜单 **文件 → 光绘 (Gerber)** 同样调用该 API 下载 zip。底层为 npm 包 [`@huaqiu/js-gerbv`](https://www.npmjs.com/package/@huaqiu/js-gerbv)（≥0.2 pure-js Gerber/Drill/PNG）。

导出覆盖：走线/丝印/`line_figure` 的直线（G01）·圆弧（G02/G03）·Bezier2/3（`addBezier2|3`，js-gerbv 侧采样）；区域用 `createPolygon` / `addPolygonLine|Arc|Bezier2|Bezier3` / `endArea`（带孔 H/V cut-in）；圆/椭圆/矩形/圆角矩形/正多边形；过孔 flash + Drill。

Python 一键演示（开样例 → 浏览器 → 随机多段折线带停顿 → 保存 → Gerber zip）：

```bash
python3 samples/demo_add_track.py
# 可选：PCB_DEMO_SEED=42 PCB_DEMO_TRACKS=5 PCB_DEMO_PAUSE_TRACK=2
# Gerber：默认写出 samples/work_04_all_basics.gerbers.zip
#   PCB_DEMO_GERBER=0 跳过；PCB_DEMO_GERBER_OUT=/tmp/a.zip 指定路径

# 经生成的 Python client：session → gerber/png（layers[].layer + out 写盘）
python3 samples/demo_gerbv_png.py
# → samples/out_gerbv_png/{board.gerbers.zip,single_copper.png,multi.png,silk_chinese.png}
# 中文丝印需本机 TTF（默认 Arial Unicode 等）；或 HQPCB_FONT=/path/to.ttf

python3 samples/demo_restart_server.py   # 独立：post_shutdown → 再拉起

# HQSch（version-4 明文 sexpr）预览：session → /schview → /api/sch/scene
python3 samples/demo_hqsch_preview.py
```

### HQSch 预览（子集）

流程对齐 PCB：`POST /api/session`（`board=*.HQSch`）→ `viewUrl` 指向 `/schview` → `GET /api/sch/scene` 返回 gzip JSON（`fmt=sch-dto-1`，SchPageDto 风格，mil / Y 向下）。

纯 TypeScript 解析，**不依赖 Qt/C++**；仅支持 **version-4 明文 S-expression**（Binary / zlib 旧盘格式拒绝）。首版投影子集：导线与别名、页标注（line/rect/poly/text）、`part`+cache `nview` 几何、global/port/offpage/titleblk 符号。

```bash
npm run lite -- --board samples/music.HQSch --open-browser
# 或
curl -s -X POST localhost:18760/api/session -H 'Content-Type: application/json' \
  -d "{\"board\":\"$(pwd)/samples/music.HQSch\",\"readonly\":true}"
```

## Swagger

```text
http://127.0.0.1:$PORT/swagger
```

OpenAPI：`/openapi.json`（与仓库内 `openapi.json` 同源生成）。示例默认 **`samples/04_all_basics.hqpcbx`**。

## HTTP API（摘录）

| 路径 | 说明 |
|------|------|
| `/swagger` | Swagger UI |
| `/openapi.json` | OpenAPI 3 文档 |
| `POST/GET /api/session` | 申请 / 列举 |
| `GET/DELETE /api/session/:id` | 查询 / 关闭 |
| `/pcbview?session=&path=` | PCB 2D 查看器 |
| `/schview?session=&path=` | HQSch 2D 查看器（`schview/`） |
| `/api/pcb/scene?session=` 或 `path=` | PCB Scene |
| `/api/sch/scene?session=` 或 `path=` | HQSch Scene（gzip JSON / sch-dto-1） |
| `POST /api/pcb/track` | 增加走线（`.hqpcbx`） |
| `POST /api/pcb/save` | 保存 / 另存 |
| `GET/POST /api/pcb/gerber` | 导出 Gerber zip（`session` 或 `path`） |
| `/api/pcb/events?session=` | 会话 SSE |

### ORM（数据字典）

表名与列元数据在 [`orm/generated/`](orm/generated/)（`VIEW_TABLES` / `TABLE_META`）。过渡 stub 可用 `npm run gen-orm-stub` 从样例 `.hqpcbx` 再生；正式由数据字典导出覆盖同目录。
