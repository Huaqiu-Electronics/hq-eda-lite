# Builtin Ruler（`runtime: go_wasm`）

常驻 TinyGo WASI 插件样板：菜单 `View/Ruler` → HQML 面板 + 画布两点测量。

| 文件 | 作用 |
|------|------|
| `plugin.yaml` | `runtime: go_wasm`；入口优先 `plugin.wasip2.wasm`（发布不含 Go 源码） |
| `plugin.wasip2.wasm` | 预编译 wasip2 组件（witbridge；需 wasm-tools）；桌面进程内缺省装载 |
| `jco/` | M6 页内 wasip2（`jco_transpile`；不同步入库，编 BuiltinRulerWasm 生成） |
| `sync.cmake` | 同步 `plugin.wasip2.wasm` + `jco/**`（及 HQML/i18n） |
| `build_wasm.cmake` | 跨平台预编译（`cmake -P`；缺省 wasip2；Windows/macOS/Linux） |
| `build_wasm.sh` | macOS/Linux 便捷入口，内部转调 `build_wasm.cmake`；**Windows 直接 `cmake -P`** |
| `jco_transpile.cmake` | M6：跨平台生成 `jco/`（`cmake -P`；编 `BuiltinRulerWasm` 时自动跑） |
| `scripts/jco_transpile_tip.sh` / `.cmd` | 便捷入口，转调 `jco_transpile.cmake` |
| `main.go` | 仓库内源码（命令/动作/测量）；**不同步到运行时插件目录** |
| `entry.js` | HQML 宿主桩（JsBridge）；与 wasm 同包发布，**不能**编进 WASI |
| `pages/ruler/*` | 选项面板（Qt/JsBridge 渲染；`hqc` ↔ Go inbox；结果经 `pcb.data.action.ruler.snapshot` 回写） |
| `legacy_native/` | 历史 `native_dll` 实现，已不再构建；仅供对照 |

依赖：`PCB_ENABLE_GOSCRIPT=ON`（TinyGo / Wasmtime / Guest SDK）。详见 [`GoScriptPlatform.md`](../../../../docs/07-插件与扩展/01-宿主与协议/GoScriptPlatform.md)「常驻插件 runtime：go_wasm」。

Go 源码注释须遵守 [`AGENTS.md`](../../../../AGENTS.md) §2 / §2.12（godoc 中文、密度 ≥15%、每 10 行代码 ≥1 行注释）。
