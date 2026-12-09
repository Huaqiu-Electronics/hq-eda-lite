#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CLI wrapper: validate .hqpcbx (adds client/python to sys.path)."""
from __future__ import annotations

import sys
from pathlib import Path

# skills/hqpcb-lite-hqpcbx/scripts → lite/ 或 dist/（build 会拷 client/python）
ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "client" / "python"))

from hqpcb_lite.hqpcbx_validate import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
