# hqpcb-lite Swagger API 操作手册（AI Agent 专用详尽版）

> 本手册提供调用步骤和示例。最新字段以同版本的 `openapi.json` 和运行服务的 `/swagger` 为准。查找“PCB 下单工艺包”可查看生产文件预览和导出。

---

## 目录

- [1. AI Agent 执行协议与系统约定](#1-ai-agent-执行协议与系统约定)
  - [1.1 服务探测与基准地址](#11-服务探测与基准地址)
  - [1.2 会话（Session）与持久化状态机](#12-会话session与持久化状态机)
  - [1.3 坐标系、单位、图层、旋转与 ID 规范](#13-坐标系单位图层旋转与-id-规范)
  - [1.4 AI Agent 调用铁律（Guardrails）](#14-ai-agent-调用铁律guardrails)
  - [1.5 HTTP 错误码与 AI 自动恢复决策表](#15-http-错误码与-ai-自动恢复决策表)
  - [1.6 环境变量与本地缓存目录](#16-环境变量与本地缓存目录)
- [2. AI 端到端任务编排剧本（Playbooks）](#2-ai-端到端任务编排剧本playbooks)
  - [Playbook 1：芯灵在线封装库选型 → 一键放件 + 3D STEP 烘焙 → 提取 STEP 与 Gerber](#playbook-1芯灵在线封装库选型--一键放件--3d-step-烘焙--提取-step-与-gerber)
  - [Playbook 2：本地 KiCad `Lib:Name` / 远程 URL 放件 + 封装焊盘引脚原子微调](#playbook-2本地-kicad-libname--远程-url-放件--封装焊盘引脚原子微调)
  - [Playbook 3：新建 PCB → 摆件 / 打孔 / 走线 / 推挤滑线 → Undo/Redo → 导出与保存](#playbook-3新建-pcb--摆件--打孔--走线--推挤滑线--undoredo--导出与保存)
  - [Playbook 4：第三方 EDA 工程导入](#playbook-4第三方-eda-工程导入)
  - [Playbook 5：原理图（`.HQSch`）从零建库、摆件、写属性、正交连线与导出 `.vnt` 网表](#playbook-5原理图hqsch从零建库摆件写属性正交连线与导出-vnt-网表)
  - [Playbook 6：无副作用只读审计与批量离线导出（PNG / Gerber / HTML / Scene / STEP）](#playbook-6无副作用只读审计与批量离线导出png--gerber--html--scene--step)
  - [Playbook 7：浏览器工作台联调与 SSE 事件流同步](#playbook-7浏览器工作台联调与-sse-事件流同步)
  - [Playbook 8：插件列表查询与 Browser Guest Host 桥接](#playbook-8插件列表查询与-browser-guest-host-桥接)
- [3. HTTP 操作参考](#3-http-操作参考)
- [4. 核心数据模型（Schemas）完整字段字典](#4-核心数据模型schemas完整字段字典)

---

## 1. AI Agent 执行协议与系统约定

### 1.1 服务探测与基准地址

- **启动方式**：`npm run dev`（tsx 直跑）或 `npm start`（构建并运行 `dist/bin/hqpcb-lite.js`）。
- **默认基地址**：`http://127.0.0.1:18760`（无认证头，局域网本机 REST JSON 协议）。
- **固定入口**：
  - 健康探测：`GET /api/health`
  - 进程与已有会话枚举：`GET /api/info`、`GET /api/session`
  - 动态 OpenAPI JSON：`GET /openapi.json`
  - 本地离线 Swagger UI：http://127.0.0.1:18760/swagger
  - PCB / SCH 查看器：`GET /pcbview`、`GET /schview`
- **请求头规范**：所有 `POST` / `PATCH` / `DELETE` JSON 请求必须带 `Content-Type: application/json`。

### 1.2 会话（Session）与持久化状态机

`hqpcb-lite` 的编辑操作**围绕 Session 驱动**，同一本地文件路径可绑定多个会话并共享同一份工程内存数据库：

1. **会话模式（`mode`）**：由 `GET /api/info` 或 `GET /api/session` 返回：
   - `multi`：可同时打开多个不同板文件；
   - `single`：单工程模式，新开板会按策略替换当前活动会话。
2. **PCB（`.hqpcbx`）草稿与落盘机制**：
   - 写接口（`/api/pcb/components`、`/api/pcb/components/footprint`、`/api/pcb/vias`、`/api/pcb/track`、`/api/pcb/track/slide`）立即修改内存草稿、记录 Undo 步骤并通过 SSE 增量通知 `/pcbview`；
   - **重要**：PCB 写接口修改内存草稿后，需调用 `POST /api/pcb/save` 将改动持久化到磁盘；放弃全部未保存修改可调用 `POST /api/session/{id}/discard`。
   - **Undo / Redo**：`POST /api/session/{id}/undo` 与 `POST /api/session/{id}/redo` 作用于同一工程共享的编辑栈。
3. **原理图（`.HQSch`）内存编辑与保存**：
   - `/api/sch/*` 编辑接口（连线、放器件、改属性、图元、层次块、页操作）在服务端**修改会话中的原理图**并广播 SSE `scene.reload` 刷新 `/schview`；
   - `POST /api/sch/save` 将所有修改页一起保存到当前文件、另存为新路径（并切换当前 `session.board`）或返回纯文本（`exportOnly` / `returnText`）。
4. **只读保护**：
   - 若创建或打开会话时传 `readonly: true`，或者板自带 `DesignReadOnly` 标志，或工程文件不是 `.hqpcbx`（如旧版 `.hqpcb`），一切写操作统一返回 `403 Forbidden`。

### 1.3 坐标系、单位、图层、旋转与 ID 规范

| 维度 | PCB（`.hqpcbx`）规范 | SCH（`.HQSch`）规范 |
| --- | --- | --- |
| **物理单位** | 毫米（`mm`）；底层部分表以 DBU（整数）存储，HTTP 接口统一用 `mm` 浮点数输入输出。 | `mil`（千分之一英寸）；网格默认 `10 mil`（`snap_to_grid: true, grid: 10`）。 |
| **坐标方向** | `x` 向右递增；`y` 通常为板坐标系（样例常见负 `y` 如 `-15`）。与浏览器预览坐标系保持与既有对象一致即可。 | **Y 轴向下递增**（左上为小 `y`，向下 `y` 增大）。元件属性 `POST /api/sch/part/attr` 的局部 `y` 与 `GET /api/sch/part/attrs` 中 `Value` 坐标一致（负局部 `y`）。 |
| **对象 ID** | 十进制 64 位整数序列化为**字符串（`string`）**（例如 `"123456789"`），切勿截断成 JS `number`。 | 整数 ID（`integer`），放置器件/符号/图元后从响应中读取。 |
| **图层（`layer`）** | `0` = 顶层铜箔，`1` = 底层铜箔（多层板含内电层；**禁止硬编码**，先调 `GET /api/pcb/metadata` 或 `GET /api/pcb/components` 确认）。器件翻面用 `side: "top" \| "bottom"`。 | 按页区分（`schematic` 默认 `"SCHEMATIC1"`，`page` 如 `"PAGE1"`）；先用 `GET /api/sch/pages` 确认页面列表。 |
| **旋转角度** | `angle` 为角度制浮点数（度），如 `0`、`90`、`180`、`270`。 | 离散档位 `rot`: `0`–`3`（每档 90°），或相对增量 `delta`（默认 `1`）。 |
| **原子修订锁** | 仅 `POST /api/pcb/components/footprint` 要求先 `GET` 拿到 `revision` 字符串；写回时若板已被他人修改则返回 `409`。 | 关闭或切换会话前由调用方决定是否保存。关闭会丢弃未保存的修改。 |

### 1.4 AI Agent 调用铁律（Guardrails）

1. **先探测、再规划、后写入**：
   - 开始任务前务必先调用 `GET /api/health` 确认端口可用；
   - 已有会话先调用 `GET /api/session` 复用，避免重复创建多余会话或触发 `single` 模式冲突。
2. **绝不凭空编造内部 ID 与焊盘栈**：
   - 放过孔前调用 `GET /api/pcb/metadata` 获取真实的 `nets[].id` / `viaPadstacks[].id` / `symbols[].id`；
   - 改器件封装前调用 `GET /api/pcb/components/footprint` 获取最新 `revision`、`pins[].id`、`padstacks[].id`；
   - 拉取 3D STEP（`GET /api/pcb/step`）前调用 `GET /api/pcb/components` 读取准确的 `com_def_id` 作为 `def` 参数。
3. **严格遵守 `POST /api/pcb/components` 七选一封装源互斥规则**：
   - 当 `action="place"` 时，`xinling`、`kicadFootprint`、`footprintUrl`、`kicadMod`、`fpt`、`fptXml`、`symbolDefId` **至多且仅可传入 1 个**；
   - 当 `action` 为 `"move"` / `"unplace"` / `"delete"` 时，**禁止传入以上任何封装源字段**，否则直接报 `400 Bad Request`。
4. **文件路径一律使用服务端本机绝对路径**：
   - 所有 `path`、`board`、`hqsch`、`kicad`、`pcbdoc`、`brd`、`out`、`directory` 均指**运行 `hqpcb-lite` 进程的机器上的绝对路径**（`samples/` 示例路径需拼成绝对路径，或由 `/api/info` 返回的 `sampleBoard` 读取）。
5. **二进制导出接口的响应处理**：
   - `GET|POST /api/pcb/gerber`、`/api/pcb/png`、`/api/sch/png`、`/api/sch/netlist`、`/api/pcb/html`、`/api/sch/html`、`/api/session/{id}/export/html`：当请求中**传入 `out` 绝对路径**时，文件直接写盘并返回 JSON 描述；若省略 `out`，HTTP 响应体直接为二进制流（ZIP / PNG / 文本 / HTML）。AI Agent 自动化调用时**强烈建议显式传 `out` 路径**以得到确定可解析的 JSON 结果。
6. **区分删除目标（SCH 接口）**：
   - 在 `/api/sch/wire`、`/api/sch/part`、`/api/sch/symbol`、`/api/sch/graphic`、`/api/sch/block` 中，`DELETE`（支持 query 或 body）与 `POST .../delete`（仅 body）功能等价；优先使用 `POST .../delete` + JSON body 以避免某些 HTTP 客户端在 `DELETE` 时丢弃请求体。

### 1.5 HTTP 错误码与 AI 自动恢复决策表

| 状态码 | 常见原因 | AI Agent 自动恢复策略 |
| --- | --- | --- |
| `400 Bad Request` | 缺少必填字段；`place` 时同时传了多个互斥封装源；非 `place` 操作带了封装源；KiCad 语法非法；SCH 导线非正交（斜线）或坐标不合法。 | 检查互斥字段集合；若使用 `kicadFootprint` / `xinling`，保留唯一封装源；SCH 导线拆分正交折线 `points: [[x1,y1],[x2,y1],[x2,y2]]`。 |
| `403 Forbidden` | 会话 `readonly: true`；文件为 `DesignReadOnly`；非 `.hqpcbx` 格式尝试写操作（如直接编辑 `.hqpcb`）。 | 检查 `GET /api/session/{id}` 的 `readonly`；重开可写会话（`readonly: false`）；若源是第三方文件，先调 `/api/pcb/import/*` 转为 `.hqpcbx`。 |
| `404 Not Found` | `session` ID 失效；工程文件不存在；`kicadFootprint` 在指定目录与系统 KiCad 目录均未命中；`strHtml` 详情不存在；目标 `ref` / `id` 不存在。 | 重建会话（`POST /api/pcb/open` 或 `POST /api/session`）；若是封装未找到，切换为 `xinling` 在线检索或补充 `footprintDirs`；先用列表接口查清真实 `id`。 |
| `405 Method Not Allowed` | HTTP Method 不匹配（如对只支持 `GET` 的 `/api/pcb/library/categories` 发了 `POST`）。 | 严格按第 3 节方法签名重新发起。 |
| `409 Conflict` | `place` 时位号 `ref` 重复；移动未放置的器件；`POST /api/pcb/components/footprint` 的 `revision` 过期；过孔锁定或与铜皮/依赖对象冲突。 | 查询 `GET /api/pcb/components` 分配新位号或改用 `action="move"`；重新 `GET /api/pcb/components/footprint` 刷新 `revision` 后重算并重试。 |
| `500 Internal Server Error` | 磁盘权限不足、目录不存在或 SQLite / 文件 I/O 异常。 | 确保输出父目录存在并可写，检查工程文本完整性，向上汇报具体 `error` 信息。 |
| `503 Service Unavailable` | 芯灵 Open API 超时（默认 15s）、网络不可达、上游返回非 `200/200000` 错误码或远程 `.kicad_mod` 下载失败。 | 优先重试 1 次（已下载过的 URL 会命中本地缓存）；若外网持续不可达，自动降级改为本地 `kicadFootprint`（从环境变量或 KiCad 系统库查找）或传内联 `kicadMod` 文本。 |

### 1.6 环境变量与本地缓存目录

| 环境变量 | 默认值 | 用途说明 |
| --- | --- | --- |
| `XINLING_API_BASE` | `https://www.eda.cn` | 芯灵 Open API 网关基地址（可切换内网代理/镜像） |
| `XINLING_ACCESS_KEY` | 内置默认 Access-Key | 芯灵 Open API 请求头 `Access-Key` 鉴权密钥 |
| `PCB_LIBRARY_CACHE_DIR` | `~/.hqpcb-lite/cache/xinling` | 芯灵下载的 `.kicad_mod` 与 `.step` 资产 SHA-256 内容寻址缓存目录（单文件上限：封装 `10 MB`，STEP `20 MB`） |
| `PCB_FOOTPRINT_DIRS` | 无（默认同时搜索 `<cwd>/.pcb-workbench/fpt` 与 KiCad 8/9/10 系统目录） | `kicadFootprint` 额外本地搜索目录列表（用 `path.delimiter` 即 macOS/Linux `:` 或 Windows `;` 分隔） |
| `KICAD_FOOTPRINT_DIR` | 无 | 同上，KiCad 单目录环境变量别名 |
| `KICAD_FOOTPRINTS_DIR` | 无 | 同上，KiCad 多目录环境变量别名 |

---

## 2. AI 端到端任务编排剧本（Playbooks）

### Playbook 1：芯灵在线封装库选型 → 一键放件 + 3D STEP 烘焙 → 提取 STEP 与 Gerber

**目标**：从零检索芯片，将真实 KiCad 封装、器件属性（MPN/Value/Manufacturer/Datasheet/strHtml）与 3D STEP 一并写入板中并导出生产 Gerber。

1. **可选 — 查看类目树**：`GET /api/pcb/library/categories` → 记录目标 `cateId`。
2. **检索物料**：`POST /api/pcb/library/search`
   ```json
   { "desc": "STM32F103C8T6", "pageNum": 1, "pageSize": 10 }
   ```
   - 从 `records[]` 中筛选符合封装与厂家要求的候选，提取 `records[i].strHtml`（或 `manufacturerId` + `mpn`）。
3. **可选 — 预检详情与 CAD/3D 资源**：`GET /api/pcb/library/detail?strHtml=810198295`
   - 检查 `part.cad.footprintUrl`（必须非空才可直接用于 `xinling` 放件）和 `part.cad.stepUrl`。
4. **打开目标板并取会话**：`POST /api/pcb/open`
   ```json
   { "path": "/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx", "readonly": false }
   ```
   - 提取 `SID = response.session.id`。
5. **一键放件并烘焙 3D STEP**：`POST /api/pcb/components`
   ```json
   {
     "session": "SID",
     "action": "place",
     "ref": "U10",
     "x": 25,
     "y": -20,
     "angle": 0,
     "side": "top",
     "xinling": {
       "strHtml": "810198295",
       "includeStep": true
     }
   }
   ```
   - 检查返回：`hasStep === true`，`component.com_def_id` 为绑定好的 3D 定义 ID；若存在 `warnings`，记录转换提示（非阻断）。
6. **验证 3D STEP 二进制与导出 Gerber**：
   - `GET /api/pcb/step?session=SID&def=<component.com_def_id>`（返回 `ISO-10303-21;` STEP 文本流）。
   - `POST /api/pcb/gerber`：`{ "session": "SID", "out": "/tmp/xinling-out.zip" }`（验证阻焊/助焊层正常出图）。
7. **落盘保存**：`POST /api/pcb/save`：`{ "session": "SID" }`。

---

### Playbook 2：本地 KiCad `Lib:Name` / 远程 URL 放件 + 封装焊盘引脚原子微调

**目标**：使用本地 `.kicad_mod` 库或 URL 放置器件后，基于乐观锁 `revision` 微调特定引脚与焊盘尺寸。

1. **放置器件**：`POST /api/pcb/components`（示例使用本地库名 `Lib:Name`）：
   ```json
   {
     "session": "SID",
     "action": "place",
     "ref": "U11",
     "kicadFootprint": "TestLib:TestQFN",
     "footprintDirs": ["/abs/path/to/kicad-libs"],
     "value": "QFN16_IC",
     "mpn": "ACME-QFN16",
     "x": 40,
     "y": -20
   }
   ```
   - 提取 `COMP_ID = response.component.id`。
   - （若改为远程链接，只需将 `kicadFootprint`/`footprintDirs` 替换为 `"footprintUrl": "https://file.eda.cn/.../fp.kicad_mod"`；若直接传文本则替换为 `"kicadMod": "(footprint ...)"`。）
2. **读取当前封装快照与 `revision`**：
   - `GET /api/pcb/components/footprint?session=SID&id=<COMP_ID>`
   - 提取 `REV = response.revision`，并在 `pins[]`、`padstacks[]` 中定位要修改的 `pinId` 与 `padstackId`。
3. **原子写回封装修改**：`POST /api/pcb/components/footprint`
   ```json
   {
     "session": "SID",
     "id": "<COMP_ID>",
     "revision": "<REV>",
     "pinId": "<PIN_ID>",
     "padstackChanges": [
       { "padstackId": "<PADSTACK_ID>", "widthMm": 0.9, "heightMm": 0.45 }
     ],
     "changes": [
       { "id": "<PIN_ID>", "x": -1.1, "y": 0 }
     ]
   }
   ```
   - 若返回 `409`，重新执行第 2 步刷新 `revision` 后重试；成功则保存 `POST /api/pcb/save`。

---

### Playbook 3：新建 PCB → 摆件 / 打孔 / 走线 / 推挤滑线 → Undo/Redo → 导出与保存

1. **创建工程并获取会话**：`POST /api/pcb/create`
   ```json
   {
     "path": "/tmp/ai-board.hqpcbx",
     "layerCount": 2,
     "unit": "mm",
     "overwrite": true,
     "readonly": false
   }
   ```
   - 若后续拿到网表，可调用 `POST /api/pcb/load`（`{ "session": "SID", "netlist": "/abs/board.vnt", "footprintLibraries": ["/abs/libs"] }`）。
2. **读取板内约束元数据**：`GET /api/pcb/metadata?session=SID`
   - 获取 `nets[]`、`viaPadstacks[]`、`symbols[]`。
3. **打孔（`POST /api/pcb/vias`）与走线（`POST /api/pcb/track`）**：
   ```json
   // POST /api/pcb/vias
   { "session": "SID", "action": "add", "x": 15, "y": -10, "net": "GND" }
   ```
   ```json
   // POST /api/pcb/track
   {
     "session": "SID",
     "width": 0.25,
     "layer": 0,
     "net": "GND",
     "points": [[10, -10], [15, -10], [18, -13]],
     "vias": [{ "x": 18, "y": -13 }]
   }
   ```
4. **查询走线并执行推挤滑线**：
   - 先用 `GET /api/pcb/vias?session=SID` 或从 `POST /api/pcb/track` 响应中拿到 `pathId` 与 `segmentId`；
   - `POST /api/pcb/track/slide`：`{ "session": "SID", "pathId": "...", "segmentId": "...", "delta": 0.5, "clearance": 0.2, "shoveVias": true }`。
5. **回退验证与导出**：
   - `POST /api/session/SID/undo` / `POST /api/session/SID/redo`；
   - `POST /api/pcb/png`（`{ "session": "SID", "out": "/tmp/ai-board.png", "width": 1600, "height": 1200 }`）；
   - `POST /api/pcb/save`（`{ "session": "SID" }`）。

---

### Playbook 4：第三方 EDA 工程导入

| 源格式 | 调用接口 | 关键请求字段 | 产物 |
| --- | --- | --- | --- |
| KiCad PCB (`.kicad_pcb`) | `POST /api/pcb/import/kicad` | `{ "kicad": "/abs/in.kicad_pcb", "hqpcbx": "/tmp/out.hqpcbx", "overwrite": true }` | 生成 `.hqpcbx` 并自动打开 `session` |
| Altium PCB (`.PcbDoc`) | `POST /api/pcb/import/altium` | `{ "pcbdoc": "/abs/in.PcbDoc", "hqpcbx": "/tmp/out.hqpcbx", "overwrite": true }` | 生成 `.hqpcbx` 并自动打开 `session` |
| Allegro PCB (`.brd`) | `POST /api/pcb/import/allegro` | `{ "brd": "/abs/in.brd", "hqpcbx": "/tmp/out.hqpcbx", "overwrite": true }` | 生成 `.hqpcbx` 并自动打开 `session` |
| KiCad SCH (`.kicad_sch`) | `POST /api/sch/import/kicad` | `{ "kicad": "/abs/in.kicad_sch", "hqsch": "/tmp/out.HQSch", "overwrite": true }` | 生成 `.HQSch` |
| Altium SCH (`.SchDoc` / `.PrjPcb`) | `POST /api/sch/import/altium` | `{ "schdoc": "/abs/Project.PrjPcb", "hqsch": "/tmp/out.HQSch", "overwrite": false }` | 生成 `.HQSch` 并返回 schview 会话 |

导入完成后，如使用 PCB 导入接口可直接从 `response.session.id` 继续调用后续 `/api/pcb/*` 编辑；如使用 `/api/sch/import/kicad`，再调用 `POST /api/session` 传入 `{ "board": "/tmp/out.HQSch" }` 获取原理图会话。

Altium 原理图导入会加载层次子页。`session.viewUrl` 打开预览，`session:false` 只转换文件。`stats.missingSheets` 和 `stats.skippedImages` 分别列出缺失子页和未导入的嵌入图片数量。

---

### Playbook 5：原理图（`.HQSch`）从零建库、摆件、写属性、正交连线与导出 `.vnt` 网表

1. **新建空白 `.HQSch`**：`POST /api/sch/new` → `{ "path": "/tmp/ai.HQSch", "paper": "A4", "overwrite": true }` → 取 `SCH_SID`。
2. **可选 — 创建自定义 `.HQSchLib` 与元件/连接符号**：
   - `POST /api/sch/lib` → `{ "path": "/tmp/Demo.HQSchLib", "overwrite": true }`
   - `POST /api/sch/lib/part` → 定义 `name`、`refdes`、`footprint` 与 `pins[]`
   - `POST /api/sch/lib/symbol` → 定义 `name`、`kind`（如 `power` / `gnd`）
3. **管理页面**：`GET /api/sch/pages?session=SCH_SID`；必要时 `POST /api/sch/pages` 新建页或 `POST /api/sch/page/rename` 改名。
4. **放置器件与电源/地符号（单位 `mil`，Y 向下）**：
   - `POST /api/sch/part` → `{ "session": "SCH_SID", "libPath": "/tmp/Demo.HQSchLib", "part": "DEMO_R", "ref": "R1", "value": "10k", "x": 300, "y": 200 }`
   - 移动/旋转器件：`POST /api/sch/part/move`（支持 `x`/`y` 或 `dx`/`dy`，`snap_to_grid` 默认 `false`）与 `POST /api/sch/part/rotate`（`rot` 0–3 或 `delta`，`1`=90°）
   - 写器件属性：`POST /api/sch/part/attr` → `{ "session": "SCH_SID", "ref": "R1", "key": "MPN", "value": "RC0603FR-0710KL" }`
   - 放/移动连接符号：`POST /api/sch/symbol` → `{ "session": "SCH_SID", "symbol": "VCC", "kind": "power", "net": "VCC_3V3", "x": 300, "y": 140 }`；亦支持 `/api/sch/symbol/move` 与 `/api/sch/symbol/rotate`
5. **精确定位管脚坐标并正交连线**：
   - `GET /api/sch/pins?session=SCH_SID&ref=R1` → 读取精确焊盘端点 `(pin.x, pin.y)`；
   - `POST /api/sch/wire` → `{ "session": "SCH_SID", "x1": <px>, "y1": <py>, "x2": 300, "y2": 140, "net": "VCC_3V3" }`。
6. **可选 — 纸面辅助图元与层次块**：`POST /api/sch/graphic`（`line`/`rect`/`text` 等）、`POST /api/sch/block` 与 `POST /api/sch/block/move`。（注：全部 `/api/sch/...` 写入/查询路由亦支持 `/api/session/{id}/sch/...` 会话别名路径。）
7. **导出网表与按页出图**：
   - `POST /api/sch/netlist` → `{ "session": "SCH_SID", "out": "/tmp/ai.vnt" }`
   - `POST /api/sch/png` → `{ "session": "SCH_SID", "pageIndex": 0, "out": "/tmp/ai-p1.png", "scale": 4 }`

---

### Playbook 6：无副作用只读审计与批量离线导出（PNG / Gerber / HTML / Scene / STEP）

无需修改任何工程数据时，直接用 `path` 参数或 `readonly: true` 会话调用以下只读接口：
- **打开只读会话**：`POST /api/session` → `{ "board": "/abs/board.hqpcbx", "readonly": true }`
- **拉取轻量场景数据**：`GET /api/pcb/scene?session=SID`（gzip NDJSON）或 `GET /api/sch/scene?session=SCH_SID`（gzip JSON `fmt=sch-dto-1`）
- **批量静态产出**：`POST /api/pcb/gerber`（`out` 写 zip）、`POST /api/pcb/png`（`out` 写 PNG，可设 `layers` 与局部 `region`）、`POST /api/session/{id}/export/html`（自包含单 HTML）、`POST /api/sch/netlist`（写 `.vnt`）

---

### Playbook 7：浏览器工作台联调与 SSE 事件流同步

1. 打开会话后读取 `session.viewUrl`（例如 `http://127.0.0.1:18760/pcbview?session=SID&readonly=0`），在浏览器打开即可进入实时渲染画布；
2. 订阅事件流：`GET /api/pcb/events?session=SID`（或 `/api/sch/events?session=SCH_SID`）监听 `scene.reload` / `patch`；
3. 若外部脚本直接修改了磁盘文件，调 `POST /api/pcb/notify`（`{ "session": "SID", "reload": true }`）或 `POST /api/sch/notify` 强制通知前端重加载。

---

### Playbook 8：插件列表查询与 Browser Guest Host 桥接

1. `GET /api/plugins` 查看内置或本地加载的插件 ID 与文件清单；
2. `GET /api/plugins/{id}/{file}` 读取插件静态资源；
3. 需要通过网关执行或中继 Guest Host 指令时：直接调用 `POST /api/plugin/host`（`{ "op": "execute_cmdlet", "args": { "line": "ping" } }`），或由宿主机桥接端轮询 `GET /api/plugin/host/pull?wait=15000` 并用 `POST /api/plugin/host/reply` 回传执行结果。

---

## 3. HTTP 操作参考

### 3.1 元信息与 PCB 查看器（meta）

> 本分组共 **3** 个 HTTP 操作。

#### `GET /api/health`

- **摘要**：健康检查

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | OK |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `port` | integer | 否 | — | — |
| `version` | string | 否 | — | — |
| `pid` | integer | 否 | — | — |
| `host` | string | 否 | — | — |
| `sessionMode` | string | 否 | — | — |
| `sessions` | integer | 否 | — | — |

---
#### `GET /api/info`

- **摘要**：进程与会话信息

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | OK |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `standalone` | boolean | 否 | — | — |
| `sampleBoard` | string | 否 | — | — |
| `sessions` | array\<object\> | 否 | — | — |
| `sessions[].id` | string | 否 | — | 会话 id |
| `sessions[].board` | string | 否 | — | 文档绝对路径（.hqpcb / .hqpcbx / .hqsch） |
| `sessions[].kind` | string enum:["pcb", "sch"] | 否 | — | 文档类型 |
| `sessions[].readonly` | boolean | 否 | — | — |
| `sessions[].createdAt` | string(date-time) | 否 | — | — |
| `sessions[].viewUrl` | string | 否 | — | 浏览器打开 URL（PCB→/pcbview，Sch→/schview） |
| `sessions[].mode` | string enum:["multi", "single"] | 否 | — | — |

---
#### `GET /pcbview`

- **摘要**：lite 自有 PCB 查看器
- **详细说明**：可用样例板 path 直接打开（或先 POST /api/session 再用 session=）。前端位于 lite/web / pcbview。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | — |
| `readonly` | `query` | string enum:["0", "1"] | 否 | 示例: `"0"` | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/pcbview?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2F04_all_basics.hqpcbx&readonly=0"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | HTML |

---
### 3.2 会话管理与撤销栈（session）

> 本分组共 **8** 个 HTTP 操作。

#### `GET /api/session`

- **摘要**：列举会话

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 会话列表 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `mode` | string | 否 | — | — |
| `sessions` | array\<object\> | 否 | — | — |
| `sessions[].id` | string | 否 | — | 会话 id |
| `sessions[].board` | string | 否 | — | 文档绝对路径（.hqpcb / .hqpcbx / .hqsch） |
| `sessions[].kind` | string enum:["pcb", "sch"] | 否 | — | 文档类型 |
| `sessions[].readonly` | boolean | 否 | — | — |
| `sessions[].createdAt` | string(date-time) | 否 | — | — |
| `sessions[].viewUrl` | string | 否 | — | 浏览器打开 URL（PCB→/pcbview，Sch→/schview） |
| `sessions[].mode` | string enum:["multi", "single"] | 否 | — | — |

---
#### `POST /api/session`

- **摘要**：申请会话（一会话 = 一文档 + 一 viewUrl）
- **详细说明**：PCB 样例 `samples/04_all_basics.hqpcbx`；原理图样例 `samples/music.HQSch`（version-4 sexpr）。single 模式下新建会替换旧会话。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`board`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `board` | string | **是** | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | 绝对路径 .hqpcb / .hqpcbx / .hqsch（亦接受 path） |
| `path` | string | 否 | — | — |
| `readonly` | boolean | 否 | 示例: `false` | — |
| `id` | string | 否 | — | 可选固定会话 id |
| `sessionId` | string | 否 | — | — |

**请求体示例：**
- *samples/04_all_basics.hqpcbx*
```json
{
  "board": "/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx",
  "readonly": false
}
```
- *samples/music.HQSch*
```json
{
  "board": "/private/abs/path/to/pcb-lite/samples/music.HQSch",
  "readonly": true
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` | 已创建 |
| `400` | `application/json` / text | 参数或板路径错误 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `session` | object | 否 | — | — |
| `session.id` | string | 否 | — | 会话 id |
| `session.board` | string | 否 | — | 文档绝对路径（.hqpcb / .hqpcbx / .hqsch） |
| `session.kind` | string enum:["pcb", "sch"] | 否 | — | 文档类型 |
| `session.readonly` | boolean | 否 | — | — |
| `session.createdAt` | string(date-time) | 否 | — | — |
| `session.viewUrl` | string | 否 | — | 浏览器打开 URL（PCB→/pcbview，Sch→/schview） |
| `session.mode` | string enum:["multi", "single"] | 否 | — | — |
| `history` | object | 否 | — | — |
| `history.canUndo` | boolean | 否 | — | — |
| `history.canRedo` | boolean | 否 | — | — |
| `history.undoDepth` | integer | 否 | — | — |
| `history.redoDepth` | integer | 否 | — | — |

---
#### `GET /api/session/{id}`

- **摘要**：查询会话

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | `path` | string | **是** | 示例: `"demo01"` | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/session/SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 会话详情 |
| `404` | `application/json` / text | 未知会话 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `session` | object | 否 | — | — |
| `session.id` | string | 否 | — | 会话 id |
| `session.board` | string | 否 | — | 文档绝对路径（.hqpcb / .hqpcbx / .hqsch） |
| `session.kind` | string enum:["pcb", "sch"] | 否 | — | 文档类型 |
| `session.readonly` | boolean | 否 | — | — |
| `session.createdAt` | string(date-time) | 否 | — | — |
| `session.viewUrl` | string | 否 | — | 浏览器打开 URL（PCB→/pcbview，Sch→/schview） |
| `session.mode` | string enum:["multi", "single"] | 否 | — | — |
| `history` | object | 否 | — | — |
| `history.canUndo` | boolean | 否 | — | — |
| `history.canRedo` | boolean | 否 | — | — |
| `history.undoDepth` | integer | 否 | — | — |
| `history.redoDepth` | integer | 否 | — | — |

---
#### `DELETE /api/session/{id}`

- **摘要**：关闭会话

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | `path` | string | **是** | — | — |

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已关闭 |
| `404` | `application/json` / text | 未知会话 |

---
#### `POST /api/session/{id}/discard`

- **摘要**：放弃同一工程全部未保存修改，所有共享会话恢复磁盘版本 ｜ **operationId**：`discard_board_edits`

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | `path` | string | **是** | — | — |

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已放弃 |
| `403` | `application/json` / text | 需可写的 .hqpcbx 会话 |
| `404` | `application/json` / text | 未知会话 |

---
#### `POST /api/session/{id}/undo`

- **摘要**：撤销同一工程最近一步未保存编辑并增量刷新视图 ｜ **operationId**：`undo_board_edit`

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | `path` | string | **是** | — | — |

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 已撤销 |
| `403` | `application/json` / text | 需可写的 .hqpcbx 会话 |
| `404` | `application/json` / text | 未知会话 |
| `409` | `application/json` / text | 无可撤销步骤 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `session` | string | 否 | — | — |
| `action` | string enum:["undo"] | 否 | — | — |
| `canUndo` | boolean | 否 | — | — |
| `canRedo` | boolean | 否 | — | — |
| `undoDepth` | integer | 否 | — | — |
| `redoDepth` | integer | 否 | — | — |
| `version` | integer | 否 | — | — |

---
#### `POST /api/session/{id}/redo`

- **摘要**：重做同一工程最近一次撤销的编辑并增量刷新视图 ｜ **operationId**：`redo_board_edit`

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | `path` | string | **是** | — | — |

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 已重做 |
| `403` | `application/json` / text | 需可写的 .hqpcbx 会话 |
| `404` | `application/json` / text | 未知会话 |
| `409` | `application/json` / text | 无可重做步骤 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `session` | string | 否 | — | — |
| `action` | string enum:["redo"] | 否 | — | — |
| `canUndo` | boolean | 否 | — | — |
| `canRedo` | boolean | 否 | — | — |
| `undoDepth` | integer | 否 | — | — |
| `redoDepth` | integer | 否 | — | — |
| `version` | integer | 否 | — | — |

---
#### `POST /api/session/{id}/export/html`

- **摘要**：导出单一自包含 HTML（PCB 或 Sch）
- **详细说明**：先 `POST /api/session` 打开板文件，再对本接口导出。PCB 嵌入 scene+viewer；Sch 嵌入 scene+schview（离线无 HQML dock）。有 `out` 时写盘返回 JSON；无 `out` 时直接下载 HTML。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | `path` | string | **是** | — | — |

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `out` | string | 否 | 示例: `"/tmp/music.sch.html"` | 绝对路径 .html |
| `theme` | string enum:["light", "dark"] | 否 | — | — |
| `lang` | string enum:["zh", "en"] | 否 | — | — |

**请求体示例：**
```json
{
  "out": "/tmp/music.sch.html",
  "theme": "light",
  "lang": "zh"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `text/html` | 有 out → JSON；无 out → HTML 附件 |
| `400` | `application/json` / text | 参数错误 |
| `404` | `application/json` / text | 未知会话 |
| `500` | `application/json` / text | 导出失败 |

---
### 3.3 PCB 工程、芯灵在线封装库、布线与导出（pcb）

> 本分组共 **31** 个 HTTP 操作。

#### `GET /api/pcb/library/categories`

- **摘要**：查询芯灵在线器件库分类树 ｜ **operationId**：`list_library_categories`
- **详细说明**：代理芯灵 Open API 获取器件类目树（cateId/cateName/cateDisplayName/parentId/level），可用于 /api/pcb/library/search 的 cateId 过滤。

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 分类树列表 |
| `405` | `application/json` / text | 仅 GET |
| `503` | `application/json` / text | 芯灵 Open API 不可用或请求超时 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | 否 | — | — |
| `count` | integer | 否 | — | — |
| `categories` | array\<object\> | 否 | — | — |
| `categories[].cateId` | integer | 否 | — | — |
| `categories[].cateName` | string | 否 | — | — |
| `categories[].cateDisplayName` | string | 否 | — | — |
| `categories[].parentId` | integer | 否 | — | — |
| `categories[].level` | integer | 否 | — | — |

---
#### `GET /api/pcb/library/detail`

- **摘要**：查询芯灵器件详情与 CAD/3D STEP 资产链接（GET） ｜ **operationId**：`get_library_part_detail`
- **详细说明**：支持三种查询方式（三选一）：① strHtml（推荐，由 search 返回）；② manufacturer_id（或 manufacturerId）+ mpn；③ mfgMpnCode。返回标准化的 part.cad（含 footprintUrl / symbolUrl / stepUrl）。
- **AI 三选一查询参数**：`strHtml`（推荐，由 `/api/pcb/library/search` 返回）、`manufacturer_id`（或 `manufacturerId`）+ `mpn`、`mfgMpnCode` 三组参数任选其一即可。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `strHtml` | `query` | string | 否 | 示例: `"810198295"` | 器件详情标识（推荐，三选一） |
| `manufacturer_id` | `query` | string | 否 | — | 制造商 ID（须与 mpn 配对） |
| `manufacturerId` | `query` | string | 否 | — | manufacturer_id 的驼峰别名 |
| `mpn` | `query` | string | 否 | — | 制造商料号（须与 manufacturer_id 配对） |
| `mfgMpnCode` | `query` | string | 否 | — | 厂商料号组合编码（三选一） |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/library/detail?strHtml=810198295"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 器件详情及标准化 CAD 资源链接 |
| `400` | `application/json` / text | 未提供 strHtml、mfgMpnCode 或 (manufacturer_id + mpn) |
| `404` | `application/json` / text | 未找到对应器件详情 |
| `405` | `application/json` / text | 仅 GET/POST |
| `503` | `application/json` / text | 芯灵 Open API 不可用或请求超时 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | 否 | — | — |
| `part` | object | 否 | — | — |
| `part.leaderPartId` | string | 否 | — | — |
| `part.mfgId` | string | 否 | — | — |
| `part.mfg` | string | 否 | — | — |
| `part.mpn` | string | 否 | — | — |
| `part.description` | string | 否 | — | — |
| `part.datasheet` | string | 否 | — | — |
| `part.image` | string | 否 | — | — |
| `part.lifecycle` | string | 否 | — | — |
| `part.strHtml` | string | 否 | — | — |
| `part.cad` | object | 否 | — | — |
| `part.cad.footprintUrl` | string | 否 | — | — |
| `part.cad.footprintName` | string | 否 | — | — |
| `part.cad.symbolUrl` | string | 否 | — | — |
| `part.cad.symbolName` | string | 否 | — | — |
| `part.cad.stepUrl` | string | 否 | — | — |
| `part.cad.stepName` | string | 否 | — | — |
| `part.cadUrlList` | array\<object\> | 否 | — | — |

---
#### `POST /api/pcb/library/detail`

- **摘要**：查询芯灵器件详情与 CAD/3D STEP 资产链接（POST） ｜ **operationId**：`get_library_part_detail_post`
- **详细说明**：同 GET /api/pcb/library/detail，使用 JSON 请求体提交查询参数。
- **AI 三选一查询参数**：`strHtml`（推荐，由 `/api/pcb/library/search` 返回）、`manufacturer_id`（或 `manufacturerId`）+ `mpn`、`mfgMpnCode` 三组参数任选其一即可。

**JSON 请求体字段** （请求体必填）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `strHtml` | string | 否 | — | 器件详情标识（推荐，三选一） |
| `manufacturer_id` | string | 否 | — | 制造商 ID（须与 mpn 配对） |
| `manufacturerId` | string | 否 | — | manufacturer_id 的驼峰别名 |
| `mpn` | string | 否 | — | 制造商料号（须与 manufacturer_id 配对） |
| `mfgMpnCode` | string | 否 | — | 厂商料号组合编码（三选一） |

**请求体示例：**
```json
{
  "strHtml": "810198295"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 器件详情及标准化 CAD 资源链接（part.cad） |
| `400` | `application/json` / text | 未提供 strHtml、mfgMpnCode 或 (manufacturer_id + mpn) |
| `404` | `application/json` / text | 未找到对应器件详情 |
| `405` | `application/json` / text | 仅 GET/POST |
| `503` | `application/json` / text | 芯灵 Open API 不可用或请求超时 |

---
#### `GET /api/pcb/library/search`

- **摘要**：分页检索芯灵在线器件与封装（GET） ｜ **operationId**：`search_library_parts`
- **详细说明**：按关键词（desc）与可选分类/分页参数检索芯灵在线元器件库。返回的 strHtml、mpn、manufacturerId 可继续传给 /api/pcb/library/detail 或 POST /api/pcb/components。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `desc` | `query` | string | **是** | 示例: `"STM32F103C8T6"` | 检索关键词/型号（必填） |
| `cateId` | `query` | integer | 否 | — | 分类 ID（来自 /api/pcb/library/categories） |
| `pageNum` | `query` | integer >=1 | 否 | 默认: `1` | 页码（>=1） |
| `pageSize` | `query` | integer >=1, <=50 | 否 | 默认: `10` | 每页条数（1–50，默认 10） |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/library/search?desc=STM32F103C8T6&pageNum=1&pageSize=10"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 分页器件检索结果 |
| `400` | `application/json` / text | 缺少必填 desc 参数 |
| `405` | `application/json` / text | 仅 GET/POST |
| `503` | `application/json` / text | 芯灵 Open API 不可用或请求超时 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | 否 | — | — |
| `total` | integer | 否 | — | — |
| `pages` | integer | 否 | — | — |
| `pageNum` | integer | 否 | — | — |
| `pageSize` | integer | 否 | — | — |
| `records` | array\<object\> | 否 | — | — |
| `records[].mpn` | string | 否 | — | — |
| `records[].value` | string | 否 | — | — |
| `records[].manufacturer` | string | 否 | — | — |
| `records[].manufacturerId` | string | 否 | — | — |
| `records[].category` | string | 否 | — | — |
| `records[].categoryId` | string | 否 | — | — |
| `records[].package` | string | 否 | — | — |
| `records[].description` | string | 否 | — | — |
| `records[].image` | string | 否 | — | — |
| `records[].sku` | string | 否 | — | — |
| `records[].datasheet` | string | 否 | — | — |
| `records[].footprintFileUrl` | string | 否 | — | — |
| `records[].footprintName` | string | 否 | — | — |
| `records[].strHtml` | string | 否 | — | — |
| `records[].attrs` | array\<object\> | 否 | — | — |

---
#### `POST /api/pcb/library/search`

- **摘要**：分页检索芯灵在线器件与封装（POST） ｜ **operationId**：`search_library_parts_post`
- **详细说明**：同 GET /api/pcb/library/search，支持额外传入品牌筛选数组 mfgList。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`desc`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `desc` | string | **是** | — | 检索关键词/型号（必填） |
| `cateId` | integer | 否 | — | 分类 ID |
| `pageNum` | integer >=1 | 否 | 默认: `1` | 页码（>=1） |
| `pageSize` | integer >=1, <=50 | 否 | 默认: `10` | 每页条数（1–50，默认 10） |
| `mfgList` | array\<string\> | 否 | — | 可选品牌/制造商名称过滤列表 |

**请求体示例：**
```json
{
  "desc": "STM32F103C8T6",
  "pageNum": 1,
  "pageSize": 10
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 分页器件检索结果（含 total/pages/pageNum/pageSize/records） |
| `400` | `application/json` / text | 缺少必填 desc 参数 |
| `405` | `application/json` / text | 仅 GET/POST |
| `503` | `application/json` / text | 芯灵 Open API 不可用或请求超时 |

---
#### `GET /api/pcb/components`

- **摘要**：查询器件实例 ｜ **operationId**：`list_components`

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `id` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `ref` | `query` | string | 否 | — | — |
| `limit` | `query` | integer >=1 | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/components?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Matching board components, decimal string IDs |
| `400` | `application/json` | Invalid query parameter or unsupported board path |
| `404` | `application/json` | Session or board file not found |
| `500` | `application/json` | Internal or I/O error |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | **是** | — | — |
| `total` | integer | **是** | — | — |
| `count` | integer | **是** | — | — |
| `components` | array\<object\> | **是** | — | — |
| `components[].id` | string | **是** | — | 十进制字符串 64 位对象 ID |
| `components[].refdes` | string | **是** | — | — |
| `components[].symbolDefId` | string | **是** | — | — |
| `components[].side` | string enum:["top", "bottom"] | **是** | — | — |
| `components[].package` | string | **是** | — | — |
| `components[].x` | number | **是** | — | — |
| `components[].y` | number | **是** | — | — |
| `components[].angle` | number | **是** | — | — |
| `components[].mirrored` | boolean | **是** | — | — |
| `components[].layer_id` | integer | **是** | — | — |
| `components[].placed` | boolean | **是** | — | — |
| `components[].com_def_id` | string | **是** | — | — |

---
#### `POST /api/pcb/components`

- **摘要**：放置、导入新封装、平移、旋转、翻面、取消放置或删除器件 ｜ **operationId**：`edit_component`
- **AI 封装源互斥约束**：当 `action="place"` 时，`xinling`、`kicadFootprint`、`footprintUrl`、`kicadMod`、`fpt`、`fptXml`、`symbolDefId` 严格 **七选一互斥**；非 `place` 操作（`move`/`unplace`/`delete`）禁止传任何封装源字段。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`action`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `action` | string enum:["place", "move", "unplace", "delete"] | **是** | — | — |
| `id` | string | 否 | — | — |
| `ref` | string | 否 | — | — |
| `x` | number | 否 | — | — |
| `y` | number | 否 | — | — |
| `dx` | number | 否 | — | — |
| `dy` | number | 否 | — | — |
| `angle` | number | 否 | — | — |
| `side` | string enum:["top", "bottom"] | 否 | — | — |
| `detachConnected` | boolean | 否 | — | — |
| `fpt` | string | 否 | — | — |
| `fptXml` | string | 否 | — | — |
| `kicadMod` | string | 否 | — | 单个 .kicad_mod 的完整文本。用于 place，与 fpt、fptXml、kicadFootprint、footprintUrl、xinling、symbolDefId 互斥 |
| `kicadFootprint` | string | 否 | — | 本地封装规格：绝对 .fpt/.kicad_mod 路径、KiCad Lib:Name（如 Package_SO:SOIC-8_3.9x4.9mm_P1.27mm）或裸封装名；用于 place，与其它封装源互斥 |
| `footprintDirs` | array\<string\> | 否 | — | 配合 kicadFootprint 使用的额外本地搜索目录列表（可含 .pretty 或 .fpt 目录） |
| `footprintUrl` | string | 否 | — | 远程 .kicad_mod 文件 URL（自动缓存到磁盘并宽松转换）；用于 place，与其它封装源互斥 |
| `xinling` | oneOf(string \\| object) | 否 | — | 通过芯灵 Open API 解析在线封装并可选烘焙 3D STEP；用于 place，与其它封装源互斥；可选形态: string(直接传 MPN 或关键词字符串) / 分支2: object |
| `xinling.strHtml` | string | 否 | — | — |
| `xinling.mpn` | string | 否 | — | — |
| `xinling.manufacturerId` | string | 否 | — | — |
| `xinling.manufacturer_id` | string | 否 | — | — |
| `xinling.mfgMpnCode` | string | 否 | — | — |
| `xinling.desc` | string | 否 | — | — |
| `xinling.package` | string | 否 | — | — |
| `xinling.includeStep` | boolean | 否 | 默认: `true` | 是否自动拉取并烘焙 3D STEP 模型（默认 true） |
| `symbolDefId` | string | 否 | — | — |
| `value` | string | 否 | — | 附加写入 custom_attr_raw 的器件值（如 10uF、STM32F103C8T6） |
| `mpn` | string | 否 | — | 附加写入 custom_attr_raw 的制造商料号（MPN） |

**请求体示例：**
- *方式 1：通过芯灵 Open API 放置器件并烘焙 3D STEP*
```json
{
  "session": "SID",
  "action": "place",
  "ref": "U10",
  "x": 25,
  "y": -20,
  "angle": 0,
  "side": "top",
  "xinling": {
    "strHtml": "810198295",
    "includeStep": true
  }
}
```
- *方式 2：通过本地 KiCad Lib:Name 放置器件并写入料号*
```json
{
  "session": "SID",
  "action": "place",
  "ref": "U11",
  "kicadFootprint": "TestLib:TestQFN",
  "footprintDirs": [
    "/abs/path/to/kicad-libs"
  ],
  "value": "QFN16",
  "mpn": "ACME-QFN16",
  "x": 40,
  "y": -20
}
```
- *方式 3：平移 / 旋转 / 翻面已有器件（禁止带封装源字段）*
```json
{
  "session": "SID",
  "action": "move",
  "ref": "U10",
  "dx": 2.5,
  "dy": 0,
  "angle": 90,
  "side": "bottom"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Saved to the session board |
| `400` | `application/json` | Invalid request payload, unsupported FPT content, or parameter conflict |
| `403` | `application/json` | Read-only session, DesignReadOnly board, or non-.hqpcbx file |
| `404` | `application/json` | Unknown session, board/FPT file, symbol_def, or component |
| `409` | `application/json` | State conflict (duplicate ref, unplaced move, ambiguous target, or locked owned graphic) |
| `500` | `application/json` | Internal or file I/O error |
| `503` | `application/json` | Xinling Open API or remote footprint asset unavailable |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | **是** | — | — |
| `session` | string | **是** | — | — |
| `component` | oneOf(object \\| object) | **是** | — | 可选形态: 分支1: object / 分支2: object |
| `component[分支1].id` | string | **是** | — | 十进制字符串 64 位对象 ID |
| `component[分支1].refdes` | string | **是** | — | — |
| `component[分支1].symbolDefId` | string | **是** | — | — |
| `component[分支1].side` | string enum:["top", "bottom"] | **是** | — | — |
| `component[分支1].package` | string | **是** | — | — |
| `component[分支1].x` | number | **是** | — | — |
| `component[分支1].y` | number | **是** | — | — |
| `component[分支1].angle` | number | **是** | — | — |
| `component[分支1].mirrored` | boolean | **是** | — | — |
| `component[分支1].layer_id` | integer | **是** | — | — |
| `component[分支1].placed` | boolean | **是** | — | — |
| `component[分支1].com_def_id` | string | **是** | — | — |
| `component[分支2].id` | string | **是** | — | — |
| `component[分支2].refdes` | string | **是** | — | — |
| `component[分支2].deleted` | boolean enum:[true] | **是** | — | — |
| `warnings` | array\<object\> | 否 | — | KiCad 转换或封装解析警告；line/column 在文本解析告警时返回 |
| `warnings[].message` | string | **是** | — | — |
| `warnings[].line` | integer | 否 | — | — |
| `warnings[].column` | integer | 否 | — | — |
| `libraryPart` | object | 否 | — | 通过 xinling 解析出的器件摘要与 CAD 资源 URL（mpn/value/manufacturer/package/datasheet/strHtml/footprintUrl/stepUrl） |
| `hasStep` | boolean | 否 | — | 使用 xinling 放置时是否已成功烘焙并绑定 3D STEP 模型 |

---
#### `GET /api/pcb/components/footprint`

- **摘要**：读取器件实例的引脚、焊盘栈和分层几何 ｜ **operationId**：`get_component_footprint`

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | **是** | — | — |
| `id` | `query` | string | **是** | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/components/footprint?session=SID&id=VALUE"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Target footprint with component-local pin coordinates (mm) and rotation (degrees) |
| `400` | `application/json` | Invalid request |
| `403` | `application/json` | Board or session is read-only |
| `404` | `application/json` | Unknown target or session |
| `409` | `application/json` | Stale revision, ambiguous pin or connectivity conflict |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | **是** | — | — |
| `component` | object | **是** | — | — |
| `component.id` | string | **是** | — | 十进制字符串 64 位对象 ID |
| `component.refdes` | string | **是** | — | — |
| `component.symbolDefId` | string | **是** | — | — |
| `component.side` | string enum:["top", "bottom"] | **是** | — | — |
| `component.package` | string | **是** | — | — |
| `component.x` | number | **是** | — | — |
| `component.y` | number | **是** | — | — |
| `component.angle` | number | **是** | — | — |
| `component.mirrored` | boolean | **是** | — | — |
| `component.layer_id` | integer | **是** | — | — |
| `component.placed` | boolean | **是** | — | — |
| `component.com_def_id` | string | **是** | — | — |
| `revision` | string | **是** | — | — |
| `padstacks` | array\<object\> | **是** | — | — |
| `padstacks[].id` | string | 否 | — | — |
| `padstacks[].name` | string | 否 | — | — |
| `padstacks[].drill` | object nullable | 否 | — | — |
| `padstacks[].drill.id` | string | 否 | — | — |
| `padstacks[].drill.diameterMm` | number | 否 | — | — |
| `padstacks[].drill.plated` | boolean | 否 | — | — |
| `padstacks[].geometries` | array\<object\> | 否 | — | — |
| `padstacks[].geometries[].id` | string | 否 | — | — |
| `padstacks[].geometries[].layerId` | string | 否 | — | — |
| `padstacks[].geometries[].use` | string | 否 | — | — |
| `padstacks[].geometries[].shape` | string | 否 | — | — |
| `padstacks[].geometries[].widthMm` | number | 否 | — | — |
| `padstacks[].geometries[].heightMm` | number | 否 | — | — |
| `padstacks[].geometries[].cornerRadiusMm` | number | 否 | — | — |
| `padstacks[].geometries[].outline` | array\<object\> (minItems:3, maxItems:1024) | 否 | — | — |
| `padstacks[].geometries[].outline[].x` | number | **是** | — | — |
| `padstacks[].geometries[].outline[].y` | number | **是** | — | — |
| `pins` | array\<object\> | **是** | — | — |
| `pins[].id` | string | **是** | — | — |
| `pins[].number` | string | **是** | — | — |
| `pins[].viaId` | string nullable | **是** | — | — |
| `pins[].padstackId` | string | **是** | — | — |
| `pins[].netId` | string | **是** | — | — |
| `pins[].x` | number | **是** | — | — |
| `pins[].y` | number | **是** | — | — |
| `pins[].rotation` | number | **是** | — | — |

---
#### `POST /api/pcb/components/footprint`

- **摘要**：按版本原子写回指定实例的封装引脚、焊盘尺寸和轮廓 ｜ **operationId**：`edit_component_footprint`
- **AI 执行前置依赖**：写回前必须先调用 `GET /api/pcb/components/footprint?session=...&id=...` 获取最新 `revision`；`changes` 与 `padstackChanges` 至少传其一（不可同时为空）。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`id`、`revision`
- **联合必填条件 (`anyOf`)**：至少满足 [`changes`] 或 [`padstackChanges`]

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | string | **是** | — | — |
| `revision` | string | **是** | — | — |
| `pinId` | string | 否 | — | 仅将 padstackChanges 应用到此引脚实例；省略时作用于本器件使用该焊盘栈的所有引脚 |
| `padstackChanges` | array\<object\> (minItems:1) | 否 | — | — |
| `padstackChanges[].padstackId` | string | **是** | — | — |
| `padstackChanges[].geometryId` | string | 否 | — | — |
| `padstackChanges[].widthMm` | number | 否 | — | — |
| `padstackChanges[].heightMm` | number | 否 | — | — |
| `padstackChanges[].cornerRadiusMm` | number | 否 | — | — |
| `padstackChanges[].outline` | array\<object\> (minItems:3, maxItems:1024) | 否 | — | — |
| `padstackChanges[].outline[].x` | number | **是** | — | — |
| `padstackChanges[].outline[].y` | number | **是** | — | — |
| `padstackChanges[].drillDiameterMm` | number | 否 | — | — |
| `padstackChanges[].plated` | boolean | 否 | — | — |
| `changes` | array\<object\> (minItems:1) | 否 | — | — |
| `changes[].id` | string | **是** | — | — |
| `changes[].x` | number | 否 | — | — |
| `changes[].y` | number | 否 | — | — |
| `changes[].rotation` | number | 否 | — | — |
| `changes[].number` | string | 否 | — | — |
| `changes[].remove` | boolean enum:[true] | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": "2001",
  "revision": "REV_FROM_GET",
  "pinId": "3001",
  "padstackChanges": [
    {
      "padstackId": "4001",
      "widthMm": 0.9,
      "heightMm": 0.45
    }
  ],
  "changes": [
    {
      "id": "3001",
      "x": -1.1,
      "y": 0
    }
  ]
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Target footprint with component-local pin coordinates (mm) and rotation (degrees) |
| `400` | `application/json` | Invalid request |
| `403` | `application/json` | Board or session is read-only |
| `404` | `application/json` | Unknown target or session |
| `409` | `application/json` | Stale revision, ambiguous pin or connectivity conflict |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | **是** | — | — |
| `component` | object | **是** | — | — |
| `component.id` | string | **是** | — | 十进制字符串 64 位对象 ID |
| `component.refdes` | string | **是** | — | — |
| `component.symbolDefId` | string | **是** | — | — |
| `component.side` | string enum:["top", "bottom"] | **是** | — | — |
| `component.package` | string | **是** | — | — |
| `component.x` | number | **是** | — | — |
| `component.y` | number | **是** | — | — |
| `component.angle` | number | **是** | — | — |
| `component.mirrored` | boolean | **是** | — | — |
| `component.layer_id` | integer | **是** | — | — |
| `component.placed` | boolean | **是** | — | — |
| `component.com_def_id` | string | **是** | — | — |
| `revision` | string | **是** | — | — |
| `padstacks` | array\<object\> | **是** | — | — |
| `padstacks[].id` | string | 否 | — | — |
| `padstacks[].name` | string | 否 | — | — |
| `padstacks[].drill` | object nullable | 否 | — | — |
| `padstacks[].drill.id` | string | 否 | — | — |
| `padstacks[].drill.diameterMm` | number | 否 | — | — |
| `padstacks[].drill.plated` | boolean | 否 | — | — |
| `padstacks[].geometries` | array\<object\> | 否 | — | — |
| `padstacks[].geometries[].id` | string | 否 | — | — |
| `padstacks[].geometries[].layerId` | string | 否 | — | — |
| `padstacks[].geometries[].use` | string | 否 | — | — |
| `padstacks[].geometries[].shape` | string | 否 | — | — |
| `padstacks[].geometries[].widthMm` | number | 否 | — | — |
| `padstacks[].geometries[].heightMm` | number | 否 | — | — |
| `padstacks[].geometries[].cornerRadiusMm` | number | 否 | — | — |
| `padstacks[].geometries[].outline` | array\<object\> (minItems:3, maxItems:1024) | 否 | — | — |
| `padstacks[].geometries[].outline[].x` | number | **是** | — | — |
| `padstacks[].geometries[].outline[].y` | number | **是** | — | — |
| `pins` | array\<object\> | **是** | — | — |
| `pins[].id` | string | **是** | — | — |
| `pins[].number` | string | **是** | — | — |
| `pins[].viaId` | string nullable | **是** | — | — |
| `pins[].padstackId` | string | **是** | — | — |
| `pins[].netId` | string | **是** | — | — |
| `pins[].x` | number | **是** | — | — |
| `pins[].y` | number | **是** | — | — |
| `pins[].rotation` | number | **是** | — | — |

---
#### `POST /api/pcb/create`

- **摘要**：新建 .hqpcbx 工程
- **详细说明**：写出工程文本并按 orm/generated/HQPCBLite_Table_Initialization.sql 建表、导入、建立 RTree。默认文件名 hqpcb_demo.hqpcbx，默认目录为用户目录下的 hqpcbprojects。会话指向该文件，之后 POST /api/pcb/save 写回同一文件。网表和封装路径可以暂不存在，文件在但还不是 .vnt 时也只记录路径。同名工程已存在且 overwrite 不为 true 时沿用该文件，并按本次路径加载。readonly 默认 false，响应和 session.readonly 都是 false，viewUrl 带 readonly=0。只有明确传 true 才只读。成功 message 为「新建工程文件成功」。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | string | 否 | 默认: `"hqpcb_demo.hqpcbx"` | 工程文件名，须以 .hqpcbx 结尾 |
| `directory` | string | 否 | — | 存储目录。默认 <用户目录>/hqpcbprojects。亦接受 dir |
| `path` | string | 否 | — | 完整 .hqpcbx 路径；若不是该后缀则当作存储目录 |
| `layerCount` | integer >=2, <=999 | 否 | 默认: `2` | 铜层数 |
| `unit` | string enum:["mm", "mil", "inch", "micron", "cm"] | 否 | 默认: `"mm"` | — |
| `netlist` | string | 否 | — | HQPCB .vnt 路径。文件不存在或还不是 .vnt 时只记录，已是 .vnt 时导入 |
| `stackComponents` | boolean | 否 | 默认: `true` | 导入后是否把器件堆在同一点 |
| `footprintLibraries` | array\<oneOf(string \\| object)\> | 否 | — | 封装库。字符串，或 { path, enable }。目录不存在时只记录 |
| `footprintLibraries[].path` | string | **是** | — | — |
| `footprintLibraries[].enable` | boolean | 否 | 默认: `true` | — |
| `overwrite` | boolean | 否 | 默认: `false` | 默认 false：同名工程已存在时沿用并加载本次路径。true 时整文件重写 |
| `readonly` | boolean | 否 | 默认: `false` | 会话是否只读。默认 false，可写 |

**请求体示例：**
```json
{
  "name": "hqpcb_demo.hqpcbx",
  "directory": "string",
  "path": "/abs/path/to/board.hqpcbx",
  "layerCount": 2,
  "unit": "mm",
  "netlist": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已创建或沿用已有工程。path 为工程文件，session.board 与 path 相同。readonly 默认 false。netlistLoaded 表示网表是否已导入 |
| `400` | `application/json` / text | 层数、单位或文件名不合法 |
| `405` | `application/json` / text | 仅 POST |

---
#### `POST /api/pcb/load`

- **摘要**：加载网表和封装
- **详细说明**：按工程中已记录的路径，或本次提交的 netlist / footprintLibraries，加载已经存在的网表和封装。路径还不存在，或文件还不是 .vnt 时，只更新记录，不清除已导入的数据。结果写回同一 .hqpcbx 并重建 RTree。加载到数据时 message 为「已加载工程数据」；路径仍不可用时为「路径尚未就绪，未加载网表或封装。」。

**JSON 请求体字段** （请求体必填）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | 新建或打开后的会话。与 path 二选一 |
| `path` | string | 否 | — | 工程 .hqpcbx 绝对路径（亦接受 board） |
| `netlist` | string | 否 | — | 新的 HQPCB .vnt 路径。省略则沿用工程里记录的路径。还不是 .vnt 时只记录 |
| `stackComponents` | boolean | 否 | — | 本次导入是否把器件堆在同一点 |
| `footprintLibraries` | array\<oneOf(string \\| object)\> | 否 | — | 新的封装库列表。省略则沿用工程里记录的库 |
| `footprintLibraries[].path` | string | **是** | — | — |
| `footprintLibraries[].enable` | boolean | 否 | 默认: `true` | — |

**请求体示例：**
```json
{
  "session": "SID",
  "path": "/abs/path/to/board.hqpcbx",
  "netlist": "string",
  "stackComponents": true,
  "footprintLibraries": [
    "string"
  ]
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已写回同一工程文件。libraries 标出每个库是否存在、是否已扫描 |
| `400` | `application/json` / text | 没有会话或路径，或工程文件打不开 |
| `405` | `application/json` / text | 仅 POST |

---
#### `POST /api/pcb/open`

- **摘要**：打开 .hqpcbx 工程文本
- **详细说明**：校验工程完整性。不完整时 message 为「工程数据损坏，不能打开。」。完整时按 project_meta.dict_version 执行 orm/generated/HQPCBLite_Table_Initialization.sql，导入工程表并建立 RTree。成功 message 为「打开工程文件成功」，否则「打开工程文件失败。」。readonly 默认 false，响应和 session.readonly 都是 false，viewUrl 带 readonly=0。只有明确传 true 才只读。

**JSON 请求体字段** （请求体必填）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `path` | string | 否 | — | 绝对路径 .hqpcbx（亦接受 board） |
| `board` | string | 否 | — | — |
| `name` | string | 否 | — | 上传文件名，与 text 一起使用 |
| `text` | string | 否 | — | .hqpcbx 全文 |
| `readonly` | boolean | 否 | 默认: `false` | 会话是否只读。默认 false，可写 |

**请求体示例：**
```json
{
  "path": "/abs/path/to/board.hqpcbx",
  "board": "/abs/path/to/board.hqpcbx",
  "name": "string",
  "text": "string",
  "readonly": false
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | message 为打开结果；成功时含 session.viewUrl，readonly 默认 false |
| `400` | `application/json` / text | 请求体不是 JSON |
| `405` | `application/json` / text | 仅 POST |

---
#### `POST /api/pcb/save`

- **摘要**：保存工程（.hqpcbx）
- **详细说明**：将当前工程写入 .hqpcbx。给出 directory 和 name 即可保存；目录不存在时会创建。name 可不带 .hqpcbx 后缀。session 省略或为试调用占位值 string 时使用当前工程。没有打开的工程时返回「没有打开的工程，不能保存。」。写回原文件时 message 为「已保存 文件名」，写到新文件时为「已另存为 文件名」。同一路径覆盖源文件；源文件只读时不覆盖，并提示可以另存为 *_另存.hqpcbx。exportOnly 只返回全文、不写盘。path 仍可传完整文件路径。returnText 为 true 时响应带全文。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | 要保存的工程。省略，或试调用占位值 string，都使用当前工程。没有打开的工程时失败 |
| `directory` | string | 否 | 示例: `"C:/Users/msi/hqpcbprojects"` | 保存目录。亦接受 dir。与 name 一起使用 |
| `name` | string | 否 | 示例: `"hqpcb_demo.hqpcbx"` | 工程文件名。不以 .hqpcbx 结尾时自动补上 |
| `path` | string | 否 | — | 完整 .hqpcbx 路径，或与 name 配合时的保存目录 |
| `returnText` | boolean | 否 | — | 为 true 时成功响应带 .hqpcbx 全文 |
| `exportOnly` | boolean | 否 | — | 为 true 时只返回全文，不写盘、不丢弃未保存编辑 |

**请求体示例：**
```json
{
  "directory": "C:/Users/msi/hqpcbprojects",
  "name": "hqpcb_demo.hqpcbx"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已保存。message 为「已保存 文件名」或「已另存为 文件名」。returnText 或 exportOnly 时含 text |
| `400` | `application/json` / text | 没有打开的工程，或文件名不合法 |
| `403` | `application/json` / text | 源文件只读。含 readonly、message、suggestedName、text，不覆盖源文件 |
| `409` | `application/json` / text | 磁盘原件已改动，或另存目标存在未保存编辑 |

---
#### `POST /api/pcb/shutdown`

- **摘要**：关闭 lite 进程

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 即将停止 |

---
#### `POST /api/pcb/import/allegro`

- **摘要**：导入 Allegro .brd → hqpcbx 并打开会话
- **详细说明**：独立解析 Allegro `.brd`（Native16：层、网络、焊盘含 FreePoly、走线含 ETCH LINE、过孔），写出 `.hqpcbx` 并创建会话。不调用 HQPCB_CLI。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`brd`、`hqpcbx`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `brd` | string | **是** | — | 绝对路径 .brd（亦接受 allegro / source / pcb） |
| `hqpcbx` | string | **是** | — | 输出绝对路径 .hqpcbx（亦接受 board / path / output） |
| `overwrite` | boolean | 否 | 默认: `true` | — |
| `readonly` | boolean | 否 | 默认: `false` | — |
| `id` | string | 否 | — | — |
| `sessionId` | string | 否 | — | — |

**请求体示例：**
```json
{
  "brd": "string",
  "hqpcbx": "string",
  "overwrite": true,
  "readonly": false,
  "id": "string",
  "sessionId": "SID"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已转换并创建会话 |
| `400` | `application/json` / text | 路径或解析失败 |
| `503` | `application/json` / text | sessions disabled |

---
#### `POST /api/pcb/import/altium`

- **摘要**：导入 Altium 二进制 PcbDoc → hqpcbx 并打开会话
- **详细说明**：独立解析 OLE/CFB `.PcbDoc`（对齐 V5 BuiltinAltiumImport 扫描写库语义），写出 `.hqpcbx`，创建会话并返回 session（含 viewUrl）。不调用 V5 CLI。ASCII PcbDoc 暂不支持。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`pcbdoc`、`hqpcbx`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `pcbdoc` | string | **是** | — | 绝对路径 .PcbDoc（亦接受 pcb / altium / source） |
| `hqpcbx` | string | **是** | — | 输出绝对路径 .hqpcbx（亦接受 board / path / output） |
| `overwrite` | boolean | 否 | 默认: `true` | — |
| `readonly` | boolean | 否 | 默认: `false` | — |
| `id` | string | 否 | — | 可选固定会话 id |
| `sessionId` | string | 否 | — | — |

**请求体示例：**
```json
{
  "pcbdoc": "/abs/temp-samples/Altium_400plus/AD001/Board.PcbDoc",
  "hqpcbx": "/abs/out/AD001.hqpcbx",
  "overwrite": true
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` | 已转换并创建会话 |
| `400` | `application/json` / text | 路径或解析失败 |
| `503` | `application/json` / text | sessions disabled |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `session` | object | 否 | — | — |
| `session.id` | string | 否 | — | 会话 id |
| `session.board` | string | 否 | — | 文档绝对路径（.hqpcb / .hqpcbx / .hqsch） |
| `session.kind` | string enum:["pcb", "sch"] | 否 | — | 文档类型 |
| `session.readonly` | boolean | 否 | — | — |
| `session.createdAt` | string(date-time) | 否 | — | — |
| `session.viewUrl` | string | 否 | — | 浏览器打开 URL（PCB→/pcbview，Sch→/schview） |
| `session.mode` | string enum:["multi", "single"] | 否 | — | — |
| `stats` | object | 否 | — | — |

---
#### `POST /api/pcb/import/kicad`

- **摘要**：导入 KiCad PCB → hqpcbx 并打开会话
- **详细说明**：独立解析 `.kicad_pcb`（同目录 `.kicad_pro` 自动合并），写出 `.hqpcbx`，创建会话并返回 session（含 viewUrl）。不调用 V5 CLI。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`kicad`、`hqpcbx`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `kicad` | string | **是** | — | 绝对路径 .kicad_pcb（亦接受 kicad_pcb / source） |
| `hqpcbx` | string | **是** | — | 输出绝对路径 .hqpcbx（亦接受 board / path / output） |
| `overwrite` | boolean | 否 | 默认: `true` | — |
| `readonly` | boolean | 否 | 默认: `false` | — |
| `id` | string | 否 | — | 可选固定会话 id |
| `sessionId` | string | 否 | — | — |

**请求体示例：**
```json
{
  "kicad": "/abs/Samples/Boards/src/01_tracks_vias.kicad_pcb",
  "hqpcbx": "/abs/out/01_tracks_vias.hqpcbx",
  "overwrite": true
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` | 已转换并创建会话 |
| `400` | `application/json` / text | 路径或解析失败 |
| `503` | `application/json` / text | sessions disabled |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `session` | object | 否 | — | — |
| `session.id` | string | 否 | — | 会话 id |
| `session.board` | string | 否 | — | 文档绝对路径（.hqpcb / .hqpcbx / .hqsch） |
| `session.kind` | string enum:["pcb", "sch"] | 否 | — | 文档类型 |
| `session.readonly` | boolean | 否 | — | — |
| `session.createdAt` | string(date-time) | 否 | — | — |
| `session.viewUrl` | string | 否 | — | 浏览器打开 URL（PCB→/pcbview，Sch→/schview） |
| `session.mode` | string enum:["multi", "single"] | 否 | — | — |
| `stats` | object | 否 | — | — |

---
#### `GET /api/pcb/metadata`

- **摘要**：查询板内网络、合格过孔焊盘栈及封装符号元数据 ｜ **operationId**：`get_board_metadata`

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/metadata?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Board nets, qualified via padstacks, and symbol definitions |
| `400` | `application/json` | Invalid query parameter or unsupported board path |
| `404` | `application/json` | Session or board file not found |
| `500` | `application/json` | Internal or I/O error |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | **是** | — | — |
| `nets` | array\<object\> | **是** | — | — |
| `nets[].id` | string | **是** | — | — |
| `nets[].name` | string | **是** | — | — |
| `viaPadstacks` | array\<object\> | **是** | — | — |
| `viaPadstacks[].id` | string | **是** | — | — |
| `viaPadstacks[].name` | string | **是** | — | — |
| `viaPadstacks[].fromLayer` | integer | **是** | — | — |
| `viaPadstacks[].toLayer` | integer | **是** | — | — |
| `viaPadstacks[].padDiameter` | number | **是** | — | — |
| `viaPadstacks[].drillDiameter` | number | **是** | — | — |
| `viaPadstacks[].blindBuried` | boolean | **是** | — | — |
| `symbols` | array\<object\> | **是** | — | — |
| `symbols[].id` | string | **是** | — | — |
| `symbols[].name` | string | **是** | — | — |
| `symbols[].packageName` | string | **是** | — | — |
| `symbols[].pinCount` | integer | **是** | — | — |

---
#### `POST /api/pcb/track`

- **摘要**：增加走线（.hqpcbx）
- **详细说明**：在会话板文件中追加一条 trace_path + 若干 trace_segment（45° 角锁）。多段折线传 `points:[[x,y],...]`（≥2 点）；单段仍可用 x1,y1,x2,y2。单位 mm。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `points` | array\<array\<number\> (minItems:2, maxItems:2)\> | 否 | — | 折线顶点 mm，长度≥2；优先于 x1..y2 |
| `x1` | number | 否 | — | — |
| `y1` | number | 否 | — | — |
| `x2` | number | 否 | — | — |
| `y2` | number | 否 | — | — |
| `width` | number | 否 | 示例: `0.25` | — |
| `layer` | integer | 否 | 示例: `0` | — |
| `net` | string | 否 | 示例: `"GND"` | — |
| `netId` | oneOf(string \\| integer) | 否 | 示例: `1` | 可选形态: 分支1: string / 分支2: integer |
| `vias` | array\<object\> | 否 | — | 随该走线同事务写入的同网络过孔列表；任一失败整笔回滚 |
| `vias[].x` | number | **是** | — | — |
| `vias[].y` | number | **是** | — | — |
| `vias[].padstackId` | string | 否 | — | — |
| `vias[].padstack` | string | 否 | — | — |
| `vias[].netId` | oneOf(string \\| integer) | 否 | — | 可选形态: 分支1: string / 分支2: integer |
| `vias[].net` | string | 否 | — | — |

**请求体示例：**
- *多段折线（H+45°+V）*
```json
{
  "session": "demo",
  "points": [
    [
      5,
      -5
    ],
    [
      20,
      -5
    ],
    [
      28,
      -13
    ],
    [
      28,
      -25
    ]
  ],
  "width": 0.25,
  "layer": 0,
  "net": "GND",
  "netId": 1
}
```
- *单段水平走线*
```json
{
  "session": "demo",
  "x1": 5,
  "y1": -5,
  "x2": 25,
  "y2": -5,
  "width": 0.25,
  "layer": 0,
  "net": "GND",
  "netId": 1
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已追加并写盘 |
| `400` | `application/json` / text | 参数、角度、网络或过孔参数无效 |
| `403` | `application/json` / text | 会话只读、DesignReadOnly 或非 .hqpcbx 文件 |
| `404` | `application/json` / text | 未知会话或板文件 |
| `409` | `application/json` / text | 板内状态冲突 |
| `500` | `application/json` / text | 内部或文件 I/O 错误 |

---
#### `POST /api/pcb/track/slide`

- **摘要**：平移直线段并按选项推挤过孔与修整相关走线（毫米） ｜ **operationId**：`slide_track`

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`pathId`、`segmentId`、`delta`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `pathId` | string | **是** | — | — |
| `segmentId` | string | **是** | — | — |
| `delta` | number | **是** | — | — |
| `clearance` | number | 否 | — | — |
| `shoveVias` | boolean | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "pathId": "string",
  "segmentId": "string",
  "delta": 10,
  "clearance": 10,
  "shoveVias": true
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Saved to the session board |
| `400` | `application/json` | Invalid slide parameters or distance exceeds segment length |
| `403` | `application/json` | Read-only session, DesignReadOnly board, or non-.hqpcbx file |
| `404` | `application/json` | Unknown session, board file, trace path, or segment |
| `409` | `application/json` | Locked path/via, non-straight segment, insufficient clearance, or obstruction |
| `500` | `application/json` | Internal or file I/O error |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | **是** | — | — |
| `session` | string | **是** | — | — |
| `track` | object | **是** | — | — |
| `track.pathId` | string | **是** | — | — |
| `track.segmentId` | string | **是** | — | — |
| `track.layer` | integer | **是** | — | — |
| `track.segmentIds` | array\<string\> | **是** | — | — |
| `track.points` | array\<array\<number\> (minItems:2, maxItems:2)\> | **是** | — | — |
| `track.pushedViaIds` | array\<string\> | **是** | — | — |
| `track.pushedVias` | array\<object\> | **是** | — | — |
| `track.pushedVias[].id` | string | **是** | — | — |
| `track.pushedVias[].from` | array\<number\> (minItems:2, maxItems:2) | **是** | — | — |
| `track.pushedVias[].to` | array\<number\> (minItems:2, maxItems:2) | **是** | — | — |
| `track.affectedTracks` | array\<object\> | **是** | — | — |
| `track.affectedTracks[].pathId` | string | **是** | — | — |
| `track.affectedTracks[].layer` | integer | **是** | — | — |
| `track.affectedTracks[].segmentIds` | array\<string\> | **是** | — | — |
| `track.affectedTracks[].addedSegmentIds` | array\<string\> | **是** | — | — |
| `track.affectedTracks[].start` | array\<number\> (minItems:2, maxItems:2) | **是** | — | — |
| `track.affectedTracks[].end` | array\<number\> (minItems:2, maxItems:2) | **是** | — | — |

---
#### `GET /api/pcb/vias`

- **摘要**：按对象 ID 或网络查询过孔 ｜ **operationId**：`list_vias`

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `id` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `netId` | `query` | string | 否 | — | — |
| `limit` | `query` | integer >=1 | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/vias?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Matching board vias, decimal string IDs |
| `400` | `application/json` | Invalid query parameter or unsupported board path |
| `404` | `application/json` | Session or board file not found |
| `500` | `application/json` | Internal or I/O error |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | **是** | — | — |
| `total` | integer | **是** | — | — |
| `count` | integer | **是** | — | — |
| `vias` | array\<object\> | **是** | — | — |
| `vias[].id` | string | **是** | — | 十进制字符串 64 位过孔 ID |
| `vias[].netId` | string | **是** | — | — |
| `vias[].padstackId` | string | **是** | — | — |
| `vias[].name` | string | **是** | — | — |
| `vias[].x` | number | **是** | — | — |
| `vias[].y` | number | **是** | — | — |
| `vias[].fromLayer` | integer | **是** | — | — |
| `vias[].toLayer` | integer | **是** | — | — |
| `vias[].blindBuried` | boolean | **是** | — | — |
| `vias[].padDiameter` | number | **是** | — | — |
| `vias[].drillDiameter` | number | **是** | — | — |
| `vias[].fixed` | boolean | **是** | — | — |
| `vias[].locked` | boolean | **是** | — | — |

---
#### `POST /api/pcb/vias`

- **摘要**：新增、移动或删除独立过孔 ｜ **operationId**：`edit_via`
- **AI 执行前置依赖**：`padstackId` / `padstack` 与 `netId` / `net` 请先通过 `GET /api/pcb/metadata` 查询获取，不要猜测字符串名称。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`action`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `action` | string enum:["add", "move", "delete"] | **是** | — | — |
| `id` | string | 否 | — | — |
| `x` | number | 否 | — | — |
| `y` | number | 否 | — | — |
| `dx` | number | 否 | — | — |
| `dy` | number | 否 | — | — |
| `netId` | string | 否 | — | — |
| `net` | string | 否 | — | — |
| `padstackId` | string | 否 | — | — |
| `padstack` | string | 否 | — | — |
| `rerouteConnected` | boolean | 否 | — | — |
| `detachConnected` | boolean | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "action": "add",
  "x": 15,
  "y": -10,
  "net": "GND"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | Saved to the session board |
| `400` | `application/json` | Invalid parameters, net, or padstack selection/ambiguity |
| `403` | `application/json` | Read-only session, DesignReadOnly board, or non-.hqpcbx file |
| `404` | `application/json` | Unknown session, board file, or via |
| `409` | `application/json` | Via is locked, fixed, connected to copper, or has dependent objects |
| `500` | `application/json` | Internal or file I/O error |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[true] | **是** | — | — |
| `session` | string | **是** | — | — |
| `via` | oneOf(object \\| object) | **是** | — | 可选形态: 分支1: object / 分支2: object |
| `via[分支1].id` | string | **是** | — | 十进制字符串 64 位过孔 ID |
| `via[分支1].netId` | string | **是** | — | — |
| `via[分支1].padstackId` | string | **是** | — | — |
| `via[分支1].name` | string | **是** | — | — |
| `via[分支1].x` | number | **是** | — | — |
| `via[分支1].y` | number | **是** | — | — |
| `via[分支1].fromLayer` | integer | **是** | — | — |
| `via[分支1].toLayer` | integer | **是** | — | — |
| `via[分支1].blindBuried` | boolean | **是** | — | — |
| `via[分支1].padDiameter` | number | **是** | — | — |
| `via[分支1].drillDiameter` | number | **是** | — | — |
| `via[分支1].fixed` | boolean | **是** | — | — |
| `via[分支1].locked` | boolean | **是** | — | — |
| `via[分支2].id` | string | **是** | — | — |
| `via[分支2].deleted` | boolean enum:[true] | **是** | — | — |
| `affectedTracks` | array\<object\> | 否 | — | — |
| `affectedTracks[].pathId` | string | **是** | — | — |
| `affectedTracks[].layer` | integer | **是** | — | — |
| `affectedTracks[].segmentIds` | array\<string\> | **是** | — | — |
| `affectedTracks[].addedSegmentIds` | array\<string\> | **是** | — | — |
| `affectedTracks[].start` | array\<number\> (minItems:2, maxItems:2) | **是** | — | — |
| `affectedTracks[].end` | array\<number\> (minItems:2, maxItems:2) | **是** | — | — |
| `detachedTracks` | array\<object\> | 否 | — | — |
| `detachedTracks[].pathId` | string | **是** | — | — |
| `detachedTracks[].layer` | integer | **是** | — | — |
| `detachedTracks[].segmentIds` | array\<string\> | **是** | — | — |
| `detachedTracks[].endpoint` | array\<number\> (minItems:2, maxItems:2) | **是** | — | — |

---
#### `GET /api/pcb/events`

- **摘要**：SSE 事件流

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | 绑定会话 SSE；缺省为全局 hub |
| `patch` | `query` | string enum:["1"] | 否 | — | 与 session 同用以接收带 base、revision 的增量场景。版本不连续时重新获取场景。 |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/events?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `text/event-stream` | text/event-stream |

---
#### `GET /api/pcb/gerber`

- **摘要**：导出 Gerber zip（GET）
- **详细说明**：工程表几何 → libgerbv → RS-274X/Drill zip。传绝对路径 `out` 时服务端直接写盘并返回 JSON；不传 `out` 则返回 application/zip 附件。可选 `vendor=kicad|altium|allegro|auto`（缺省 kicad；`auto` 按工程启发式选套）。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | — |
| `out` | `query` | string | 否 | 示例: `"/tmp/board.gerbers.zip"` | 落盘绝对路径（.zip）；有则写文件并返回 JSON |
| `vendor` | `query` | string enum:["kicad", "altium", "allegro", "auto"] | 否 | 示例: `"auto"` | Gerber 导出参数集；别名 exportVendor。缺省 kicad；auto 按 padstack/pour origin 推断。 |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/gerber?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2F04_all_basics.hqpcbx&out=%2Ftmp%2Fboard.gerbers.zip&vendor=auto"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `application/zip` | 有 out → JSON；无 out → zip 二进制 |
| `400` | `application/json` / text | 缺参数 / 无效路径 |
| `500` | `application/json` / text | 导出失败 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `path` | string | 否 | — | — |
| `bytes` | integer | 否 | — | — |
| `fileCount` | integer | 否 | — | — |
| `vendor` | string | 否 | — | — |

---
#### `POST /api/pcb/gerber`

##### PCB 下单工艺包

先用 `POST /api/session` 打开板文件，使用返回的 `session.id` 替换下面的 `SID`。在 Swagger 选择 `preview` 或 `open` 示例。只传当前板会话和 `orderPackage`，不要传 `out`。这两个请求均在本地执行。

| 请求体 | HTTP 200 返回 |
|---|---|
| `{"session":"SID","orderPackage":"preview"}` | 工艺、文件清单、摘要 |
| `{"session":"SID","orderPackage":"open"}` | 同样的结构，每个文件另含 Base64 编码的 `data` |

```bash
curl -sS http://127.0.0.1:18760/api/pcb/gerber \
  -H 'Content-Type: application/json' \
  -d '{"session":"SID","orderPackage":"preview"}'
```

成功时 `ok` 为 `true`。以下字段来自当前板会话。缺少可靠数据时会省略相应可选字段，请勿按零值处理。

| 返回字段 | 说明 |
|---|---|
| `facts.layers`、`facts.widthMm`、`facts.heightMm` | 铜层数和板框宽、长（mm） |
| `facts.thicknessMm` | 可选，物理叠层总厚度（mm），包含有效阻焊层 |
| `facts.minTrackMm`、`facts.minViaDrillMm` | 可选，最小走线宽度和过孔钻径（mm）。线宽不代表实测线距 |
| `facts.outerOz`、`facts.innerOz` | 可选，外层和内层铜重档位（oz） |
| `facts.materials`、`facts.warnings` | 介质材料名和待核对的工艺提示，均为字符串数组 |
| `files[]` | Gerber 和钻孔文件，`name` 是文件名，`bytes` 为原始字节数。仅 `open` 返回 `data` |
| `digest` | 工艺和生产文件的 SHA-256 摘要。预览和导出不一致时应重新确认 |

核心服务仅在本地生成工艺包。调用方负责确认参数及后续报价。

##### 普通 Gerber 导出

省略 `orderPackage`，通过 `session` 或 `path` 指定板文件。可选 `vendor` 为 `auto`、`kicad`、`altium`、`allegro`，也接受 `exportVendor` 或 `gerberVendor`。默认自动选择。

```json
{"session":"SID","vendor":"auto","out":"/tmp/board.gerbers.zip"}
```

指定 `out` 时写入服务端 ZIP 文件，返回 JSON 路径和文件统计。省略 `out` 直接返回 `application/zip`，响应头 `X-PCB-Gerber-Vendor` 标记套件。

##### 故障排查

错误响应为 `{"ok":false,"error":"原因"}`。HTTP 400 表示板会话、输入文件或输出路径解析失败。HTTP 500 可能是工艺包没有可用板会话、与有效的 ZIP 输出路径同时指定、板框不完整、叠层不匹配、盲埋孔或微孔不支持，或导出失败。检查 `error` 后修正输入。

---
#### `POST /api/pcb/html`

- **摘要**：导出 PCB 单一 HTML
- **详细说明**：优先 `session=`；也可用 `path=`。等价于会话 export/html（仅板文件）。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `path` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | — |
| `out` | string | 否 | 示例: `"/tmp/board.pcb.html"` | — |
| `theme` | string enum:["light", "dark"] | 否 | — | — |
| `lang` | string enum:["zh", "en"] | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "path": "/abs/path/to/board.hqpcbx",
  "out": "/tmp/board.pcb.html",
  "theme": "light",
  "lang": "zh"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `text/html` | 有 out → JSON；无 out → HTML |
| `400` | `application/json` / text | 缺参数 / 非板文件 |
| `500` | `application/json` / text | 导出失败 |

---
#### `POST /api/pcb/notify`

- **摘要**：推送 scene.reload / patch

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `reload` | string | 否 | 示例: `"manual"` | — |

**请求体示例：**
```json
{
  "reload": "manual"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已广播 |

---
#### `GET /api/pcb/png`

- **摘要**：导出 PNG（GET）
- **详细说明**：工程 → libgerbv → PNG。传绝对路径 `out` 时服务端写盘并返回 JSON；否则返回 image/png。选层用 **layer**（`layer_stack.layer_name`，否则 `logical_layer_name`），不用 layer_id。支持 scale（放大倍率，默认 10：相对 800px 画布放大 10 倍）、dpi、区域（mm）、layer / layers。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | — |
| `out` | `query` | string | 否 | 示例: `"/tmp/board.png"` | 落盘绝对路径（.png） |
| `scale` | `query` | number | 否 | 默认: `10`；示例: `10` | 放大倍率，默认 10（未设 dpi/width 时 width≈800×scale） |
| `dpi` | `query` | number | 否 | 示例: `1500` | 显式 DPI；若设置则覆盖 scale |
| `layer` | `query` | string | 否 | 示例: `"Conductor1"` | 单层名，如 Conductor1 / Top |
| `layers` | `query` | string | 否 | 示例: `"Conductor1,Silkscreen Top"` | 逗号分隔多层名 |
| `background` | `query` | string | 否 | 示例: `"#0b132b"` | — |
| `regionX` | `query` | number | 否 | — | 裁剪区左下 x（mm） |
| `regionY` | `query` | number | 否 | — | — |
| `regionWidth` | `query` | number | 否 | — | — |
| `regionHeight` | `query` | number | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/png?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2F04_all_basics.hqpcbx&out=%2Ftmp%2Fboard.png&scale=10&dpi=1500&layer=Conductor1&layers=Conductor1%2CSilkscreen%20Top&background=%230b132b"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `image/png` | 有 out → JSON；无 out → PNG 二进制 |
| `400` | `application/json` / text | 缺参数 / 无效路径 |
| `500` | `application/json` / text | 导出失败 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `path` | string | 否 | — | — |
| `bytes` | integer | 否 | — | — |
| `layers` | array\<string\> | 否 | — | — |

---
#### `POST /api/pcb/png`

- **摘要**：导出 PNG（POST）
- **详细说明**：同 GET；body 用 `layer` / `layers[].layer` 选层（非 layer_id）。有 `out` 时服务端写盘。区域为 mm。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `path` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | — |
| `out` | string | 否 | 示例: `"/tmp/multi.png"` | 落盘绝对路径（.png） |
| `scale` | number | 否 | 默认: `10`；示例: `10` | 放大倍率，默认 10；未设 dpi/width 时 width≈800×scale（约放大 10 倍） |
| `dpi` | number | 否 | 示例: `1500` | 显式 DPI（覆盖 scale） |
| `width` | integer | 否 | — | — |
| `height` | integer | 否 | — | — |
| `padding` | integer | 否 | 示例: `16` | — |
| `background` | string | 否 | 示例: `"#0b132b"` | — |
| `region` | object | 否 | — | mm；minX..maxY 或 x,y,width,height |
| `region.minX` | number | 否 | — | — |
| `region.minY` | number | 否 | — | — |
| `region.maxX` | number | 否 | — | — |
| `region.maxY` | number | 否 | — | — |
| `region.x` | number | 否 | — | — |
| `region.y` | number | 否 | — | — |
| `region.width` | number | 否 | — | — |
| `region.height` | number | 否 | — | — |
| `layer` | string | 否 | 示例: `"Conductor1"` | 单层名快捷字段 |
| `layers` | array\<oneOf(string \\| object)\> | 否 | — | 层列表：对象 `{layer,color,zIndex}` 或层名字符串 |
| `layers[].layer` | string | **是** | 示例: `"Conductor1"` | 层名（layer_stack.layer_name 或 logical_layer_name） |
| `layers[].kind` | string enum:["copper", "silk", "outline", "mask", "other"] | 否 | — | — |
| `layers[].color` | string | 否 | 示例: `"#d4b21a"` | — |
| `layers[].zIndex` | integer | 否 | 示例: `10` | — |

**请求体示例：**
```json
{
  "path": "/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx",
  "out": "/tmp/multi.png",
  "scale": 10,
  "background": "#0b132b",
  "region": {
    "x": 0,
    "y": -40,
    "width": 60,
    "height": 40
  },
  "layers": [
    {
      "layer": "Conductor1",
      "color": "#d4b21a",
      "zIndex": 5
    },
    {
      "layer": "Silkscreen Top",
      "color": "#f5f5f5",
      "zIndex": 20
    }
  ]
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `image/png` | 有 out → JSON；无 out → PNG |
| `400` | `application/json` / text | 缺参数 / 无效路径 |
| `500` | `application/json` / text | 导出失败 |

---
#### `GET /api/pcb/scene`

- **摘要**：Cloud Scene（gzip NDJSON）
- **详细说明**：优先 `session=`；也可用 `path=` 直接指向样例板（无需先建会话）。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | 会话 id（优先） |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | 板绝对路径（无会话时） |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/scene?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2F04_all_basics.hqpcbx"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/x-ndjson` | gzip NDJSON |
| `400` | `application/json` / text | 缺少 session/path |
| `404` | `application/json` / text | 板不存在 |

---
#### `GET /api/pcb/step`

- **摘要**：按 def 取 STEP 二进制
- **AI 执行前置依赖**：`def` 参数对应组件实例的 `com_def_id`（可从 `GET /api/pcb/components` 响应中读取）。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `def` | `query` | string | **是** | 示例: `"Footprint:R_0805"` | — |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"` | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/pcb/step?def=Footprint%3AR_0805&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2F04_all_basics.hqpcbx"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/octet-stream` | octet-stream |
| `404` | `application/json` / text | 未找到 |

---
### 3.4 原理图 .HQSch 与 .HQSchLib 全套接口（sch）

> 本分组共 **56** 个 HTTP 操作。

#### `POST /api/sch/html`

- **摘要**：导出 Sch 单一 HTML
- **详细说明**：优先 `session=`；也可用 `path=`。仅 `.HQSch`。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `path` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/music.HQSch"` | — |
| `out` | string | 否 | 示例: `"/tmp/music.sch.html"` | — |
| `theme` | string enum:["light", "dark"] | 否 | — | — |
| `lang` | string enum:["zh", "en"] | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "path": "/abs/path/to/board.hqpcbx",
  "out": "/tmp/music.sch.html",
  "theme": "light",
  "lang": "zh"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `text/html` | 有 out → JSON；无 out → HTML |
| `400` | `application/json` / text | 缺参数 / 非 .hqsch |
| `500` | `application/json` / text | 导出失败 |

---
#### `GET /api/sch/png`

- **摘要**：按页导出 Sch PNG（GET）
- **详细说明**：HQSch scene → 单页 PNG（对齐 schview 子集）。用 `page` / `pageIndex` / `pageName` 选页（缺省第 0 页）。传绝对路径 `out` 时服务端写盘并返回 JSON；否则返回 image/png。scale 默认 4（width≈800×scale）；坐标 mil、Y 向下。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/music.HQSch"` | — |
| `page` | `query` | oneOf(integer \\| string) | 否 | 示例: `"PAGE1"` | 页下标（0-based）或页名 / title |
| `pageIndex` | `query` | integer | 否 | 示例: `0` | — |
| `pageName` | `query` | string | 否 | 示例: `"PAGE1"` | — |
| `out` | `query` | string | 否 | 示例: `"/tmp/sch-page1.png"` | 落盘绝对路径（.png） |
| `scale` | `query` | number | 否 | 默认: `4`；示例: `4` | 放大倍率，默认 4（未设 width 时 width≈800×scale） |
| `width` | `query` | integer | 否 | — | 输出宽度 px（优先于 scale） |
| `height` | `query` | integer | 否 | — | — |
| `padding` | `query` | number | 否 | — | — |
| `theme` | `query` | string enum:["light", "dark"] | 否 | 示例: `"light"` | — |
| `background` | `query` | string | 否 | 示例: `"#fafbfc"` | — |
| `grid` | `query` | boolean | 否 | — | 是否画 100mil 网格；默认 false |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/png?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2Fmusic.HQSch&page=PAGE1&pageIndex=0&pageName=PAGE1&out=%2Ftmp%2Fsch-page1.png&scale=4&theme=light&background=%23fafbfc"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `image/png` | 有 out → JSON；无 out → PNG 二进制 |
| `400` | `application/json` / text | 缺参数 / 非 HQSch / 页不存在 |
| `500` | `application/json` / text | 导出失败 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `path` | string | 否 | — | — |
| `bytes` | integer | 否 | — | — |
| `pageIndex` | integer | 否 | — | — |
| `pageTitle` | string | 否 | — | — |
| `width` | integer | 否 | — | — |
| `height` | integer | 否 | — | — |

---
#### `POST /api/sch/png`

- **摘要**：按页导出 Sch PNG（POST）
- **详细说明**：同 GET；body 可用 `page`/`pageIndex`/`pageName`、`region`、`out`。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `path` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/music.HQSch"` | — |
| `page` | oneOf(integer \\| string) | 否 | 示例: `"PAGE1"` | 可选形态: 分支1: integer / 分支2: string |
| `pageIndex` | integer | 否 | 示例: `0` | — |
| `pageName` | string | 否 | 示例: `"PAGE1"` | — |
| `out` | string | 否 | 示例: `"/tmp/sch-page1.png"` | 落盘绝对路径（.png） |
| `scale` | number | 否 | 默认: `4` | 放大倍率，默认 4；未设 width 时 width≈800×scale |
| `width` | integer | 否 | — | — |
| `height` | integer | 否 | — | — |
| `padding` | integer | 否 | 示例: `24` | — |
| `theme` | string enum:["light", "dark"] | 否 | — | — |
| `background` | string | 否 | 示例: `"#fafbfc"` | — |
| `grid` | boolean | 否 | 默认: `false` | — |
| `region` | object | 否 | — | mil；minX..maxY 或 x,y,width,height（Y 向下） |
| `region.minX` | number | 否 | — | — |
| `region.minY` | number | 否 | — | — |
| `region.maxX` | number | 否 | — | — |
| `region.maxY` | number | 否 | — | — |
| `region.x` | number | 否 | — | — |
| `region.y` | number | 否 | — | — |
| `region.width` | number | 否 | — | — |
| `region.height` | number | 否 | — | — |

**请求体示例：**
```json
{
  "path": "/private/abs/path/to/pcb-lite/samples/music.HQSch",
  "page": "PAGE1",
  "out": "/tmp/sch-page1.png",
  "scale": 4,
  "theme": "light"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json`, `image/png` | 有 out → JSON；无 out → PNG |
| `400` | `application/json` / text | 缺参数 / 非 HQSch / 页不存在 |
| `500` | `application/json` / text | 导出失败 |

---
#### `GET /api/sch/netlist`

- **摘要**：导出 HQPCB 网表（.vnt）
- **详细说明**：从 `.HQSch` 生成华秋 HQPCB 网表（对齐 yuanlitu `VxNetlist::ExportMars` / 工具→生成网表→HQPCB）。默认返回 `.vnt` XML 附件；`format=json` 返回结构化对象；`out=` 落盘并返回元数据。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | 会话 id（优先） |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/music.HQSch"` | .HQSch 绝对路径 |
| `format` | `query` | string enum:["vnt", "json"] | 否 | — | vnt=XML 附件（默认）；json=结构化 |
| `out` | `query` | string | 否 | — | 可选落盘路径（.vnt/.xml） |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/netlist?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2Fmusic.HQSch"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/xml`, `application/json` | XML 附件，或 JSON（format=json / out=） |
| `400` | `application/json` / text | 缺少 session/path 或非 .HQSch |
| `404` | `application/json` / text | 文件不存在 |
| `500` | `application/json` / text | 解析/导出失败 |

---
#### `POST /api/sch/netlist`

- **摘要**：导出 HQPCB 网表（.vnt）
- **详细说明**：同 GET。body 可含 session/path/out/format。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `path` | string | 否 | — | — |
| `board` | string | 否 | — | — |
| `out` | string | 否 | — | 落盘 .vnt 路径 |
| `format` | string enum:["vnt", "json"] | 否 | — | 默认 vnt 附件；json 返回对象 |

**请求体示例：**
- *落盘 .vnt*
```json
{
  "session": "demo",
  "out": "/tmp/Sample.vnt"
}
```
- *结构化 JSON*
```json
{
  "session": "demo",
  "format": "json"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | XML 附件或 JSON 元数据/网表 |
| `400` | `application/json` / text | 参数无效 |
| `404` | `application/json` / text | 未知会话或文件 |
| `500` | `application/json` / text | 导出失败 |

---
#### `GET /api/sch/pages`

- **摘要**：列举原理图页面
- **详细说明**：返回 `{schematic,page}` 列表。亦支持 `/api/session/{id}/sch/pages`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/pages?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 页面列表 |
| `400` | `application/json` / text | 非 HQSch |
| `404` | `application/json` / text | 未知会话或文件 |

---
#### `POST /api/sch/pages`

- **摘要**：新建空白页面
- **详细说明**：在指定 schematic 下追加空白 page（对齐 yuanlitu onNewPage）。省略 `page`/`name` 时自动 PAGE2、PAGE3…。编辑后 SSE 广播 `scene.reload`（reason=`sch.page.add`）。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | 默认: `"SCHEMATIC1"` | — |
| `page` | string | 否 | — | 新页名（亦接受 name） |
| `name` | string | 否 | — | — |
| `paper` | string | 否 | 默认: `"B"` | A–E / A4–A0 |

**请求体示例：**
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "paper": "B"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已新建；含 page、pages |
| `400` | `application/json` / text | 参数无效 |
| `409` | `application/json` / text | 页名已存在 |

---
#### `DELETE /api/sch/pages`

- **摘要**：删除原理图页面
- **详细说明**：删除指定 schematic 下的 page（不允许删最后一页）。编辑后 SSE `scene.reload`（reason=`sch.page.delete`）。亦支持 `POST /api/sch/page/delete`、`/api/session/{id}/sch/pages/delete`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | 页名（亦接受 name） |
| `name` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "page": "DEMO_PAGE"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除；含 page、pages |
| `400` | `application/json` / text | 缺少页名 |
| `404` | `application/json` / text | 页不存在 |
| `409` | `application/json` / text | 不能删除最后一页 |

---
#### `POST /api/sch/page/delete`

- **摘要**：删除原理图页面（POST 别名）
- **详细说明**：同 `DELETE /api/sch/pages`：删除 page；SSE `scene.reload`（reason=`sch.page.delete`）。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`page`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | **是** | — | — |
| `name` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "schematic": "string",
  "page": "string",
  "name": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除 |
| `400` | `application/json` / text | 参数无效 |
| `404` | `application/json` / text | 页不存在 |
| `409` | `application/json` / text | 不能删除最后一页 |

---
#### `POST /api/sch/page/rename`

- **摘要**：重命名原理图页面
- **详细说明**：将 `page`/`from` 改为 `name`/`to`。编辑后 SSE 广播 `scene.reload`（reason=`sch.page.rename`）。亦支持 `/api/session/{id}/sch/pages/rename`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | 原名（亦接受 from/old） |
| `from` | string | 否 | — | — |
| `name` | string | 否 | — | 新名（亦接受 to/new） |
| `to` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "page": "PAGE2",
  "name": "DEMO_PAGE"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已改名；含 from、to、pages |
| `404` | `application/json` / text | 原页不存在 |
| `409` | `application/json` / text | 新名已存在 |

---
#### `GET /api/sch/graphic`

- **摘要**：列举纸面基础图元
- **详细说明**：返回线段、矩形、多段线、圆（ellipseinst）、圆弧、文字实例（mil，**Y 向下**）。可按 `page`/`schematic`/`kind`/`id` 过滤。亦支持 `/api/session/{id}/sch/graphics`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |
| `kind` | `query` | string enum:["line", "rect", "polyline", "circle", "arc", "text"] | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/graphic?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | graphics[] |
| `400` | `application/json` / text | 非 HQSch |
| `404` | `application/json` / text | 未知会话或文件 |

---
#### `POST /api/sch/graphic`

- **摘要**：放置纸面图元
- **详细说明**：支持 `kind`：line、rect、polyline、circle、arc、text。坐标 mil，**Y 向下**；落盘嵌套 `(line …)` 等。线：`x1,y1,x2,y2` 或 `start`/`end`；矩形/圆/弧：`min`/`max` 或 `x,y,w,h`；圆也可 `x,y,w` 作直径；多段线：`points`；文字：`text`/`s` 与 `x`,`y`。编辑后 SSE `sch.graphic.place`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`kind`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `kind` | string enum:["line", "rect", "polyline", "circle", "arc", "text"] | **是** | — | — |
| `x1` | number | 否 | — | — |
| `y1` | number | 否 | — | — |
| `x2` | number | 否 | — | — |
| `y2` | number | 否 | — | — |
| `start` | array\<number\> (minItems:2) | 否 | — | — |
| `end` | array\<number\> (minItems:2) | 否 | — | — |
| `min` | array\<number\> (minItems:2) | 否 | — | — |
| `max` | array\<number\> (minItems:2) | 否 | — | — |
| `x` | number | 否 | — | — |
| `y` | number | 否 | — | — |
| `w` | number | 否 | — | — |
| `h` | number | 否 | — | — |
| `points` | array\<array\<number\> (minItems:2)\> | 否 | — | — |
| `text` | string | 否 | — | — |
| `s` | string | 否 | — | — |
| `lw` | number | 否 | 默认: `2` | — |
| `color` | oneOf(string \\| array\<number\>) | 否 | — | 可选形态: 分支1: string / 分支2: array\<number\> |
| `filled` | boolean | 否 | — | — |
| `rot` | integer | 否 | 默认: `0` | — |
| `tj` | integer | 否 | — | 文字对齐 0–8 |
| `fontId` | integer | 否 | — | — |
| `snap_to_grid` | boolean | 否 | 默认: `true` | — |
| `grid` | number | 否 | 默认: `10` | — |

**请求体示例：**
- *线段*
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "page": "PAGE1",
  "kind": "line",
  "x1": 100,
  "y1": -200,
  "x2": 300,
  "y2": -200
}
```
- *文字*
```json
{
  "session": "SID",
  "kind": "text",
  "x": 150,
  "y": -180,
  "text": "NOTE"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已放置；返回 graphic{id,kind,…} |
| `400` | `application/json` / text | 参数无效 |
| `403` | `application/json` / text | 会话只读或非 .HQSch |

---
#### `DELETE /api/sch/graphic`

- **摘要**：删除纸面图元
- **详细说明**：按 `id` 或 body 内 `ids` 删除。SSE `sch.graphic.delete`。亦支持 `POST /api/sch/graphic/delete`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |
| `page` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `id` | integer | 否 | — | — |
| `ids` | array\<integer\> | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ids": [
    1
  ],
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除；返回 deleted[] |
| `404` | `application/json` / text | 图元不存在 |

---
#### `POST /api/sch/graphic/update`

- **摘要**：修改纸面图元
- **详细说明**：按放置返回的 `id` 局部更新几何或样式；未提供的字段保留原值。SSE `sch.graphic.update`。亦支持 `PATCH /api/sch/graphic` 或 `/api/session/{id}/sch/graphic/update`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`id`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `lw` | number | 否 | — | — |
| `color` | string | 否 | — | — |
| `filled` | boolean | 否 | — | — |
| `x1` | number | 否 | — | — |
| `y1` | number | 否 | — | — |
| `x2` | number | 否 | — | — |
| `y2` | number | 否 | — | — |
| `points` | array\<array\<number\>\> | 否 | — | — |
| `text` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "schematic": "string",
  "page": "string",
  "lw": 10,
  "color": "string",
  "filled": true,
  "x1": 10
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已更新；返回 graphic |
| `404` | `application/json` / text | 图元不存在 |

---
#### `POST /api/sch/graphic/delete`

- **摘要**：删除纸面图元（POST 别名）
- **详细说明**：同 `DELETE /api/sch/graphic`；SSE `sch.graphic.delete`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | 否 | — | — |
| `ids` | array\<integer\> | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ids": [
    1
  ],
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除 |
| `404` | `application/json` / text | 图元不存在 |

---
#### `GET /api/sch/pins`

- **摘要**：查询纸面管脚热点
- **详细说明**：返回器件管脚电气热点与朝向（mil，**Y 向下**，与 `/api/sch/scene` / `POST /api/sch/wire` 一致）。可按 `ref`（位号）、`number`/`pin`（脚号）、`name`、`page` 过滤。亦支持 `/api/session/{id}/sch/pins`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | 会话 id（与 path 二选一） |
| `path` | `query` | string | 否 | — | 绝对路径 .HQSch |
| `page` | `query` | string | 否 | 示例: `"PAGE1"` | — |
| `ref` | `query` | string | 否 | 示例: `"U2"` | — |
| `number` | `query` | string | 否 | 示例: `"5"` | 脚号（亦接受 pin=） |
| `name` | `query` | string | 否 | 示例: `"VOUT"` | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/pins?session=SID&page=PAGE1&ref=U2&number=5&name=VOUT"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 管脚列表 |
| `400` | `application/json` / text | 参数无效 |
| `404` | `application/json` / text | 未知会话或文件 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `count` | integer | 否 | — | — |
| `pins` | array\<object\> | 否 | — | — |
| `pins[].ref` | string | 否 | — | — |
| `pins[].number` | string | 否 | — | — |
| `pins[].name` | string | 否 | — | — |
| `pins[].x` | number | 否 | — | 热点 mil |
| `pins[].y` | number | 否 | — | — |
| `pins[].x0` | number | 否 | — | 靠本体端 |
| `pins[].y0` | number | 否 | — | — |
| `pins[].side` | string enum:["left", "right", "up", "down"] | 否 | — | — |
| `pins[].page` | string | 否 | — | — |

---
#### `GET /api/sch/wire`

- **摘要**：查询纸面导线段与端点
- **详细说明**：返回导线段起终点（mil，**Y 向下**）。`net=` 按网络名过滤；每段含 `ends`。亦支持 `/api/session/{id}/sch/wires`。放置导线仍用 POST。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | 示例: `"PAGE1"` | — |
| `net` | `query` | string | 否 | 示例: `"-VAA"` | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/wire?session=SID&page=PAGE1&net=-VAA"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 导线段列表 |
| `400` | `application/json` / text | 参数无效 |
| `404` | `application/json` / text | 未知会话或文件 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `count` | integer | 否 | — | — |
| `wires` | array\<object\> | 否 | — | — |
| `wires[].net` | string | 否 | — | — |
| `wires[].x1` | number | 否 | — | — |
| `wires[].y1` | number | 否 | — | — |
| `wires[].x2` | number | 否 | — | — |
| `wires[].y2` | number | 否 | — | — |
| `wires[].ends` | array\<object\> | 否 | — | — |
| `wires[].ends[].x` | number | 否 | — | — |
| `wires[].ends[].y` | number | 否 | — | — |
| `wires[].page` | string | 否 | — | — |

---
#### `POST /api/sch/wire`

- **摘要**：放置导线（.HQSch）
- **详细说明**：在可写会话的 `.HQSch` 中追加正交导线（对齐华秋 EDA「放置 → 导线」/ yuanlitu `PlaceWire`）。坐标单位 mil，**Y 向下**（与 `/api/sch/scene` 一致；落盘时翻转为文件 Y 向上）。单段用 `x1,y1,x2,y2`；多段折线用 `points:[[x,y],…]`（每段须水平或竖直）。`snap_to_grid` 默认 true，网格默认 10 mil。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | 示例: `"SCHEMATIC1"` | 原理图名（(schematic NAME)）；省略则用第一个匹配页 |
| `page` | string | 否 | 示例: `"PAGE1"` | 页名；省略则用该原理图第一页 |
| `points` | array\<array\<number\> (minItems:2, maxItems:2)\> | 否 | — | 折线顶点 mil（Y 向下），长度≥2；优先于 x1..y2 |
| `x1` | number | 否 | 示例: `100` | — |
| `y1` | number | 否 | 示例: `-200` | — |
| `x2` | number | 否 | 示例: `300` | — |
| `y2` | number | 否 | 示例: `-200` | — |
| `net` | string | 否 | 示例: `"NET_DEMO"` | 网络名；省略则自动生成 Nxxxxxxx |
| `snap_to_grid` | boolean | 否 | 默认: `true` | 是否吸附网格 |
| `grid` | number | 否 | 默认: `10` | 网格 mil |

**请求体示例：**
- *单段水平导线*
```json
{
  "session": "demo",
  "page": "PAGE1",
  "x1": 100,
  "y1": -200,
  "x2": 300,
  "y2": -200,
  "net": "NET_DEMO",
  "snap_to_grid": true
}
```
- *正交折线（H+V）*
```json
{
  "session": "demo",
  "points": [
    [
      100,
      -200
    ],
    [
      300,
      -200
    ],
    [
      300,
      -100
    ]
  ],
  "net": "NET_DEMO"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已追加到内存 |
| `400` | `application/json` / text | 参数无效、非正交或零长度 |
| `403` | `application/json` / text | 会话只读或非 .HQSch |
| `404` | `application/json` / text | 未知会话、页或文件 |
| `409` | `application/json` / text | 会话状态冲突 |
| `500` | `application/json` / text | 内部或文件 I/O 错误 |

---
#### `DELETE /api/sch/wire`

- **摘要**：删除导线（.HQSch）
- **详细说明**：按 `id`/`ids`（place 返回）或端点 `x1,y1,x2,y2`（mil，Y 向下）删除导线。父 net/bus 仅含该 wire 时整块移除。编辑后 SSE `scene.reload`（reason=`sch.wire.delete`）。亦支持 `POST /api/sch/wire/delete`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |
| `ids` | `query` | string | 否 | — | 逗号分隔 id |
| `page` | `query` | string | 否 | — | — |

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `id` | integer | 否 | 示例: `10000001` | — |
| `ids` | array\<integer\> | 否 | — | — |
| `x1` | number | 否 | — | — |
| `y1` | number | 否 | — | — |
| `x2` | number | 否 | — | — |
| `y2` | number | 否 | — | — |

**请求体示例：**
- *按 id 删除*
```json
{
  "session": "demo",
  "id": 10000001
}
```
- *按端点删除*
```json
{
  "session": "demo",
  "page": "PAGE1",
  "x1": 100,
  "y1": -200,
  "x2": 300,
  "y2": -200
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已从内存删除；返回 deleted[] |
| `400` | `application/json` / text | 缺少 id/端点 |
| `403` | `application/json` / text | 会话只读或非 .HQSch |
| `404` | `application/json` / text | 未知会话或导线 |
| `409` | `application/json` / text | 会话状态冲突 |

---
#### `POST /api/sch/wire/delete`

- **摘要**：删除导线（POST 别名）
- **详细说明**：同 `DELETE /api/sch/wire`：按 id/ids 或端点删除；SSE `scene.reload`（reason=`sch.wire.delete`）。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `id` | integer | 否 | — | — |
| `ids` | array\<integer\> | 否 | — | — |
| `x1` | number | 否 | — | — |
| `y1` | number | 否 | — | — |
| `x2` | number | 否 | — | — |
| `y2` | number | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "schematic": "string",
  "page": "string",
  "id": 1,
  "ids": [
    1
  ],
  "x1": 10,
  "y1": 10
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已从内存删除 |
| `400` | `application/json` / text | 参数无效 |
| `403` | `application/json` / text | 会话只读或非 .HQSch |
| `404` | `application/json` / text | 未知会话或导线 |

---
#### `GET /api/sch/part`

- **摘要**：列举纸面元件实例
- **详细说明**：返回 part 位号/封装/坐标（mil，**Y 向下**）。可按 `page`/`ref` 过滤。亦支持 `/api/session/{id}/sch/parts`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |
| `ref` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/part?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 元件列表 |
| `400` | `application/json` / text | 非 HQSch |
| `404` | `application/json` / text | 未知会话或文件 |

---
#### `POST /api/sch/part`

- **摘要**：放置元件（.HQSch）
- **详细说明**：对齐 yuanlitu `place_part`：从 `.HQSchLib` / `.kicad_sym` 或设计 cache 放置元件。坐标 mil，**Y 向下**。必要时写入 `(cache (package …))`。编辑后 SSE `scene.reload`（reason=`sch.part.place`）。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`x`、`y`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `x` | number | **是** | 示例: `200` | — |
| `y` | number | **是** | 示例: `-300` | — |
| `libPath` | string | 否 | 示例: `"samples/libs/RC0603FR-075K1L.HQSchLib"` | .HQSchLib 或 .kicad_sym 绝对/相对路径 |
| `lib` | string | 否 | — | 库路径或库名（亦接受 library） |
| `part` | string | 否 | 示例: `"RC0603FR-075K1L"` | 元件名（HQ package / KiCad symbol；亦接受 pkg/name） |
| `pkg` | string | 否 | — | 仅 design cache 时可用：已有 package 名 |
| `ref` | string | 否 | — | 位号；省略则自动编号 |
| `value` | string | 否 | — | — |
| `rot` | integer | 否 | 默认: `0` | — |
| `mirror` | integer | 否 | 默认: `0` | — |
| `section` | integer | 否 | 默认: `0` | — |
| `snap_to_grid` | boolean | 否 | 默认: `true` | — |
| `grid` | number | 否 | 默认: `10` | — |

**请求体示例：**
- *从 HQSchLib 放置*
```json
{
  "session": "SID",
  "libPath": "samples/libs/RC0603FR-075K1L.HQSchLib",
  "part": "RC0603FR-075K1L",
  "x": 200,
  "y": -300
}
```
- *从 kicad_sym 放置*
```json
{
  "session": "SID",
  "libPath": "samples/libs/Device_R.kicad_sym",
  "part": "R",
  "x": 400,
  "y": -300
}
```
- *从 design cache 放置*
```json
{
  "session": "SID",
  "pkg": "LM358N",
  "x": 600,
  "y": -400
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已放置；返回 part{id,ref,pkg,…} |
| `400` | `application/json` / text | 参数无效 |
| `403` | `application/json` / text | 会话只读或非 .HQSch |
| `404` | `application/json` / text | 库/元件不存在 |
| `409` | `application/json` / text | 位号冲突 |

---
#### `DELETE /api/sch/part`

- **摘要**：删除元件
- **详细说明**：按 `id` 或 `ref` 删除页面 part 实例（不删 cache）。SSE `sch.part.delete`。亦支持 `POST /api/sch/part/delete`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |
| `ref` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ref": "string",
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除；返回 deleted[] |
| `400` | `application/json` / text | 缺少 id/ref |
| `404` | `application/json` / text | 元件不存在 |

---
#### `POST /api/sch/part/delete`

- **摘要**：删除元件（POST 别名）
- **详细说明**：同 `DELETE /api/sch/part`；SSE `sch.part.delete`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ref": "string",
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除 |
| `400` | `application/json` / text | 参数无效 |
| `404` | `application/json` / text | 元件不存在 |

---
#### `POST /api/sch/part/rotate`

- **摘要**：旋转元件
- **详细说明**：`rot` 为绝对档位 0–3（0°/90°/180°/270°）。省略 `rot` 时按 `delta` 转动，默认 +1。用 `schematic`、`page` 和实例 `id` 定位（多张原理图同名页时必须带 `schematic`）。同步烘焙 `portinst` 的 hot/start。SSE `sch.part.rotate`。亦支持 `/api/session/{id}/sch/part/rotate`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`schematic`、`id`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | **是** | — | — |
| `page` | string | 否 | — | — |
| `id` | integer | **是** | — | 元件实例 id |
| `rot` | integer | 否 | — | 绝对档位 0–3 |
| `delta` | integer | 否 | 默认: `1` | 相对档位，默认 1 |

**请求体示例：**
- *按原理图和 id 转 90°*
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "page": "PAGE1",
  "id": 12
}
```
- *转到 180°*
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "page": "PAGE1",
  "id": 12,
  "rot": 2
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已旋转；返回 parts[] |
| `400` | `application/json` / text | 缺少 id |
| `404` | `application/json` / text | 元件不存在 |

---
#### `POST /api/sch/connectivity`

对同一 `.HQSch` 会话的编辑前后网表做比较。此接口不修改图纸。把下列 `SID` 和 `TOKEN` 换成实际值。

1. 编辑前发送 `{"session":"SID","action":"snapshot"}`，保存响应的 `token`。同一会话再次创建快照会替换旧快照。
2. 调用下方的保线移动接口，检查响应中的 `verification.ok`。
3. 发送 `{"session":"SID","action":"compare","token":"TOKEN"}`。顶层 `ok` 表示请求成功，`comparison.ok` 才表示连接一致。若为 `false`，检查 `comparison.counts` 和明细中的断开、短接及网络名变化。

令牌缺失、失效或不属于当前会话的基准时，比较请求返回 `409`。此时应恢复编辑前的基准再验证，不能用编辑后的快照代替。

---
#### `POST /api/sch/part/move`

- **摘要**：移动元件 ｜ **operationId**：`move_sch_part`
- **详细说明**：`x`/`y` 为绝对纸面坐标（mil，**Y 向下**）。省略时按 `dx`/`dy` 相对移动。用 `schematic`、`page` 和实例 `id` 或 `ref` 定位。默认只移动实例。需要同时调整引脚连线时，用可写的 `.HQSch` 会话，并设置 `preserveConnections` 为 `true`。SSE `sch.part.move`。亦支持 `/api/session/{id}/sch/part/move`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `id` | integer | 否 | — | 元件实例 id |
| `ref` | string | 否 | — | — |
| `x` | number | 否 | — | 绝对 x（mil） |
| `y` | number | 否 | — | 绝对 y（mil，Y 向下） |
| `dx` | number | 否 | — | 相对 x（mil） |
| `dy` | number | 否 | — | 相对 y（mil，Y 向下） |
| `preserveConnections` | boolean | 否 | `false` | 开启后校验移动前后的连接。如果无法保持连接，则拒绝写入。 |
| `snap_to_grid` | boolean | 否 | 默认: `false` | — |
| `grid` | number | 否 | 默认: `10` | — |

**请求体示例：**
- *移到绝对坐标*
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "page": "PAGE1",
  "id": 12,
  "x": 400,
  "y": -200
}
```
- *相对平移*
```json
{
  "session": "SID",
  "id": 12,
  "page": "PAGE1",
  "dx": 100,
  "dy": 0,
  "preserveConnections": true
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 返回 `parts[]`。保线移动还返回 `adjustedWires`、`insertedWires` 和 `verification` |
| `400` | `application/json` / text | 缺少坐标或 id/ref |
| `403` | `application/json` | 预览只读或会话文件不可编辑 |
| `409` | `application/json` | 会话或连接冲突，检查后再操作 |
| `404` | `application/json` / text | 元件不存在 |

---
#### `GET /api/sch/part/attrs`

- **摘要**：列举元件实例属性
- **详细说明**：返回 `(attrs (attr KEY VALUE …))`（坐标 **Y 向下**）。按 `schematic`/`page`/`id`/`ref` 过滤；`key` 只保留同名属性。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |
| `ref` | `query` | string | 否 | — | — |
| `key` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/part/attrs?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | parts[]{ attributes[] } |

---
#### `POST /api/sch/part/attr`

- **摘要**：添加元件属性
- **详细说明**：需 `session`、实例 `id` 或 `ref`、`key`、`value`。改 `Part Reference`/`Value` 会同步 `(ref)`/`(value)`。省略 `dt` 时默认为 **1**（纸面显示）。SSE `sch.part.attr.add`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`key`、`value`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `key` | string | **是** | 示例: `"Description"` | — |
| `value` | string | **是** | — | — |
| `x` | number | 否 | — | part 局部 x（mil）；y 为 -局部 y，与 GET attrs 中 Value y=-30 一致 |
| `y` | number | 否 | — | — |
| `dt` | integer | 否 | — | — |
| `tj` | integer | 否 | — | — |
| `fid` | integer | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "key": "Description",
  "value": "string",
  "schematic": "string",
  "page": "string",
  "id": 1,
  "ref": "string",
  "x": 10,
  "y": 10
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 返回 part{ attributes[] } |
| `409` | `application/json` / text | 属性已存在 |

---
#### `POST /api/sch/part/attr/update`

- **摘要**：修改元件属性
- **详细说明**：按 `key` 更新；未传字段保留原值。SSE `sch.part.attr.update`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`key`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `key` | string | **是** | — | — |
| `value` | string | 否 | — | — |
| `x` | number | 否 | — | — |
| `y` | number | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ref": "string",
  "key": "string",
  "value": "string",
  "x": 10,
  "y": 10
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已更新 |
| `404` | `application/json` / text | 属性不存在 |

---
#### `POST /api/sch/part/attr/delete`

- **摘要**：删除元件属性
- **详细说明**：按 `key` 或 `keys[]`。SSE `sch.part.attr.delete`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `key` | string | 否 | — | — |
| `keys` | array\<string\> | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ref": "string",
  "key": "string",
  "keys": [
    "string"
  ]
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | deleted[] + part |

---
#### `GET /api/sch/symbol/attrs`

- **摘要**：列举连接符号实例属性
- **详细说明**：电源/地等主要为 `Name`（网络名）。按 `id` 过滤实例。坐标 **Y 向下**。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |
| `kind` | `query` | string | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |
| `key` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/symbol/attrs?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | symbols[]{ attributes[] } |

---
#### `POST /api/sch/symbol/attr`

- **摘要**：添加连接符号属性

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`id`、`key`、`value`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | **是** | — | — |
| `key` | string | **是** | — | — |
| `value` | string | **是** | — | — |
| `x` | number | 否 | — | — |
| `y` | number | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "key": "string",
  "value": "string",
  "x": 10,
  "y": 10
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | symbol |

---
#### `POST /api/sch/symbol/attr/update`

- **摘要**：修改连接符号属性
- **详细说明**：改 `Name` 即改显示网络名。SSE `sch.symbol.attr.update`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`id`、`key`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | **是** | — | — |
| `key` | string | **是** | 示例: `"Name"` | — |
| `value` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "key": "Name",
  "value": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已更新 |

---
#### `POST /api/sch/symbol/attr/delete`

- **摘要**：删除连接符号属性
- **详细说明**：不能删光全部属性。SSE `sch.symbol.attr.delete`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`id`、`key`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | **是** | — | — |
| `key` | string | **是** | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "key": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | deleted + symbol |

---
#### `GET /api/sch/symbol`

- **摘要**：列举纸面连接符号
- **详细说明**：返回电源/地/离页符/端口实例（mil，**Y 向下**）。可按 `page`/`kind`/`symbol` 过滤。亦支持 `/api/session/{id}/sch/symbols`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |
| `kind` | `query` | string enum:["global", "power", "ground", "offpage", "port"] | 否 | — | — |
| `symbol` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/symbol?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | symbols[] |
| `400` | `application/json` / text | 非 HQSch |
| `404` | `application/json` / text | 未知会话或文件 |

---
#### `POST /api/sch/symbol`

- **摘要**：放置连接符号（.HQSch）
- **详细说明**：对齐 yuanlitu `place_symbol`：从 design cache 或 `.HQSchLib` 放置 global/offpage/port。`kind` 为 power/ground 时写成 global，网络名默认 VCC/GND。坐标 mil，**Y 向下**。编辑后 SSE `scene.reload`（reason=`sch.symbol.place`）。不删除库定义。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`symbol`、`x`、`y`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `symbol` | string | **是** | 示例: `"GND_FIELD_SIGNAL"` | 符号定义名；亦接受 sym/name |
| `kind` | string enum:["global", "power", "ground", "offpage", "port"] | 否 | 默认: `"global"` | — |
| `net` | string | 否 | — | 显示名/网络名；省略则按符号名推断 |
| `libPath` | string | 否 | — | .HQSchLib；cache 已有定义时可省略 |
| `x` | number | **是** | 示例: `200` | — |
| `y` | number | **是** | 示例: `-300` | — |
| `rot` | integer | 否 | 默认: `0` | — |
| `mirror` | integer | 否 | 默认: `0` | — |
| `snap_to_grid` | boolean | 否 | 默认: `true` | — |
| `grid` | number | 否 | 默认: `10` | — |

**请求体示例：**
```json
{
  "session": "SID",
  "symbol": "GND_FIELD_SIGNAL",
  "x": 200,
  "y": -300,
  "schematic": "string",
  "page": "string",
  "kind": "global",
  "net": "string",
  "libPath": "string",
  "rot": 0
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已放置；返回 symbol{id,kind,symbol,net,…} |
| `400` | `application/json` / text | 参数无效 |
| `403` | `application/json` / text | 会话只读或非 .HQSch |
| `404` | `application/json` / text | 符号不在 cache 且未给库路径 |

---
#### `DELETE /api/sch/symbol`

- **摘要**：删除连接符号
- **详细说明**：按 `id` 或 `symbol`（可加 `net`/`kind`）删除页面实例，不删 cache。SSE `sch.symbol.delete`。亦支持 `POST /api/sch/symbol/delete`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |
| `symbol` | `query` | string | 否 | — | — |
| `net` | `query` | string | 否 | — | — |
| `kind` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `id` | integer | 否 | — | — |
| `symbol` | string | 否 | — | — |
| `net` | string | 否 | — | — |
| `kind` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "symbol": "string",
  "net": "string",
  "kind": "string",
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除；返回 deleted[] |
| `400` | `application/json` / text | 缺少 id/symbol |
| `404` | `application/json` / text | 符号不存在 |

---
#### `POST /api/sch/symbol/delete`

- **摘要**：删除连接符号（POST 别名）
- **详细说明**：同 `DELETE /api/sch/symbol`；SSE `sch.symbol.delete`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | 否 | — | — |
| `symbol` | string | 否 | — | — |
| `net` | string | 否 | — | — |
| `kind` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "symbol": "string",
  "net": "string",
  "kind": "string",
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除 |
| `400` | `application/json` / text | 参数无效 |
| `404` | `application/json` / text | 符号不存在 |

---
#### `POST /api/sch/symbol/rotate`

- **摘要**：旋转连接符号
- **详细说明**：按放置返回的实例 `id` 旋转。同页可以有多个相同 `symbol`/`net`，不能靠这两者定位。`rot` 为绝对档位 0–3。省略 `rot` 时按 `delta` 转动，默认 +1。Name 属性的页坐标绕放置点转动。SSE `sch.symbol.rotate`。亦支持 `/api/session/{id}/sch/symbol/rotate`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`id`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | **是** | — | 放置返回的实例 id |
| `rot` | integer | 否 | — | 绝对档位 0–3 |
| `delta` | integer | 否 | 默认: `1` | 相对档位，默认 1 |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1776321754
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已旋转；返回 symbols[] |
| `400` | `application/json` / text | 缺少实例 id |
| `404` | `application/json` / text | 符号不存在 |

---
#### `POST /api/sch/symbol/move`

- **摘要**：移动连接符号 ｜ **operationId**：`move_sch_symbol`
- **详细说明**：按放置返回的实例 `id` 移动。同页可以有多个相同 `symbol`/`net`，不能靠这两者定位。`x`/`y` 为绝对纸面坐标（mil，**Y 向下**）。省略时按 `dx`/`dy`。Name 等页坐标一起平移。SSE `sch.symbol.move`。亦支持 `/api/session/{id}/sch/symbol/move`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`id`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | **是** | — | 放置返回的实例 id |
| `x` | number | 否 | — | — |
| `y` | number | 否 | — | — |
| `dx` | number | 否 | — | — |
| `dy` | number | 否 | — | — |
| `snap_to_grid` | boolean | 否 | 默认: `false` | — |
| `grid` | number | 否 | 默认: `10` | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1776321754,
  "dx": 100,
  "dy": 0
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已移动；返回 symbols[] |
| `400` | `application/json` / text | 缺少实例 id 或坐标 |
| `404` | `application/json` / text | 符号不存在 |

---
#### `GET /api/sch/block`

- **摘要**：列举纸面层次块
- **详细说明**：返回 drawn 层次块（mil，**Y 向下**，`x`/`y` 为方框左上角）。可按 `page`/`ref`/`cview` 过滤。亦支持 `/api/session/{id}/sch/blocks`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |
| `schematic` | `query` | string | 否 | — | — |
| `ref` | `query` | string | 否 | — | — |
| `cview` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/block?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | blocks[] |
| `400` | `application/json` / text | 非 HQSch |
| `404` | `application/json` / text | 未知会话或文件 |

---
#### `POST /api/sch/block`

- **摘要**：新建层次块（.HQSch）
- **详细说明**：在页面上写入 `(drawn …)`。`ref` 是块引用，`cview` 是它指向的原理图名称。`x`/`y` 为左上角，mil，**Y 向下**；省略 `w`/`h` 时为 200×200。`pins[].side` 为 left|right|top|bottom，或直接给 `x`/`y`。`cview` 还不是文件里的原理图时，会补一张空白 PAGE1；已有原理图则只多一条出现记录。编辑后 SSE `scene.reload`，schview 的项目树和页下拉跟着刷新。同页引用重复返回 409。编辑后 SSE `scene.reload`（reason=`sch.block.place`）。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`、`ref`、`cview`、`x`、`y`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | 所在原理图，默认第一张 |
| `page` | string | 否 | — | — |
| `ref` | string | **是** | 示例: `"BLK1"` | — |
| `cview` | string | **是** | 示例: `"CHILD"` | 原理图名称 |
| `value` | string | 否 | — | 省略时等于 cview |
| `x` | number | **是** | 示例: `200` | — |
| `y` | number | **是** | 示例: `-400` | — |
| `w` | number | 否 | 默认: `200` | — |
| `h` | number | 否 | 默认: `200` | — |
| `pins` | array\<object\> | 否 | — | — |
| `pins[].name` | string | **是** | — | — |
| `pins[].type` | integer | 否 | 默认: `1` | 0 输入 1 双向 2 输出 |
| `pins[].side` | string enum:["left", "right", "top", "bottom"] | 否 | — | — |
| `pins[].x` | number | 否 | — | — |
| `pins[].y` | number | 否 | — | — |
| `snap_to_grid` | boolean | 否 | 默认: `true` | — |
| `grid` | number | 否 | 默认: `10` | — |

**请求体示例：**
```json
{
  "session": "SID",
  "ref": "BLK1",
  "cview": "CHILD",
  "x": 200,
  "y": -400,
  "schematic": "string",
  "page": "string",
  "value": "string",
  "w": 200,
  "h": 200,
  "pins": [
    {
      "name": "string",
      "type": 1,
      "side": "left",
      "x": 10,
      "y": 10
    }
  ]
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已新建；返回 block{id,ref,cview,pins,…} |
| `400` | `application/json` / text | 参数无效，或 cview 与当前原理图同名 |
| `403` | `application/json` / text | 会话只读或非 .HQSch |
| `409` | `application/json` / text | 同页引用已存在 |

---
#### `DELETE /api/sch/block`

- **摘要**：删除层次块
- **详细说明**：按 `id` 或 `ref` 删除页面上的 drawn。只给 `id` 时在全部页面中查找。SSE `sch.block.delete`。亦支持 `POST /api/sch/block/delete`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `id` | `query` | integer | 否 | — | — |
| `ref` | `query` | string | 否 | — | — |
| `cview` | `query` | string | 否 | — | — |
| `page` | `query` | string | 否 | — | — |

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `cview` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ref": "string",
  "cview": "string",
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除；返回 deleted[] |
| `400` | `application/json` / text | 缺少 id/ref |
| `404` | `application/json` / text | 层次块不存在 |

---
#### `POST /api/sch/block/delete`

- **摘要**：删除层次块（POST 别名）
- **详细说明**：同 `DELETE /api/sch/block`；SSE `sch.block.delete`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `cview` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |

**请求体示例：**
```json
{
  "session": "SID",
  "id": 1,
  "ref": "string",
  "cview": "string",
  "page": "string",
  "schematic": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已删除 |
| `400` | `application/json` / text | 参数无效 |
| `404` | `application/json` / text | 层次块不存在 |

---
#### `POST /api/sch/block/move`

- **摘要**：移动层次块 ｜ **operationId**：`move_sch_block`
- **详细说明**：`x`/`y` 为方框左上角（mil，**Y 向下**）。省略时按 `dx`/`dy`。方框、属性锚点和管脚一起平移，宽高不变。按 `id` 或 `ref` 定位。SSE `sch.block.move`。亦支持 `/api/session/{id}/sch/block/move`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `id` | integer | 否 | — | — |
| `ref` | string | 否 | — | — |
| `cview` | string | 否 | — | — |
| `x` | number | 否 | — | 左上角 x（mil） |
| `y` | number | 否 | — | 左上角 y（mil，Y 向下） |
| `dx` | number | 否 | — | — |
| `dy` | number | 否 | — | — |
| `snap_to_grid` | boolean | 否 | 默认: `false` | — |
| `grid` | number | 否 | 默认: `10` | — |

**请求体示例：**
```json
{
  "session": "SID",
  "schematic": "SCHEMATIC1",
  "page": "PAGE1",
  "ref": "BLK1",
  "x": 300,
  "y": -400
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已移动；返回 blocks[] |
| `400` | `application/json` / text | 缺少坐标或 id/ref |
| `404` | `application/json` / text | 层次块不存在 |

---
#### `GET /api/sch/lib`

- **摘要**：列举库 / design cache 条目
- **详细说明**：`path=` 指向 `.HQSchLib` 或 `.HQSch`；亦可用 `session=` 读会话板卡 cache。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `path` | `query` | string | 否 | — | — |
| `session` | `query` | string | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/lib?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | entries[]：package / global / offpage / port / titleblock |
| `400` | `application/json` / text | 缺少 path/session |
| `404` | `application/json` / text | 文件不存在 |

---
#### `POST /api/sch/lib`

- **摘要**：新建空白 .HQSchLib
- **详细说明**：写出空库文件。已存在且未 `overwrite` 时返回现有路径。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`path`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `path` | string | **是** | 示例: `"samples/libs/Demo.HQSchLib"` | — |
| `libPath` | string | 否 | — | — |
| `overwrite` | boolean | 否 | 默认: `false` | — |

**请求体示例：**
```json
{
  "path": "/abs/path/to/board.hqpcbx",
  "libPath": "string",
  "overwrite": false
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已存在（未覆盖） |
| `201` | `application/json` / text | 已创建 |
| `400` | `application/json` / text | 路径无效 |

---
#### `POST /api/sch/lib/part`

- **摘要**：新建空白元件（package）
- **详细说明**：对齐 yuanlitu `onNewPart`：在 `.HQSchLib` 或会话 design cache 写入空白 package（bbox + 属性；可选 pins）。写 cache 时 SSE `sch.lib.part`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`name`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | 写入会话 HQSch cache |
| `libPath` | string | 否 | — | 写入 .HQSchLib |
| `name` | string | **是** | 示例: `"MyPart"` | — |
| `refdes` | string | 否 | 默认: `"U"` | — |
| `footprint` | string | 否 | — | — |
| `sections` | integer | 否 | 默认: `1` | — |
| `homogeneous` | boolean | 否 | 默认: `true` | — |
| `pinNumbersVisible` | boolean | 否 | 默认: `true` | — |
| `pins` | array\<object\> | 否 | — | 可选起始引脚；坐标 mil、Y 向下 |
| `pins[].number` | string | 否 | — | — |
| `pins[].name` | string | 否 | — | — |
| `pins[].x` | number | 否 | — | — |
| `pins[].y` | number | 否 | — | — |
| `pins[].side` | string enum:["left", "right", "up", "down"] | 否 | — | — |
| `pins[].length` | number | 否 | — | — |
| `pins[].type` | integer | 否 | — | — |

**请求体示例：**
- *写入 HQSchLib*
```json
{
  "libPath": "samples/libs/Demo.HQSchLib",
  "name": "DEMO_R",
  "refdes": "R",
  "pins": [
    {
      "number": "1",
      "name": "~",
      "x": -20,
      "y": 0,
      "side": "left"
    },
    {
      "number": "2",
      "name": "~",
      "x": 20,
      "y": 0,
      "side": "right"
    }
  ]
}
```
- *写入会话 cache*
```json
{
  "session": "SID",
  "name": "DEMO_U",
  "refdes": "U"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已创建 |
| `400` | `application/json` / text | 参数无效 |
| `409` | `application/json` / text | 同名已存在 |

---
#### `POST /api/sch/lib/symbol`

- **摘要**：新建连接符号
- **详细说明**：对齐 yuanlitu `onNewSymbol`：`kind`=global|power|ground|offpage|port|titleblock。写 cache 时 SSE `sch.lib.symbol`。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`name`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `libPath` | string | 否 | — | — |
| `name` | string | **是** | 示例: `"VCC_DEMO"` | — |
| `kind` | string enum:["global", "power", "ground", "offpage", "port", "titleblock"] | 否 | 默认: `"global"` | — |

**请求体示例：**
```json
{
  "session": "SID",
  "libPath": "string",
  "name": "VCC_DEMO",
  "kind": "global"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` / text | 已创建 |
| `400` | `application/json` / text | 参数无效 |
| `409` | `application/json` / text | 同名已存在 |

---
#### `GET /api/sch/scene`

- **摘要**：HQSch Scene（gzip JSON，fmt=sch-dto-1）
- **详细说明**：仅支持 version-4 明文 S-expression `.HQSch`。优先 `session=`；也可用 `path=`。返回 SchPageDto 风格多页文档（mil，Y 向下）。子集：导线/页标注/part+nview/global|port|offpage。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | 会话 id（优先） |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/music.HQSch"` | .HQSch 绝对路径 |
| `theme` | `query` | string enum:["light", "dark"] | 否 | 示例: `"light"` | 投影配色（对齐 SchDtoBuild dark） |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/scene?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2Fmusic.HQSch&theme=light"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | gzip application/json |
| `400` | `application/json` / text | 缺少 session/path 或非 .hqsch |
| `404` | `application/json` / text | 文件不存在 |
| `500` | `application/json` / text | 解析/投影失败 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `fmt` | string | 否 | 示例: `"sch-dto-1"` | — |
| `version` | number | 否 | — | — |
| `path` | string | 否 | — | — |
| `theme` | string enum:["light", "dark"] | 否 | — | — |
| `pageCount` | integer | 否 | — | — |
| `pages` | array\<object\> | 否 | — | — |

---
#### `GET /api/sch/events`

- **摘要**：SCH SSE 事件流
- **详细说明**：与 `/api/pcb/events` 同源（按 session 绑定 hub）。HQSch 编辑（如 `POST /api/sch/wire`）后广播 `scene.reload`；schview 监听并重新拉取 `/api/sch/scene`。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | 会话 id（schview 必填） |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/sch/events?session=SID"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `text/event-stream` | text/event-stream（hello / heartbeat / scene.reload / session.closed） |

---
#### `POST /api/sch/notify`

- **摘要**：推送 SCH scene.reload
- **详细说明**：手动通知浏览器刷新原理图预览（与 `/api/pcb/notify` 同源 hub）。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | 否 | — | — |
| `reload` | string | 否 | 示例: `"sch.external"` | reason，缺省走 render.patch |

**请求体示例：**
```json
{
  "session": "SID",
  "reload": "sch.external"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已广播 |

---
#### `POST /api/sch/save`

- **摘要**：保存 / 另存 HQSch
- **详细说明**：显式保存当前会话的 `.HQSch`。编辑只更新内存，关闭前按需保存；无 `path` 时保存到当前路径，有 `path` 时另存并切换会话板路径。亦支持 `/api/session/{id}/save`（kind=sch）。`exportOnly` 只返回全文；`returnText` 成功响应带全文。

**JSON 请求体字段** （请求体可选）：
- **必填顶级字段**：`session`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `session` | string | **是** | — | — |
| `path` | string | 否 | — | 另存绝对路径 .HQSch；省略则保存到会话当前路径 |
| `returnText` | boolean | 否 | — | 为 true 时成功响应带 .HQSch 全文 |
| `exportOnly` | boolean | 否 | — | 为 true 时只返回全文，不写盘 |

**请求体示例：**
- *保存到当前路径*
```json
{
  "session": "SID"
}
```
- *另存并切换会话*
```json
{
  "session": "SID",
  "path": "/abs/out/copy.HQSch"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 已保存。returnText 或 exportOnly 时含 text |
| `400` | `application/json` / text | 失败 |
| `403` | `application/json` / text | 源文件只读。含 readonly、message、suggestedName、text，不覆盖源文件 |
| `409` | `application/json` / text | 会话状态冲突 |

---
#### `POST /api/sch/new`

- **摘要**：新建空白 HQSch 并打开会话
- **详细说明**：写出 version-4 空白 `.HQSch`（默认 SCHEMATIC1 / PAGE1，纸张 B），创建会话并返回 `session`（含 viewUrl）。亦接受别名 `POST /api/sch/create`。对齐 yuanlitu「新建原理图 / NewDesign」。

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `path` | string | 否 | — | 输出绝对路径 .HQSch（亦接受 hqsch / board / output）；省略则写入临时目录 |
| `hqsch` | string | 否 | — | — |
| `board` | string | 否 | — | — |
| `output` | string | 否 | — | — |
| `name` | string | 否 | — | 未给 path 时的文件名，默认 untitled.HQSch |
| `overwrite` | boolean | 否 | 默认: `false` | 已存在时是否覆盖（默认 false） |
| `schematic` | string | 否 | 默认: `"SCHEMATIC1"` | 原理图名 |
| `page` | string | 否 | 默认: `"PAGE1"` | 页名 |
| `paper` | string | 否 | 默认: `"B"` | 页框：A–E（英制）或 A4–A0（公制） |
| `readonly` | boolean | 否 | 默认: `false` | — |
| `id` | string | 否 | — | 可选固定会话 id |
| `sessionId` | string | 否 | — | — |

**请求体示例：**
```json
{
  "path": "/abs/out/untitled.HQSch",
  "paper": "B",
  "overwrite": true
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` | 已写出 .HQSch 并打开会话 |
| `400` | `application/json` / text | 路径或参数失败 |
| `503` | `application/json` / text | sessions disabled |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `hqsch` | string | 否 | — | — |
| `schematic` | string | 否 | — | — |
| `page` | string | 否 | — | — |
| `paper` | string | 否 | — | — |
| `bytes` | integer | 否 | — | — |
| `session` | object | 否 | — | — |
| `session.id` | string | 否 | — | 会话 id |
| `session.board` | string | 否 | — | 文档绝对路径（.hqpcb / .hqpcbx / .hqsch） |
| `session.kind` | string enum:["pcb", "sch"] | 否 | — | 文档类型 |
| `session.readonly` | boolean | 否 | — | — |
| `session.createdAt` | string(date-time) | 否 | — | — |
| `session.viewUrl` | string | 否 | — | 浏览器打开 URL（PCB→/pcbview，Sch→/schview） |
| `session.mode` | string enum:["multi", "single"] | 否 | — | — |

---
#### `POST /api/sch/import/kicad`

- **摘要**：导入 KiCad 原理图 → hqsch
- **详细说明**：解析 `.kicad_sch` 及 Sheetfile 子页，写出 version-4 `.hqsch`。导线按端点合并后，用层次端口、离页、电源/全局标签、网络标签的优先级写回每段 wire 的 nm。不调用 V5 CLI。

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`kicad`、`hqsch`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `kicad` | string | **是** | — | 绝对路径 .kicad_sch（亦接受 kicad_sch / source） |
| `hqsch` | string | **是** | — | 输出绝对路径 .hqsch（亦接受 output / path） |
| `overwrite` | boolean | 否 | 默认: `true` | — |

**请求体示例：**
```json
{
  "kicad": "string",
  "hqsch": "string",
  "overwrite": true
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `201` | `application/json` | 已写出 .hqsch |
| `400` | `application/json` / text | 路径或解析失败 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `hqsch` | string | 否 | — | — |
| `stats` | object | 否 | — | — |

---
#### `GET /schview`

- **摘要**：lite HQSch 查看器
- **详细说明**：Canvas 预览 SchPageDto。可用 `path=` 直开 `samples/music.HQSch`，或先 POST /api/session。

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `session` | `query` | string | 否 | — | — |
| `path` | `query` | string | 否 | 示例: `"/private/abs/path/to/pcb-lite/samples/music.HQSch"` | — |
| `readonly` | `query` | string enum:["0", "1"] | 否 | 示例: `"1"` | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/schview?session=SID&path=%2Fprivate%2Ftmp%2Fpcb-lite-push-docs%2Fsamples%2Fmusic.HQSch&readonly=1"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | HTML |

---
### 3.5 插件清单与静态资源（plugins）

> 本分组共 **2** 个 HTTP 操作。

#### `GET /api/plugins`

- **摘要**：插件清单

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 插件列表 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `plugins` | array\<object\> | 否 | — | — |

---
#### `GET /api/plugins/{id}/{file}`

- **摘要**：插件静态文件

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `id` | `path` | string | **是** | — | — |
| `file` | `path` | string | **是** | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/plugins/SID/value"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 文件内容 |
| `404` | `application/json` / text | 不存在 |

---
### 3.6 浏览器 Guest Host 桥接（host）

> 本分组共 **3** 个 HTTP 操作。

#### `POST /api/plugin/host`

- **摘要**：兑现 Guest host op（本机独立）

**JSON 请求体字段** （请求体必填）：
- **必填顶级字段**：`op`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `op` | string | **是** | — | 如 project_path / execute_cmdlet |
| `args` | object | 否 | — | — |

**请求体示例：**
- *ping*
```json
{
  "op": "execute_cmdlet",
  "args": {
    "line": "ping"
  }
}
```
- *project_path → 04_all_basics*
```json
{
  "op": "project_path",
  "args": {
    "path": "/private/abs/path/to/pcb-lite/samples/04_all_basics.hqpcbx"
  }
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | 结果 |

**成功响应 JSON 字段结构：**

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | 否 | — | — |
| `result` | string | 否 | — | — |
| `error` | string | 否 | — | — |

---
#### `GET /api/plugin/host/pull`

- **摘要**：拉取挂起的 host 任务（可选桥）

**Query / Path 参数：**

| 参数名 | 位置 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `wait` | `query` | integer <=25000 | 否 | — | — |

**请求示例：**
```bash
curl -s "http://127.0.0.1:18760/api/plugin/host/pull"
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 任务或 empty |

---
#### `POST /api/plugin/host/reply`

- **摘要**：回复 host 任务

**JSON 请求体字段** （请求体可选）：

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | string | 否 | — | — |
| `ok` | boolean | 否 | — | — |
| `result` | string | 否 | — | — |
| `error` | string | 否 | — | — |

**请求体示例：**
```json
{
  "id": "string",
  "ok": true,
  "result": "string",
  "error": "string"
}
```

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` / text | 是否完成 |

---
### 3.7 OpenAPI 与 Swagger 页面（docs）

> 本分组共 **2** 个 HTTP 操作。

#### `GET /openapi.json`

- **摘要**：本 OpenAPI 文档

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `application/json` | OpenAPI 3 JSON |

---
#### `GET /swagger`

- **摘要**：Swagger UI 页面

**响应说明：**

| HTTP 状态码 | Content-Type | 说明 |
| --- | --- | --- |
| `200` | `text/html` | HTML |

---
## 4. 核心数据模型（Schemas）完整字段字典

以下列出高频复用的结构化模型，供 AI Agent 解析响应或构造复杂嵌套请求时核对类型。

### `ComponentFootprint（封装快照 GET/POST 响应）`

- **必填字段**：`ok`、`component`、`revision`、`pins`、`padstacks`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean | **是** | — | — |
| `component` | object | **是** | — | — |
| `component.id` | string | **是** | — | 十进制字符串 64 位对象 ID |
| `component.refdes` | string | **是** | — | — |
| `component.symbolDefId` | string | **是** | — | — |
| `component.side` | string enum:["top", "bottom"] | **是** | — | — |
| `component.package` | string | **是** | — | — |
| `component.x` | number | **是** | — | — |
| `component.y` | number | **是** | — | — |
| `component.angle` | number | **是** | — | — |
| `component.mirrored` | boolean | **是** | — | — |
| `component.layer_id` | integer | **是** | — | — |
| `component.placed` | boolean | **是** | — | — |
| `component.com_def_id` | string | **是** | — | — |
| `revision` | string | **是** | — | — |
| `padstacks` | array\<object\> | **是** | — | — |
| `padstacks[].id` | string | 否 | — | — |
| `padstacks[].name` | string | 否 | — | — |
| `padstacks[].drill` | object nullable | 否 | — | — |
| `padstacks[].drill.id` | string | 否 | — | — |
| `padstacks[].drill.diameterMm` | number | 否 | — | — |
| `padstacks[].drill.plated` | boolean | 否 | — | — |
| `padstacks[].geometries` | array\<object\> | 否 | — | — |
| `padstacks[].geometries[].id` | string | 否 | — | — |
| `padstacks[].geometries[].layerId` | string | 否 | — | — |
| `padstacks[].geometries[].use` | string | 否 | — | — |
| `padstacks[].geometries[].shape` | string | 否 | — | — |
| `padstacks[].geometries[].widthMm` | number | 否 | — | — |
| `padstacks[].geometries[].heightMm` | number | 否 | — | — |
| `padstacks[].geometries[].cornerRadiusMm` | number | 否 | — | — |
| `padstacks[].geometries[].outline` | array\<object\> (minItems:3, maxItems:1024) | 否 | — | — |
| `padstacks[].geometries[].outline[].x` | number | **是** | — | — |
| `padstacks[].geometries[].outline[].y` | number | **是** | — | — |
| `pins` | array\<object\> | **是** | — | — |
| `pins[].id` | string | **是** | — | — |
| `pins[].number` | string | **是** | — | — |
| `pins[].viaId` | string nullable | **是** | — | — |
| `pins[].padstackId` | string | **是** | — | — |
| `pins[].netId` | string | **是** | — | — |
| `pins[].x` | number | **是** | — | — |
| `pins[].y` | number | **是** | — | — |
| `pins[].rotation` | number | **是** | — | — |

### `FootprintError（标准错误响应）`

- **必填字段**：`ok`、`error`

| 字段路径 | 类型 / 约束 | 必填 | 默认 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `ok` | boolean enum:[false] | **是** | — | — |
| `error` | string | **是** | — | — |


### `Session`（会话对象，由 `/api/session`、`/api/pcb/open`、`/api/sch/new` 等返回）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | **是** | 会话唯一 ID，绝大多数写/读接口通过 `session` 传入 |
| `board` | `string` | **是** | 绑定工程文档的本机绝对路径（`.hqpcb` / `.hqpcbx` / `.hqsch`） |
| `kind` | `string` | **是** | 文档类型：`"pcb"` 或 `"sch"` |
| `readonly` | `boolean` | **是** | 是否只读会话；`true` 时拒绝所有写请求（返回 `403`） |
| `createdAt` | `string(date-time)` | **是** | ISO-8601 会话创建时间 |
| `viewUrl` | `string` | **是** | 对应浏览器预览链接（`/pcbview?...` 或 `/schview?...`） |
| `mode` | `string` | 否 | 服务当前会话模式（`"multi"` 或 `"single"`） |

### `ComponentView`（PCB 器件视图对象）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | **是** | 十进制 64 位 `component_instance.id` 字符串 |
| `refdes` | `string` | **是** | 位号（如 `"U1"`、`"R10"`） |
| `symbolDefId` | `string` | **是** | 关联的 `symbol_def` ID |
| `side` | `string` | **是** | 所在面：`"top"` 或 `"bottom"` |
| `package` | `string` | **是** | 封装名称 |
| `x` | `number` | **是** | X 坐标（mm） |
| `y` | `number` | **是** | Y 坐标（mm） |
| `angle` | `number` | **是** | 旋转角度（度） |
| `mirrored` | `boolean` | **是** | 是否镜像 |
| `layer_id` | `integer` | **是** | 所在图层数字 ID（通常顶层为 `0`） |
| `placed` | `boolean` | **是** | 是否已放置在板面上 |
| `com_def_id` | `string` | **是** | 关联的 3D `component_def` ID（传给 `GET /api/pcb/step?def=...`） |

### `ComponentDeleteResult`（删除器件返回）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | **是** | 已删除器件实例 ID |
| `refdes` | `string` | **是** | 已删除位号 |
| `deleted` | `boolean` | **是** | 固定为 `true` |

### `ViaView` & `ViaDeleteResult`（过孔对象 / 删除返回）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | **是** | 十进制 64 位 `via.id` 字符串 |
| `netId` | `string` | **是** | 所属网络 ID |
| `padstackId` | `string` | **是** | 使用的过孔焊盘栈 ID |
| `name` | `string` | **是** | 焊盘栈名称 |
| `x` / `y` | `number` | **是** | 过孔圆心坐标（mm） |
| `fromLayer` / `toLayer` | `integer` | **是** | 起止导电层号（贯穿过孔跨首尾导电层） |
| `blindBuried` | `boolean` | **是** | 是否盲/埋孔 |
| `padDiameter` / `drillDiameter` | `number` | **是** | 焊盘直径与钻孔直径（mm） |
| `fixed` / `locked` | `boolean` | **是** | 是否固定 / 锁定（锁定或连接铜皮的过孔删除/修改可能返回 `409`） |
| `deleted` | `boolean` | 条件 | 仅 `ViaDeleteResult` 返回，固定为 `true` |

### `SlideTrackResult`（`POST /api/pcb/track/slide` 响应 `track` 对象）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `pathId` / `segmentId` | `string` | **是** | 走线路径 ID 与被滑动线段 ID |
| `layer` | `integer` | **是** | 所在导电层号 |
| `segmentIds` | `array<string>` | **是** | 相关联线段 ID 列表 |
| `points` | `array<[number, number]>` | **是** | 更新后的折线顶点坐标序列（mm） |
| `pushedViaIds` | `array<string>` | **是** | 被推挤移位的过孔 ID 列表 |
| `pushedVias` | `array<{ id, from, to }>` | **是** | 每个被推挤过孔的原/新坐标 |
| `affectedTracks` | `array<{ pathId, layer, segmentIds, addedSegmentIds, start, end }>` | **是** | 联动修整的相关走线清单 |

### `BoardMetadata`（`GET /api/pcb/metadata` 响应）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `nets[]` | `array<{ id, name }>` | **是** | 板内全部网络清单 |
| `viaPadstacks[]` | `array<{ id, name, fromLayer, toLayer, padDiameter, drillDiameter, blindBuried }>` | **是** | 合格的过孔焊盘栈选项 |
| `symbols[]` | `array<{ id, name, packageName, pinCount }>` | **是** | 板内已有封装符号定义（可用于 `symbolDefId` 放件） |

### `XinlingCategory` & `XinlingPartSummary`（`/api/pcb/library/categories` & `/search`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `cateId` / `cateName` / `cateDisplayName` / `parentId` / `level` | `integer / string` | 分类节点 ID、原始名、展示名、父节点 ID 与层级（`categories[]`） |
| `mpn` / `value` / `manufacturer` / `manufacturerId` | `string` | 搜索结果条目的料号、器件值、制造商名与制造商 ID（`records[]`） |
| `category` / `categoryId` / `package` / `description` | `string` | 类目、封装与器件描述 |
| `footprintFileUrl` / `footprintName` / `strHtml` / `datasheet` / `image` / `sku` | `string` | 封装文件直链、封装名、详情 `strHtml`、手册与图片 URL |

### `XinlingPartDetail` & `XinlingCadAssets`（`/api/pcb/library/detail` 返回结构）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `part.strHtml` | `string` | 芯灵器件详情页/主键 ID，推荐直接复用给后续检索或放件 |
| `part.mpn` / `part.mfg` / `part.mfgId` | `string` | 制造商料号、厂家名称与厂家 ID |
| `part.description` / `part.lifecycle` | `string` | 器件规格描述与生命周期状态 |
| `part.datasheet` / `part.image` | `string` | 已规范化的 `https://` 规格书 PDF 与器件缩略图 URL |
| `part.cad.footprintUrl` / `part.cad.footprintName` | `string` | KiCad `.kicad_mod` 封装下载链接与封装名称（放件核心资产） |
| `part.cad.symbolUrl` / `part.cad.symbolName` | `string` | KiCad `.kicad_sym` 符号下载链接与名称 |
| `part.cad.stepUrl` / `part.cad.stepName` | `string` | 3D STEP 模型下载链接与模型文件名 |
| `part.cadUrlList` | `array` | 原始未筛选 CAD 资源列表 |
