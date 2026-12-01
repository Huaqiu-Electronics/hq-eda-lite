#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：打开 HQSch (version-4 sexpr) → /schview → 拉 /api/sch/scene。

用法（在 lite/ 目录）：
  python3 samples/demo_hqsch_preview.py
  PCB_DEMO_PORT=18771 python3 samples/demo_hqsch_preview.py
  PCB_DEMO_KEEP=0 python3 samples/demo_hqsch_preview.py   # 跑完即退出并关服
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

LITE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LITE_ROOT / "client" / "python"))

from hqpcb_lite import HqpcbLiteClient, HqpcbLiteError  # noqa: E402

DEFAULT_PORT = int(os.environ.get("PCB_DEMO_PORT", "18760"))
BASE = f"http://127.0.0.1:{DEFAULT_PORT}"
SAMPLE = LITE_ROOT / "samples" / "music.HQSch"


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


def ensure_server() -> subprocess.Popen | None:
    client = HqpcbLiteClient(BASE, timeout=2.0)
    try:
        if client.get_health().get("ok"):
            print("[demo] reuse running server")
            return None
    except HqpcbLiteError:
        pass
    return start_server()


def main() -> None:
    if not SAMPLE.is_file():
        raise SystemExit(f"missing sample {SAMPLE}")
    owned = ensure_server()
    client = HqpcbLiteClient(BASE, timeout=30.0)
    try:
        print("[demo] create_session", SAMPLE)
        created = client.create_session({"board": str(SAMPLE), "readonly": True})
        sess = created.get("session") or {}
        sid = sess.get("id")
        view = sess.get("viewUrl")
        kind = sess.get("kind")
        print("[demo] session =", json.dumps(sess, ensure_ascii=False, indent=2))
        if kind != "sch":
            raise SystemExit(f"expected kind=sch, got {kind!r}")
        if not view or "/schview" not in str(view):
            raise SystemExit(f"expected /schview viewUrl, got {view!r}")

        print("[demo] get_sch_scene …")
        scene = client.get_sch_scene(session=sid)
        if isinstance(scene, (bytes, bytearray)):
            raise SystemExit("get_sch_scene returned bytes; regenerate python client")
        pages = (scene or {}).get("pages") or []
        print(
            f"[demo] fmt={scene.get('fmt')} pages={len(pages)} "
            f"prims0={len((pages[0] or {}).get('prims') or []) if pages else 0}"
        )
        if not pages:
            raise SystemExit("empty sch scene pages")

        print("[demo] open browser", view)
        webbrowser.open(str(view))
        # 本脚本拉起的进程默认挂起，便于浏览器继续预览；PCB_DEMO_KEEP=0 则立即退出并关服。
        keep = os.environ.get("PCB_DEMO_KEEP", "1").strip().lower() not in (
            "0",
            "false",
            "no",
        )
        if owned is not None and keep:
            print("[demo] ok — 服务仍在跑；Ctrl+C 结束并关服")
            try:
                while True:
                    time.sleep(1)
                    if owned.poll() is not None:
                        break
            except KeyboardInterrupt:
                print("\n[demo] stopping owned server")
        else:
            print("[demo] ok")
    finally:
        if owned is not None and owned.poll() is None:
            try:
                HqpcbLiteClient(BASE, timeout=2.0).post_shutdown()
            except Exception:
                owned.terminate()


if __name__ == "__main__":
    main()
