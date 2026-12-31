#!/usr/bin/env python3
"""将 Gerber 目录、单层文件（自动带上同目录图层）或 ZIP 转成离线 HTML。

在 lite 目录执行 npm run build 后运行
  python3 samples/demo_gerber_html.py
  python3 samples/demo_gerber_html.py board.zip --out board.html --theme light
"""
import argparse
from pathlib import Path

from demo_export_html import BASE, DEFAULT_OUT, ensure_server
from hqpcb_lite import HqpcbLiteClient, HqpcbLiteError

SAMPLE = Path(__file__).resolve().parent / "gerber" / "04_all_basics"


def main() -> None:
    parser = argparse.ArgumentParser(description="将 Gerber 转成可离线预览的单文件 HTML")
    parser.add_argument("source", type=Path, nargs="?", default=SAMPLE, help="Gerber 目录、文件或 ZIP")
    parser.add_argument("--out", type=Path, help="输出 HTML 路径，默认写入 samples/out_html/")
    parser.add_argument("--theme", choices=("dark", "light"), default="dark")
    parser.add_argument("--lang", choices=("zh", "en"), default="zh")
    args = parser.parse_args()
    source = args.source.expanduser().resolve()
    if not source.exists():
        parser.error(f"找不到输入文件或目录 {source}")
    name = source.name if source.is_dir() else source.stem
    out = (args.out or DEFAULT_OUT / f"{name}.gerber.html").expanduser().resolve()

    # 直接传入文件路径，无需创建 PCB 会话。仅关闭本次演示启动的服务。
    proc = ensure_server()
    try:
        client = HqpcbLiteClient(BASE, timeout=120)
        result = client.export_gerber_html(body={
            "path": str(source), "out": str(out), "theme": args.theme, "lang": args.lang,
        })
    except HqpcbLiteError as exc:
        raise SystemExit(f"Gerber 导出失败 {exc.body or exc}") from exc
    finally:
        if proc is not None:
            proc.terminate()
            proc.wait(timeout=5)

    if not result.get("ok") or not out.is_file():
        raise SystemExit(f"未生成 HTML {result}")
    for warning in result["skipped"]:
        print(f"[demo] 已跳过 {warning}")
    print(f"[demo] 已导出 {result['layerCount']} 个图层，{result['bytes']} 字节")
    print(out.as_uri())


if __name__ == "__main__":
    main()
