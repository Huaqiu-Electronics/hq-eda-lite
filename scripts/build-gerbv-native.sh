#!/usr/bin/env bash
# 兼容旧入口：构建 npm 依赖 js-gerbv
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec node "${ROOT}/scripts/build-gerbv-native.mjs"
