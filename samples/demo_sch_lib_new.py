#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：新建 HQSchLib / 元件 / 符号，再放置到原理图（SSE → schview）。

流程：
  1. POST /api/sch/lib 新建 Demo.HQSchLib
  2. POST /api/sch/lib/part 建 DEMO_R（带 2 脚）
  3. POST /api/sch/lib/symbol 建 VCC_DEMO
  4. POST /api/session 打开 Sample 副本并开浏览器
  5. POST /api/sch/part 从新库放置 DEMO_R → SSE
  6. POST /api/sch/lib/part 写入会话 cache 再建 CACHE_U → SSE
  7. POST /api/sch/part 放置 CACHE_U → SSE
  8. POST /api/sch/save

用法（在 lite/ 目录）：
  python3 samples/demo_sch_lib_new.py
  PCB_DEMO_KEEP=0 python3 samples/demo_sch_lib_new.py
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
DEMO_LIB = LITE_ROOT / "samples" / "libs" / "Demo.HQSchLib"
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
        return "/api/sch/lib" in paths and "/api/sch/lib/part" in paths
    except Exception:
        return False


def ensure_server() -> subprocess.Popen | None:
    if health_ok():
        if not routes_ok():
            raise SystemExit(
                f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（需 /api/sch/lib）。\n"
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
    raise SystemExit("hqpcb-lite start timeout (need /api/sch/lib — run npm run build)")


def pause(sec: float, msg: str) -> None:
    print(f"[demo] pause {sec}s — {msg}")
    time.sleep(sec)


def main() -> int:
    if not SAMPLE.is_file():
        raise SystemExit(f"sample not found: {SAMPLE}")

    DEMO_LIB.parent.mkdir(parents=True, exist_ok=True)
    if DEMO_LIB.exists():
        DEMO_LIB.unlink()

    shutil.copy2(SAMPLE, WORK)
    proc = ensure_server()
    try:
        lib = http_json(
            "POST",
            f"{BASE}/api/sch/lib",
            {"path": str(DEMO_LIB), "overwrite": True},
        )
        print("[demo] lib =", json.dumps(lib, ensure_ascii=False))

        part = http_json(
            "POST",
            f"{BASE}/api/sch/lib/part",
            {
                "libPath": str(DEMO_LIB),
                "name": "DEMO_R",
                "refdes": "R",
                "pins": [
                    {"number": "1", "name": "~", "x": -20, "y": 0, "side": "left"},
                    {"number": "2", "name": "~", "x": 20, "y": 0, "side": "right"},
                ],
            },
        )
        print("[demo] lib part =", json.dumps(part.get("part"), ensure_ascii=False))

        sym = http_json(
            "POST",
            f"{BASE}/api/sch/lib/symbol",
            {"libPath": str(DEMO_LIB), "name": "VCC_DEMO", "kind": "power"},
        )
        print("[demo] lib symbol =", json.dumps(sym.get("symbol"), ensure_ascii=False))

        listed = http_json("GET", f"{BASE}/api/sch/lib?path={DEMO_LIB}")
        print("[demo] lib entries =", json.dumps(listed.get("entries"), ensure_ascii=False))

        created = http_json(
            "POST",
            f"{BASE}/api/session",
            {"board": str(WORK), "readonly": False},
        )
        sid = created["session"]["id"]
        view = created["session"]["viewUrl"]
        print(f"[demo] session={sid} viewUrl={view}")
        webbrowser.open(view)
        pause(PAUSE_AFTER_BROWSER, "wait schview / SSE")

        placed = http_json(
            "POST",
            f"{BASE}/api/sch/part",
            {
                "session": sid,
                "libPath": str(DEMO_LIB),
                "part": "DEMO_R",
                "x": 200,
                "y": -300,
                "snap_to_grid": False,
            },
        )
        print("[demo] placed DEMO_R =", json.dumps(placed.get("part"), ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE after place from new lib")

        cache_part = http_json(
            "POST",
            f"{BASE}/api/sch/lib/part",
            {
                "session": sid,
                "name": "CACHE_U",
                "refdes": "U",
                "pins": [
                    {"number": "1", "name": "IN", "x": -30, "y": 10, "side": "left"},
                    {"number": "2", "name": "OUT", "x": 30, "y": 10, "side": "right"},
                ],
            },
        )
        print("[demo] cache part =", json.dumps(cache_part.get("part"), ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE after create into design cache")

        placed2 = http_json(
            "POST",
            f"{BASE}/api/sch/part",
            {
                "session": sid,
                "pkg": "CACHE_U",
                "x": 400,
                "y": -300,
                "snap_to_grid": False,
            },
        )
        print("[demo] placed CACHE_U =", json.dumps(placed2.get("part"), ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE after place CACHE_U")

        saved = http_json(
            "POST",
            f"{BASE}/api/sch/save",
            {"session": sid, "path": str(WORK)},
        )
        print(
            "[demo] saved =",
            json.dumps(
                {"ok": saved.get("ok"), "board": saved.get("board")},
                ensure_ascii=False,
            ),
        )
        print("[demo] done — 新库 DEMO_R + cache CACHE_U 应已出现在 schview")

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
