# Python 示例片段

均假定：

```python
import sys
from pathlib import Path
LITE = Path(__file__).resolve().parents[1]  # 脚本在 samples/ 时
sys.path.insert(0, str(LITE / "client" / "python"))
from hqpcb_lite import HqpcbLiteClient, HqpcbLiteError

BASE = "http://127.0.0.1:18760"
c = HqpcbLiteClient(BASE, timeout=120.0)
```

## 等待服务就绪

```python
import time

def wait_health(client: HqpcbLiteClient, tries: int = 40) -> None:
    for _ in range(tries):
        try:
            if client.get_health().get("ok"):
                return
        except HqpcbLiteError:
            pass
        time.sleep(0.25)
    raise SystemExit("hqpcb-lite not ready")
```

## 绝对路径样例板

```python
pcb = (LITE / "samples" / "04_all_basics.hqpcbx").resolve()
sch = (LITE / "samples" / "music.HQSch").resolve()

pcb_sess = c.create_session({"board": str(pcb), "readonly": False})["session"]
sch_sess = c.create_session({"board": str(sch), "readonly": True})["session"]
print(pcb_sess["viewUrl"])
print(sch_sess["viewUrl"])
```

## HTML 预览（PCB + Sch）

```python
out_dir = (LITE / "samples" / "out_html").resolve()
out_dir.mkdir(parents=True, exist_ok=True)

for board, name in [(pcb, "04_all_basics.pcb.html"), (sch, "music.sch.html")]:
    created = c.create_session({"board": str(board), "readonly": True})
    sid = created["session"]["id"]
    out = out_dir / name
    r = c.export_session_html(sid, body={"out": str(out), "theme": "light", "lang": "zh"})
    assert r.get("ok") and out.is_file(), r
    c.delete_session(sid)
    print("wrote", out, out.stat().st_size)
```

## 走线 + Gerber + PNG

```python
sid = c.create_session({"board": str(pcb), "readonly": False})["session"]["id"]
c.post_api_pcb_track({
    "session": sid,
    "points": [[5, -5], [20, -5], [28, -13], [28, -25]],
    "width": 0.25, "net": "GND", "netId": 1,
})
c.post_api_pcb_save({"session": sid})
c.export_gerber_post({"session": sid, "out": str((LITE / "samples" / "work.gerbers.zip").resolve())})
c.export_png_post({
    "session": sid, "scale": 8,
    "out": str((LITE / "samples" / "out_gerbv_png" / "board.png").resolve()),
})
```

## Sch：查脚 → 布线 → 网表

```python
sid = c.create_session({"board": str(sch), "readonly": False})["session"]["id"]
pins = c.list_sch_pins(session=sid, ref="U2", number="5")
print(pins)
c.place_sch_wire({
    "session": sid, "page": "PAGE1",
    "x1": 100, "y1": -200, "x2": 300, "y2": -200, "net": "NET_DEMO",
})
c.export_sch_netlist_post({
    "session": sid,
    "out": str((LITE / "samples" / "out_netlist" / "Sample.vnt").resolve()),
})
c.save_sch({"session": sid})
```

## 错误处理

```python
try:
    c.get_session("no-such-id")
except HqpcbLiteError as e:
    print(e.status, e.body)
```

## 再生客户端

改完 OpenAPI 后：

```bash
cd lite && npm run sync
# 或 npm run gen-python-client
```

勿手改 `client/python/hqpcb_lite/client.py`（生成物）。
