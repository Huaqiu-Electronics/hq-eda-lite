#!/usr/bin/env bash
# 本地便捷入口：转调跨平台 build_wasm.cmake（Windows 请直接 cmake -P 或走 CMakeLists）。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$ROOT/../../../.." && pwd)"
CMAKE_BIN="${CMAKE_BIN:-cmake}"
exec "${CMAKE_BIN}" \
  "-DPCB_RULER_DIR=${ROOT}" \
  "-DPCB_REPO_ROOT=${REPO}" \
  ${PCB_TINYGO_HOME:+"-DPCB_TINYGO_EXE=${PCB_TINYGO_HOME}/bin/tinygo"} \
  -P "${ROOT}/build_wasm.cmake"
