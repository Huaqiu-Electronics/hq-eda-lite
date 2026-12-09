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
| dist 根启动器 | `cd dist && ./hqpcb-lite-cli <cmd> …` / `hqpcb-lite-cli.cmd` / `node hqpcb-lite-cli.js` |
| dist bin | `node dist/bin/hqpcb-lite-cli.js <cmd> …` |
| bin | `hqpcb-lite-cli <cmd> …`（安装/链接后） |

## 子命令

| 命令 | 输入 | 输出 | 默认 |
|------|------|------|------|
| `altium-hqpcbx` | `.PcbDoc` | `.hqpcbx` | **生成**（`--skip-hqpcbx` 可复制已有） |
| `kicad-hqpcbx` | `.kicad_pcb` | `.hqpcbx` | **生成** |
| `altium-html` / `kicad-html` / `kicad-png` / `kicad-gerber` | `.hqpcbx` 或 CAD | 对应导出 | **默认 skip**（用已有 hqpcbx） |
| `hqpcbx-html` / `hqpcbx-png` / `hqpcbx-gerber` | `.hqpcbx` | 对应导出 | 始终 skip |

## 默认 skip-hqpcbx

`*-html` / `*-png` / `*-gerber` **默认不生成** hqpcbx，直接用已有工程：

```bash
hqpcb-lite-cli hqpcbx-html --in Board.hqpcbx --out Board.html --overwrite
hqpcb-lite-cli kicad-png --hqpcbx Board.hqpcbx --out Board.png --overwrite
hqpcb-lite-cli altium-html --in Board.hqpcbx --out Board.html --overwrite
```

从 CAD **重新生成**时加 `--no-skip-hqpcbx`：

```bash
hqpcb-lite-cli altium-html --in Board.PcbDoc --out Board.html --no-skip-hqpcbx --overwrite
hqpcb-lite-cli kicad-gerber --in Board.kicad_pcb --out Board.gerbers.zip --no-skip-hqpcbx --overwrite
```

仅写 hqpcbx：

```bash
hqpcb-lite-cli altium-hqpcbx --in Board.PcbDoc --out Board.hqpcbx --overwrite
hqpcb-lite-cli kicad-hqpcbx --in Board.kicad_pcb --out Board.hqpcbx --overwrite
```

### 共用参数

| 参数 | 说明 |
|------|------|
| `--in` / `--pcb` / `--pcbdoc` | 输入（`.hqpcbx` 或 CAD） |
| `--out` | 输出路径 |
| `--hqpcbx` | 已有/中间 `.hqpcbx`（默认 skip 时作为输入） |
| `--skip-hqpcbx` | 跳过生成（html/png/gerber **默认已开**） |
| `--no-skip-hqpcbx` | 从 CAD 重新生成 hqpcbx 再导出 |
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
- [ ] 导出默认 skip：给 `.hqpcbx`；CAD 转换加 `--no-skip-hqpcbx`
- [ ] 输入扩展名正确；失败看 stderr
