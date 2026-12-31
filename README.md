# hqpcb-lite

Node.js 22.13 及以上版本（23.x 需 23.4 或更高）的**独立** HTTP + 会话网关：纯本机打开 `.hqpcb` / `.hqpcbx` / `.HQSch`（version-4 明文 sexpr），自带 PCB / Sch 2D 查看器。**仅 REST**，不依赖 `PCB_V5_Service` / Arrow / RPC / `AiAgentBase`。

- **发布包文档（以 dist 为根，打进 zip）**：[packaging/dist-root/README.md](./packaging/dist-root/README.md) · [packaging/dist-root/RELEASE_NOTES.md](./packaging/dist-root/RELEASE_NOTES.md)

## 目录层次

```text
lite/
  bin/hqpcb-lite.ts              # HTTP 服务入口（源）
  bin/hqpcb-lite-cli.ts          # 离线 CLI（altium-html 等；源）
  dist/                          # tsc + 静态资源；含 orm/generated 字典脚本；不含 samples
  pcbview/                       # 同步上游查看器并应用 Lite 增量同步适配；build 拷入 dist/
  web/app.ts                     # 精简 Canvas 回退（--assets web）；build 拷入 dist/
  samples/04_all_basics.hqpcbx   # 样例板（仅源码树；不进 dist）
  samples/music.HQSch            # 原理图样例 Music（version-4 明文 sexpr）
  schview/                       # HQSch Canvas 预览；build 拷入 dist/
  plugins/                       # sync 副本；build 拷入 dist/；monorepo 优先读 Plugins/Buildins
  skills/                        # AI Agent skills（分册：服务/hqpcbx/会话查看器/PCB·Sch API/导出/Python）；build → dist/skills/
  openapi.json                   # OpenAPI 快照（sync 生成）
  client/                        # Python：requirements.txt + python/hqpcb_lite；build → dist/client/
  assets/fonts/                  # 捆绑 TTF（Inconsolata 等）；build → dist/assets/
  fonts/                         # OpenSans 等；build → dist/fonts/
  scripts/sync.sh|.cmd           # 同步插件 + pcbview + Python client
  scripts/copy-runtime-assets.mjs  # build 末步：装入 dist，并拷贝字典脚本
  orm/                           # TypeScript ORM
  src/                           # HTTP / session / scene / sch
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

做三件事：

1. 从 `Plugins/Buildins` 复制 Ruler / LeftPanelDemo / Property / LayerStack / ConstraintsDemo / Sch LeftPanel / Sch Property → `lite/plugins`
2. 同步 `pcbcloud_view` → `lite/pcbview`（默认查看器，含 Left/Property HQML 宿主）
3. 根据 OpenAPI 写出 `openapi.json` 与 `client/python/hqpcb_lite/`

可选：`PCB_LITE_PLUGINS_SRC` 指定插件源根。运行时仍可用 `--plugins` / `PCB_WEB_PLUGINS` 覆盖插件目录。

### Python client 用法

```python
import sys
sys.path.insert(0, "client/python")
from hqpcb_lite import HqpcbLiteClient, SAMPLE_BOARD, SAMPLE_SCH

c = HqpcbLiteClient("http://127.0.0.1:PORT")
print(c.get_health())
s = c.create_session_sample()          # samples/04_all_basics.hqpcbx → /pcbview
scene = c.get_scene(session=s["session"]["id"], raw=True)
sch = c.create_session_sample_sch()    # samples/music.HQSch → /schview
sch_scene = c.get_sch_scene(session=sch["session"]["id"])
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

### 导入 KiCad PCB

独立解析 `.kicad_pcb`（同目录 `.kicad_pro` 自动合并），写出 `.hqpcbx`，创建会话并返回 `session`（含 `viewUrl`）。**不调用 V5 CLI**。

```bash
curl -s -X POST localhost:$PORT/api/pcb/import/kicad \
  -H 'Content-Type: application/json' \
  -d "{\"kicad\":\"/abs/board.kicad_pcb\",\"hqpcbx\":\"/abs/out/board.hqpcbx\",\"overwrite\":true}"
```

### KiCad 命令行导入时重铺

```bash
dist/hqpcb-lite-cli kicad-gerber --in Board.kicad_pcb --out Board.zip --hqpcbx Board.hqpcbx \
  --refill-zones --kicad-project original/Board.kicad_pro
```

`kicad-hqpcbx` 默认保留源板填充。`kicad-gerber` 在找到同名工程或 `kicad-source` 锁定工程时，先按工程重铺再导出。没有工程时仍保留已有 `filled_polygon`。`refillZones: false` 或 `--no-refill-zones` 可强制保留缓存。重铺需要 `KICAD_PYTHON` 指向带 `pcbnew` 的解释器。工程文件默认与 PCB 同名，规则默认取工程旁同名的 `.kicad_dru`，可用 `--kicad-rules FILE` 指定。工程应来自相同提交。程序接口的 `refillZones` 支持 `true` 或 `{ project, rules }`。重铺会重新导入，不能配合 `--skip-hqpcbx`。中间工程已存在时仍遵守覆盖选项。

普通铜区按 `uuid` 或旧版 `tstamp` 精确匹配。启用了泪滴的板需要 KiCad 10 CLI，可通过 `KICAD_CLI` 指定。macOS 上优先使用同一 KiCad.app 内的 CLI。重铺会在隔离副本上重新生成泪滴，按原板网络声明转换并交给正常导入流程，不改写原板。

### 导入 Altium 二进制 PcbDoc

独立解析 OLE/CFB `.PcbDoc`（对齐 V5 `BuiltinAltiumImport` 扫描写库），写出 `.hqpcbx`，创建会话。**不调用 V5 CLI**。ASCII `.PcbDoc` 暂不支持。

```bash
curl -s -X POST localhost:$PORT/api/pcb/import/altium \
  -H 'Content-Type: application/json' \
  -d "{\"pcbdoc\":\"/abs/Board.PcbDoc\",\"hqpcbx\":\"/abs/out/Board.hqpcbx\",\"overwrite\":true}"
```

程序入口：`convertAltiumPcbToHqpcbx`（`src/altium/`）。

## 启动

默认端口 **18760**（可用 `--port` / `--listen` / `PCB_LITE_LISTEN` 覆盖；`:0` 仍可随机端口）。

```bash
cd lite && npm install && npm run sync
npm run build
npm start -- --session-mode multi
# 开发（tsx，无需先 build）。只监听，不打开浏览器
npm run lite
# 需要浏览器时加 --open-browser：有 --board 打开该会话 viewUrl，否则打开 /swagger
npm run lite -- --board samples/04_all_basics.hqpcbx --open-browser
```

`npm run lite` 和 `npm run dev` 使用同一入口，都不会自动打开浏览器。`--open-browser` 有 `--board` 时打开该会话的 `viewUrl`，否则打开 `/swagger`。

`npm run build` 编译 TypeScript 后执行 `scripts/copy-runtime-assets.mjs`。该脚本把运行资源装进 **`dist/`**（精简 `node_modules`；含 occt WASM、`skills/`、`client/`（含 Pip `requirements.txt`）、`assets/`、`fonts/`；不含 samples），并把 `orm/generated/HQPCBLite_Table_Initialization.sql` 拷到 `dist/orm/generated/`。源脚本缺失时构建失败。完成后 `dist/` 可单独拷走运行。

发布包（清 dist → build → zip，**不含** `node_modules`）：

```bash
npm run package
# → hqpcb-lite-YYYYMMDD.zip（解压得 hqpcb-lite-YYYYMMDD/）
```

### GitHub Release 发版

推送形如 `v*` 的 tag 后，[`.github/workflows/release.yml`](./.github/workflows/release.yml) 会自动执行 `npm run package`，并把 `hqpcb-lite-*.zip` 挂到对应 [Release](https://github.com/Huaqiu-Electronics/hq-eda-lite/releases)。

```bash
# 1. 确保 main 已推到 origin（GitHub）
git push origin main

# 2. 打版本 tag 并推送（触发 Actions）
git tag v0.1.0
git push origin v0.1.0
```

也可本地打包后手动发版：

```bash
npm run package
gh release create v0.1.0 ./hqpcb-lite-*.zip \
  --title "v0.1.0" \
  --notes "Release notes here"
```

`dist/` 可单独拷走运行：

```bash
cd dist
node bin/hqpcb-lite.js --session-mode multi
# 或
npm start -- --session-mode multi
# Windows
hqpcb-lite.cmd --session-mode multi
# 亦可：node hqpcb-lite.js …

# 离线 CLI（不启 HTTP）
./hqpcb-lite-cli help
# Windows: hqpcb-lite-cli.cmd help  /  node hqpcb-lite-cli.js help
# 或：npm run cli -- help
```

注意：不要写成 `node bin`（会把 `bin` 当成模块名）；正确是 `node bin/hqpcb-lite.js` 或 `node .\bin\hqpcb-lite.js`。

可选环境变量（build 时）：`PCB_DIST_OCCT=0` 去掉 occt WASM 以再瘦身；`PCB_DIST_PREBUILDS=all` 打包全部平台 gerbv prebuild。

| 参数 | 说明 |
|------|------|
| `--port N` | 监听 `127.0.0.1:N`（默认 18760） |
| `--session-mode` | `multi` \| `single` |
| `--board` | 启动时创建首个会话 |
| `--open-browser` | 打开首个会话 `viewUrl`；没有 `--board` 时打开 `/swagger` |

### 文件 → 打开 `.hqpcbx`

PCB 界面里，菜单 **文件 → 打开** 选择 `.hqpcbx`。状态栏显示进度条和当前步骤：正在读取（带文件大小）、正在检查并导入、正在加载画面、正在接收画面、正在解析画面。

| 结果 | 状态栏 |
|------|--------|
| 帧头、`file:finish`、表闭合或 `project_meta.dict_version` 缺失 | 「工程数据损坏，不能打开。」当前画面保持不动 |
| `dict_version` 与 `orm/generated/HQPCBLite_Table_Initialization.sql` 的 `Version` 一致，导入并建成 RTree | 「打开工程文件成功」，并附带导入行数和索引条数 |
| 没有对应版本的初始化脚本，或导入、建索引失败 | 「打开工程文件失败。」，后面带原因。当前画面保持不动 |

再次打开另一份工程会在当前页换成新画面，并留下上述结果。浏览器无法提供磁盘路径，因此把文本写到临时目录，每次打开单独一份。超过 JavaScript 安全整数范围的对象 id 仍写入数据表，但不进入 RTree。

已有绝对路径时可以直接调用 REST（成功响应含 `session.viewUrl`）。新建和打开的 `readonly` 默认都是 `false`：响应体、`session.readonly` 都是 `false`，`viewUrl` 带 `readonly=0`。只有请求里明确传 `true` 才只读；不传、`false` 或试调用占位值 `string` 都是可写。

```bash
curl -s -X POST localhost:18760/api/pcb/open \
  -H 'Content-Type: application/json' \
  -d "{\"path\":\"$(pwd)/samples/04_all_basics.hqpcbx\"}"
```

没有磁盘路径时传 `{ "name", "text" }`，`text` 为 `.hqpcbx` 全文。

### PCB 文字字体

Lite 预览和离线 HTML 与 Gerber 共用文字排版。生成场景时，笔画字体转成带线宽的线段，TrueType / OpenType 字体转成带内孔的轮廓。打开离线 HTML 时无需安装原字体，已有 HTML 需要重新导出。

优先使用工程内嵌或本机匹配的字体。缺少指定字体时，预览自动使用默认字体，状态栏显示替代数量。英文默认使用随包的 Open Sans，中文可通过 `HQPCB_FONT` 指定默认字库。如果没有可用的轮廓字体，预览保留原文交给浏览器显示。要匹配原字形，可在启动 Lite 前将 `HQPCB_FONT_DIR` 指向原字体目录。预览替代不会改变工程数据或 Gerber 导出的字体检查。

修改 `pcbview` 源码后，运行 `npm run build:pcbview` 更新离线脚本，再运行 `npm run build` 更新发布目录。

### 打开 Gerber、预览与导出 HTML

启动 lite 后，在 PCB 查看器选择 **文件 → 打开 Gerber…**，或访问 [Gerber 预览](http://127.0.0.1:18760/gerberview)。可以多选或拖入光绘和钻孔文件，也可以选择目录或一个 ZIP。浏览器只向本机 lite 服务提交选中的文件。点击图层名将其置顶，勾选控制显隐，**单显** 只显示该层。滚轮缩放、拖动平移、双击适应窗口。点击 **导出 HTML** 保存当前图层显隐、不透明度、缩放比例与视图中心，生成的文件可离线打开。

```bash
# 用随附样例直接生成离线 HTML，无需启动 HTTP 服务
npm run cli -- gerber-html samples/gerber/04_all_basics samples/out_html/04_all_basics.gerber.html --theme dark -f

# 整层负片样例，打开时选中负片，并载入同目录的板框
npm run cli -- gerber-html samples/gerber/ipneg/Plane.GP1 samples/out_html/ipneg.gerber.html -f

# 指定一个层时，和 V5 一样自动加载同目录的其他图层
npm run lite -- --board samples/gerber/04_all_basics/CopperTop.GTL --open-browser

# 也可以换成自己的 Gerber ZIP
npm run cli -- gerber-html ./board.gerbers.zip ./board.html -f --json
```

[样例目录](samples/gerber/04_all_basics) 来自 `samples/04_all_basics.hqpcbx`。用浏览器打开 `samples/out_html/04_all_basics.gerber.html`，应能看到 8 个图层，包括板框、顶底铜、顶底阻焊、顶层钢网、顶层丝印和钻孔。`-f` 会覆盖已有的输出文件。

支持常用 RS-274X 文件（如 `.gbr`、`.art`、`.gtl`、`.gbl`、`.gko`、`.gm13`、`.g1`、`.gp1`）和 Excellon 钻孔（`.drl`、`.xln`、`.ncd`、`.nc`、`Drill*.TXT`）。AD 的数字层、Allegro 的自定义层名和 `PTH.TXT` 等也可通过文件头的 FS 或 M48 识别。目录和 ZIP 中的同名文件按相对路径区分。

各层按原点和物理尺寸对齐，支持 Allegro 合并参数中的镜像和偏移、增量坐标、KiCad 直线铣槽。遇到 KiCad 的 I/J 圆心偏移溢出，预览会连接弦线并提示。缺少格式或无法绘制的层会列入解析提示。每次最多 256 层，输入及 ZIP 解压后图层合计分别不超过 128 MiB。

**整层负片**　预览和离线 HTML 都支持 `%IPNEG*%`。查看器按顺序合成 `LPD` 绘制和 `LPC` 清除，再反转整层。单显 [Plane.GP1](samples/gerber/ipneg/Plane.GP1) 可看到透明的分割槽和开窗，以及保留的焊盘与连接线。未声明图像极性或使用 `%IPPOS*%` 时按正片显示。

负片底色覆盖所有已加载图层的矩形包围盒，切换显隐不改变范围。没有正片光绘层时，四周各留出短边的 5% 以显示底色。这个显示范围不代表实际板形，建议同时加载板框核对尺寸。

**回归验证**　在 Lite 目录运行 `node --import tsx --test tests/gerberView.test.ts`。V5 主工程启用内置 Gerber 插件后，可在 V5 根目录运行 `cmake --build cmake-build-release --target GerberViewTest`，然后执行构建目录下的 `Plugins/Buildins/PCB/Gerber/GerberViewTest`。两端测试覆盖合并参数、增量坐标、铣槽、圆心溢出和曝光顺序。

REST 调用 `POST /api/session` 并传入 `{"board":"/abs/board.zip"}`，返回只读的 `gerber` 会话和 `viewUrl`。可调用 `POST /api/session/{id}/export/html` 或直接转换文件。省略 `out` 时响应为 HTML。

```bash
curl -sS -X POST localhost:18760/api/gerber/html \
  -H 'Content-Type: application/json' \
  -d '{"path":"/abs/Gerbers","out":"/abs/board.html"}'
```

### 新建 `.hqpcbx`

`POST /api/pcb/create` 写出一份新工程，不经过文件菜单。默认文件是用户目录下的 `hqpcbprojects/hqpcb_demo.hqpcbx`（例如 `C:\Users\<用户>\hqpcbprojects\hqpcb_demo.hqpcbx`）。服务按 `orm/generated/HQPCBLite_Table_Initialization.sql` 建表、导入并建立 RTree。成功时 `message` 为「新建工程文件成功」，`session.board` 就是该文件。之后 `POST /api/pcb/save` 写回同一路径。

| 字段 | 默认 | 说明 |
|------|------|------|
| `name` | `hqpcb_demo.hqpcbx` | 文件名，须以 `.hqpcbx` 结尾 |
| `directory` | `<用户目录>/hqpcbprojects` | 存储目录，亦接受 `dir`。`path` 以 `.hqpcbx` 结尾时作为完整文件路径，否则当作目录 |
| `layerCount` | `2` | 铜层数，整数 2～999。层名为 `Conductor1` … `ConductorN` |
| `unit` | `mm` | `mm`、`mil`、`inch`、`micron`、`cm` |
| `netlist` | 无 | HQPCB `.vnt` 路径。内容已是 `.vnt` 时写入网表和器件；路径不存在或还不是 `.vnt` 时只记下路径 |
| `stackComponents` | `true` | 为 `true` 时器件叠在同一点；为 `false` 时按 10 mm 网格铺开 |
| `footprintLibraries` | 无 | 封装库。字符串默认启用，或 `{ "path", "enable" }`。目录里已有 `.kicad_mod` / `.fpt` 时写入封装；目录还不存在时只记下路径 |
| `overwrite` | `false` | 同名文件已存在时，默认沿用该工程并按本次路径加载网表和封装。为 `true` 时整文件重写 |
| `readonly` | `false` | 新建后的会话是否只读。默认可写，只有明确传 `true` 才只读 |

层数、单位或文件名不合法时，`message` 为「新建工程文件失败。」，并带 `detail`。网表路径可以先不存在，文件在但还不是 `.vnt` 时也只记下路径。同名工程已存在时不报错，沿用该文件并按本次路径加载。路径有效后也可调用 `POST /api/pcb/load`（`session` 或 `path`，也可改 `netlist` / `footprintLibraries`）。加载到数据时 `message` 为「已加载工程数据」；路径仍不可用时为「路径尚未就绪，未加载网表或封装。」，并写回同一工程文件、重建 RTree。

```bash
curl -s -X POST localhost:18760/api/pcb/create \
  -H 'Content-Type: application/json' \
  -d '{"name":"hqpcb_demo.hqpcbx","layerCount":2,"unit":"mm","netlist":"C:/boards/demo.vnt","footprintLibraries":[{"path":"C:/libs/footprints","enable":true}]}'

curl -s -X POST localhost:18760/api/pcb/load \
  -H 'Content-Type: application/json' \
  -d '{"path":"C:/Users/<用户>/hqpcbprojects/hqpcb_demo.hqpcbx"}'
```

### 文件 → 保存 / 另存为

打开并编辑之后，菜单 **文件 → 保存** 把当前工程写回打开时的同一个 `.hqpcbx`。状态栏显示「已保存 原名.hqpcbx」。

源文件只读时不覆盖。状态栏显示「源文件为只读，不能保存。可以另存为 原名_另存.hqpcbx。」，并给出同名按钮。原文件字节不变，未保存的编辑留在另存内容里。确认后写入 `原名_另存.hqpcbx`，之后再点保存就写这个新文件。浏览器拿不到可写句柄时，提示「不能写回源文件。可以另存为 原名_另存.hqpcbx。」

**文件 → 另存为** 弹出保存位置，默认名是 `原名_另存.hqpcbx`，可以改成别的 `.hqpcbx`。当前工程（含未保存编辑）写入新文件，源文件保持不动。标题换成新文件名，之后的保存写这个新文件。状态栏显示「已另存为 新文件名.hqpcbx」。没有保存对话框时，按默认名下载。

`POST /api/pcb/save` 把当前工程写到文件。只提供保存目录和工程文件名即可，例如 `directory` 为 `C:\Users\<用户>\hqpcbprojects`、`name` 为 `hqpcb_demo.hqpcbx`。成功时 `message` 为「已保存 文件名」或「已另存为 文件名」。请求体：

| 字段 | 作用 |
|------|------|
| `directory` | 保存目录，亦接受 `dir`。目录不存在时创建 |
| `name` | 工程文件名。不以 `.hqpcbx` 结尾时自动补上 |
| `session` | 要保存的工程。省略，或试调用占位值 `string`，都用当前工程。没有打开的工程时返回「没有打开的工程，不能保存。」 |
| `returnText` | 为 `true` 时，成功响应带 `.hqpcbx` 全文 |
| `exportOnly` | 为 `true` 时只返回全文，不写盘、不丢弃未保存编辑。菜单另存为用这个 |
| `path` | 完整 `.hqpcbx` 路径。若同时给了 `name`，这里也可以只给目录 |

同一路径且源文件只读时返回 403，`readonly` 为 `true`，并带 `message`、`suggestedName`（`原名_另存.hqpcbx`）和全文 `text`。磁盘原件与工作副本不一致，或另存目标已有未保存编辑时返回 409。

首次编辑时，Node.js 按 `.hqpcbx` 的表头将数据导入内存 SQLite。同一工程的会话共享这份工作库。每次编辑在一个事务内提交，保存时从已提交的表导出 `.hqpcbx`。应用编辑后可按会话查询、预览或导出，调用 `POST /api/pcb/save` 后才更新工程文件。`POST /api/session/{id}/discard` 放弃该工程的全部未保存编辑；关闭最后一个会话也会释放工作副本。直接使用 `path=` 查询读取磁盘版本。

通过会话的 `viewUrl` 打开的查看器在编辑提交后接收 `scene.patch`，按场景版本替换变化的图元。首次加载、版本不连续、保存或放弃时读取完整场景。自建客户端可用 `GET /api/pcb/events?session=<id>&patch=1` 订阅，从首次场景响应的 `X-PCB-Revision` 检查 patch 的 `base`，应用后使用 `revision`。

### Specctra DSN 导出与 SES 导入

离线 CLI 支持直接导出 KiCad 板或已保存的华秋工程。前两条导出命令按输入格式任选其一。

```bash
dist/hqpcb-lite-cli kicad-dsn Board.kicad_pcb Board.dsn --hqpcbx Board.hqpcbx
dist/hqpcb-lite-cli export-dsn Board.hqpcbx Board.dsn
# 用外部布线工具生成 Board.ses 后再回导
dist/hqpcb-lite-cli import-ses --in Board.hqpcbx --ses Board.ses --out Routed.hqpcbx --json
```

默认拒绝覆盖已有输出，`--overwrite` 或 `-f` 允许覆盖。`kicad-dsn` 会复用已存在的 `--hqpcbx`，要从 KiCad 重新转换请传 `--no-skip-hqpcbx --overwrite`。也可使用 `ses-hqpcbx Board.ses Routed.hqpcbx --hqpcbx Board.hqpcbx` 回导。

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

### 走线 / 保存

```bash
# 增加走线（mm，须 H/V/45°；多段用 points）
curl -s -X POST localhost:18760/api/pcb/track -H 'Content-Type: application/json' \
  -d '{"session":"<id>","points":[[5,-5],[20,-5],[28,-13],[28,-25]],"width":0.25,"net":"GND","netId":1}'

# 保存到当前工程
curl -s -X POST localhost:18760/api/pcb/save -H 'Content-Type: application/json' \
  -d '{"session":"<id>"}'
# 只给目录和文件名（源文件不变，会话改指向新文件）
curl -s -X POST localhost:18760/api/pcb/save -H 'Content-Type: application/json' \
  -d '{"directory":"C:/Users/<用户>/hqpcbprojects","name":"hqpcb_demo.hqpcbx"}'
# 另存为完整路径（源文件不变，会话改指向新文件）
curl -s -X POST localhost:18760/api/pcb/save -H 'Content-Type: application/json' \
  -d "{\"session\":\"<id>\",\"path\":\"$(pwd)/out/board_另存.hqpcbx\"}"

# 导出 Gerber zip（无对话框；ORM 几何 → libgerbv → RS-274X/Drill）
curl -s -OJ "localhost:18760/api/pcb/gerber?path=$(pwd)/samples/04_all_basics.hqpcbx"
# 或 session：curl -s -OJ "localhost:18760/api/pcb/gerber?session=<id>"
```

查看器菜单 **文件 → 光绘 (Gerber)** 同样调用该 API 下载 zip。底层为 npm 包 [`@huaqiu/js-gerbv`](https://www.npmjs.com/package/@huaqiu/js-gerbv)（≥0.2 pure-js Gerber/Drill/PNG）。

导出覆盖：走线/丝印/`line_figure` 的直线（G01）·圆弧（G02/G03）·Bezier2/3（`addBezier2|3`，js-gerbv 侧采样）；区域用 `createPolygon` / `addPolygonLine|Arc|Bezier2|Bezier3` / `endArea`（带孔 H/V cut-in）；圆/椭圆/矩形/圆角矩形/正多边形；过孔 flash + Drill。

Python 一键演示（开样例 → 浏览器 → 随机多段折线带停顿 → 保存 → Gerber zip）：

```bash
python3 samples/demo_add_track.py
# 可选：PCB_DEMO_SEED=42 PCB_DEMO_TRACKS=5 PCB_DEMO_PAUSE_TRACK=2
# Gerber：默认写出 samples/work_04_all_basics.gerbers.zip
#   PCB_DEMO_GERBER=0 跳过；PCB_DEMO_GERBER_OUT=/tmp/a.zip 指定路径

# 经生成的 Python client：session → gerber/png（layers[].layer + out 写盘）
python3 samples/demo_gerbv_png.py
# → samples/out_gerbv_png/{board.gerbers.zip,single_copper.png,multi.png,silk_chinese.png}
# 中文丝印需本机 TTF（默认 Arial Unicode 等）；或 HQPCB_FONT=/path/to.ttf

python3 samples/demo_restart_server.py   # 独立：post_shutdown → 再拉起

# HQSch（version-4 明文 sexpr）预览：session → /schview → /api/sch/scene
python3 samples/demo_hqsch_preview.py

# HQSch 放置导线（放置 → 导线 / PlaceWire）
python3 samples/demo_add_sch_wire.py

# HQSch 导出 HQPCB 网表（.vnt）
python3 samples/demo_export_sch_netlist.py
# → samples/out_netlist/Sample.vnt

# HQSch 按页导出 PNG（page / pageIndex / pageName）
python3 samples/demo_sch_png.py
# → samples/out_sch_png/{00_PAGE1.png,…,00_dark.png}

# 单一 HTML：session → POST /api/session/{id}/export/html（PCB + Sch）
python3 samples/demo_export_html.py
# → samples/out_html/{04_all_basics.pcb.html,music.sch.html}

# Gerber → 离线 HTML，首次运行前执行 npm run build
python3 samples/demo_gerber_html.py
# → samples/out_html/04_all_basics.gerber.html
# 可将输入换成目录、单层文件或 ZIP
python3 samples/demo_gerber_html.py ./board.zip --out ./board.html --theme light --lang en
```

### HQSch 预览（子集）

流程对齐 PCB：`POST /api/session`（`board=*.HQSch`）→ `viewUrl` 指向 `/schview` → `GET /api/sch/scene` 返回 gzip JSON（`fmt=sch-dto-1`，SchPageDto 风格，mil / Y 向下）。

### 导入 Altium 原理图

`POST /api/sch/import/altium` 支持二进制或 ASCII `.SchDoc`，也支持 `.PrjPcb` 工程。保留工程目录和 `Managed/Sheets` 子目录可一起导入层次子页。服务会写出 version-4 `.HQSch`，并返回 `session.viewUrl`，可直接打开 schview。

```bash
curl -sS -X POST http://127.0.0.1:18760/api/sch/import/altium \
  -H 'Content-Type: application/json' \
  -d '{"schdoc":"/abs/Project.PrjPcb","hqsch":"/abs/out/Project.HQSch","overwrite":false}'
```

传 `session:false` 可只转换文件。缺失子页和跳过的嵌入图片分别见 `stats.missingSheets` 和 `stats.skippedImages`。原理图可导出预览 PNG 和 `.vnt` 网表。多通道物理位号与 Harness 网络的编译结果仍以 Altium 为准。

### 新建和保存 HQSch

新建空白原理图（对齐 yuanlitu NewDesign）：`POST /api/sch/new`（别名 `/api/sch/create`）写出 version-4 `.HQSch`（默认 `SCHEMATIC1` / `PAGE1`，纸张 B）并返回 `session`（含 `viewUrl`）。省略 `path` 时落到临时目录。

```bash
curl -s -X POST localhost:18760/api/sch/new -H 'Content-Type: application/json' \
  -d '{"path":"/abs/out/untitled.HQSch","paper":"B","overwrite":true}'

# 保存 / 另存（导线等编辑只更新内存，关闭前按需保存；path= 另存并切换会话）
curl -s -X POST localhost:18760/api/sch/save -H 'Content-Type: application/json' \
  -d '{"session":"SID"}'
curl -s -X POST localhost:18760/api/sch/save -H 'Content-Type: application/json' \
  -d '{"session":"SID","path":"/abs/out/copy.HQSch"}'
```


纯 TypeScript 解析，**不依赖 Qt/C++**；仅支持 **version-4 明文 S-expression**（Binary / zlib 旧盘格式拒绝）。首版投影子集：导线与别名、页标注（line/rect/poly/text）、`part`+cache `nview` 几何、global/port/offpage/titleblk 符号。

```bash
npm run lite -- --board samples/music.HQSch --open-browser
# 或
curl -s -X POST localhost:18760/api/session -H 'Content-Type: application/json' \
  -d "{\"board\":\"$(pwd)/samples/music.HQSch\",\"readonly\":true}"
```

### HQSch 放置导线

对齐华秋 EDA「放置 → 导线」与 yuanlitu `PlaceWire`：可写会话下 `POST /api/sch/wire`（亦支持 `/api/session/{id}/sch/wire`）。坐标 **mil、Y 向下**；段须水平或竖直；`snap_to_grid` 默认 true（网格 10 mil）。编辑后经 **`GET /api/sch/events?session=`** 广播 `scene.reload`，schview 自动重拉 `/api/sch/scene`（保留当前缩放）。

出线前可用查询 API 取纸面坐标（与 scene / wire 同系）：

```bash
# 管脚热点（U2 第 5 脚）
curl -s "localhost:18760/api/sch/pins?session=SID&ref=U2&number=5"
# 导线端点（-VAA）
curl -s "localhost:18760/api/sch/wires?session=SID&net=-VAA"
```

```bash
# 单段
curl -s -X POST localhost:18760/api/sch/wire -H 'Content-Type: application/json' \
  -d '{"session":"SID","page":"PAGE1","x1":100,"y1":-200,"x2":300,"y2":-200,"net":"NET_DEMO"}'
# 正交折线
curl -s -X POST localhost:18760/api/sch/wire -H 'Content-Type: application/json' \
  -d '{"session":"SID","points":[[100,-200],[300,-200],[300,-100]],"net":"NET_DEMO"}'
# 删除导线（按 place 返回的 id；亦可用端点 x1,y1,x2,y2）
curl -s -X POST localhost:18760/api/sch/wire/delete -H 'Content-Type: application/json' \
  -d '{"session":"SID","id":10000001}'
# 或 DELETE /api/sch/wire
curl -s -X DELETE localhost:18760/api/sch/wire -H 'Content-Type: application/json' \
  -d '{"session":"SID","id":10000001}'
# 保存
curl -s -X POST localhost:18760/api/sch/save -H 'Content-Type: application/json' \
  -d '{"session":"SID"}'

# 新建 / 改名 / 删除页面（SSE scene.reload → schview 页下拉刷新）
curl -s -X POST localhost:18760/api/sch/pages -H 'Content-Type: application/json' \
  -d '{"session":"SID","schematic":"SCHEMATIC1","page":"PAGE2","paper":"B"}'
curl -s -X POST localhost:18760/api/sch/page/rename -H 'Content-Type: application/json' \
  -d '{"session":"SID","page":"PAGE2","name":"DEMO_PAGE"}'
curl -s -X POST localhost:18760/api/sch/page/delete -H 'Content-Type: application/json' \
  -d '{"session":"SID","page":"DEMO_PAGE"}'
# 或 DELETE /api/sch/pages
# 演示：python3 samples/demo_sch_page.py

# 放置 / 删除元件（HQSchLib / kicad_sym / design cache；SSE → schview）
curl -s -X POST localhost:18760/api/sch/part -H 'Content-Type: application/json' \
  -d '{"session":"SID","libPath":"samples/libs/RC0603FR-075K1L.HQSchLib","part":"RC0603FR-075K1L","x":200,"y":-300}'
curl -s -X POST localhost:18760/api/sch/part -H 'Content-Type: application/json' \
  -d '{"session":"SID","libPath":"samples/libs/Device_R.kicad_sym","part":"R","x":400,"y":-300}'
curl -s -X POST localhost:18760/api/sch/part/delete -H 'Content-Type: application/json' \
  -d '{"session":"SID","ref":"R99"}'
# 演示：python3 samples/demo_sch_part.py

# 放置 / 删除连接符号（cache 或 .HQSchLib；电源/地/离页符/端口）
curl -s -X POST localhost:18760/api/sch/symbol -H 'Content-Type: application/json' \
  -d '{"session":"SID","symbol":"GND_FIELD_SIGNAL","kind":"ground","x":200,"y":-400}'
curl -s "localhost:18760/api/sch/symbol?session=SID&page=PAGE1"
curl -s -X POST localhost:18760/api/sch/symbol/delete -H 'Content-Type: application/json' \
  -d '{"session":"SID","id":10000001}'

# 新建 / 删除层次块（ref 为引用，cview 为指向的原理图；左上角 mil，Y 向下）
curl -s -X POST localhost:18760/api/sch/block -H 'Content-Type: application/json' \
  -d '{"session":"SID","ref":"BLK1","cview":"CHILD","x":200,"y":-400,"pins":[{"name":"+3V3","side":"left"}]}'
curl -s "localhost:18760/api/sch/block?session=SID&page=PAGE1"
curl -s -X POST localhost:18760/api/sch/block/delete -H 'Content-Type: application/json' \
  -d '{"session":"SID","id":10000001}'
```

### HQSch 导出网表（HQPCB / .vnt）

对齐华秋 EDA「工具 → 生成网表 → HQPCB」与 yuanlitu `VxNetlist::ExportMars`：`GET|POST /api/sch/netlist`（亦支持 `/api/session/{id}/netlist`）。输出 UTF-8 XML（`<package>` / `<component>` / `<net><node/>`），扩展名 **`.vnt`**。

```bash
# 下载 .vnt
curl -s "localhost:18760/api/sch/netlist?session=SID" -o Sample.vnt
# 落盘
curl -s -X POST localhost:18760/api/sch/netlist -H 'Content-Type: application/json' \
  -d "{\"session\":\"SID\",\"out\":\"$(pwd)/samples/out_netlist/Sample.vnt\"}"
# 结构化 JSON
curl -s "localhost:18760/api/sch/netlist?session=SID&format=json"
```

### 器件和过孔编辑

通过 REST 或生成的 Python 客户端编辑可写会话的 `.hqpcbx`。坐标、线宽和间距使用毫米，角度使用度。对象 ID 是十进制字符串，调用方应原样传回。一次请求中的走线、过孔及其关联几何一起写入，成功后查看器会收到 `scene.reload`。可以用只读会话或文件路径查询 `.hqpcbx` 和 `.hqpcb`。

| 操作 | 接口和参数 |
|------|------------|
| 查器件 | `GET /api/pcb/components`，按 `ref` 位号前缀或 `id` 筛选，可给 `limit` |
| 放置、移动、旋转、翻面 | `POST /api/pcb/components`，`action=place` 需要 `x,y`。已有器件用完整位号或 ID。新器件传新位号，并用 `symbolDefId` 复用板内封装，或用 `fpt` 路径、`fptXml` 文本导入 FPT。也可用 `kicadMod` 传单个 `.kicad_mod` 的完整文本，响应的 `warnings` 给出转换警告及源行列。支持带圆形钻孔和铜焊盘的封装内过孔，随器件变换、克隆并按层跨度导出钻孔。移动用 `action=move`，支持绝对坐标、`dx,dy`、绝对 `angle` 和 `side=top/bottom` |
| 读取或修改指定实例的引脚及焊盘栈 | `GET /api/pcb/components/footprint?session=…&id=…` 返回局部坐标、引脚 ID、脚号、封装孔 ID、焊盘栈、网络和版本。向同一路径 `POST` 提交 `session,id,revision,changes`，可修改已有引脚的位置、旋转、脚号，或显式删除未连网引脚。`padstacks` 列出栈和分层几何，`padstackChanges` 按栈 ID 和几何 ID 修改，可与引脚修改一并提交。 |
| 查板内定义 | `GET /api/pcb/metadata` 返回网络、过孔焊盘栈和可复用的封装 |
| 查过孔 | `GET /api/pcb/vias`，按 `id` 或 `netId` 筛选，可给 `limit` |
| 增删、移动过孔 | `POST /api/pcb/vias`，`action=add` 需要 `x,y` 和已有网络的 `netId` 或 `net`。可用 `padstackId` 或 `padstack` 选择板内具有居中圆焊盘的镀孔焊盘栈。移动和删除用 `action=move/delete` 和过孔 ID |
| 走线带过孔 | `POST /api/pcb/track` 的 `vias` 数组接收过孔坐标和可选焊盘栈，沿用走线网络 |
| 移线推孔 | `POST /api/pcb/track/slide`，传入 `pathId,segmentId,delta`。走线创建结果和场景的 `traces` 都提供这两个 ID。`delta` 沿线段起点到终点的左法线取正，`shoveVias=true` 允许推开异网过孔，`clearance` 默认 0.2 mm |

器件放置、移动和过孔几何编辑会在提交前校验。默认同面器件间距为 0.2 mm，器件和过孔板边间距分别为 0.3 和 0.5 mm，最小钻孔为 0.2 mm，最小焊环为 0.15 mm，默认禁止在 SMD 焊盘内打孔。工程可通过 `global` 表中的 `pcb_lite.policy` 覆盖默认值。保留板外暂存和已有 AD 过孔栈复用的兼容逻辑。校验拒绝时可查看 `details.gate`，本次修改不会写入。

在器件或过孔编辑的 JSON 请求体中传 `"feedback": true`，或使用查询参数 `?feedback=1`，可额外取得 `drcDelta` 和 `remainingRatlines`。这会在同一文件锁内运行编辑前后的 DRC。若已写入但反馈计算失败，响应会包含 `feedbackError`，无需重试写入。删除过孔也支持 `DELETE /api/pcb/via?session=…&id=…`。

以仓库样例的可写副本为例，下面的 Python 调用将 R1 翻到底层，再在 GND 网络上添加一个过孔。成功写入后可以关闭会话，用新会话打开同一文件核对结果。

```python
from hqpcb_lite import HqpcbLiteClient

c = HqpcbLiteClient("http://127.0.0.1:18760")
sid = c.create_session({"board": "/path/to/work.hqpcbx"})["session"]["id"]
r1 = c.list_components(session=sid, ref="R1")["components"][0]
c.edit_component({"session": sid, "action": "move", "id": r1["id"],
                  "dx": 2, "angle": 90, "side": "bottom"})
via = c.edit_via({"session": sid, "action": "add", "net": "GND",
                  "x": 17, "y": -4})["via"]
print(c.list_vias(session=sid, id=via["id"]))
```

用同一个会话读出 R1，再把一个引脚沿封装局部 X 轴移动 0.25 mm。写入成功会返回目标实例的新封装定义 ID 和版本；原定义仍可用于放置其他器件。该版本绑定当前会话、器件和整份板文件，并发写入后需重新读取。删除或改号已连网引脚会返回 `409`，整批修改回滚。

```python
snapshot = c.get_component_footprint(session=sid, id=r1["id"])
pin = snapshot["pins"][0]
edited = c.edit_component_footprint({
    "session": sid, "id": r1["id"], "revision": snapshot["revision"],
    "changes": [{"id": pin["id"], "x": pin["x"] + 0.25}],
})
```

对同一块样例板，下面的调用把 R1 的顶铜矩形焊盘加宽 0.2 mm。实例中引用该栈的引脚共用新尺寸。其他器件仍引用原栈。写入后从返回值获取新栈和几何 ID。

```python
stack = next(s for s in edited["padstacks"] if s["id"] == edited["pins"][0]["padstackId"])
top = next(g for g in stack["geometries"] if g["layerId"] == "0" and g["use"] == "1")
edited = c.edit_component_footprint({
    "session": sid, "id": r1["id"], "revision": edited["revision"],
    "padstackChanges": [{"padstackId": stack["id"], "geometryId": top["id"],
                         "widthMm": top["widthMm"] + 0.2}],
})
```

层 ID 指封装定义中的层，器件翻面时映射到对应的物理层。可调整常规焊盘（圆、方形、矩形、长圆、圆角矩形）的宽高，圆和方形须保持等宽高。对于带 `outline` 的异形焊盘，可提交完整局部顶点数组 `[{"x": …, "y": …}, …]` 替换轮廓，单位为毫米，末点自动连回首点。支持单个实心直线轮廓（3–1024 个顶点），包括 KiCad 转出的单轮廓梯形、自定义焊盘及 FPT 的 `Polygon Points` 或绝对 `M/L/Z` 路径。带孔、多轮廓、曲线、描边和自交输入会返回错误。场景显示变换后的铜轮廓，Gerber 使用对应铜层、阻焊层或锡膏层的实际几何。钻孔由栈中的钻孔定义决定。

封装导入覆盖常用贴片与圆孔通孔焊盘，以及线、圆弧、折线、矩形和文字。当前移线支持水平、垂直及 45° 直线段，保留两端锚点。移线会拉断同层同网支线时返回 `409`。

已连接过孔默认拒绝移动和删除。显式传 `rerouteConnected=true` 可随孔修整相连的同网直线，返回 `affectedTracks`。新孔位和改写线段按所在铜层校验 0.2 mm 的局部净距，遇到异网障碍或锁定对象时整笔回滚。删除时显式传 `detachConnected=true` 可移除过孔并保留已有走线，响应的 `detachedTracks` 列出相关走线。板边、禁布区和差分对等规则仍需全板 DRC 验证。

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
| `POST /api/pcb/open` | 打开 `.hqpcbx`：完整性、按字典版本建表、导入、RTree。`readonly` 默认 `false` |
| `POST /api/pcb/create` | 新建 `.hqpcbx`：默认 `~/hqpcbprojects/hqpcb_demo.hqpcbx`。网表和封装可暂缺；同名文件默认沿用；`readonly` 默认 `false` |
| `POST /api/pcb/load` | 路径成为有效 `.vnt` 或封装库后加载，写回同一工程文件并重建 RTree。路径未就绪时只更新记录 |
| `/pcbview?session=&path=` | PCB 2D 查看器 |
| `/schview?session=&path=` | HQSch 2D 查看器（`schview/`） |
| `/api/pcb/scene?session=` 或 `path=` | PCB Scene |
| `/api/sch/scene?session=` 或 `path=` | HQSch Scene（gzip JSON / sch-dto-1） |
| `POST /api/sch/new` | 新建空白 `.HQSch` 并返回会话 |
| `POST /api/sch/save` | 保存 / 另存 `.HQSch`（`path=` 另存并切换会话） |
| `GET /api/sch/pins` | 查询纸面管脚热点（`ref` / `number` / `name`） |
| `GET /api/sch/wires` | 查询纸面导线段与端点（`net=`） |
| `GET\|POST /api/sch/pages` | 列举 / 新建空白页（SSE `sch.page.add`） |
| `POST /api/sch/page/rename` | 重命名页面（SSE `sch.page.rename`） |
| `DELETE /api/sch/pages` / `POST /api/sch/page/delete` | 删除页面（不允许删最后一页；SSE `sch.page.delete`） |
| `POST /api/sch/wire` | 放置导线（`.HQSch`，mil / Y 向下，正交） |
| `DELETE /api/sch/wire` / `POST /api/sch/wire/delete` | 删除导线（`id`/`ids` 或端点；SSE `sch.wire.delete`） |
| `GET\|POST /api/sch/part` | 列举 / 放置元件（`.HQSchLib` / `.kicad_sym` / cache；SSE `sch.part.place`） |
| `DELETE /api/sch/part` / `POST /api/sch/part/delete` | 删除元件（`id`/`ref`；SSE `sch.part.delete`） |
| `GET\|POST /api/sch/symbol` | 列举 / 放置连接符号（cache / `.HQSchLib`；SSE `sch.symbol.place`） |
| `DELETE /api/sch/symbol` / `POST /api/sch/symbol/delete` | 删除连接符号（`id` 或 `symbol`；SSE `sch.symbol.delete`） |
| `GET\|POST /api/sch/block` | 列举 / 新建层次块（`ref` + `cview`；SSE `sch.block.place`） |
| `DELETE /api/sch/block` / `POST /api/sch/block/delete` | 删除层次块（`id` 或 `ref`；SSE `sch.block.delete`） |
| `GET\|POST /api/sch/lib` | 列举库条目 / 新建空白 `.HQSchLib` |
| `POST /api/sch/lib/part` | 新建空白元件（库或会话 cache；对齐 onNewPart） |
| `POST /api/sch/lib/symbol` | 新建连接符号（global/offpage/port/…；对齐 onNewSymbol） |
| `GET\|POST /api/sch/netlist` | 导出 HQPCB 网表（`.vnt` XML） |
| `GET\|POST /api/sch/png` | 按页导出 PNG（`page`/`pageIndex`/`pageName`；`out` 写盘） |
| `GET /api/sch/events?session=` | SCH SSE（`scene.reload` 推送到 schview） |
| `POST /api/sch/notify` | 手动推送 SCH `scene.reload` |
| `POST /api/pcb/track` | 增加走线（`.hqpcbx`） |
| `POST /api/pcb/save` | 保存工程。`directory` + `name` 即可，`session` 可省略；无工程时「没有打开的工程，不能保存。」；源文件只读返回 403 |
| `GET/POST /api/pcb/dsn` | 导出 Specctra DSN（`session` 或 `path`） |
| `POST /api/pcb/import/ses` | 向会话追加 SES 走线和过孔（`path` 或 `text`） |
| `GET/POST /api/pcb/gerber` | 导出 Gerber zip（`session` 或 `path`） |
| `GET /api/gerber/preview` | 预览图层、毫米范围及解析提示（`session` 或 `path`） |
| `GET/POST /api/gerber/html` | Gerber 文件、目录或 ZIP 转独立 HTML |
| `/api/pcb/events?session=` | 会话 SSE |

### ORM（数据字典）

表名与列元数据在 [`orm/generated/`](orm/generated/)（`VIEW_TABLES` / `TABLE_META`）。过渡 stub 可用 `npm run gen-orm-stub` 从样例 `.hqpcbx` 再生；正式由数据字典导出覆盖同目录。

空间索引在 [`orm/RTreeJS/`](orm/RTreeJS/)，说明见 [`orm/README.md`](orm/README.md)。运行实现为 `RTreeDAO.ts`、`RTreeSQLBuilder.ts`、`RTreeStrategy.ts`；`RTreeDAO` 从 `orm` 导出，默认虚表 `hq_eda_objects_rtree`：空表按 Morton 码打包直写 shadow 表，小批量走 `INSERT OR REPLACE`，大批量优先原地改节点 MBR，纯平移只偏移子树并重聚合祖先。


### 导出到 KiCad

`hqpcb-lite-cli hqpcb-kicad Board.hqpcb Board.kicad_pcb` 将已保存的 PCB 导出为 KiCad 板文件。也接受 `.hqpcbx` 输入，可用 `--overwrite` 覆盖输出，或用 `--json` 获取输出路径和导出提示。

导出的板文件可在 KiCad PCB 编辑器中继续编辑。板级布线规则、独立工程设置和原理图不包含在 `.kicad_pcb` 内。
