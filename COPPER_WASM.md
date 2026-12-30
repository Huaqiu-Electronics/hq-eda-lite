# Lite Clipper2 WASM 铺铜

## 实现

铺铜使用固定版本 `clipper2-wasm@0.4.0` 做区域布尔运算和轮廓偏移。
KiCad 自定义焊盘、阴文和条码处理使用独立的 `polygon-clipping` 依赖。

- `src/geometry/clipperRuntime.ts`：每个 Node 线程异步初始化一个 WASM 模块。HTTP 铜区接口和分层工作线程自动等待；直接调用同步铺铜服务前须 `await ClipperRuntime.load()`。
- `src/geometry/clipRegionBool.ts` 使用 Clipper64 计算并集、差集、求交、圆角偏移和圆头描边。普通布尔运算使用 NonZero 填充规则。
- `src/geometry/clipperScanbeam.ts` 为已校验的 `clipper2-wasm@0.4.0` UMD 构建在内存中生成扫描线快速路径。安装目录和打包目录的 WASM 文件保持原样。只有 SHA-256 与固定构建完全匹配且模块校验通过才使用。升级依赖时，文件偏移、局部变量号、Active 字段及调用目标都必须重新核对，不能只换指纹。任何构建不匹配或初始化失败都回到原版加载器。设置环境变量 `HQPCB_CLIPPER_STOCK=1` 后启动新进程可强制使用原版。
- 此构建在 `ExecuteInternal` 内联了 `BuildIntersectList`。并集、差集和求交均沿用原扫描高度和整数 `TopX`，写回时检查相邻边的 X 顺序。没有严格逆序就省去归并。只有一处下降且相邻交换后全局有序时，调用原 `AddNewIntersectNode` 登记唯一交点。相等的 X 保持原序。其他情况使用原始稳定归并，随后仍由原引擎处理交点。当没有逆序时，记录当前高度第一条和最后一条到顶边，只在两者之间处理顶点。两端未到顶的边已写入该高度的精确 X。`tests/copperScanbeam.test.ts` 对照独立加载的原版 WASM，逐点比较有序路径和原生 PolyTree。
- 输入至少 128 个环且至少 50,000 个顶点时，先用 `ExecutePath` 取得闭合环。单环减去至少 512 个裁剪环时，顶点门槛改为 220,000，以减少小结果重复计算。`engineeringOutput.ts` 用包围盒索引筛选父环，再按整数绕数和面积确定直接归属，按深度优先顺序恢复孔内岛。结果为 2 至 127 个环、顶点重复、父环后出现或归属不明确时，用原始输入重跑 `ExecutePoly`。诊断字段 `indexed_path_calls` 和 `polytree_fallbacks` 分别记录尝试次数及回退次数。
- 对齐 V5 `engineering` 的整数 DBU 合同：Clipper64 输入、偏移、布尔输出和 PCBRING1 存储都使用原整数坐标，不再使用 1/1024 DBU 缩放。
- `engineeringPrecision.ts` 对齐 `ArcApprox`：1000 DBU 曲线预算、半预算弦高、整圈至少16段并对齐8的倍数；负半整数对齐 C++ `llround`。
- `engineeringStroke.ts` 对齐单段 Round 走线的 `EngStroke`：先解析扩宽，再离散内外弧及外包圆帽，避免先离散中心线再偏移。直线扩边按半径缓存最多 128 组未取整的圆帽相对坐标，平移后再按原精度取整，保持采样数和输入顺序。圆弧、长度或扩边半径小于 16 DBU、圆帽超过 512 段或端点未闭合时沿用通用算法。
- 构造 guard 使用 `PilotBudget` 的 `6*1000+32=6032 DBU`。原BASE内收，普通障碍外扩；最小铜宽从原来源构造腐蚀态再恢复，裁回安全域。
- 正偏移按 `EngClip::splitGrow` 分别外扩岛、内缩其直接孔，再局部扣孔并全局合并，保留孔内岛。
- 完整发布时，开启最小铜宽过滤且至少有 2,000 个固定障碍和 140,000 个障碍顶点（含孔）且无窄源豁免的铜区，可借用批次内一个空闲线程计算安全差集。每轮把固定障碍与累计的 Full 避让按原顺序一次求差。层线程同时执行内缩和恢复。辅助线程按岛和孔顺序返回双精度坐标，层线程核验后直接作为求交输入。系统空闲内存不足 4 GiB、无额度或收取时尚无结果，均走原串行路径。`full_predicate_calls.parallel_difference_hits` 记录采用辅助结果的次数。并行时 `publish_safe_ms` 只统计收取结果的时间，WASM 分项含重叠工作，不能相加作为整板耗时。
- 扫描高度严格分离的完整偏移岛和孔可以在全局求差前排除。相切或仅 X 方向分离时仍整环保留。Full 预筛后必须完整发布。已有完整结果且本轮未增加有效障碍时直接复用，仍进行完整连接审核。诊断中 `publications` 统计完整发布次数，`unchanged_publications` 统计省去的重算次数，`skipped_blocker_vertices` 统计在当前区过滤的禁铺区和高区偏移顶点数。
- 对启用最小铜宽过滤、无直连走线、无热桥且无窄源豁免的大区，若无区外焊盘、固定障碍至少 1,500 个且候选均为符合条件的内部圆过孔（最多 64 个），可先在局部窗口内检查恢复域和安全铜皮。确认失连的过孔在第一次完整求差时即参与避让，`local_via_rejections` 记录预筛拒绝次数。临界情况退回常规审核，最终仍做全区连接检查。
- 层任务和同层独立分组共用最多 8 个工作线程。若有空闲名额且内存充足，32 至 256 区的无热桥层可按依赖关系拆为 2 至 3 个独立分组。优先分配铜区数量多的连通分量，后续仅依赖单个分支的铜区跟随该分支计算，跨分支汇合点等待上游完成。仅对同批次、同一 BASE 身份、扫描带严格分离的前序 BASE 占位解除依赖。所有分组共享全层消费窗口。前序每组最多移交 8 MiB 已计算的偏移，后续按 ACTUAL 身份和精确半径匹配。`higher_offset_cache.transferred` 是跨组命中次数，已计入 `hits`。分组并行时 `layer_timing_ms` 由同一任务组共享，整板用接口的 `timingMs.repour`。
- 大层末区有至少 2,000 条走线且无热桥时，可借空闲线程预先展开固定走线。跨组汇合区还可提前展开静态障碍。仅在同批冻结对象、默认精度和实际半径完全匹配时使用，未命中仍按原序生成。预计算不读取上轮铜形。整板计时含任务分配、传输、预计算和收取，不能用各区计时之和替代。
- 大型空间索引按 X、Y 两轴预排序，闭界查询仍按原顺序返回。8,192 边以上的直线输出按 Y 分带并按最小 X 稳定排序，长边跨带或局部过密时退回原扫描。叉积与面积累加在超出安全整数范围时使用 BigInt。输出允许共端点接触，拒绝正长度重叠、内部交叉、非整数坐标及错误孔归属。原始 BASE 仍执行严格 `RegionCheck`。
- 发布不再取整、删点或重新Union；正式ACTUAL写入后按原环顺序逐顶点读回比对，任何变化整批回滚。
- 最终域验收使用原来源与原规则间距重建材料，不以构造guard或局部舍入容差放宽允许域。
- 自建 Paths、Path、Clipper、PolyTree 通过 finally 释放；借用的树节点和 polygon 随父树释放，不能单独 delete。
- 类型从包实际存在的 `clipper2-wasm/dist/clipper2z` 引入，避开该版本 package.json 的 types 路径错误。
- 现有生产依赖打包器会复制 JS 和配套 WASM，无需部署 Emscripten 或 C++ 编译器。

## 局部重铺和输入规则

- 指定铜区重铺时，按同层正式优先级检查 BASE 和避让间距。只有偏移后的材料与下游 BASE 有正面积交集才加入关联批次，继续查找更低优先级的铜区。孔内无交集、边界相切和跨层对象均跳过。AD 删除未连接岛时也会联动依赖同网连接的铜区。关联区沿用自己的参数，锁定目标会阻止整批发布。接口的 `related` 返回自动加入的 ID。
- 5000 至 5999 层的板级线段、圆弧及参数圆环作用于所有铜层。分割线只按自身线宽隔离。正宽零长度线段按圆盘参与异网避让或同网连接。
- 带 `source_kicad` 的显式净距与对端异网的当层分类间距取大值。对端从网络、网类、工程默认依次继承。
- `min_copper_area` 以平方 DBU 表示，在生成热桥前按主体外环面积判定，不扣孔。未设最小铜宽且面积规则启用时，Lite 对整数直线环中不足 20 DBU 的相向平行细颈做局部切断。原始 BASE 不受影响。AD 的 `min_polygon_area_dbu2` 和未连接岛规则独立生效。
- 面板和接口 `minCopperSideMm` 接收等效正方形边长，按整数 DBU 平方保存。留空沿用原值，0 关闭。Lite 的安全整数上限对应边长 94.906265 mm。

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
node --import tsx --test tests/clipperWasm.test.ts tests/copperTraceArc.test.ts tests/copperNative.test.ts tests/copperMigration.test.ts tests/copperSolid.test.ts tests/copperParallel.test.ts tests/copperFullContact.test.ts tests/copperThermalFlow.test.ts
```

基础探针包括旧 JS 移植版失败的矩形外扩、孔内岛与大坐标重复释放；既有用例覆盖热焊盘、最小铜宽、间距、事务回滚、撤销、保存重开和串并行一致性。新增整数原值发布、共端点、重叠/交叉拒绝及圆弧中点读取回归。

## 对齐范围

当前迁移覆盖整数计算/发布、ArcApprox预算、单段Round走线构造、岛孔正偏移、普通铜构造余量及最小铜宽来源重建。它不等于完整移植V5的PilotCore。
Lite已接入Full级联、热隔离先于开运算、热桥ACTUAL阻挡、整数整带证明和最终孤岛连接根；尚无完整V5逐顶点差分证明。精度不足时整区从原计划切到100DBU重算，尚未移植V5的确定阻塞证书和局部精度来源表达式优化。
Lite仍明确拒绝网格填充、BASE预平滑和sharp_radius，不能将这些配方静默改为实心或忽略。
多段路径按来源拼接、Butt端帽和过孔覆盖的细节也未声明与V5逐顶点相同；当前只支持现有Lite的单段Round走线合同。
因此现阶段的验收是整数工程合同及Lite已支持规则的回归，尚无V5同源输入输出的完整差分证明。

此前WASM切换阶段全量运行122项，115项通过，7项失败：4项缺失Allegro/Altium夹具，另有KiCad导入Gerber缓存、原理图实例属性与电源符号大小写断言失败。该历史结果不代表本轮工程迁移的全量验收。

本轮工程迁移专项42项通过。IIsiA7_Mini原始文件按Lite正式SqliteBoard草稿入口进行内存重铺，20个动态铜区全部计算、发布、导出及重开成功，ACTUAL逐顶点一致；未清理原输入、未修改磁盘原文件。原始文件缓存中存在重复ACTUAL，直接按数据字典导入仍可能失败；这次验证的是Lite草稿重铺后导出的新结果可以按正式数据字典重开，并未实现通用旧文件修复。

真实文件 `E:/complex_hierarchy.hqpcbx` 的内存计算完成 166 个动态铜区，用时约 37 秒。另以独立 dist 运行 HTTP 重铺，返回 200、completed=166，用时约 54 秒，并确认原文件 SHA-256 未变化。最终铺铜专项 40/40 通过。上述检查未保存原文件；不代表人工 DRC 或视觉验收完成。


### 规则输入快照

正式 CopperPlan 保留 `ruleSnapshot` 和 `contacts`，对象携带 ID、网络、层、类型、
本体、中心、有效间距以及 Full/None/热连接参数。`source` 保留原始投影字段及其原单位，
统一计算使用 body/center/clearance（DBU）。对象快照随整个计划进入 worker，不能包含数据库句柄。
`higherCopper` 将高优先级 BASE 和已完成 ACTUAL 分开传递；空 ACTUAL 是合法结果，不能回退为 BASE。
普通铜默认使用 BASE 避让；Full 接触资格接入下述迭代；热桥安全域独立使用 ACTUAL 及基础电气间距。

KiCad 导入的动态铜区记录 `priority_geometry: "actual"`，普通铜对排序在先的异网铜区使用已完成 ACTUAL 加有效间距避让；合法空 ACTUAL 不占位，不能回退为 BASE。规则随 `ruleSnapshot` 和准备输入进入分层 worker，单区重铺仍校验外部高区 ACTUAL 的修订和完成状态。原生板缺省值为 `base`。
KiCad 的显式优先级保持降序，同优先级按源 UUID 降序决胜，转换为现有 `pour_order`；源文件没有 UUID 时保留文件顺序。固定泪滴仍为固定实际铜形，不参与动态重铺。
来源依据为 KiCad 10.0.0 的 [ZONE::HigherPriority / TransformShapeToPolygon](https://github.com/KiCad/kicad-source-mirror/blob/10.0.0/pcbnew/zone.cpp) 和 [buildDifferentNetZoneClearances](https://github.com/KiCad/kicad-source-mirror/blob/10.0.0/pcbnew/zone_filler.cpp)；已核对 033 使用的 [8.0.0](https://github.com/KiCad/kicad-source-mirror/blob/8.0.0/pcbnew/zone_filler.cpp) 和 029 使用的 [9.0.0](https://github.com/KiCad/kicad-source-mirror/blob/9.0.0/pcbnew/zone_filler.cpp) 同样以实际填充执行异网避让。最小复现及串并行回归见 `tests/kicadZonePriority.test.ts`。


### Full 接触资格

KiCad 导入和原生铜区都在普通铜上执行 Full 资格检查。旧工程的 `source_kicad: true` 和新工程的来源规则对象均不会跳过这一步。沿边局部搭接的同网过孔可能触发普通铜避让，导致局部铜面缩小。

`FullContact` 对齐当前 V5 `PilotContact` 的基本分类：焊盘/过孔原点落在普通铜内部或闭界即合格；
原点位于 BASE 内且电气包络完全分离时不增加障碍；局部搭接转为避让。
圆盘包络使用 BigInt 点段距离，普通铜原点使用整数绕数；同网走线使用完整物理铜形的正面积交集。
基础电气间距与造型附加值分开传递，失连走线按 V5 双次消费造型附加值。
拒绝来源只增加，每轮从原域和累计原始障碍重新计算最小铜宽，不腐蚀上轮结果；资格视图排除完整热隔离区，
不允许后生成热桥反向证明 Full。报告包含 full_contact_rounds/rejected/scanned。

本阶段未移植 V5 PilotField 的局部来源表达式优化；Lite 当前整区重新计算。
热隔离、热桥及高区 ACTUAL 的当前对齐范围见下节；整板 V5 差分仍待验收。


### 热焊盘分阶段计算

KiCad 导入保留 `connect_pads` 的热连接、直连、禁连及仅通孔热连接模式，并保留嵌套 `thermal_gap` / `thermal_bridge_width` 毫米值；缺省均为 0.5 mm。模式只约束焊盘，过孔保持同网直连。来源适配复用既有按种类热连接规则，回归见 `tests/kicadZoneThermal.test.ts`。

- 正面积本体/原BASE交集固定相关来源；完整本体及间隙一起成为热隔离孔，不把本体写进ACTUAL。
- `ThermalShape` 从原形状参数分别构造名义隔离和 `guard + minWidth/2` 制造孔；制造孔在普通铜开运算前扣除。
- 普通铜和Full资格稳定后才生成最终热桥。原生缺省规则用高区BASE保留普通铜占位，KiCad 来源按上述规则使用ACTUAL；热桥物理安全域独立使用高区ACTUAL，空ACTUAL不会回退到BASE。
- 相关热外形可以提供BASE外的有限热许可域，但仍裁到实际板域；热桥不能以新增自身证明既有铜接入。
- Round脚印固定；整数最近点判定名义端点悬垂。原圆帽内的轴向/横向事件只提出接入窗，最终整带、窗口、连续连接矩形分别由BigInt `EngineeringCover` 证明。
- 与V5的EngCover一致：材料边界不得进入凸直带开放内部，且分数质心处于铜侧。不再以面积小于1DBU²或布尔空差集放行缺口。
- 规定宽度及4DBU候选共用原脚印；固定宽圆盘45度路径按原最小铜宽增加对角线轴长。
- 数量不足撤回整组；合并后只重证/撤回真实桥贡献，保留原普通铜及其他合格桥。最终热桥环外部分作为孤岛连接根，只过滤一次孤岛，不在过滤后重新关闭热桥。
- 粗预算1000DBU无法满足连接下限时，从不可变原计划整区按100DBU重算；guard、离散、描边和桥构造预算一起变化。它是保守细化调度，未实现V5的确定阻塞证书/局部来源编译优化。

主要实现：`thermalGeometry.ts` 调度及贡献账本、`thermalShape.ts` 参数化几何、`thermalProof.ts` 端点与接入证明、
`engineeringCover.ts` 整带精确覆盖、`engineeringMaterial.ts` 共用整数材料查询；原始整数发布合同保持不变。

本轮热流程专项12项通过，覆盖窄铜帽、高区BASE/ACTUAL分工、整组撤桥、零间隙、斜向圆盘、物理板域、精度重算、
孤岛连接根，以及正式草稿导出/重开和工作线程结果一致。IIsiA7_Mini真实板20区内存重铺、发布、导出和重开通过；
该板当前热目标为空，不能代替热焊盘真实整板或V5同源对照验收。未保存磁盘原板。

剩余边界：原生曲线/焊盘采样相位、
V5阻塞证书与局部细化优化尚未逐项证明一致。不能据本节宣称完整迁移或所有整板结果等同V5。


## 孤岛策略、最小铜宽与板边间距

新导入的动态铜区按 V5 的 `KicadZoneRules` 保存 `source_kicad` 对象。文件版本和规则子树随铜区保存，`fill` 中的 `island_removal_mode` 和 `island_area_min` 仅供追溯。导入器不据此写入宿主孤岛策略。旧工程已写入的宿主规则继续生效。

无网铜区或缺省规则保留全部铜岛。有网铜区启用过滤后，每个岛按同网直连导体和合格热桥环外落点的实际交集判断连接。`remove_unconnected` 删除全部失连岛，整区可发布空 ACTUAL。`remove_small` 还会保留净面积达到正阈值的失连岛，面积单位为 DBU²。邻区包围盒不参与保留判定。局部接触无法证明整板电气连通。

最小铜宽开运算只使用本铜区的完整 BASE。即使与同网邻区重叠，无法独立满足宽度的窄补片也会被移除。

有板框的铜区从 `designrule_space` 按当前导电层读取铜到板边间距。外框内缩，内部开槽扩大，普通铜和热桥共用该范围。早期 Lite 只写入一条全板规则，空层号或仅有第 0 层的空名、RF 记录继续兼容。原始板框外的无效铜区继续报错，间距规则合法裁空的铜区写入空 ACTUAL。

KiCad 新导入时按层写入板边规则和各网类引用的 RF 间距矩阵，板边间距缺省为 0.5 mm。约束管理器应用后，下一次 DRC 使用新间距检查已有 ACTUAL，重铺后才会更新铜面。铜区显式间距仍优先于导体间距矩阵。

异网铜间距由铺铜和铜相关 DRC 共享候选矩阵。每侧优先采用网络显式绑定，缺项时依次继承网类、工程默认。双方下限与 Lite 原有的网络组、差分对、类间规则一起按当前层和对象类型取最大有效值。走线对走线等不涉及铜区的对象对维持原优先级。

回归用例见 `tests/kicadZonePriority.test.ts` 和 `tests/copperWidthSupport.test.ts`，覆盖预览、串并行重铺、孤岛策略、最小铜宽、板边及开槽。

## 路由用途与电气间距补齐

- 按现有 KiCad 转换合同读取 `area_figure.raw_geom_json.keepoutRules`，保留层作用域和孔。
  `copperpour=not_allowed` 只裁普通铜，`tracks=not_allowed` 只限制热桥；两项同时禁止时分别生效。
  无用途记录的旧禁布区保守禁止两者；`avoid=false` 只跳过导体避让，不能取消硬禁布。
- 路由许可域独立于 BASE/普通铜。完整 Round 足迹逐个非退化三角扇经精确覆盖证明；仅检查桥矩形或裁掉违规圆帽不能放行。
  计算计划支持 routeIn 的并集及孔，按 guard 内缩后减去外扩 routeOut；未声明 routeIn 使用 Lite 的完整有效整数 DBU 坐标域。
  正式读取 `.hqpcbx` 的 `area_figure.layer_id=4000` Route Keepin，保留轮廓及孔，传到 `plan.limits.routeIn`。
  专用区域跨导体层生效，板坐标不叠加 origin/rotation；4001 Footprint Keepin 不进入路由规则。
  文件没有该记录表示没有声明路由允许区；KiCad 转换不会凭空新增 KEEPIN。
- 导体完整避让量与基础电气间距独立传到计算计划。普通铜继续使用完整避让量；热桥安全域和最终物理验收使用基础间距。
  走线、焊盘、过孔、固定铜和高优先级 ACTUAL 分别保留基础值；孔等硬障碍不扣除导体附加量。
  显式 clearance/热间隙不再减去未曾加入的 oversize；旧纯值计划缺少基础值时回退完整间距，非法范围拒绝计算。

本次验证覆盖用途分离、路由圆帽、KEEPIN 并集与孔、内缩为空、基础电气间距与造型附加量分工。
仍需 V5 同源整板差分验收，不等同于完整 DRC 通过。

KEEPIN 文件链已验证：正式草稿读取→计划→串行/工作线程→导出重开；移动允许区后热桥归零且普通铜保留，缺轮廓报错。
