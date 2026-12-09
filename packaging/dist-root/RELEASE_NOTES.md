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
