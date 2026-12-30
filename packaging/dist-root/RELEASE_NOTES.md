# Release Notes — 0.1.1.20261214

运行环境和启动步骤见 [README](./README.md)。

## SPECCTRA 与会话编辑

- DSN 导出可使用 CLI 的 `export-dsn`，或通过 GET、POST 访问 `/api/pcb/dsn` 和等效的 `/api/pcb/export/dsn`。传入 session 时读取草稿，传入 path 时读取磁盘文件。
- SES 导入可使用 CLI 的 `import-ses`，或向 `POST /api/pcb/import/ses` 提交可编辑会话及 SES 文件路径或文本。更改可撤销和重做，保存后才写回工程。
- 降低了含大字体 BLOB 工程在会话编辑期间的内存开销。上述接口的 OpenAPI 定义包含服务器内部错误的 500 响应。

## 设计规则检查

- 统一接口支持 33 项规则、会话开关及按需高亮。检查未执行、结果不完整和明细截断会分别提示。
- 当前无法解码的铺铜精度数据会使相关规则返回不完整状态。请查看提示中的铜区及规则，并在具备解码能力后重新检查。

### 如何调用 DRC

打开 .hqpcbx 工程会话后，向 `POST /api/pcb/drc/run?session=<会话ID>` 提交 JSON。建议 AI 先查目录，再按用户要求选择检查范围。

| 用途 | 请求体 |
|---|---|
| 查看 33 条规则及当前会话开关 | `{"action":"catalog"}` |
| 仅执行已启用项 | `{"rules":"settings"}` |
| 临时指定异网间距 0.2 mm | `{"rules":["differentNet"],"params":{"differentNet":{"minMm":0.2}}}` |
| 强制全量检查 | `{"rules":"all","limit":20000}` |

会话初始只启用 differentNet。通过 `GET /api/pcb/drc/settings?session=<会话ID>` 读取配置，修改后向同一地址 POST 提交 `{"settings":修改后的完整配置}`。指定规则或全量执行不会写回会话。全部关闭时按设置调用会返回未执行，不能判为通过。

### DRC 使用边界

- Lite 开关独立于 AD 原始规则状态。导入时没有保留的规则、对象来源或间距条件无法自动还原。复杂 AD 双端条件需要核对转换数据，关键参数可在请求中明确指定。
- 未提供工艺间距时，丝印等胶片检查的 contactOnly 仅检查接触。判定间距合规之前请明确 minMm。
- 检查结果请看 summary.complete、summary.passed 和 warnings。ok 表示请求处理成功。默认最多返回 1000 条明细，limit 上限 20000，truncated 表示明细截断，partial 表示检查不完整。
- 此版本未替换工程转换器或铺铜引擎。涉及微弧重铺的结果需复核输入几何。

---

# Release Notes — 0.1.0.20261209

**首版**（2026-12-09）

本文档位于**本发布包根目录**（与 `package.json`、`bin/` 同级）。使用方法见 [README.md](./README.md)。

## 本包是什么

本机独立的 PCB / 原理图运行时：

- HTTP + REST 会话与内置 pcbview / schview
- 离线 CLI（Altium / KiCad / hqpcbx 转换与导出），**不启、不依赖** HTTP 服务
- Python REST 客户端（`client/`）
- Agent skills（`skills/`）

不依赖 `PCB_V5_Service` / Arrow / RPC。运行环境：Node.js ≥ 22.13（23.x ≥ 23.4）。

## 首版能力

### HTTP 服务

- 打开 `.hqpcbx` / `.hqpcb` / `.HQSch`
- Swagger：`/swagger`（契约见 `openapi.json`）
- 默认监听 `127.0.0.1:18760`
- 启动器：`./hqpcb-lite` / `hqpcb-lite.cmd` / `npm start`

### 离线 CLI（`hqpcb-lite-cli`）

| 命令 | 说明 |
|------|------|
| `altium-hqpcbx` / `altium-html` | 二进制 `.PcbDoc` → hqpcbx / 自包含 HTML |
| `kicad-hqpcbx` / `kicad-html` / `kicad-png` / `kicad-gerber` | `.kicad_pcb` → 对应产物 |
| `hqpcbx-html` / `hqpcbx-png` / `hqpcbx-gerber` | 已有 `.hqpcbx` 直接导出 |

- CAD 输入：自动生成中间 hqpcbx 再导出；已有 hqpcbx 则默认跳过生成
- 支持 `--in/--out` 与位置参数 `<in> <out>`（兼容 npm 吞掉 `--*`）
- 启动器：`./hqpcb-lite-cli` / `hqpcb-lite-cli.cmd` / `npm run cli`

### 查看器

- 单一自包含 HTML 可本地打开
- 浏览器窗口缩放时自动 Fit（pcbview / schview）

## 已知限制

- Altium **ASCII** `.PcbDoc` 不支持（需 OLE/CFB 二进制）
- 本 zip **不含** `node_modules`，解压后须在本目录执行 `npm install --omit=dev`
- 本包不含样例板文件
- Gerber / PNG 依赖 `@huaqiu/js-gerbv`（由 `npm install` 安装）

## 版本

`package.json` → `version`: **0.1.0.20261209**
