#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：从 U2 的 5/6 号脚出线，接到已有导线并形成交点。

Sample.HQSch / SCHEMATIC1 / PAGE1（文件 Y 向上 → API 用 scene Y 向下 = -y）：
  U2 pin5 VOUT  (1225, 1100) → 竖直接到 -VAA 水平线 y=980，T 接交点
  U2 pin6 LV    (1335, 1060) → 水平接到 -VAA 竖直线 x=1450，T 接交点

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
PAUSE_AFTER_WIRE = float(os.environ.get("PCB_DEMO_PAUSE_WIRE", "1.5"))

# U2 @ (1280,1070) file coords；API 为 mil / Y 向下
# pin5 VOUT abs file (1225,1100) → scene (1225,-1100)
# pin6 LV   abs file (1335,1060) → scene (1335,-1060)
# -VAA 水平 file y=980 (1210..1450)；竖直 file x=1450 (980..1100)
U2_PIN5 = (1225, -1100)
U2_PIN6 = (1335, -1060)
# T 接到 -VAA
PIN5_TO = (1225, -980)   # 落在 -VAA 水平段上
PIN6_TO = (1450, -1060)  # 落在 -VAA 竖直段上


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


def place_from_pin(
    sid: str,
    *,
    pin_label: str,
    start: tuple[float, float],
    end: tuple[float, float],
    net: str,
) -> dict:
    body = {
        "session": sid,
        "schematic": "SCHEMATIC1",
        "page": "PAGE1",
        "x1": start[0],
        "y1": start[1],
        "x2": end[0],
        "y2": end[1],
        "net": net,
        # 管脚坐标可能不在 10mil 格点上，禁止吸附以免离开端口
        "snap_to_grid": False,
    }
    print(f"[demo] U2 {pin_label} →", json.dumps(body, ensure_ascii=False))
    out = http_json("POST", f"{BASE}/api/sch/wire", body)
    print(f"[demo] placed =", json.dumps(out.get("wire"), ensure_ascii=False))
    return out


def count_junctions(scene: dict) -> int:
    n = 0
    for page in scene.get("pages") or []:
        for p in page.get("prims") or []:
            if p and p.get("role") == "junction":
                n += 1
    return n


def main() -> int:
    if not SAMPLE.is_file():
        raise SystemExit(f"sample not found: {SAMPLE}")

    shutil.copy2(SAMPLE, WORK)
    print(f"[demo] work sch = {WORK}")
    print("[demo] plan: U2.5 VOUT → down onto -VAA; U2.6 LV → right onto -VAA (T junctions)")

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

        # 1) U2 5 号脚 VOUT：竖直向下穿过器件下方，落到 -VAA 水平走线上 → T 交点
        place_from_pin(
            sid,
            pin_label="pin5 VOUT",
            start=U2_PIN5,
            end=PIN5_TO,
            net="DEMO_U2_5",
        )
        pause(PAUSE_AFTER_WIRE, "view pin5 wire + junction")

        # 2) U2 6 号脚 LV：水平向右接到 -VAA 竖直走线 → T 交点
        place_from_pin(
            sid,
            pin_label="pin6 LV",
            start=U2_PIN6,
            end=PIN6_TO,
            net="DEMO_U2_6",
        )
        pause(PAUSE_AFTER_WIRE, "view pin6 wire + junction")

        try:
            req = urllib.request.Request(
                f"{BASE}/api/sch/scene?session={sid}",
                headers={"Accept": "application/json", "Accept-Encoding": "gzip"},
                method="GET",
            )
            with urllib.request.urlopen(req, timeout=30.0) as resp:
                scene = json.loads(resp.read().decode("utf-8"))
            pages = scene.get("pages") or []
            jn = count_junctions(scene)
            print(
                f"[demo] scene pages={len(pages)} "
                f"prims0={len((pages[0] or {}).get('prims') or []) if pages else 0} "
                f"junctions={jn}"
            )
        except Exception as e:
            print("[demo] scene check skipped:", e)

        print(
            "[demo] done — 看 U2 左侧 5 脚向下、右侧 6 脚向右的新线及与 -VAA 的交点圆点；"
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
