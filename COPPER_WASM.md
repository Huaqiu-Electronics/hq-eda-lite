# Lite Clipper2 WASM 铺铜

## 实现

铺铜使用固定版本 `clipper2-wasm@0.4.0`，不再调用 Turf/JSTS 做区域布尔和偏移。
`@turf/turf` 仍供其他功能使用；用户原先安装的 `clipper2-js` 不参与生产铺铜。

- `src/geometry/clipperRuntime.ts`：每个 Node 线程异步初始化一个 WASM 模块。HTTP 铜区接口和分层工作线程自动等待；直接调用同步铺铜服务前须 `await ClipperRuntime.load()`。
- `src/geometry/clipRegionBool.ts`：并集、差集、求交、圆角偏移、圆头描边；使用 NonZero 填充规则和 PolyTree 恢复孔内岛。
- 对齐 V5 `engineering` 的整数 DBU 合同：Clipper64 输入、偏移、布尔输出和 PCBRING1 存储都使用原整数坐标，不再使用 1/1024 DBU 缩放。
- `engineeringPrecision.ts` 对齐 `ArcApprox`：1000 DBU 曲线预算、半预算弦高、整圈至少16段并对齐8的倍数；负半整数对齐 C++ `llround`。
- `engineeringStroke.ts` 对齐单段 Round 走线的 `EngStroke`：先解析扩宽，再离散内外弧及外包圆帽，避免先离散中心线再偏移。
- 构造 guard 使用 `PilotBudget` 的 `6*1000+32=6032 DBU`。原BASE内收，普通障碍外扩；最小铜宽从原来源构造腐蚀态再恢复，裁回安全域。
- 正偏移按 `EngClip::splitGrow` 分别外扩岛、内缩其直接孔，再局部扣孔并全局合并。NonZero 和 PolyTree 保留孔内岛。
- `engineeringOutput.ts` 使用 BigInt 叉积：输出允许共端点接触，拒绝正长度重叠、内部交叉、非整数坐标及错误孔归属。原始 BASE 仍执行严格 `RegionCheck`。
- 发布不再取整、删点或重新Union；正式ACTUAL写入后按原环顺序逐顶点读回比对，任何变化整批回滚。
- 最终域验收使用原来源与原规则间距重建材料，不以构造guard或局部舍入容差放宽允许域。
- 自建 Paths、Path、Clipper、PolyTree 通过 finally 释放；借用的树节点和 polygon 随父树释放，不能单独 delete。
- 类型从包实际存在的 `clipper2-wasm/dist/clipper2z` 引入，避开该版本 package.json 的 types 路径错误。
- 现有生产依赖打包器会复制 JS 和配套 WASM，无需部署 Emscripten 或 C++ 编译器。

## 使用

重启 Lite 服务后，继续调用原 HTTP 接口，无需修改请求：

```powershell
npm run lite -- --port 18760
```

```json
POST /api/pcb/copper/repour?session=<sessionId>
{"scope":"all"}
```

计算在工程草稿中发布，调用保存接口才写回板文件。建议另存结果并检查实际间距。

## 验证

```powershell
npm run build
node --import tsx --test tests/clipperWasm.test.ts tests/copperTraceArc.test.ts tests/copperNative.test.ts tests/copperMigration.test.ts tests/copperSolid.test.ts tests/copperParallel.test.ts
```

基础探针包括旧 JS 移植版失败的矩形外扩、孔内岛与大坐标重复释放；既有用例覆盖热焊盘、最小铜宽、间距、事务回滚、撤销、保存重开和串并行一致性。新增整数原值发布、共端点、重叠/交叉拒绝及圆弧中点读取回归。

## 对齐范围

当前迁移覆盖整数计算/发布、ArcApprox预算、单段Round走线构造、岛孔正偏移、普通铜构造余量及最小铜宽来源重建。它不等于完整移植V5的PilotCore。
Lite的热焊盘方向选择/连接证明仍是现有实现，尚未迁入V5的PilotContact Full级联、PilotHeat自适应细化、区分普通占位BASE与热桥真实高区ACTUAL的完整流程。
Lite仍明确拒绝网格填充、BASE预平滑和sharp_radius，不能将这些配方静默改为实心或忽略。
多段路径按来源拼接、Butt端帽和过孔覆盖的细节也未声明与V5逐顶点相同；当前只支持现有Lite的单段Round走线合同。
因此现阶段的验收是整数工程合同及Lite已支持规则的回归，尚无V5同源输入输出的完整差分证明。

此前WASM切换阶段全量运行122项，115项通过，7项失败：4项缺失Allegro/Altium夹具，另有KiCad导入Gerber缓存、原理图实例属性与电源符号大小写断言失败。该历史结果不代表本轮工程迁移的全量验收。

本轮工程迁移专项42项通过。IIsiA7_Mini原始文件按Lite正式SqliteBoard草稿入口进行内存重铺，20个动态铜区全部计算、发布、导出及重开成功，ACTUAL逐顶点一致；未清理原输入、未修改磁盘原文件。原始文件缓存中存在重复ACTUAL，直接按数据字典导入仍可能失败；这次验证的是Lite草稿重铺后导出的新结果可以按正式数据字典重开，并未实现通用旧文件修复。

真实文件 `E:/complex_hierarchy.hqpcbx` 的内存计算完成 166 个动态铜区，用时约 37 秒。另以独立 dist 运行 HTTP 重铺，返回 200、completed=166，用时约 54 秒，并确认原文件 SHA-256 未变化。最终铺铜专项 40/40 通过。上述检查未保存原文件；不代表人工 DRC 或视觉验收完成。
