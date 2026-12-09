---
name: hqpcb-lite-cli
description: >-
  Offline hqpcb-lite-cli conversions: Altium .PcbDoc, KiCad .kicad_pcb, or
  existing .hqpcbx to .hqpcbx / self-contained HTML / PNG / Gerber ZIP. Does not
  start or require the HTTP server. Use when the user asks for Lite CLI,
  AD/Altium/KiCad/hqpcbx convert, altium-html, kicad-png, skip-hqpcbx, or offline export.
---

# CLI：离线工程转换

**纯离线**：不启动、也不依赖已运行的 `hqpcb-lite` HTTP 服务。入口 `hqpcb-lite-cli <command>`。

ASCII `.PcbDoc` 暂不支持（需二进制 OLE/CFB）。

## 前置

```bash
cd lite && npm run build
# 开发可不 build：
npm run cli -- help
```

| 方式 | 命令 |
|------|------|
| 源码 | `npm run cli -- <cmd> …` / `tsx bin/hqpcb-lite-cli.ts <cmd> …` |
| dist | `cd dist && npm run cli -- …` 或 `./hqpcb-lite-cli …` / `node hqpcb-lite-cli.js …` |
| bin | `hqpcb-lite-cli <cmd> …`（安装/链接后） |

**npm 注意**：`--in`/`--out` 必须写在 `npm run cli --` 之后，否则会被 npm 吃掉。两种输入写法都支持：

```bash
# flag 模式（npm 必须加 --，否则 --in/--out/--overwrite 会被 npm 吃掉）
npm run cli -- altium-html --in Board.PcbDoc --out 1.html --overwrite
# 位置参数（npm 未加 -- 时）
npm run cli altium-html Board.PcbDoc 1.html overwrite
./hqpcb-lite-cli altium-html Board.PcbDoc 1.html -f
./hqpcb-lite-cli altium-html --in Board.PcbDoc --out 1.html --overwrite
```

## 子命令

| 命令 | 输入 | 输出 | 默认 |
|------|------|------|------|
| `altium-hqpcbx` | `.PcbDoc` | `.hqpcbx` | **生成**（`--skip-hqpcbx` 可复制已有） |
| `kicad-hqpcbx` | `.kicad_pcb` | `.hqpcbx` | **生成** |
| `altium-html` / `kicad-html` / `kicad-png` / `kicad-gerber` | CAD 或 `.hqpcbx` | 对应导出 | **自动**：有现成 hqpcbx 则 skip，否则生成 |
| `hqpcbx-html` / `hqpcbx-png` / `hqpcbx-gerber` | `.hqpcbx` | 对应导出 | 始终 skip |

## skip / 生成规则

| 情况 | 行为 |
|------|------|
| `--in Board.PcbDoc` / `.kicad_pcb`（无现成 hqpcbx） | **生成**再导出 |
| `--in Board.hqpcbx` 或 `--hqpcbx` 指向已有文件 | **跳过**生成 |
| `--skip-hqpcbx` | 强制跳过（需已有工程） |
| `--no-skip-hqpcbx` | 强制从 CAD 重建（即使 hqpcbx 已存在） |

```bash
# CAD → HTML（自动生成中间 hqpcbx）
hqpcb-lite-cli altium-html --in Board.PcbDoc --out Board.html --overwrite

# 已有工程 → 导出（不生成）
hqpcb-lite-cli hqpcbx-html --in Board.hqpcbx --out Board.html --overwrite
hqpcb-lite-cli kicad-png --hqpcbx Board.hqpcbx --out Board.png --overwrite

# 强制重建
hqpcb-lite-cli altium-html --in Board.PcbDoc --hqpcbx Board.hqpcbx --out Board.html --no-skip-hqpcbx --overwrite
```

### 共用参数

| 参数 | 说明 |
|------|------|
| `--in` / `--pcb` / `--pcbdoc` | 输入（`.hqpcbx` 或 CAD） |
| `--out` | 输出路径 |
| `--hqpcbx` | 已有/中间 `.hqpcbx`；文件存在则默认 skip |
| `--skip-hqpcbx` | 强制跳过生成 |
| `--no-skip-hqpcbx` | 强制从 CAD 重新生成 |
| `--keep-hqpcbx` / `--no-keep-hqpcbx` | 保留 / 删除生成的中间文件 |
| `--overwrite` | 覆盖已存在输出 |
| `--json` | stdout 打结果 JSON（含 `skippedHqpcbx`） |

### HTML / PNG / Gerber 专用

见 `hqpcb-lite-cli help`（`--theme`、`--scale`、`--vendor` 等）。

## 实现

| 步骤 | 代码 |
|------|------|
| AD → hqpcbx | `convertAltiumPcbToHqpcbx` |
| KiCad → hqpcbx | `convertKicadPcbToHqpcbx` |
| HTML | `SceneCache.getOrExtract` → `packSingleHtml` |
| PNG / Gerber | `exportProjectPng` / `exportGerberZip` |

编排：`src/cli/convert.ts`、`bin/hqpcb-lite-cli.ts`（**无** `src/http`）。

## Agent 检查清单

- [ ] 不启 `hqpcb-lite` 服务也能跑 CLI
- [ ] CAD `--in` 可直接导出；已有 `.hqpcbx` 时默认不重复生成
- [ ] 输入扩展名正确；失败看 stderr
