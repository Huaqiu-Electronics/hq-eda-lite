#!/usr/bin/env bash
# 校验 @huaqiu/js-gerbv（默认用 npm prebuild）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec node "${ROOT}/scripts/build-gerbv-native.mjs"
