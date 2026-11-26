#!/usr/bin/env bash
# M6：转调跨平台 jco_transpile.cmake（Windows 用同目录 .cmd 或直接 cmake -P）。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec cmake "-DPCB_RULER_DIR=${ROOT}" -P "${ROOT}/jco_transpile.cmake"
