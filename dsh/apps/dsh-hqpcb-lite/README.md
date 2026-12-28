# @huaqiu/dsh-hqpcb-lite

DSH 工作区中的 PCB 与原理图预览插件。打开 .PrjPcb 可切换工程原理图页，打开 .PcbDoc 或 .hqpcbx 可查看 PCB 和 3D，.SchDoc 对应单张原理图。

在仓库根目录执行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm test` 和 `pnpm pack:plugin`。安装 dist 目录生成的 tgz 后，DSH 按 cordis.patch.yml 加载插件。应用与引擎使用同一插件版本。

## SPECCTRA 布线交换

用 `hqpcb_lite_cli` 的 `export-dsn` 命令将 .hqpcbx 或 .kicad_pcb 导出为 .dsn。回导时用 `import-ses`，将原始 .hqpcbx 作为 `inPath`，通过 `extraArgs` 传入 `["--ses", "Route.ses"]`，将 `outPath` 指向新的 .hqpcbx。相对路径以当前会话工作区为准。

## 在 DSH 中评审 AD 图纸

打开 PCB 文件后，左右侧栏默认收起。点击画布边缘的浅灰箭头，可分别查看层和属性。打开原理图工程时可选择层级页。

安装了 `@huaqiu/dsh-tool-ecad-selection` 的工作台会在对话输入框上方显示选区。点选或框选元件、焊盘、走线、过孔或原理图符号后，可以展开详情，移除选中项或在画布空白处清空选择。选中整个元件时会合并其焊盘。图形和文字等其他对象只出现在图纸工具的选区摘要里。

`hqpcb_lite_drawing` 可在当前会话只读查询图纸。默认返回文件、板图统计或所在原理图页，以及最多 40 个选中对象。使用 `include` 请求 components、pads、traces、vias、nets、sheets 或 symbols，用 `search` 搜索位号、网络或页名，传 `offset` 翻页。原理图查询可跨层级页。使用 `ecad_selection_read` 查看选中对象的焊盘与引脚细节。关闭预览后清除当前图纸上下文。
