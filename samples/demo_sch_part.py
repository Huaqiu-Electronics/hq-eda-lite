#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：放置 / 删除原理图元件（HQSchLib + KiCad），经 SSE 推到 schview。

流程：
  1. POST /api/session 打开 Sample 副本
  2. 打开浏览器（订阅 GET /api/sch/events）
  3. POST /api/sch/part 从 .HQSchLib 放置电阻 → SSE sch.part.place
  4. POST /api/sch/part 从 .kicad_sym 放置 R → SSE sch.part.place
  5. POST /api/sch/part 从 design cache 放置 LM358N → SSE sch.part.place
  6. POST /api/sch/part/delete 删掉 KiCad 那颗 → SSE sch.part.delete
  7. POST /api/sch/save 保存

用法（在 lite/ 目录）：
  python3 samples/demo_sch_part.py
  PCB_DEMO_PORT=18772 python3 samples/demo_sch_part.py
  PCB_DEMO_KEEP=0 python3 samples/demo_sch_part.py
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
HQ_LIB = LITE_ROOT / "samples" / "libs" / "RC0603FR-075K1L.HQSchLib"
KICAD_LIB = LITE_ROOT / "samples" / "libs" / "Device_R.kicad_sym"
PAUSE_AFTER_BROWSER = float(os.environ.get("PCB_DEMO_PAUSE_BROWSER", "2.0"))
PAUSE_AFTER_EDIT = float(os.environ.get("PCB_DEMO_PAUSE_EDIT", "1.5"))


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
        return "/api/sch/part" in paths and "/api/sch/part/delete" in paths
    except Exception:
        return False


def ensure_server() -> subprocess.Popen | None:
    if health_ok():
        if not routes_ok():
            raise SystemExit(
                f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（需 /api/sch/part）。\n"
                f"请停掉旧进程后：cd {LITE_ROOT} && npm run build && npm start -- --port {DEFAULT_PORT}"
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
        if health_ok() and routes_ok():
            print("[demo] server ready")
            return proc
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise SystemExit(f"hqpcb-lite exited early:\n{out}")
        time.sleep(0.25)
    raise SystemExit("hqpcb-lite start timeout (need /api/sch/part — run npm run build)")


def pause(sec: float, msg: str) -> None:
    print(f"[demo] pause {sec}s — {msg}")
    time.sleep(sec)


def list_parts(sid: str) -> None:
    out = http_json("GET", f"{BASE}/api/sch/parts?session={sid}")
    rows = [
        {"ref": p.get("ref"), "pkg": p.get("pkg"), "x": p.get("x"), "y": p.get("y")}
        for p in (out.get("parts") or [])[-8:]
    ]
    print("[demo] parts(tail) =", json.dumps(rows, ensure_ascii=False))


def main() -> int:
    if not SAMPLE.is_file():
        raise SystemExit(f"sample not found: {SAMPLE}")
    if not HQ_LIB.is_file():
        raise SystemExit(f"HQSchLib not found: {HQ_LIB}")
    if not KICAD_LIB.is_file():
        raise SystemExit(f"kicad_sym not found: {KICAD_LIB}")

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

        hq = http_json(
            "POST",
            f"{BASE}/api/sch/part",
            {
                "session": sid,
                "libPath": str(HQ_LIB),
                "part": "RC0603FR-075K1L",
                "x": 200,
                "y": -300,
                "snap_to_grid": False,
            },
        )
        print("[demo] placed HQSchLib =", json.dumps(hq.get("part"), ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE reload after HQSchLib place")

        ki = http_json(
            "POST",
            f"{BASE}/api/sch/part",
            {
                "session": sid,
                "libPath": str(KICAD_LIB),
                "part": "R",
                "x": 360,
                "y": -300,
                "snap_to_grid": False,
            },
        )
        print("[demo] placed kicad_sym =", json.dumps(ki.get("part"), ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE reload after KiCad place")

        cache = http_json(
            "POST",
            f"{BASE}/api/sch/part",
            {
                "session": sid,
                "pkg": "LM358N",
                "x": 520,
                "y": -420,
                "snap_to_grid": False,
            },
        )
        print("[demo] placed cache =", json.dumps(cache.get("part"), ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE reload after cache place")

        list_parts(sid)

        ki_id = (ki.get("part") or {}).get("id")
        deleted = http_json(
            "POST",
            f"{BASE}/api/sch/part/delete",
            {"session": sid, "id": ki_id},
        )
        print("[demo] deleted kicad =", json.dumps(deleted.get("deleted"), ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE reload after delete — KiCad R 应消失")

        list_parts(sid)

        saved = http_json(
            "POST",
            f"{BASE}/api/sch/save",
            {"session": sid, "path": str(WORK)},
        )
        print(
            "[demo] saved =",
            json.dumps(
                {"ok": saved.get("ok"), "board": saved.get("board"), "saved": saved.get("saved")},
                ensure_ascii=False,
            ),
        )
        print(
            "[demo] done — schview 应已多次自动刷新；保留 HQ 电阻与 LM358N，KiCad R 已删"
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
