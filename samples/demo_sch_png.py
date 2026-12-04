#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：按页导出 HQSch PNG。

流程：
  1. 复制 samples/Sample.HQSch
  2. create_session → list_sch_pages
  3. 对每一页 POST /api/sch/png（out= 写盘）
  4. 再导出一页深色主题 PNG（无 out → 校验 PNG 魔数）

用法（在 lite/ 目录）：
  python3 samples/demo_sch_png.py
  python3 samples/demo_sch_png.py /tmp/sch-png-out --scale 3
  PCB_DEMO_PORT=18771 python3 samples/demo_sch_png.py
"""
from __future__ import annotations

import argparse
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
SAMPLE = LITE_ROOT / "samples" / "Sample.HQSch"
WORK = LITE_ROOT / "samples" / "work_Sample_png.HQSch"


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
            if "/api/sch/png" not in paths:
                raise SystemExit(
                    f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（无 /api/sch/png）。\n"
                    f"请停掉旧进程后：cd {LITE_ROOT} && npm run build && npm start -- --port {DEFAULT_PORT}"
                )
            print(f"[demo] reuse server {BASE}")
            return None
    except HqpcbLiteError:
        pass
    return start_server()


def main() -> None:
    ap = argparse.ArgumentParser(description="HQSch 按页导出 PNG 演示")
    ap.add_argument(
        "out_dir",
        nargs="?",
        default=str(Path(__file__).with_name("out_sch_png")),
        help="输出目录（默认 samples/out_sch_png）",
    )
    ap.add_argument("--scale", type=float, default=3.0, help="PNG scale（默认 3）")
    ap.add_argument(
        "--theme",
        choices=("light", "dark"),
        default="light",
        help="默认主题（默认 light）",
    )
    args = ap.parse_args()

    if not SAMPLE.is_file():
        raise SystemExit(f"missing sample: {SAMPLE}")

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(SAMPLE, WORK)

    proc = ensure_server()
    client = HqpcbLiteClient(BASE, timeout=120.0)
    try:
        sess = client.create_session(body={"board": str(WORK), "readonly": True})
        sid = (sess.get("session") or {}).get("id") or sess.get("id")
        if not sid:
            raise SystemExit(f"create_session failed: {sess}")
        print(f"[demo] session={sid}")
        print(f"[demo] viewUrl={(sess.get('session') or sess).get('viewUrl')}")

        pages = client.list_sch_pages(session=sid)
        items = pages.get("pages") if isinstance(pages, dict) else None
        if not isinstance(items, list) or not items:
            # 兼容：有的响应直接是 list
            items = pages if isinstance(pages, list) else []
        if not items:
            raise SystemExit(f"no pages: {pages}")
        print(f"[demo] pages={len(items)}")

        written: list[Path] = []
        for i, item in enumerate(items):
            if isinstance(item, dict):
                name = str(item.get("page") or item.get("name") or item.get("title") or i)
            else:
                name = str(item)
            safe = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in name)
            out = (out_dir / f"{i:02d}_{safe or 'page'}.png").resolve()
            res = client.export_sch_png_post(
                body={
                    "session": sid,
                    "page": name,
                    "out": str(out),
                    "scale": args.scale,
                    "theme": args.theme,
                }
            )
            if not (isinstance(res, dict) and res.get("ok") and out.is_file()):
                raise SystemExit(f"export page {name!r} failed: {res}")
            print(
                f"[demo] wrote {out.name}  "
                f"pageIndex={res.get('pageIndex')}  "
                f"{res.get('width')}x{res.get('height')}  "
                f"bytes={res.get('bytes')}"
            )
            written.append(out)

        # 无 out：直接拿 PNG 字节（深色主题）
        blob = client.export_sch_png_post(
            body={
                "session": sid,
                "pageIndex": 0,
                "scale": args.scale,
                "theme": "dark",
            }
        )
        if not isinstance(blob, (bytes, bytearray)) or blob[:8] != b"\x89PNG\r\n\x1a\n":
            raise SystemExit(f"dark png binary unexpected: {type(blob)} {blob[:16]!r}")
        dark_out = (out_dir / "00_dark.png").resolve()
        dark_out.write_bytes(blob)
        print(f"[demo] wrote {dark_out.name}  bytes={len(blob)} (theme=dark, no out)")

        print(f"[demo] done → {out_dir} ({len(written) + 1} files)")
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":
    main()
