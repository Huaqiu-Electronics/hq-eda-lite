#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：session → 导出单一自包含 HTML（PCB + Sch）。

流程：
  1. create_session 打开样例板 / 原理图
  2. POST /api/session/{id}/export/html（out= 落盘）

用法（在 lite/ 目录）：
  python3 samples/demo_export_html.py
  python3 samples/demo_export_html.py /tmp/html-out
  PCB_DEMO_PORT=18771 python3 samples/demo_export_html.py
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

LITE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LITE_ROOT / "client" / "python"))

from hqpcb_lite import HqpcbLiteClient, HqpcbLiteError  # noqa: E402

DEFAULT_PORT = int(os.environ.get("PCB_DEMO_PORT", "18760"))
BASE = f"http://127.0.0.1:{DEFAULT_PORT}"
SAMPLE_PCB = LITE_ROOT / "samples" / "04_all_basics.hqpcbx"
SAMPLE_SCH = LITE_ROOT / "samples" / "music.HQSch"
DEFAULT_OUT = LITE_ROOT / "samples" / "out_html"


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
        h = client.get_health()
        if h.get("ok"):
            openapi = client.get_openapi()
            paths = (openapi or {}).get("paths") or {}
            if "/api/session/{id}/export/html" not in paths:
                raise SystemExit(
                    f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（无 export/html）。\n"
                    f"请停掉旧进程后：cd {LITE_ROOT} && npm run build && "
                    f"node dist/bin/hqpcb-lite.js --port {DEFAULT_PORT} --session-mode multi"
                )
            print(f"[demo] reuse server {BASE}")
            return None
    except HqpcbLiteError:
        pass
    return start_server()


def export_one(
    client: HqpcbLiteClient,
    *,
    board: Path,
    out: Path,
    theme: str,
    lang: str,
) -> dict:
    created = client.create_session(body={"board": str(board), "readonly": True})
    session = created.get("session") or {}
    sid = session.get("id")
    if not sid:
        raise SystemExit(f"create session failed: {created}")
    kind = session.get("kind")
    print(f"[demo] session={sid} kind={kind} board={board.name}")
    print(f"[demo] viewUrl={session.get('viewUrl', '')}")

    result = client.export_session_html(
        sid,
        body={"out": str(out), "theme": theme, "lang": lang},
    )
    print("[demo] export =", json.dumps(result, ensure_ascii=False))
    if not result.get("ok") or not out.is_file():
        raise SystemExit(f"html write failed: {result}")
    print(f"[demo] wrote {out} ({out.stat().st_size} bytes, kind={result.get('kind')})")
    try:
        client.delete_session(sid)
    except HqpcbLiteError:
        pass
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description="Export single self-contained HTML via session API")
    ap.add_argument(
        "out_dir",
        nargs="?",
        default=str(DEFAULT_OUT),
        help=f"output directory (default: {DEFAULT_OUT})",
    )
    ap.add_argument("--theme", choices=("light", "dark"), default="light")
    ap.add_argument("--lang", choices=("zh", "en"), default="zh")
    ap.add_argument(
        "--pcb-only",
        action="store_true",
        help="only export PCB sample",
    )
    ap.add_argument(
        "--sch-only",
        action="store_true",
        help="only export Sch sample",
    )
    args = ap.parse_args()

    if not shutil.which("node"):
        raise SystemExit("node not found in PATH")
    if not SAMPLE_PCB.is_file():
        raise SystemExit(f"missing sample {SAMPLE_PCB}")
    if not SAMPLE_SCH.is_file():
        raise SystemExit(f"missing sample {SAMPLE_SCH}")

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    do_pcb = not args.sch_only
    do_sch = not args.pcb_only

    proc = ensure_server()
    client = HqpcbLiteClient(BASE, timeout=120.0)
    try:
        if do_pcb:
            export_one(
                client,
                board=SAMPLE_PCB.resolve(),
                out=(out_dir / "04_all_basics.pcb.html").resolve(),
                theme=args.theme,
                lang=args.lang,
            )
        if do_sch:
            export_one(
                client,
                board=SAMPLE_SCH.resolve(),
                out=(out_dir / "music.sch.html").resolve(),
                theme=args.theme,
                lang=args.lang,
            )
        print("[demo] out =", out_dir)
        print("[demo] done — 用浏览器直接打开 *.html（离线自包含）")
        return 0
    finally:
        if proc is not None:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
