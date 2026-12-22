# 插件维护

引擎源码由仓库根目录维护，engine/ 只在本地构建时生成。所有 pnpm 命令都在 dsh/ 下运行。

- 开发 DSH 适配时修改应用的 `src/index.mjs` 和 `src/client/index.js`。生产配置使用 `cordis.patch.yml`，本地调试覆盖配置使用 `cordis.dev.patch.yml`。
- 开发 AD 读取时从 `../src/altium` 开始。PCB 预览数据在 `../src/scene` 转换。图层面板和 Web 视图分别位于 `../plugins` 和 `../pcbview`。
- 构建输出为应用目录内的 `lib` 和 `runtime`。运行 `pnpm pack:plugin` 会重建并在临时目录校验包清单、两个入口、Cordis 注入项、CLI、Swagger 资源和技能目录，最终在根目录生成 tgz。
- 修改插件版本时同步根目录和应用的 package.json。依赖在应用的 package.json 声明，运行 pnpm install 更新根目录的锁文件。

## AD 回归

使用 Bluetooth Sentinel 样例作为本地验收数据。工程和预览截图留在仓库外。

1. 打开工程并逐页检查 21 页原理图。单独打开 Microcontroller_STM32F101.SchDoc。
2. 查看 PCB 统计，基线为 73 个元器件、173 个过孔、601 条走线、224 个焊盘和 57 个网络。
3. 核对 10 个铺铜区、17 个铜岛和 300 个孔环。切换底层丝印，检查对象浏览器和 3D 取景。
4. 在相同窗口尺寸下比较 PcbDoc 和转换后 hqpcbx 的初始画布。两种入口的一致性只覆盖同一引擎的显示效果。

内置测试采用 Node.js 测试运行器与 tsx。引擎使用 TypeScript 编译，浏览器入口保留 DSH 所需的经典脚本格式。测试数据由测试代码生成，运行单元测试无需下载 AD 工程。
