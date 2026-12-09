---
name: hqpcb-lite-python
description: >-
  Call hqpcb-lite REST via Python HqpcbLiteClient (stdlib urllib, no third-party
  deps). Use when writing Python scripts against sessions, pcbview/schview,
  HTML export, PCB/Sch edits, Gerber/PNG, or samples/demo_*.py patterns.
---

# Python 调用 REST

客户端：`client/python/hqpcb_lite`（OpenAPI 生成，`npm run sync` / `gen-python-client`）。**当前无第三方依赖**。  
Pip 清单：`client/requirements.txt`（及 `client/python/requirements.txt`）。  
`npm run build` 拷到 **`dist/client/`**（含 requirements + python 包），可与 dist 一并分发。

## 安装 / 引入

```bash
pip install -r client/requirements.txt   # 或 dist/client/requirements.txt；现多为空依赖
```

```python
import sys
from pathlib import Path

# 源码树 lite/ 或独立 dist/ 均可
ROOT = Path("/abs/path/to/lite")  # 或 .../dist
sys.path.insert(0, str(ROOT / "client" / "python"))

from hqpcb_lite import HqpcbLiteClient, HqpcbLiteError, SAMPLE_BOARD, SAMPLE_SCH

c = HqpcbLiteClient("http://127.0.0.1:18760", timeout=60.0)
print(c.get_health())  # {"ok": True, "port": 18760, ...}
```

样例常量 `SAMPLE_BOARD` / `SAMPLE_SCH` 是相对路径；创建会话时优先用 **绝对路径**，或用下方 helper。

## 会话 · 查看器 · HTML

```python
# 样例会话（服务端可解析相对 samples；推荐绝对路径）
r = c.create_session_sample(readonly=False)
# 或：c.create_session({"board": str(LITE / "samples" / "04_all_basics.hqpcbx")})
sess = r["session"]
sid, view = sess["id"], sess["viewUrl"]  # view → /pcbview?...
print(view)

c.list_sessions()
c.get_session(sid)
c.delete_session(sid)

# Sch 样例
sch = c.create_session_sample_sch(readonly=True)["session"]

# 单一 HTML 预览（out=绝对路径 → JSON；无 out 可能返回 bytes）
out = LITE / "samples" / "out_html" / "demo.pcb.html"
out.parent.mkdir(parents=True, exist_ok=True)
print(c.export_session_html(sid, body={
    "out": str(out.resolve()), "theme": "light", "lang": "zh",
}))
# 捷径：c.export_pcb_html({...}) / c.export_sch_html({...})
```

## PCB

```python
sid = c.create_session_sample()["session"]["id"]
meta = c.get_board_metadata(session=sid)
comps = c.list_components(session=sid, ref="R")
c.post_api_pcb_track({
    "session": sid,
    "points": [[5, -5], [20, -5], [28, -13]],
    "width": 0.25, "net": "GND", "netId": 1,
})
c.edit_via({"session": sid, "action": "add", "x": 10, "y": -10, "net": "GND"})
c.edit_component({
    "session": sid, "action": "move", "ref": "R1",
    "dx": 2, "angle": 90, "side": "bottom",
})
c.post_api_pcb_save({"session": sid})
scene = c.get_scene(session=sid, raw=True)  # gzip bytes；默认可解压/解析
```

## Sch

```python
sid = c.create_session_sample_sch()["session"]["id"]
pins = c.list_sch_pins(session=sid, ref="U2", number="5")
c.place_sch_wire({
    "session": sid, "page": "PAGE1",
    "points": [[100, -200], [300, -200]], "net": "NET_DEMO",
})
c.export_sch_netlist_post({"session": sid, "out": str((LITE / "samples/out_netlist/Sample.vnt").resolve())})
c.export_sch_png_post({"session": sid, "pageIndex": 0, "out": "/tmp/page0.png"})
c.save_sch({"session": sid})
```

## 导出 / 转换 / 关服

```python
c.export_gerber_post({"session": sid, "out": str((LITE / "out.gerbers.zip").resolve())})
c.export_png_post({"session": sid, "layers": ["Conductor1"], "out": "/tmp/c1.png", "scale": 10})

c.post_api_pcb_import_kicad({
    "kicad": "/abs/board.kicad_pcb",
    "hqpcbx": "/abs/out/board.hqpcbx",
    "overwrite": True,
})

c.post_shutdown()  # POST /api/pcb/shutdown
```

错误：捕获 `HqpcbLiteError`，看 `.status` / `.body`。

## `.hqpcbx` 格式校验

```python
from hqpcb_lite import validate_hqpcbx_file
r = validate_hqpcbx_file("samples/04_all_basics.hqpcbx", check_dictionary=True, strict_rows=False)
print(r.ok, r.dict_version, r.table_count)
```

CLI / 规则说明 → `hqpcb-lite-hqpcbx`（`skills/.../scripts/validate_hqpcbx.py`）。

## 仓库演示脚本

| 脚本 | 作用 |
|------|------|
| `samples/demo_export_html.py` | 会话 → HTML |
| `samples/demo_add_track.py` | 走线 → 保存 → Gerber |
| `samples/demo_gerbv_png.py` | Gerber / PNG |
| `samples/demo_hqsch_preview.py` | Sch 预览 |
| `samples/demo_add_sch_wire.py` | 放置导线 |
| `samples/demo_sch_png.py` | Sch PNG |
| `samples/demo_export_sch_netlist.py` | `.vnt` |
| `samples/demo_restart_server.py` | shutdown 再拉起 |

更多片段见 [examples.md](examples.md)。HTTP 语义对照：`hqpcb-lite-session-view` / `hqpcb-lite-pcb-api` / `hqpcb-lite-sch-api` / `hqpcb-lite-export`。
