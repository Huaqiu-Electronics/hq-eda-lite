#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：查询管脚/导线端点 → 从 U2 的 5/6 脚出线 → 删一条 → 保存。

流程：
  1. GET /api/sch/pins?ref=U2&number=… 取纸面管脚热点
  2. GET /api/sch/wires?net=-VAA 取已有导线端点，算 T 接点
  3. POST /api/sch/wire 正交出线
  4. POST /api/sch/wire/delete 删 pin6 导线（SSE 推 schview）
  5. POST /api/sch/save 显式保存（另存到 work_Sample.HQSch）

用法（在 lite/ 目录）：
  python3 samples/demo_add_sch_wire.py
  PCB_DEMO_PORT=18771 python3 samples/demo_add_sch_wire.py
  PCB_DEMO_KEEP=0 python3 samples/demo_add_sch_wire.py
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

LITE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LITE_ROOT / "client" / "python"))

DEFAULT_PORT = int(os.environ.get("PCB_DEMO_PORT", "18760"))
BASE = f"http://127.0.0.1:{DEFAULT_PORT}"
SAMPLE = LITE_ROOT / "samples" / "Sample.HQSch"
WORK = LITE_ROOT / "samples" / "work_Sample.HQSch"
PAUSE_AFTER_BROWSER = float(os.environ.get("PCB_DEMO_PAUSE_BROWSER", "2.0"))
PAUSE_AFTER_WIRE = float(os.environ.get("PCB_DEMO_PAUSE_WIRE", "1.5"))


def http_json(method: str, url: str, body: dict | None = None, timeout: float = 30.0):
    data = None
    headers = {"Accept": "application/json"}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            if not raw:
                return {}
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code} {method} {url}: {detail}") from e


def health_ok() -> bool:
    try:
        return bool(http_json("GET", f"{BASE}/api/health", timeout=2.0).get("ok"))
    except Exception:
        return False


def routes_ok() -> bool:
    try:
        req = urllib.request.Request(
            f"{BASE}/openapi.json", method="GET", headers={"Accept": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            doc = json.loads(resp.read().decode("utf-8"))
        paths = doc.get("paths") or {}
        return (
            "/api/sch/wire" in paths
            and "/api/sch/wire/delete" in paths
            and "/api/sch/pins" in paths
            and "/api/sch/save" in paths
        )
    except Exception:
        return False


def ensure_server() -> subprocess.Popen | None:
    if health_ok():
        if not routes_ok():
            raise SystemExit(
                f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（需 /api/sch/pins|/api/sch/save）。\n"
                f"请停掉旧进程后重跑，或：\n"
                f"  cd {LITE_ROOT} && npm run build && npm start -- --port {DEFAULT_PORT}"
            )
        print(f"[demo] reuse server {BASE}")
        return None
    bin_js = LITE_ROOT / "dist" / "bin" / "hqpcb-lite.js"
    if not bin_js.is_file():
        raise SystemExit(f"missing {bin_js}\nrun: cd {LITE_ROOT} && npm run build")
    print(f"[demo] starting hqpcb-lite on {DEFAULT_PORT}")
    proc = subprocess.Popen(
        ["node", str(bin_js), "--port", str(DEFAULT_PORT), "--session-mode", "multi"],
        cwd=str(LITE_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    for _ in range(40):
        if health_ok():
            print("[demo] server ready")
            return proc
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise SystemExit(f"hqpcb-lite exited early:\n{out}")
        time.sleep(0.25)
    raise SystemExit("hqpcb-lite start timeout")


def pause(seconds: float, reason: str) -> None:
    if seconds <= 0:
        return
    print(f"[demo] pause {seconds:.1f}s ({reason})")
    time.sleep(seconds)


def get_pin(sid: str, *, ref: str, number: str) -> dict:
    q = urllib.parse.urlencode(
        {"session": sid, "page": "PAGE1", "ref": ref, "number": number}
    )
    out = http_json("GET", f"{BASE}/api/sch/pins?{q}")
    pins = out.get("pins") or []
    if not pins:
        raise RuntimeError(f"pin not found: {ref}.{number}")
    pin = pins[0]
    print(
        f"[demo] pin {ref}.{number} {pin.get('name')} "
        f"hot=({pin['x']},{pin['y']}) side={pin.get('side')}"
    )
    return pin


def get_wires(sid: str, *, net: str) -> list[dict]:
    q = urllib.parse.urlencode({"session": sid, "page": "PAGE1", "net": net})
    out = http_json("GET", f"{BASE}/api/sch/wires?{q}")
    wires = out.get("wires") or []
    print(f"[demo] net {net!r} segments={len(wires)}")
    return wires


def nearest_on_wires(wires: list[dict], x: float, y: float) -> tuple[float, float, dict]:
    """正交段上距 (x,y) 最近的点（用于 T 接）。"""
    best: tuple[float, float, float, dict] | None = None
    for seg in wires:
        ax, ay, bx, by = float(seg["x1"]), float(seg["y1"]), float(seg["x2"]), float(seg["y2"])
        dx, dy = bx - ax, by - ay
        len2 = dx * dx + dy * dy
        if len2 < 1e-9:
            px, py = ax, ay
        else:
            t = ((x - ax) * dx + (y - ay) * dy) / len2
            t = max(0.0, min(1.0, t))
            px, py = ax + t * dx, ay + t * dy
        if abs(dx) < 1e-6:
            px = ax
        if abs(dy) < 1e-6:
            py = ay
        dist = ((x - px) ** 2 + (y - py) ** 2) ** 0.5
        if best is None or dist < best[2]:
            best = (px, py, dist, seg)
    if best is None:
        raise RuntimeError("no wire segments to join")
    return best[0], best[1], best[3]


def _dedupe_pts(pts: list[list[float]]) -> list[list[float]]:
    out: list[list[float]] = []
    for p in pts:
        if out and abs(out[-1][0] - p[0]) < 1e-6 and abs(out[-1][1] - p[1]) < 1e-6:
            continue
        out.append(p)
    return out


def ortho_route(start: tuple[float, float], end: tuple[float, float], side: str) -> list[list[float]]:
    """从管脚热点正交走到 T 接点；优先沿 side 先出，避免穿器件本体。"""
    x0, y0 = float(start[0]), float(start[1])
    x1, y1 = float(end[0]), float(end[1])
    if abs(x0 - x1) < 1e-6 or abs(y0 - y1) < 1e-6:
        return [[x0, y0], [x1, y1]]
    if side == "left":
        wing_x = x0 - 40 if x1 >= x0 else x1
        pts = [[x0, y0], [wing_x, y0], [wing_x, y1], [x1, y1]]
    elif side == "right":
        wing_x = x0 + 40 if x1 <= x0 else x1
        pts = [[x0, y0], [wing_x, y0], [wing_x, y1], [x1, y1]]
    elif side == "up":
        wing_y = y0 - 40 if y1 >= y0 else y1
        pts = [[x0, y0], [x0, wing_y], [x1, wing_y], [x1, y1]]
    else:
        wing_y = y0 + 40 if y1 <= y0 else y1
        pts = [[x0, y0], [x0, wing_y], [x1, wing_y], [x1, y1]]
    return _dedupe_pts(pts)


def place_route(sid: str, *, pin_label: str, points: list[list[float]], net: str) -> dict:
    body = {
        "session": sid,
        "schematic": "SCHEMATIC1",
        "page": "PAGE1",
        "points": points,
        "net": net,
        "snap_to_grid": False,
    }
    print(f"[demo] place {pin_label} →", json.dumps(body, ensure_ascii=False))
    out = http_json("POST", f"{BASE}/api/sch/wire", body)
    print(f"[demo] placed =", json.dumps(out.get("wire"), ensure_ascii=False))
    return out


def main() -> int:
    if not SAMPLE.is_file():
        raise SystemExit(f"sample not found: {SAMPLE}")

    shutil.copy2(SAMPLE, WORK)
    print(f"[demo] work sch = {WORK}")

    proc = ensure_server()
    try:
        created = http_json(
            "POST",
            f"{BASE}/api/session",
            {"board": str(WORK), "readonly": False},
        )
        session = created["session"]
        sid = session["id"]
        view = session["viewUrl"]
        print(f"[demo] session={sid}")
        print(f"[demo] viewUrl={view}")

        webbrowser.open(view)
        pause(PAUSE_AFTER_BROWSER, "wait schview / SSE")

        vaa = get_wires(sid, net="-VAA")
        if not vaa:
            raise SystemExit("[demo] -VAA wires not found")

        # 1) U2.5 VOUT：查询管脚 → 投到 -VAA 水平段 → 左出再折
        pin5 = get_pin(sid, ref="U2", number="5")
        horiz = [w for w in vaa if abs(float(w["y1"]) - float(w["y2"])) < 0.6]
        tx5, ty5, seg5 = nearest_on_wires(horiz or vaa, float(pin5["x"]) - 80, -980)
        # 明确折线：hot → 左翼 → 下到 -VAA → T 点（避免零长段）
        wing5 = min(float(pin5["x"]) - 40, float(tx5))
        route5 = _dedupe_pts(
            [
                [float(pin5["x"]), float(pin5["y"])],
                [wing5, float(pin5["y"])],
                [wing5, float(ty5)],
                [float(tx5), float(ty5)],
            ]
        )
        print(f"[demo] pin5 T-join → ({tx5},{ty5}) on net {seg5.get('net')} route={route5}")
        place_route(sid, pin_label="pin5 VOUT", points=route5, net="DEMO_U2_5")
        pause(PAUSE_AFTER_WIRE, "view pin5 wire + junction")

        # 2) U2.6 LV：右出接到 -VAA 竖线
        pin6 = get_pin(sid, ref="U2", number="6")
        vert = [w for w in vaa if abs(float(w["x1"]) - float(w["x2"])) < 0.6]
        tx6, ty6, seg6 = nearest_on_wires(
            vert or vaa, float(pin6["x"]) + 120, float(pin6["y"])
        )
        route6 = _dedupe_pts(
            [
                [float(pin6["x"]), float(pin6["y"])],
                [float(tx6), float(pin6["y"])],
                [float(tx6), float(ty6)],
            ]
        )
        print(f"[demo] pin6 T-join → ({tx6},{ty6}) on net {seg6.get('net')} route={route6}")
        placed6 = place_route(sid, pin_label="pin6 LV", points=route6, net="DEMO_U2_6")
        pause(PAUSE_AFTER_WIRE, "view pin6 wire + junction")

        # 3) 删除 pin6 导线（浏览器经 SSE 刷新）
        segs6 = placed6.get("segments") or []
        ids = [s.get("id") for s in segs6 if s.get("id") is not None]
        if not ids:
            wid = (placed6.get("wire") or {}).get("id")
            if wid is not None:
                ids = [wid]
        if not ids:
            raise SystemExit("[demo] no wire id to delete for pin6")
        deleted = http_json(
            "POST",
            f"{BASE}/api/sch/wire/delete",
            {"session": sid, "ids": ids} if len(ids) > 1 else {"session": sid, "id": ids[0]},
        )
        print(
            "[demo] deleted pin6 =",
            json.dumps(
                {"count": deleted.get("count"), "deleted": deleted.get("deleted")},
                ensure_ascii=False,
            ),
        )
        pause(PAUSE_AFTER_WIRE, "view after delete pin6")

        # 4) 保存
        saved = http_json(
            "POST",
            f"{BASE}/api/sch/save",
            {"session": sid, "path": str(WORK)},
        )
        print(
            "[demo] saved =",
            json.dumps(
                {
                    "ok": saved.get("ok"),
                    "board": saved.get("board"),
                    "saved": saved.get("saved"),
                },
                ensure_ascii=False,
            ),
        )

        print(
            "[demo] done — pins/wires 定位出线 → wire/delete → save；"
            "schview 应经 SSE 自动刷新"
        )
        keep = os.environ.get("PCB_DEMO_KEEP", "1").strip().lower() not in (
            "0",
            "false",
            "no",
            "off",
        )
        if proc is not None and keep:
            print("[demo] 服务仍在跑；Ctrl+C 结束")
            try:
                while True:
                    time.sleep(1)
                    if proc.poll() is not None:
                        break
            except KeyboardInterrupt:
                print("\n[demo] stopping")
        return 0
    finally:
        if proc is not None and proc.poll() is None:
            if os.environ.get("PCB_DEMO_KEEP", "1").strip().lower() in (
                "0",
                "false",
                "no",
                "off",
            ):
                try:
                    http_json("POST", f"{BASE}/api/pcb/shutdown", {})
                except Exception:
                    proc.terminate()


if __name__ == "__main__":
    raise SystemExit(main())
