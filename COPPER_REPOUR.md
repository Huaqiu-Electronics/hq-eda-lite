# V5 repour 的 TypeScript 迁移

> 当前生产几何后端已切换 Clipper2 WASM，初始化、误差预算及最新验证见 [COPPER_WASM.md](COPPER_WASM.md)。本文后续保留早期迁移设计记录。

本次实现把 lite 的重铺、预览及旧点列兼容 API 接到同一条 TypeScript 线弧计算链。
它是 V5 原生实心铺铜流程的一阶段迁移，尚未完成全部来源、规则和退化拓扑的等价验收。

## 职责对应

| V5 来源 | lite 实现 | 当前职责 |
| --- | --- | --- |
| `CopperFillSvc.cpp::prepare()` | `src/service/copper/fillService.ts` | 完整 BASE、板框、禁铺区、规则及导体输入装配 |
| `CopperWorkInput.cpp` / `CopperWorkRun.cpp` | `src/service/copper/batch.ts` | 目标校验、同层优先级、较高铜区完成资格、先计算后整批发布 |
| `CopperNativeRun.cpp::run()` | `src/board/copper/nativeRun.ts` | BASE 并集、裁板、障碍扩张、差集、最小铜宽开运算、发布前验证 |
| `CurveOffset` / `RegionBool` | `src/geometry/curveOffset.ts` / `regionBool.ts` | 解析 Line/Arc 偏移、求交、切边、材料侧分类及闭环 |
| `CopperRingStore` / `CopperSegWrite` | `src/board/copper/ringCodec.ts` / `src/service/copper/store.ts` | PCBRING1 与原生线弧互斥存储、ACTUAL 替换及状态元数据 |
| `RepourAction.cpp` 的命令边界 | `src/http/server.ts` 的 repour 接口 | 单区、指定批次、全部动态铜区；草稿事务和一次撤销 |

V5 文件位于外层仓库 `Services/PCB/Service/src/service/`；UI 入口位于
`Runtime/MainWindow/src/actions/Area/RepourAction.cpp`。本实现不加载 V5 C++ 库。

## 已实现的合同

- 正式输入读取全部 BASE 岛、孔、原生 Line/Arc 或 PCBRING1，不以显示折线作为计算材料。
- 曲线在计算和落库过程中保留圆心、半径和方向；仅旧预览返回值及场景显示可以离散。
- 最小铜宽使用 `max(1, floor(width/2))` 腐蚀，恢复半径大于 1 时减少 1 DBU，与 V5 `nativeOpening` 一致。
- 较高铜区按有网优先、priority 降序、pour_order 升序、ID 升序处理；当前 V5 的 BASE 占位与 ACTUAL 完成资格分开验证。
- 纯 Line 环写 PCBRING1；含 Arc 环写原生段。段不再产生逐边 object_node。旧 ACTUAL 的段节点在替换时清理。
- 整批先计算再发布，计算、解码或 SQL 写入失败都回滚，保留此前 ACTUAL。
- Ready 可以为空且 `is_filled=1`；Unfilled 发布 Suppressed，`is_filled=0`。
- 发布前验证精确结果的允许域和障碍交集；整数舍入逐弧限制位移至 2.5 DBU，并重新检查拓扑。该舍入预算不是圆弧离散容差。
- 旧 `solid.ts` / `repour.ts` 保留调用接口，内部统一委托新执行链。

## HTTP 调用

沿用 `/api/pcb/copper/repour?session=<sessionId>`：

- GET：列出带 BASE 的动态铜区。
- POST `{ "pourId": "..." }`：兼容已有单区返回协议。
- POST `{ "pourIds": ["...", "..."] }`：指定批次，返回 `results` 和 `completed`。
- POST `{ "scope": "all" }`：按依赖顺序重铺全部动态铜区。

三种 POST 目标形式互斥。单独重铺低优先级铜区时，外部较高铜区必须已有与当前 BASE 修订匹配的 Ready/Suppressed ACTUAL。

## 尚待迁移与验证

- 输入适配仍复用 lite 的现有输入读取。机械孔、槽孔、无铜物理孔、独立焊盘、非圆过孔、层内反焊盘以及完整板域用途规则尚未完成 V5 对齐。当前过孔适配仍使用目标层最大铜径圆；这些来源不能视为等价迁移完成。
- 焊盘支持 circle、rect/square、oval、rounded_rectangle 和已经提供完整点轮廓的 custom；复杂 custom 的原生组合及椭圆曲线尚未支持。
- `CopperRuleRes` / `CopperGapRules` 的完整来源规则、Allegro oversize、实例连接覆盖及来源平滑尚待补充。
- 和当前 V5 原生后端一样，热焊、网格、最终锐角圆角、孤岛过滤不会静默降级为普通实心铺铜；对应请求会明确拒绝。来源平滑也会明确拒绝。
- TS 几何核尚未通过 V5 全部退化、共圆、多重交点和近切回归。相交、相接或嵌套孔的拓扑门禁可能比 V5 更严格，失败会保留原 ACTUAL。
- 仍使用 lite 现有整工程撤销快照，未迁移 V5 的作用域快照、取消及工作线程调度。
- 尚未使用 `PromptBadge-work.hqpcbx` 验证文件体积、真实 DRC 时间或 autoroute 超时改善。

## 验证

`npm run build` 包含服务端和 web TypeScript 编译，以及 `scripts/copy-runtime-assets.mjs` 对独立运行目录的打包。字典脚本会拷入 `dist/orm/generated/`。

铺铜专项：

```powershell
node --import tsx --test tests/copperNative.test.ts tests/copperMigration.test.ts tests/copperSolid.test.ts
```

覆盖解析面积和点归属独立校验、相切/共边、孔坍塌、窄颈开运算、旋转焊盘、PCBRING1 损坏、原生弧落库、优先级、批次 SQL 失败回滚、Suppress/Ready-empty，以及 HTTP 重铺、撤销重做、保存重开。
600 孔合成用例要求每孔为两条原生 Arc，并包含最小铜宽开运算；耗时仅作测试诊断，不能代替真实工程性能验收。

全量 `node --import tsx --test tests/*.test.ts` 在当前环境为 69 项中 68 项通过。
唯一失败是 Altium 导入测试缺少外层仓库的
`temp-samples/Altium_400plus/AD001/Board.PcbDoc` 夹具。
