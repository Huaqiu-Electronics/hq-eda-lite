# hqpcb-lite

本目录即 **运行根**（发布 zip 解压后的目录）。下文所有命令均在此目录执行。

独立本机 PCB / 原理图网关：**HTTP + REST 会话**、内置 pcbview / schview，以及**不启服务**的离线 CLI。不依赖 `PCB_V5_Service` / Arrow / RPC / 外部华秋主服务。

| 文档 | 说明 |
|------|------|
| [RELEASE_NOTES.md](./RELEASE_NOTES.md) | 本版变更与已知限制 |
| [package.json](./package.json) | `version`、依赖、`npm start` / `npm run cli` |
| [openapi.json](./openapi.json) | REST 契约；运行后打开 `/swagger` |
| [`skills/`](./skills/) | 分场景操作手册（给人或 Agent） |

**运行环境**：Node.js `^22.13.0` 或 `>=23.4.0`（查 `package.json` → `engines`）。

---

## 快速开始

```bash
# 1) 解压后进入本目录，安装生产依赖（zip 不含 node_modules）
npm install --omit=dev

# 2a) 启动 HTTP 服务（默认 http://127.0.0.1:18760）
./hqpcb-lite --session-mode multi --open-browser
# Windows: hqpcb-lite.cmd --session-mode multi --open-browser

# 2b) 或不启服务，离线转 HTML
./hqpcb-lite-cli altium-html --in /abs/Board.PcbDoc --out Board.html --overwrite
# Windows: hqpcb-lite-cli.cmd altium-html --in ... --out ... --overwrite
```

浏览器打开 `http://127.0.0.1:18760/swagger` 可浏览全部 API。

---

## 1. 安装依赖

发布 zip **故意不含** `node_modules`，体积更小。解压后必须执行：

```bash
npm install --omit=dev
```

成功后本目录会出现 `node_modules/`（含 `@huaqiu/js-gerbv` 等）。Gerber / PNG 导出依赖该安装步骤。

---

## 2. 目录结构

```text
.                          ← 运行根（本 README 所在目录）
├── hqpcb-lite             # Unix：HTTP 服务启动器
├── hqpcb-lite.cmd         # Windows：HTTP 服务
├── hqpcb-lite.js          # node 直调服务
├── hqpcb-lite-cli         # Unix：离线 CLI
├── hqpcb-lite-cli.cmd
├── hqpcb-lite-cli.js
├── bin/
│   ├── hqpcb-lite.js      # 服务入口
│   └── hqpcb-lite-cli.js  # CLI 入口
├── package.json
├── openapi.json
├── RUNTIME_ASSETS.json    # 构建元数据
├── RELEASE_NOTES.md
├── README.md              # 本文件
├── pcbview/               # PCB 2D/3D 查看器
├── schview/               # 原理图查看器
├── web/                   # 精简 Canvas 回退资源
├── plugins/               # 层/属性/对象浏览器等插件
├── client/                # Python REST 客户端 + requirements.txt
├── skills/                # 分册手册
├── assets/ · fonts/       # 字体等
├── orm/                   # 字典脚本等
└── src/                   # 已编译的 JS 运行时
```

**注意**：

- 板文件、输出路径请尽量用**绝对路径**。
- 本包**不含**样例工程；请自备 `.hqpcbx` / `.PcbDoc` / `.kicad_pcb` / `.HQSch`。
- 勿写成 `node bin`（会把 `bin` 当成模块名）；正确：`node bin/hqpcb-lite.js`。

---

## 3. HTTP 服务（在线预览 + REST）

### 3.1 启动

```bash
./hqpcb-lite --session-mode multi
hqpcb-lite.cmd --session-mode multi          # Windows

npm start -- --session-mode multi
node bin/hqpcb-lite.js --session-mode multi
node hqpcb-lite.js --session-mode multi
```

默认监听 **`127.0.0.1:18760`**。

### 3.2 常用参数与环境变量

| 参数 | 说明 |
|------|------|
| `--port N` | 监听 `127.0.0.1:N`（默认 18760） |
| `--listen HOST:PORT` | 完整监听地址；`:0` 可随机端口 |
| `--session-mode multi\|single` | 会话模式（也可用环境变量 `PCB_LITE_SESSION_MODE`） |
| `--board PATH` | 启动时创建首个会话（`.hqpcb` / `.hqpcbx` 等） |
| `--open-browser` | 打开浏览器：有 `--board` 开该会话 `viewUrl`，否则开 `/swagger` |
| `--port-file PATH` | 将实际端口等信息写入 JSON 文件（便于脚本发现） |
| `--plugins DIR` | 覆盖插件根（环境变量 `PCB_WEB_PLUGINS`） |
| `--assets DIR` | 覆盖 pcbview 资源根 |

环境变量示例：`PCB_LITE_LISTEN=127.0.0.1:19000`。

### 3.3 会话模式

| 模式 | 行为 |
|------|------|
| `multi`（默认） | 多会话并存；一会话 ≈ 一板 + 一个 `viewUrl` |
| `single` | 同时仅一会话；新建会替换旧会话 |

### 3.4 浏览器里做什么

1. 打开 `http://127.0.0.1:18760/swagger` 看 API。
2. 用 REST 创建会话后，响应里的 `session.viewUrl` 可直接打开查看器。
3. PCB 界面：**文件 → 打开** 选择 `.hqpcbx`（浏览器会上传内容到临时路径再导入）。
4. 窗口 / 侧栏导致画布尺寸变化时，查看器会**自动 Fit**。

支持打开：

| 扩展名 | 说明 |
|--------|------|
| `.hqpcbx` / `.hqpcb` | 华秋 PCB 工程 |
| `.HQSch` | 原理图（version-4 明文 sexpr） |

### 3.5 REST 速览（curl）

以下假设服务已在 `18760` 监听；路径请换成你的绝对路径。

**健康检查**（具体路径以 `/swagger` 为准，常见为）：

```bash
curl -s http://127.0.0.1:18760/api/health
```

**创建会话（打开已有 hqpcbx）**：

```bash
curl -s -X POST http://127.0.0.1:18760/api/session \
  -H 'Content-Type: application/json' \
  -d '{"board":"/abs/path/Board.hqpcbx"}'
# 响应含 session.id、session.viewUrl
```

**导入 KiCad → hqpcbx 并开会话**：

```bash
curl -s -X POST http://127.0.0.1:18760/api/pcb/import/kicad \
  -H 'Content-Type: application/json' \
  -d '{"kicad":"/abs/board.kicad_pcb","hqpcbx":"/abs/out/board.hqpcbx","overwrite":true}'
```

同目录若有 `.kicad_pro` 会自动合并。

**导入 Altium 二进制 PcbDoc**：

```bash
curl -s -X POST http://127.0.0.1:18760/api/pcb/import/altium \
  -H 'Content-Type: application/json' \
  -d '{"pcbdoc":"/abs/Board.PcbDoc","hqpcbx":"/abs/out/Board.hqpcbx","overwrite":true}'
```

ASCII `.PcbDoc` **不支持**。

**Specctra DSN 导出与 SES 导入**

用 `GET /api/pcb/dsn?session=<id>` 下载当前会话的 DSN。传 `path` 可直接读取磁盘上的 .hqpcbx 或 .hqpcb。POST 支持相同参数，传 `out` 时服务端写入 .dsn 并返回路径和字节数。

```bash
curl -fS "http://127.0.0.1:18760/api/pcb/dsn?session=<id>" -o board.dsn
# 外部布线完成后，将生成的 SES 追加到原会话
curl -fS http://127.0.0.1:18760/api/pcb/import/ses -H 'Content-Type: application/json' \
  -d '{"session":"<id>","path":"/abs/board.ses"}'
```

DSN 沿用 PCB_V5 的简化双面模型，导出板框、已放置器件、引脚和网络，使用圆形引脚焊盘、0.8 mm 过孔、0.25 mm 线宽及间距，不含已有布线。

SES 导入要求可编辑的 .hqpcbx 会话。可用 `text` 提交全文代替服务端 `path`。只追加 `network_out` 的走线和过孔，忽略器件布局。同网端点换层时自动补孔，缺少同名焊盘栈时创建外径 0.8 mm、钻径 0.4 mm 的通孔。重复导入会叠加布线。

响应包含 `wireCount`、`segmentCount`、`viaCount` 和其中的补孔数 `inferredViaCount`。请检查 `unboundNets` 列出的未绑定网络（网络 ID 为 0），并运行 DRC。调用 `POST /api/session/{id}/undo` 可整批撤销，确认后用 `POST /api/pcb/save` 保存草稿。

导出 HTML / Gerber / PNG、原理图 API 等见 `/swagger`，或：

| 手册 | 内容 |
|------|------|
| `skills/hqpcb-lite-service/` | 启停、端口、Swagger |
| `skills/hqpcb-lite-session-view/` | 会话与查看器 |
| `skills/hqpcb-lite-pcb-api/` | PCB REST（curl） |
| `skills/hqpcb-lite-sch-api/` | Sch REST（curl） |
| `skills/hqpcb-lite-export/` | 文档转换、Gerber、PNG |
| `skills/hqpcb-lite-hqpcbx/` | `.hqpcbx` 格式与校验 |

`readonly`：创建/打开会话时默认可写；仅请求里明确传 `true` 才只读。

---

## 4. 离线 CLI（不启 HTTP）

`hqpcb-lite-cli` **不启动、也不要求** HTTP 服务。适合批量转换、出单一 HTML / Gerber / PNG。

### 4.1 入口

```bash
./hqpcb-lite-cli help
hqpcb-lite-cli.cmd help
node bin/hqpcb-lite-cli.js help
node hqpcb-lite-cli.js help
npm run cli -- help
```

### 4.2 子命令

| 命令 | 输入 | 输出 |
|------|------|------|
| `altium-hqpcbx` | 二进制 `.PcbDoc` | `.hqpcbx` |
| `altium-html` | `.PcbDoc` 或 `.hqpcbx` | 自包含 `.html` |
| `kicad-hqpcbx` | `.kicad_pcb` | `.hqpcbx` |
| `kicad-html` | `.kicad_pcb` 或 `.hqpcbx` | `.html` |
| `kicad-png` | `.kicad_pcb` 或 `.hqpcbx` | `.png` |
| `kicad-gerber` | `.kicad_pcb` 或 `.hqpcbx` | Gerber `.zip` |
| `hqpcbx-html` | `.hqpcbx` | `.html` |
| `hqpcbx-png` | `.hqpcbx` | `.png` |
| `hqpcbx-gerber` | `.hqpcbx` | Gerber `.zip` |
| `export-dsn`（别名 `kicad-dsn`、`hqpcb-dsn`、`hqpcbx-dsn`） | `.kicad_pcb`、`.hqpcb` 或 `.hqpcbx` | `.dsn` |
| `import-ses` | `.hqpcbx` 和 `--ses Board.ses` | 追加布线后的 `.hqpcbx` |

离线 CLI 支持直接导出 KiCad 板或已保存的华秋工程。前两条导出命令按输入格式任选其一。

```bash
./hqpcb-lite-cli kicad-dsn Board.kicad_pcb Board.dsn --hqpcbx Board.hqpcbx
./hqpcb-lite-cli export-dsn Board.hqpcbx Board.dsn
# 用外部布线工具生成 Board.ses 后再回导
./hqpcb-lite-cli import-ses --in Board.hqpcbx --ses Board.ses --out Routed.hqpcbx --json
```

默认拒绝覆盖已有输出，`--overwrite` 或 `-f` 允许覆盖。`kicad-dsn` 会复用已存在的 `--hqpcbx`，要从 KiCad 重新转换请传 `--no-skip-hqpcbx --overwrite`。也可使用 `ses-hqpcbx Board.ses Routed.hqpcbx --hqpcbx Board.hqpcbx` 回导。

### 4.3 两种参数写法（务必看清 npm）

**Flag 模式**（推荐直连启动器；若用 `npm run cli`，`--` 后才能跟 `--in`）：

```bash
./hqpcb-lite-cli altium-html --in /abs/Board.PcbDoc --out Board.html --overwrite
npm run cli -- altium-html --in /abs/Board.PcbDoc --out Board.html --overwrite
```

**位置参数**（`npm run cli` 漏写 `--` 时，`--in` 会被 npm 吃掉，改用这个）：

```bash
./hqpcb-lite-cli altium-html /abs/Board.PcbDoc Board.html -f
npm run cli altium-html /abs/Board.PcbDoc Board.html overwrite
```

| 覆盖写法 | 适用 |
|----------|------|
| `--overwrite` | flag 模式 |
| `-f` / `-y` | 直连 `./hqpcb-lite-cli`（npm 可能吞掉 `-f`） |
| 第三参数 `overwrite` | `npm run cli` 且未加 `--` 时 |

短选项：`-i PATH`、`-o PATH`。

### 4.4 生成 / 跳过 hqpcbx

| 情况 | 行为 |
|------|------|
| `--in` 为 CAD，且没有可用的现成 hqpcbx | **生成**中间工程再导出 |
| `--in` 已是 `.hqpcbx`，或 `--hqpcbx` 指向已存在文件 | **跳过**生成 |
| `--no-skip-hqpcbx` | 强制从 CAD 重建（即使 hqpcbx 已在） |
| `--skip-hqpcbx` | 强制跳过（必须已有工程） |
| `hqpcbx-*` 命令 | 始终不从 CAD 生成 |

其它常用 flag：

| Flag | 说明 |
|------|------|
| `--hqpcbx PATH` | 中间/已有工程路径；存在则默认 skip |
| `--keep-hqpcbx` / `--no-keep-hqpcbx` | 保留/删除生成的临时 hqpcbx |
| `--theme light\|dark` · `--lang zh\|en` · `--title` | HTML |
| `--scale` · `--width` · `--dpi` · `--background` | PNG |
| `--vendor auto\|kicad\|altium\|allegro` | Gerber |
| `--json` | 成功时 stdout 打 JSON（日志在 stderr） |

### 4.5 示例

```bash
# Altium → 自包含 HTML（用浏览器直接打开；缩放自动 Fit）
./hqpcb-lite-cli altium-html --in /abs/Board.PcbDoc --out Board.html --overwrite

# 同时留下中间工程
./hqpcb-lite-cli altium-html --in /abs/Board.PcbDoc --out Board.html \
  --hqpcbx /abs/out/Board.hqpcbx --overwrite

# 只转 hqpcbx
./hqpcb-lite-cli altium-hqpcbx --in /abs/Board.PcbDoc --out /abs/out/Board.hqpcbx --overwrite
./hqpcb-lite-cli kicad-hqpcbx --in /abs/Board.kicad_pcb --out /abs/out/Board.hqpcbx --overwrite

# KiCad → PNG / Gerber
./hqpcb-lite-cli kicad-png --in /abs/Board.kicad_pcb --out Board.png --scale 10 --overwrite
./hqpcb-lite-cli kicad-gerber --in /abs/Board.kicad_pcb --out Board.gerbers.zip \
  --vendor kicad --overwrite

# 已有 hqpcbx → 导出（不重新转换）
./hqpcb-lite-cli hqpcbx-html --in /abs/Board.hqpcbx --out Board.html --overwrite
./hqpcb-lite-cli hqpcbx-png --in /abs/Board.hqpcbx --out Board.png --overwrite
./hqpcb-lite-cli hqpcbx-gerber --in /abs/Board.hqpcbx --out Board.gerbers.zip --overwrite
```

完整 flag 列表：`./hqpcb-lite-cli help`。更细说明：`skills/hqpcb-lite-cli/`。

**限制**：Altium **ASCII** `.PcbDoc` 不支持（需 OLE/CFB 二进制）。

---

## 5. Python REST 客户端

路径：`client/`（含 `requirements.txt` 与 `python/hqpcb_lite`）。

```bash
# 先启动 HTTP 服务（第 3 节）
pip install -r client/requirements.txt

# macOS / Linux
export PYTHONPATH=client/python

# Windows (cmd)
set PYTHONPATH=client\python
```

```python
from hqpcb_lite import HqpcbLiteClient

c = HqpcbLiteClient("http://127.0.0.1:18760")
print(c.get_health())

# 打开已有工程（路径须本机绝对路径）
s = c.create_session(board="/abs/path/Board.hqpcbx")
print(s["session"]["viewUrl"])
```

发布包内**没有**源码树里的 `samples/`，请勿依赖 `SAMPLE_BOARD` 等仅开发树才有的样例常量（若客户端仍导出这些名，需自备板文件路径）。

详细示例与 API：`skills/hqpcb-lite-python/`。

---

## 6. skills 索引（本包内）

| 目录 | 用途 |
|------|------|
| `skills/hqpcb-lite-service/` | 启动、端口、关闭、Swagger |
| `skills/hqpcb-lite-session-view/` | 会话、pcbview/schview、HTML 预览 |
| `skills/hqpcb-lite-pcb-api/` | PCB REST（curl） |
| `skills/hqpcb-lite-sch-api/` | Sch REST（curl） |
| `skills/hqpcb-lite-export/` | 转换、Gerber、PNG |
| `skills/hqpcb-lite-hqpcbx/` | 格式、校验器 |
| `skills/hqpcb-lite-cli/` | 离线 CLI |
| `skills/hqpcb-lite-python/` | Python 客户端 |

---

## 7. 能力对照：服务 vs CLI

| 需求 | 推荐 |
|------|------|
| 交互预览、改板、调 REST | HTTP 服务 + 浏览器 / Python |
| 批量出 HTML / Gerber / PNG，无 UI | `hqpcb-lite-cli` |
| 只要自包含 HTML 发给别人看 | `*-html` / `hqpcbx-html` |
| 已有 `.hqpcbx`，不再从 CAD 转 | `hqpcbx-*` 或 `--hqpcbx` 已存在文件 |

CLI 与 REST 转换逻辑同源；CLI **不**经过 HTTP。

---

## 8. 故障排查

| 现象 | 处理 |
|------|------|
| `Cannot find module` / 缺依赖 | 在本目录执行 `npm install --omit=dev` |
| npm 报 `Unknown cli config "--in"` | 写成 `npm run cli -- …`，或改用位置参数 |
| `unknown arg: /path/Board.PcbDoc` | 旧版 CLI；升级本包后可用位置参数，或加 `npm run cli --` |
| `html exists (pass --overwrite)` | 加 `--overwrite` / `-f`，或第三参数 `overwrite` |
| Altium 转换失败 | 确认为二进制 `.PcbDoc`，不是 ASCII |
| Gerber / PNG 失败 | 确认已安装 `@huaqiu/js-gerbv`；看 stderr |
| 端口被占用 | `--port` 换端口，或结束占用进程 |
| 打开工程失败 / 字典版本 | 状态栏或 API 错误信息；字典脚本在 `orm/generated/` |
| `node bin` 报错 | 改为 `node bin/hqpcb-lite.js` |
| 查看器空白 / 插件缺失 | 确认 `pcbview/`、`plugins/` 完整；勿删减发布目录 |

---

## 9. 安全与网络

- 默认只监听 **127.0.0.1**，仅本机访问。
- 若改用 `--listen 0.0.0.0:…`，请自行做好防火墙与鉴权（本包不提供登录）。
- REST 可读写本机路径上的工程文件，请勿对不可信网络暴露。

---

## 10. 版本

见 [package.json](./package.json) 的 `version`，以及 [RELEASE_NOTES.md](./RELEASE_NOTES.md)。

导出 KiCad PCB：`hqpcb-lite-cli hqpcb-kicad Board.hqpcb Board.kicad_pcb`，也支持 `.hqpcbx` 输入。
