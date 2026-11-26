#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：打开样例板 → 浏览器 → 增加走线 → 保存。

依赖：本机已安装 Node（用于拉起 hqpcb-lite）；Python 3.9+ 标准库即可。

用法（在 lite/ 目录）：
  python3 samples/demo_add_track.py
"""
from __future__ import annotations

import json
import shutil
import subprocess
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

LITE_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PORT = 18760
BASE = f"http://127.0.0.1:{DEFAULT_PORT}"
SAMPLE = LITE_ROOT / "samples" / "04_all_basics.hqpcbx"
WORK = LITE_ROOT / "samples" / "work_04_all_basics.hqpcbx"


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


def ensure_server() -> subprocess.Popen | None:
    if health_ok():
        print(f"[demo] reuse server {BASE}")
        return None
    bin_js = LITE_ROOT / "dist" / "bin" / "hqpcb-lite.js"
    if not bin_js.is_file():
        raise SystemExit(
            f"missing {bin_js}\n"
            f"run: cd {LITE_ROOT} && npm run build"
        )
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


def main() -> int:
    if not SAMPLE.is_file():
        raise SystemExit(f"sample not found: {SAMPLE}")

    # 1) 复制样例到工作副本，避免改坏仓库样例
    shutil.copy2(SAMPLE, WORK)
    print(f"[demo] work board = {WORK}")

    proc = ensure_server()
    try:
        # 2) 打开工程（申请会话）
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

        # 3) 打开浏览器
        webbrowser.open(view)
        print("[demo] browser opened")
        time.sleep(1.0)

        # 4) 增加走线（水平，符合 45° 角锁）
        track = http_json(
            "POST",
            f"{BASE}/api/pcb/track",
            {
                "session": sid,
                "x1": 5.0,
                "y1": -5.0,
                "x2": 25.0,
                "y2": -5.0,
                "width": 0.25,
                "layer": 0,
                "net": "GND",
                "netId": 1,
            },
        )
        print("[demo] track =", json.dumps(track.get("track"), ensure_ascii=False))

        # 5) 保存
        saved = http_json("POST", f"{BASE}/api/pcb/save", {"session": sid})
        print("[demo] saved =", json.dumps(saved.get("saved"), ensure_ascii=False))
        print("[demo] done")
        return 0
    finally:
        if proc is not None:
            # 演示结束不强制关服，便于继续看浏览器；需要时可取消注释：
            # try: http_json("POST", f"{BASE}/api/pcb/shutdown")
            # except Exception: pass
            # proc.terminate()
            pass


if __name__ == "__main__":
    raise SystemExit(main())
