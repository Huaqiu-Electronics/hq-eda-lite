#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：session → Gerber / PNG（含中文丝印）。

流程：
  1. 复制样例板，写入 graphic_label「中文丝印」
  2. create_session → export_gerber_post / export_png_post
  3. 导出含丝印的多层 PNG，验证中文

中文字体：默认找系统 TTF（如 Arial Unicode.ttf）；
也可 export 前设环境变量 HQPCB_FONT=/path/to/font.ttf（勿用 TTC）。

重启服务见独立示例：samples/demo_restart_server.py

用法（在 lite/ 目录）：
  python3 samples/demo_gerbv_png.py
  python3 samples/demo_gerbv_png.py /tmp/gerbv-out --scale 10
  HQPCB_FONT=/path/to/NotoSansSC-Regular.otf python3 samples/demo_gerbv_png.py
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
SAMPLE = LITE_ROOT / "samples" / "04_all_basics.hqpcbx"
WORK = LITE_ROOT / "samples" / "work_04_all_basics.hqpcbx"

# DBU：1mm = 1e6
MM = 1_000_000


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
            if "/api/pcb/png" not in paths:
                raise SystemExit(
                    f"[demo] 端口 {DEFAULT_PORT} 上的 hqpcb-lite 过旧（无 /api/pcb/png）。\n"
                    f"请停掉旧进程后：cd {LITE_ROOT} && npm run build && npm start -- --port {DEFAULT_PORT}"
                )
            print(f"[demo] reuse server {BASE}")
            return None
    except HqpcbLiteError:
        pass
    return start_server()


def inject_chinese_silk(board: Path, text: str = "中文丝印") -> None:
    """在 graphic_label 表末尾插入一行中文丝印（UTF-8）。"""
    raw = board.read_text(encoding="utf-8")
    marker = "end:graphic_label"
    if marker not in raw:
        raise SystemExit("board missing graphic_label section")
    if text in raw:
        print(f"[demo] chinese label already present: {text}")
        return

    # 列序与 begin:graphic_label 一致；is_use_ttfonts=1 强制 TTF
    # origin (36, -6)mm、字高 2.5mm，避开 R1/C1 位号
    row_id = "1970324836974999"
    x, y = 36 * MM, -6 * MM
    size = 25 * MM // 10  # 2.5mm
    stroke = 2 * MM // 10  # 0.2mm
    # id|layer_id|ox|oy|font_family|font_type|text_kind|stroke_font|font_id|
    # stroke_width|is_use_ttfonts|is_designator|is_comment|font_size|text_width|
    # text_height|line_gap|align|baseline|origin_type|orientation|text|...
    line = (
        f"{row_id}|1004|{x}|{y}|Arial Unicode MS|truetype||||{stroke}|1|||"
        f"{size}|{20 * MM}|{size}|{size}|left|top|top_left|horizontal|{text}"
        f"|||||||||||||{{}}"
    )
    raw = raw.replace(marker, line + "\n" + marker, 1)
    board.write_text(raw, encoding="utf-8")
    print(f"[demo] injected silk label: {text!r} @ (36,-6)mm")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="session → Gerber/PNG (Chinese silk) via hqpcb_lite client"
    )
    parser.add_argument(
        "out_dir",
        nargs="?",
        default=str(Path(__file__).with_name("out_gerbv_png")),
        help="输出目录（默认 samples/out_gerbv_png）",
    )
    parser.add_argument(
        "--scale",
        type=float,
        default=10.0,
        help="放大倍率（默认 10 = 相对 800px 画布放大 10 倍；未传 --dpi 时生效）",
    )
    parser.add_argument(
        "--dpi",
        type=float,
        default=None,
        help="显式 DPI（覆盖 --scale）",
    )
    parser.add_argument("--background", default="#0b132b")
    parser.add_argument(
        "--board",
        default="",
        help="板路径（默认复制 samples/04_all_basics.hqpcbx → work_*.hqpcbx）",
    )
    parser.add_argument(
        "--text",
        default="中文丝印",
        help="写入丝印的中文内容（默认：中文丝印）",
    )
    args = parser.parse_args()

    if args.board:
        board = Path(args.board).resolve()
        if not board.is_file():
            raise SystemExit(f"board not found: {board}")
    else:
        if not SAMPLE.is_file():
            raise SystemExit(f"sample not found: {SAMPLE}")
        shutil.copy2(SAMPLE, WORK)
        board = WORK.resolve()
        print(f"[demo] work board = {board}")
        inject_chinese_silk(board, args.text)

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    if not shutil.which("node"):
        raise SystemExit("node not found in PATH")

    gerber_out = (out_dir / "board.gerbers.zip").resolve()
    single_out = (out_dir / "single_copper.png").resolve()
    multi_out = (out_dir / "multi.png").resolve()
    silk_out = (out_dir / "silk_chinese.png").resolve()

    proc = ensure_server()
    client = HqpcbLiteClient(BASE, timeout=120.0)
    try:
        created = client.create_session(
            body={"board": str(board), "readonly": True}
        )
        session = created.get("session") or {}
        sid = session.get("id")
        if not sid:
            raise SystemExit(f"create session failed: {created}")
        print(f"[demo] session={sid}")
        print(f"[demo] viewUrl={session.get('viewUrl', '')}")

        gerber = client.export_gerber_post(
            body={"session": sid, "out": str(gerber_out)}
        )
        print("[demo] gerber =", json.dumps(gerber, ensure_ascii=False))
        if not gerber.get("ok") or not gerber_out.is_file():
            raise SystemExit(f"gerber write failed: {gerber}")

        png_common = {
            "session": sid,
            "background": args.background,
            "region": {"x": 0, "y": -40, "width": 60, "height": 40},
        }
        if args.dpi is not None:
            png_common["dpi"] = args.dpi
        else:
            png_common["scale"] = args.scale

        single = client.export_png_post(
            body={
                **png_common,
                "out": str(single_out),
                "layer": "Conductor1",
            }
        )
        print("[demo] single =", json.dumps(single, ensure_ascii=False))
        if not single.get("ok") or not single_out.is_file():
            raise SystemExit(f"single png write failed: {single}")

        multi = client.export_png_post(
            body={
                **png_common,
                "out": str(multi_out),
                "layers": [
                    {"layer": "Conductor1", "color": "#d4b21a", "zIndex": 5},
                    {"layer": "Conductor2", "color": "#4cc9f0", "zIndex": 4},
                    {"layer": "Silkscreen Top", "color": "#f5f5f5", "zIndex": 20},
                    {"layer": "Board Outline", "color": "#00bbf9", "zIndex": 30},
                ],
            }
        )
        print("[demo] multi  =", json.dumps(multi, ensure_ascii=False))
        if not multi.get("ok") or not multi_out.is_file():
            raise SystemExit(f"multi png write failed: {multi}")

        # 单导丝印层，方便目视中文
        silk = client.export_png_post(
            body={
                **png_common,
                "out": str(silk_out),
                "layer": "Silkscreen Top",
                "region": {"x": 30, "y": -14, "width": 28, "height": 12},
            }
        )
        print("[demo] silk   =", json.dumps(silk, ensure_ascii=False))
        if not silk.get("ok") or not silk_out.is_file():
            raise SystemExit(f"silk png write failed: {silk}")

        print("[demo] out =", out_dir)
        print("[demo] done（中文丝印见 silk_chinese.png / multi.png）")
        return 0
    finally:
        # 本脚本拉起的进程结束时不强制关服，便于继续看图；
        # 需要关服请用 samples/demo_restart_server.py
        if proc is not None:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
