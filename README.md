# hqpcb-lite

Node.js **独立** HTTP + 会话网关：纯本机打开 `.hqpcb` / `.hqpcbx`，自带 `lite/web` 2D 查看器。**仅 REST**，不依赖 `PCB_V5_Service` / Arrow / RPC / `AiAgentBase`。

## 目录层次

```text
lite/
  bin/hqpcb-lite.js
  web/                           # ★ 自有前端（Canvas Scene 查看器）
  samples/04_all_basics.hqpcbx   # Swagger / 冒烟示例板
  plugins/                       # 运行期插件树
  openapi.json                   # OpenAPI 快照（sync 生成）
  client/python/hqpcb_lite/      # Python REST client（sync 由 OpenAPI 生成）
  scripts/sync.sh|.cmd           # 同步插件 + 生成 Python client
  orm/
  src/
```

## 同步（插件 + Python client）

```bash
# macOS / Linux
./scripts/sync.sh

# Windows
scripts\sync.cmd

# 或
npm run sync
```

做两件事：

1. 从 `Plugins/Buildins` 复制 Ruler / LeftPanelDemo / Property / LayerStack / ConstraintsDemo → `lite/plugins`
2. 根据 OpenAPI 写出 `openapi.json` 与 `client/python/hqpcb_lite/`

可选：`PCB_LITE_PLUGINS_SRC` 指定插件源根。运行时仍可用 `--plugins` / `PCB_WEB_PLUGINS` 覆盖插件目录。

### Python client 用法

```python
import sys
sys.path.insert(0, "client/python")
from hqpcb_lite import HqpcbLiteClient, SAMPLE_BOARD

c = HqpcbLiteClient("http://127.0.0.1:PORT")
print(c.get_health())
s = c.create_session_sample()          # 使用 samples/04_all_basics.hqpcbx
scene = c.get_scene(session=s["session"]["id"], raw=True)
```

## 会话

| 模式 | 行为 |
|------|------|
| `multi`（默认） | 多会话并存；一会话 = 一板 + 一 `viewUrl` |
| `single` | 同时仅一会话；新建替换旧会话 |

```bash
curl -s -X POST localhost:$PORT/api/session \
  -H 'Content-Type: application/json' \
  -d "{\"board\":\"$(pwd)/samples/04_all_basics.hqpcbx\"}"
```

## 启动

```bash
cd lite && npm install && npm run sync
node bin/hqpcb-lite.js --session-mode multi
node bin/hqpcb-lite.js --board samples/04_all_basics.hqpcbx --open-browser
```

| 参数 | 说明 |
|------|------|
| `--session-mode` | `multi` \| `single` |
| `--board` | 启动时创建首个会话 |

## Swagger

```text
http://127.0.0.1:$PORT/swagger
```

OpenAPI：`/openapi.json`（与仓库内 `openapi.json` 同源生成）。示例默认 **`samples/04_all_basics.hqpcbx`**。

## HTTP API（摘录）

| 路径 | 说明 |
|------|------|
| `/swagger` | Swagger UI |
| `/openapi.json` | OpenAPI 3 文档 |
| `POST/GET /api/session` | 申请 / 列举 |
| `GET/DELETE /api/session/:id` | 查询 / 关闭 |
| `/pcbview?session=&path=` | 自有 2D 查看器（lite/web） |
| `/api/pcb/scene?session=` 或 `path=` | Scene |
| `/api/pcb/events?session=` | 会话 SSE |
