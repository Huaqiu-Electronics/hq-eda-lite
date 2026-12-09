---
name: hqpcb-lite-session-view
description: >-
  Manage hqpcb-lite sessions and open pcbview/schview; export single-file HTML
  preview. Use when creating/listing/deleting sessions, building viewUrl,
  opening /pcbview or /schview, or calling export/html /api/pcb/html /api/sch/html.
---

# 会话管理 · 查看器入口 · HTML 预览

默认 `BASE=http://127.0.0.1:18760`。板路径用**绝对路径**。Python 见 `hqpcb-lite-python`。

## 会话

一会话 = 一文档 + 一个 `viewUrl`。

| 模式 | 行为 |
|------|------|
| `multi`（默认） | 多会话并存 |
| `single` | 新建替换旧会话 |

```bash
# 创建（PCB / Sch）
curl -sS -X POST "$BASE/api/session" -H 'Content-Type: application/json' \
  -d "{\"board\":\"$(pwd)/samples/04_all_basics.hqpcbx\",\"readonly\":false}"
curl -sS -X POST "$BASE/api/session" -H 'Content-Type: application/json' \
  -d "{\"board\":\"$(pwd)/samples/music.HQSch\"}"

curl -sS "$BASE/api/session"                # 列举（亦 /api/sessions）
curl -sS "$BASE/api/session/SID"
curl -sS -X DELETE "$BASE/api/session/SID"
curl -sS -X POST "$BASE/api/session/SID/discard"   # 丢弃 PCB 未保存编辑
curl -sS -X POST "$BASE/api/session/SID/undo"
curl -sS -X POST "$BASE/api/session/SID/redo"
```

201 响应含：`session.id`、`kind`（`pcb`|`sch`）、`board`、`viewUrl`、`readonly`。  
`readonly` 默认 **false**（`viewUrl` 带 `readonly=0`）；仅显式 `true` 只读。

亦可用 `POST /api/pcb/open|create`、`POST /api/sch/new` 拿到带 `viewUrl` 的 session。

查询参数：`session=SID` 绑草稿；`path=/abs/file` 读磁盘版。

## pcbview / schview

| 文档 | 入口 | 场景 API |
|------|------|----------|
| `.hqpcbx` / `.hqpcb` | `/pcbview` | `GET /api/pcb/scene?session=` |
| `.HQSch` | `/schview` | `GET /api/sch/scene?session=` |

`viewUrl`：

```text
$BASE/pcbview?session=<id>&readonly=0&path=<urlencoded绝对路径>
$BASE/schview?session=<id>&readonly=0&path=<urlencoded绝对路径>
```

推荐：`POST /api/session` → 浏览器打开 `session.viewUrl`。  
直开：`$BASE/pcbview?path=…&readonly=0`（可不先建会话）。  
CLI：`npm run lite -- --board samples/04_all_basics.hqpcbx --open-browser`。

前端：`lite/pcbview`、`lite/schview`（build → dist）。

## HTML 预览（单一自包含页）

嵌入 scene + viewer；PCB 可嵌插件静态；Sch 离线无 HQML dock。先有会话或 `path`。

```bash
# 按会话 kind 自动打包
curl -sS -X POST "$BASE/api/session/SID/export/html" -H 'Content-Type: application/json' \
  -d "{\"out\":\"$(pwd)/samples/out_html/board.pcb.html\",\"theme\":\"dark\",\"lang\":\"zh\"}"

# 无 out → 下载 HTML
curl -sS -X POST "$BASE/api/session/SID/export/html" -o preview.html

# 捷径
curl -sS -X POST "$BASE/api/pcb/html" -H 'Content-Type: application/json' \
  -d "{\"path\":\"$(pwd)/samples/04_all_basics.hqpcbx\",\"out\":\"/tmp/a.pcb.html\"}"
curl -sS -X POST "$BASE/api/sch/html" -H 'Content-Type: application/json' \
  -d "{\"session\":\"SID\",\"out\":\"/tmp/music.sch.html\"}"
```

| 字段 | 说明 |
|------|------|
| `out` | 绝对路径 `.html`；有则写盘 JSON，无则附件下载 |
| `theme` | `light` \| `dark` |
| `lang` | `zh` \| `en` |

演示：`python3 samples/demo_export_html.py`。生成后本地浏览器直接打开，不依赖服务。

## 相关

- PCB/Sch API → `hqpcb-lite-pcb-api` / `hqpcb-lite-sch-api`
- Gerber/PNG → `hqpcb-lite-export`
- Python → `hqpcb-lite-python`
