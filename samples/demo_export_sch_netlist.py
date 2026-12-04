#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hqpcb-lite 演示：HQSch → 导出 HQPCB 网表（.vnt）。

对齐华秋 EDA「工具 → 生成网表 → HQPCB」/ yuanlitu VxNetlist::ExportMars。

用法（在 lite/ 目录）：
  python3 samples/demo_export_sch_netlist.py
  PCB_DEMO_PORT=18771 python3 samples/demo_export_sch_netlist.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

LITE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LITE_ROOT / "client" / "python"))

DEFAULT_PORT = int(os.environ.get("PCB_DEMO_PORT", "18760"))
BASE = f"http://127.0.0.1:{DEFAULT_PORT}"
SAMPLE = LITE_ROOT / "samples" / "Sample.HQSch"
OUT = LITE_ROOT / "samples" / "out_netlist" / "Sample.vnt"


def http_json(method: str, url: str, body: dict | None = None, timeout: float = 60.0):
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


def ensure_server() -> subprocess.Popen | None:
    if health_ok():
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


def main() -> int:
    if not SAMPLE.is_file():
        raise SystemExit(f"sample not found: {SAMPLE}")
    OUT.parent.mkdir(parents=True, exist_ok=True)

    proc = ensure_server()
    try:
        created = http_json(
            "POST",
            f"{BASE}/api/session",
            {"board": str(SAMPLE), "readonly": True},
        )
        sid = created["session"]["id"]
        print(f"[demo] session={sid}")

        # 1) 落盘 .vnt
        meta = http_json(
            "POST",
            f"{BASE}/api/sch/netlist",
            {"session": sid, "out": str(OUT)},
        )
        print("[demo] saved =", json.dumps(meta, ensure_ascii=False))
        assert OUT.is_file(), OUT
        text = OUT.read_text(encoding="utf-8")
        print(f"[demo] {OUT} bytes={OUT.stat().st_size} has_GND={'GND' in text}")

        # 2) JSON 结构
        data = http_json(
            "POST",
            f"{BASE}/api/sch/netlist",
            {"session": sid, "format": "json"},
        )
        nl = data.get("netlist") or {}
        print(
            "[demo] counts =",
            {
                "packages": len(nl.get("packages") or []),
                "components": len(nl.get("components") or []),
                "nets": len(nl.get("nets") or []),
            },
        )

        # 3) 生成客户端（若已 sync）
        try:
            from hqpcb_lite import HqpcbLiteClient  # noqa: WPS433

            client = HqpcbLiteClient(BASE, timeout=30.0)
            if hasattr(client, "export_sch_netlist_post"):
                again = client.export_sch_netlist_post(
                    {"session": sid, "format": "json"}
                )
                print(
                    "[demo] client nets =",
                    len((again.get("netlist") or {}).get("nets") or []),
                )
        except Exception as e:
            print("[demo] python client skipped:", e)

        print("[demo] done")
        return 0
    finally:
        if proc is not None and proc.poll() is None:
            try:
                http_json("POST", f"{BASE}/api/pcb/shutdown", {})
            except Exception:
                proc.terminate()


if __name__ == "__main__":
    raise SystemExit(main())
