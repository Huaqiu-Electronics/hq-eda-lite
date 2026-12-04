#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：新建 / 改名 / 删除原理图页面，经 SSE 推到 schview。

流程：
  1. POST /api/session 打开 Sample 副本
  2. 打开浏览器（订阅 GET /api/sch/events）
  3. POST /api/sch/pages 新建 PAGE2 → SSE scene.reload (sch.page.add)
  4. POST /api/sch/page/rename PAGE2 → DEMO_PAGE → SSE scene.reload (sch.page.rename)
  5. POST /api/sch/page/delete DEMO_PAGE → SSE scene.reload (sch.page.delete)
  6. POST /api/sch/save 保存

用法（在 lite/ 目录）：
  python3 samples/demo_sch_page.py
  PCB_DEMO_PORT=18771 python3 samples/demo_sch_page.py
  PCB_DEMO_KEEP=0 python3 samples/demo_sch_page.py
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
        return (
            "/api/sch/pages" in paths
            and "/api/sch/page/rename" in paths
            and "/api/sch/page/delete" in paths
        )
    except Exception:
        return False


def ensure_server() -> subprocess.Popen | None:
    if health_ok():
        if not routes_ok():
            raise SystemExit(
                f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（需 /api/sch/pages）。\n"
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


def list_pages(sid: str) -> list[dict]:
    q = urllib.parse.urlencode({"session": sid})
    out = http_json("GET", f"{BASE}/api/sch/pages?{q}")
    pages = out.get("pages") or []
    print("[demo] pages =", [f"{p.get('schematic')}/{p.get('page')}" for p in pages])
    return pages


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
        print(f"[demo] SSE = {BASE}/api/sch/events?session={sid}")

        webbrowser.open(view)
        pause(PAUSE_AFTER_BROWSER, "wait schview / SSE subscribe")

        list_pages(sid)

        added = http_json(
            "POST",
            f"{BASE}/api/sch/pages",
            {
                "session": sid,
                "schematic": "SCHEMATIC1",
                "page": "PAGE2",
                "paper": "B",
            },
        )
        print("[demo] added =", json.dumps(added, ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE reload after page.add — 看页下拉出现 PAGE2")

        renamed = http_json(
            "POST",
            f"{BASE}/api/sch/page/rename",
            {
                "session": sid,
                "schematic": "SCHEMATIC1",
                "page": "PAGE2",
                "name": "DEMO_PAGE",
            },
        )
        print("[demo] renamed =", json.dumps(renamed, ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE reload after page.rename — 看页名变为 DEMO_PAGE")

        deleted = http_json(
            "POST",
            f"{BASE}/api/sch/page/delete",
            {
                "session": sid,
                "schematic": "SCHEMATIC1",
                "page": "DEMO_PAGE",
            },
        )
        print("[demo] deleted =", json.dumps(deleted, ensure_ascii=False))
        pause(PAUSE_AFTER_EDIT, "SSE reload after page.delete — 页下拉应无 DEMO_PAGE")

        list_pages(sid)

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
            "[demo] done — schview 应已三次自动刷新；页下拉仅剩 PAGE1"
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
