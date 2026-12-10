# Lite Clipper2 WASM 铺铜

## 实现

铺铜使用固定版本 `clipper2-wasm@0.4.0`，不再调用 Turf/JSTS 做区域布尔和偏移。
`@turf/turf` 仍供其他功能使用；用户原先安装的 `clipper2-js` 不参与生产铺铜。

- `src/geometry/clipperRuntime.ts`：每个 Node 线程异步初始化一个 WASM 模块。HTTP 铜区接口和分层工作线程自动等待；直接调用同步铺铜服务前须 `await ClipperRuntime.load()`。
- `src/geometry/clipRegionBool.ts`：并集、差集、求交、圆角偏移、圆头描边；使用 NonZero 填充规则和 PolyTree 恢复孔内岛。
- 输入线弧按最大 125 DBU 弦高离散，偏移圆角预算为 125 DBU，沿用总 250 DBU 弦高预算和 253 DBU 障碍补偿。
- 内部坐标采用 1/1024 DBU 网格，缩放后的 JS 整数转换为 WASM int64/BigInt；最大输入仍遵守 Lite 的 32 位 DBU 范围。输出继续经过既有 2.5 DBU 量化与拓扑检查。
- 局部裁切舍入验证预算为 2/1024 DBU；通过许可域膨胀和障碍腐蚀验证，不以全板周长放宽面积门禁。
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
node --import tsx --test tests/clipperWasm.test.ts tests/copperNative.test.ts tests/copperMigration.test.ts tests/copperSolid.test.ts tests/copperParallel.test.ts tests/windowClip.test.ts
```

基础探针包括旧 JS 移植版失败的矩形外扩、孔内岛与大坐标重复释放；既有用例覆盖热焊盘、最小铜宽、间距、事务回滚、撤销、保存重开和串并行一致性。

本次全量运行 122 项，115 项通过，7 项失败：4 项缺失 Allegro/Altium 夹具，另有 KiCad 导入 Gerber 缓存、原理图实例属性与电源符号大小写断言失败。这些功能不在本次修改范围。

真实文件 `E:/complex_hierarchy.hqpcbx` 的内存计算完成 166 个动态铜区，用时约 37 秒。另以独立 dist 运行 HTTP 重铺，返回 200、completed=166，用时约 54 秒，并确认原文件 SHA-256 未变化。最终铺铜专项 40/40 通过。上述检查未保存原文件；不代表人工 DRC 或视觉验收完成。
