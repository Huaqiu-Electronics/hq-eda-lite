#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：POST /api/pcb/shutdown 关服后再拉起（独立重启示例）。

用法（在 lite/ 目录）：
  python3 samples/demo_restart_server.py
  PCB_DEMO_PORT=18771 python3 samples/demo_restart_server.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

LITE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LITE_ROOT / "client" / "python"))

from hqpcb_lite import HqpcbLiteClient, HqpcbLiteError  # noqa: E402

DEFAULT_PORT = int(os.environ.get("PCB_DEMO_PORT", "18760"))
BASE = f"http://127.0.0.1:{DEFAULT_PORT}"


def _bin_js() -> Path:
    p = LITE_ROOT / "dist" / "bin" / "hqpcb-lite.js"
    if not p.is_file():
        raise SystemExit(f"missing {p}\nrun: cd {LITE_ROOT} && npm run build")
    return p


def start_server() -> subprocess.Popen:
    bin_js = _bin_js()
    print(f"[demo] starting hqpcb-lite on {DEFAULT_PORT}")
    proc = subprocess.Popen(
        ["node", str(bin_js), "--port", str(DEFAULT_PORT), "--session-mode", "multi"],
        cwd=str(LITE_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    boot = HqpcbLiteClient(BASE, timeout=2.0)
    for _ in range(40):
        try:
            if boot.get_health().get("ok"):
                print("[demo] server ready")
                return proc
        except HqpcbLiteError:
            pass
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise SystemExit(f"hqpcb-lite exited early:\n{out}")
        time.sleep(0.25)
    raise SystemExit("hqpcb-lite start timeout")


def wait_until_down(timeout: float = 10.0) -> None:
    probe = HqpcbLiteClient(BASE, timeout=1.0)
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            probe.get_health()
        except HqpcbLiteError:
            return
        time.sleep(0.15)
    raise SystemExit("[demo] wait for shutdown timeout")


def stop_server(
    client: HqpcbLiteClient, proc: subprocess.Popen | None = None
) -> None:
    print("[demo] post_shutdown …")
    try:
        r = client.post_shutdown()
        print("[demo] shutdown =", json.dumps(r, ensure_ascii=False))
    except HqpcbLiteError as e:
        print(f"[demo] shutdown request failed (maybe already down): {e}")
    wait_until_down()
    if proc is not None and proc.poll() is None:
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=2)
    print("[demo] server stopped")


def ensure_or_start() -> subprocess.Popen | None:
    client = HqpcbLiteClient(BASE, timeout=2.0)
    try:
        if client.get_health().get("ok"):
            print(f"[demo] reuse server {BASE}")
            return None
    except HqpcbLiteError:
        pass
    return start_server()


def main() -> int:
    proc = ensure_or_start()
    client = HqpcbLiteClient(BASE, timeout=30.0)
    try:
        h1 = client.get_health()
        print("[demo] health before =", json.dumps(h1, ensure_ascii=False))

        print("[demo] === restart: post_shutdown → start_server ===")
        stop_server(client, proc)
        proc = start_server()

        h2 = client.get_health()
        print("[demo] health after  =", json.dumps(h2, ensure_ascii=False))
        if not h2.get("ok"):
            raise SystemExit("health check failed after restart")

        print("[demo] restart ok")
        return 0
    finally:
        if proc is not None:
            try:
                stop_server(client, proc)
            except Exception as e:
                print(f"[demo] cleanup stop ignored: {e}")
                if proc.poll() is None:
                    proc.kill()


if __name__ == "__main__":
    raise SystemExit(main())
