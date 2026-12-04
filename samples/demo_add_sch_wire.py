#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：打开 HQSch → 放置导线（Place Wire）→ schview 预览。

对齐华秋 EDA「放置 → 导线」与 yuanlitu PlaceWire：
  POST /api/sch/wire  {session, x1,y1,x2,y2|points, net?, snap_to_grid?}
  坐标：mil，Y 向下（与 /api/sch/scene 一致）。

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
PAUSE_AFTER_WIRE = float(os.environ.get("PCB_DEMO_PAUSE_WIRE", "1.0"))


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
        j = http_json("GET", f"{BASE}/api/health", timeout=2.0)
        return bool(j.get("ok"))
    except Exception:
        return False


def wire_route_ok() -> bool:
    try:
        req = urllib.request.Request(
            f"{BASE}/openapi.json", method="GET", headers={"Accept": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            doc = json.loads(resp.read().decode("utf-8"))
        return "/api/sch/wire" in (doc.get("paths") or {})
    except Exception:
        return False


def ensure_server() -> subprocess.Popen | None:
    if health_ok():
        if not wire_route_ok():
            raise SystemExit(
                f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（无 /api/sch/wire）。\n"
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
        pause(PAUSE_AFTER_BROWSER, "wait schview")

        # 1) 单段水平导线（对齐 PlaceWire x1,y1,x2,y2）
        body1 = {
            "session": sid,
            "schematic": "SCHEMATIC1",
            "page": "PAGE1",
            "x1": 100,
            "y1": -200,
            "x2": 400,
            "y2": -200,
            "net": "DEMO_WIRE",
            "snap_to_grid": True,
        }
        print("[demo] place wire =", json.dumps(body1, ensure_ascii=False))
        w1 = http_json("POST", f"{BASE}/api/sch/wire", body1)
        print("[demo] wire =", json.dumps(w1.get("wire"), ensure_ascii=False))
        pause(PAUSE_AFTER_WIRE, "view wire")

        # 2) 正交折线（H + V）
        body2 = {
            "session": sid,
            "schematic": "SCHEMATIC1",
            "page": "PAGE1",
            "points": [[400, -200], [400, -80], [520, -80]],
            "net": "DEMO_POLY",
            "snap_to_grid": True,
        }
        print("[demo] place polyline =", json.dumps(body2, ensure_ascii=False))
        w2 = http_json("POST", f"{BASE}/api/sch/wire", body2)
        print("[demo] segments =", json.dumps(w2.get("segments"), ensure_ascii=False))
        pause(PAUSE_AFTER_WIRE, "view polyline")

        # scene 为 gzip；用 Accept-Encoding 时 urllib 会自动解压
        try:
            req = urllib.request.Request(
                f"{BASE}/api/sch/scene?session={sid}",
                headers={"Accept": "application/json", "Accept-Encoding": "gzip"},
                method="GET",
            )
            with urllib.request.urlopen(req, timeout=30.0) as resp:
                raw = resp.read()
                scene = json.loads(raw.decode("utf-8"))
            pages = scene.get("pages") or []
            print(
                f"[demo] scene pages={len(pages)} "
                f"prims0={len((pages[0] or {}).get('prims') or []) if pages else 0}"
            )
        except Exception as e:
            print("[demo] scene check skipped:", e)

        # 优先用生成客户端（若已 sync）
        try:
            from hqpcb_lite import HqpcbLiteClient  # noqa: WPS433

            client = HqpcbLiteClient(BASE, timeout=10.0)
            if hasattr(client, "place_sch_wire"):
                extra = client.place_sch_wire(
                    {
                        "session": sid,
                        "schematic": "SCHEMATIC1",
                        "page": "PAGE1",
                        "x1": 520,
                        "y1": -80,
                        "x2": 600,
                        "y2": -80,
                        "net": "DEMO_CLIENT",
                    }
                )
                print("[demo] client.place_sch_wire =", json.dumps(extra.get("wire"), ensure_ascii=False))
        except Exception as e:
            print("[demo] python client place_sch_wire skipped:", e)

        print("[demo] done — 在 schview 点「刷新」可看到新导线" if "schview" in str(view) else "[demo] done")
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
