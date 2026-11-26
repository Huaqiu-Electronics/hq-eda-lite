# 页内 wasip2（M6）

| 开关 | 路径 |
|------|------|
| `?wasm=1` | 有 `jco/plugin.wasip2.js` → **自动 wasip2**；否则 HQML-only |
| `?wasm=1&wasip1=1` | 仅当包内仍有遗留 `plugin.wasm` 时 MemFS；否则报错回落本地 |
| `?wasm=1&wasip2=1` | 强制 wasip2（需 jco） |

## 生成 jco

```bash
cmake -DPCB_RULER_DIR=Plugins/Buildins/PCB/Ruler -P Plugins/Buildins/PCB/Ruler/jco_transpile.cmake
# 或编 BuiltinRulerWasm；Windows：scripts\jco_transpile_tip.cmd
```

## Export HTML 打入 jco

`viewer.iife` 无可用 `import.meta`，不能 `new URL('./webGoWasmWorker.js', import.meta.url)`。

```bash
python3 Plugins/Buildins/Common/AiAgentBase/preview/pcbcloud_view/pack_single.py \
  board.hqpcbx -o out.html --embed-jco
# 或：preview_board.py board.hqpcbx -o out.html --standalone --embed-jco
```

嵌入内容（`window.__PCBVIEW__`）：

| 字段 | 作用 |
|------|------|
| `goWasmWorkerJsGzipB64` | esbuild 单文件 ESM Worker（含 preview2-shim） |
| `jcoFilesGzip` | `plugin.wasip2.js` + core wasm |
| `pluginStaticGzip` | Ruler HQML / hqs / i18n |
| `plugins` / `rulerWasip2` / `readonly:false` | 离线清单 + 启用尺子 |

运行 WASM 仍需 **COOP/COEP**（`SharedArrayBuffer`）；`file://` 通常不可用，请用带隔离头的本地静态服。

## 本轮

| 项 | 状态 |
|------|------|
| pollable / guest-events | 已尖兵 |
| 页内 MouseMove 合并（主线程 ≤125Hz + host-pull 队列） | 已对齐桌面 |
| Ruler 去掉 wasip1 双编 / sync `plugin.wasm` | 已落地 |
| §7 手工验收（测距 / 面板 / 清结果） | 桌面 Ruler/WebPcb 已过；页内按 WebGoWasmRuntime §7 |
| Export HTML 打入 jco（Worker blob + jcoFiles） | 已落地（`--embed-jco`） |
