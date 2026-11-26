#!/usr/bin/env bash
# 已改名为 sync.sh（含插件同步 + Python client 生成）。保留此入口以免旧调用失败。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo "note: sync-plugins.sh renamed to sync.sh" >&2
exec bash "${SCRIPT_DIR}/sync.sh" "$@"
