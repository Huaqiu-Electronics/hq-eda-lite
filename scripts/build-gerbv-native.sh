#!/usr/bin/env bash
# 编译 libgerbv Node addon（efa/gerbv 核心 + N-API）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GERBV_SRC="${ROOT}/native/gerbv"
if [[ ! -f "${GERBV_SRC}/src/gerbv.h" ]]; then
  echo "[gerbv] cloning https://github.com/efa/gerbv …"
  git clone --depth 1 https://github.com/efa/gerbv.git "${GERBV_SRC}"
fi
# 需 glib-2.0（Homebrew: brew install glib pkg-config）
if ! pkg-config --exists glib-2.0; then
  echo "error: glib-2.0 not found (pkg-config)" >&2
  exit 2
fi
NODE_INC="$(node -p "require('path').join(process.execPath,'..','..','include','node')")"
if [[ ! -f "${NODE_INC}/node_api.h" ]]; then
  echo "error: node_api.h not found under ${NODE_INC}" >&2
  exit 1
fi
# node-addon-api
if [[ ! -d "${ROOT}/native/gerbv-node/node_modules/node-addon-api" ]]; then
  (cd "${ROOT}/native/gerbv-node" && npm install --no-fund --no-audit)
fi
cmake -S "${ROOT}/native/gerbv-node" -B "${ROOT}/native/gerbv-node/build" \
  -DCMAKE_BUILD_TYPE=Release \
  "-DCMAKE_JS_INC=${NODE_INC}"
cmake --build "${ROOT}/native/gerbv-node/build" -j
echo "ok ${ROOT}/native/gerbv-node/build/gerbv_node.node"
