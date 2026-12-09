---
name: hqpcb-lite-service
description: >-
  Start, probe, and stop hqpcb-lite HTTP service; choose listen port; open Swagger UI
  and OpenAPI. Use when launching lite, checking /api/health, changing PCB_LITE_LISTEN
  or --port, posting /api/pcb/shutdown, or browsing /swagger /openapi.json.
---

# hqpcb-lite 服务：启动 / 端口 / 关闭 / Swagger

独立 Node HTTP + REST（默认 `127.0.0.1:18760`）。不依赖 `PCB_V5_Service` / Arrow / RPC。

## 前置

```bash
cd lite && npm install && npm run sync && npm run build
```

- 开发（tsx，不必先 build）：`npm run lite` / `npm run dev`
- 发布物：`cd dist && node bin/hqpcb-lite.js …`（勿写 `node bin`）

## 启动

```bash
# 默认端口 18760，multi 会话
npm start -- --session-mode multi

# 开发入口；默认不自动开浏览器
npm run lite -- --port 18760 --session-mode multi

# 启动即开板并开浏览器（有 --board 开 viewUrl，否则开 /swagger）
npm run lite -- --board samples/04_all_basics.hqpcbx --open-browser
```

启动成功 stdout 打一行 **ready JSON**，含 `url`、`port`、`swaggerUrl`、`openapiUrl`、`session`（若 `--board`）。

| 参数 | 说明 |
|------|------|
| `--port N` | `127.0.0.1:N`（默认 **18760**） |
| `--listen ADDR` | 如 `127.0.0.1:18760`；`:0` / `random` 临时端口 |
| `--port-file PATH` | 写出发现 JSON（port/url） |
| `--session-mode` | `multi`（默认）\|`single` |
| `--board PATH` | 启动时创建首个会话（`.hqpcbx` / `.hqpcb` / `.HQSch`） |
| `--readonly` | 会话默认只读 |
| `--assets` / `--plugins` | 覆盖前端 / 插件根；或 env `PCB_WEB_ASSETS` / `PCB_WEB_PLUGINS` |
| `--open-browser` | 打开 viewUrl 或 `/swagger` |
| `--no-ready-json` | 不打印 ready JSON |

环境变量：`PCB_LITE_LISTEN`、`PCB_LITE_SESSION_MODE`。

## 健康检查与端口探测

```bash
curl -sS "http://127.0.0.1:18760/api/health"
# {"ok":true,"port":18760,"version":"…","pid":…,"host":"hqpcb-lite","sessionMode":"multi",…}
```

端口被占时改 `--port`，或读 `--port-file` / ready JSON 的 `port`。

## 关闭

1. **进程信号**：对 hqpcb-lite 发 `SIGINT` / `SIGTERM`（Ctrl+C）。
2. **REST**：

```bash
curl -sS -X POST "http://127.0.0.1:18760/api/pcb/shutdown"
# {"ok":true,"stopping":true}
```

演示：`python3 samples/demo_restart_server.py`（shutdown 后再拉起）。

## Swagger / OpenAPI

| URL | 内容 |
|-----|------|
| `http://127.0.0.1:PORT/swagger` | Swagger UI |
| `http://127.0.0.1:PORT/openapi.json` | OpenAPI 快照（亦在仓库根 `openapi.json`，build 拷入 dist） |

无板启动时加 `--open-browser` 会直接打开 Swagger。

Python client（源码树 `client/python`；由 sync 生成）：

```python
from hqpcb_lite import HqpcbLiteClient
c = HqpcbLiteClient("http://127.0.0.1:18760")
print(c.get_health())
```

## 检查清单

- [ ] `GET /api/health` → `ok: true`
- [ ] 浏览器可开 `/swagger`，OpenAPI 路径与 live 一致
- [ ] 关服后 health 连不上；需要时再 `node dist/bin/hqpcb-lite.js --port …`

## 相关 skill

- 会话 / pcbview·schview / HTML → `hqpcb-lite-session-view`
- PCB / Sch API → `hqpcb-lite-pcb-api` / `hqpcb-lite-sch-api`
- 转换 / Gerber / PNG → `hqpcb-lite-export`
- Python 客户端 → `hqpcb-lite-python`
