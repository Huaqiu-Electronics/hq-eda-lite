# dsh-hqpcb-lite

在 DSH 工作区中打开 Altium 工程、PCB 和原理图。仓库里只有一个可发布插件 `@huaqiu/dsh-hqpcb-lite`。插件入口、PCB Lite 引擎、Web 预览器和内置工具随仓库一起维护。

## 在 dsh-hq 分支构建

以下命令在仓库的 `dsh/` 目录执行。每次构建和类型检查从上级仓库生成临时引擎。修改仓库根目录的源码，避免直接编辑生成目录。核心依赖变化时同步核对插件依赖及锁文件。

原理图打开后，DSH 对话可使用 `hqpcb_lite_drawing` 查询器件、引脚、网络和导线。使用 `action=locate` 配合 `reference`、可选 `pinNumber` 或 `net` 定位。多页命中时传从 1 开始的 `page`。另支持 `showPage`、`fit` 和 `clear`。操作只改变当前对话的可见预览，未获回执时不报告成功。

## 从干净检出开始

使用 Node.js 22.13+、npm、tar 和 pnpm 11.28.5。与 dsh-pcb-eda 一起开发时建议使用 Node.js 24.9+。已安装 Corepack 的环境可用 `corepack enable` 启用项目指定的 pnpm 版本。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm pack:plugin
```

`pnpm test` 和 `pnpm pack:plugin` 会自动重建插件。执行 `pnpm check` 可运行类型检查及测试。兼容工作区命令 `pnpm build:dsh-plugin`、`pnpm check:dsh-plugin` 和 `pnpm package:dsh-plugin`。

构建过程只读取本仓库文件和安装的依赖。输出为 `dist/huaqiu-dsh-hqpcb-lite-<version>.tgz`。插件运行时由宿主安装其生产依赖，构建时无需 DSH 或单独的 PCB Lite 检出。

## 一键生成本地候选包

在独立插件仓库根目录执行 `pnpm release:local`。流程需要联网读取 GitHub 和 npm 的公开信息。它只在临时副本里同步代码、更新版本和构建，不切换分支、不推送、不登录 npm、不上传包，也不改动 DSH 产品库。

首次使用时，在根目录新建已被 Git 忽略的 `.release.local.json`，将以下路径换成本机实际路径。也可以用 `HQ_EDA_CORE`、`AD_SAMPLE` 环境变量覆盖。

```json
{
  "adSampleDir": "/path/to/AD-First-1214",
  "productDir": "/path/to/dsh-pcb-eda",
  "harnessDir": "/path/to/deepseek-harness",
  "nodeBin": "/path/to/node24/bin",
  "freefall": "/path/to/Freefall/app/build/freefall-client",
  "primaryRuntime": "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime",
  "harnessMode": "web"
}
```

- 构建直接使用当前分支的根目录。先在仓库根目录运行 `git fetch origin main`，在 `dsh-hq` 合并并复查 `origin/main`。若检测到缺少本地已获取的主线提交，候选流程会停止。未提交的源码也会参与构建，报告标记 dirty，源码快照用于复核。
- `adSampleDir` 使用 Bluetooth Sentinel 回归工程，需包含同名 PCB、旧 HQPCBX、PrjPcb、原理图和完整的 `Managed/Sheets`。样例只复制到临时测试目录。缺失样例或跳过插件测试都会失败。
- 脚本先用 npm SHA-512 校验并备份已发布的 `next` 到 `.release-backups/`。按北京时间和已使用的最大序号生成预发布版本，失败记录也保留序号。同一工作区只允许运行一个任务。
- 自动执行流程自检、锁定依赖安装、`pnpm check`、`pnpm pack:plugin`、npm 离线发布预演。再在空目录安装这个 tgz 和宿主 peer 依赖，使用安装包重跑测试并比对原理图和 PCB 的网络引脚。随后同步 `dsh-pcb-eda` 最新 main，临时替换 `hardware-engineering` 的插件依赖，逐文件比对安装内容，构建产品、运行产品测试并执行窗口验收。
- 查看 `dist/releases/<版本>/report.json` 和 `run.log`。只有 `status` 为 `passed` 的目录会输出可交给宿主安装的 `huaqiu-dsh-hqpcb-lite-<版本>.tgz`。同目录 `source.tar.gz` 为构建输入快照，仅供本地复查。工作区版本保持原值，请直接使用候选包。
- 可用 `pnpm test:release` 单独运行流程自检。异常中断时先核对 `dist/releases/.running` 里的进程号，确认任务已退出后再清理残留锁文件。

### Harness 和 Freefall 界面回归

这一步适用于 macOS。需要已安装依赖并构建过的 Harness 工作区、对应版本的 Electron、Node.js 24 LTS（已验证 24.24.0）、Corepack 和有辅助功能权限的 Freefall 客户端。`nodeBin` 指向包含 Node 24 可执行文件的目录，产品库一项测试需要该版本的 `--experimental-transform-types`。可用 `corepackHome` 指定 Corepack 的本地缓存位置。

- `harnessMode: "web"` 启动 Harness 的 Web 配置，并在专用 Electron 窗口中打开本地工作台。
- `HQPCB_HARNESS_MODE=desktop pnpm release:local` 使用 Harness 自带的 Desktop 入口，需配置 `primaryRuntime`。首次登录时在 Harness QA 窗口完成华秋登录并关闭引导。独立登录状态由产品保存在本机 `~/Library/Application Support/HQPCB Harness QA/auth`。登录超时会中止，不会切换到 Web。
- 两种模式都使用独立的工作区、浏览器数据和端口。Freefall 在后台通过辅助功能操作指定窗口的右侧栏。Playwright 对该窗口执行文件树、预览页及抽屉交互，校验页面实际请求的插件资源，检查最终截图的画布区域。无需将截图交给云端模型。
- `screenshots/ui.json` 记录运行模式、文件状态、页数、像素统计和 Freefall 操作。8 张 PNG 包含工作台、工程目录、工程首页、LED6、单页、PCB、属性栏和 HQPCBX。它们含工程内容，仅保留在本地忽略目录。图像检查可拦截空白、加载中及明显渲染异常，精确几何和文字仍需按图复核。

## 本地发布检查

根工作区保持私有。只有 `apps/dsh-hqpcb-lite` 生成的插件包使用 npm 官方仓库和公开访问配置。预发布版使用 `next` 标签，正式版使用 `latest`。升级时同步根目录和插件版本，并按版本设置插件的 `publishConfig.tag`。

在 `pnpm check` 通过后，以下命令会重新打包，然后用 npm 离线预演发布。检查脚本显式传递当前标签、访问级别和仓库地址，避免 npm 在读取压缩包时显示默认标签。脚本不会上传文件。

```sh
pnpm check:publish
```

## 在 dsh-pcb-eda 中验证

将生成的 tgz 绝对路径传给支持本地插件包的宿主。在宿主目录运行以下命令，替换示例路径。

```sh
DSH_HQPCB_LITE_TGZ=/path/to/dsh-hqpcb-lite/dist/huaqiu-dsh-hqpcb-lite-0.1.0-20261216.2.tgz pnpm launch-dsh:standalone
```

将 AD 工程文件夹复制到 DSH 工作区，保留相对路径。在右侧文件栏打开 `.PrjPcb` 切换原理图页，打开 `.SchDoc` 查看单页，打开 `.PcbDoc` 或 `.hqpcbx` 查看 PCB、图层和 3D。

在同一浏览器标签页切换 DSH 文档时，原理图按文档版本保留页码和视图。重新导入 AD 板时优先使用 PCB 物理位号。旧版转换的 `.hqpcbx` 若存在重复位号，请保留同目录同名的二进制 `.PcbDoc`。仅当器件位置、封装和焊盘网络全部匹配时，DSH 才会生成还原位号的只读预览副本。原文件保持不变。缺少匹配原板时沿用文件内记录。

## 源码布局

| 目录 | 内容 |
| --- | --- |
| `apps/dsh-hqpcb-lite/src` | Cordis 服务入口、工具注册和 DSH 文件预览客户端 |
| `apps/dsh-hqpcb-lite/engine` | 构建自动生成，禁止手改，不提交 |
| `apps/dsh-hqpcb-lite/scripts` | 编译资源、检查插件清单和打包 |
| `apps/dsh-hqpcb-lite/tests` | 插件、服务和 AD 预览回归测试 |
| `docs` | [维护说明](docs/development.md)和 [API 指南](docs/swagger-api-guide.md) |

`engine/package.json` 只声明 CommonJS 模块范围。它没有独立的发布名称、版本或安装步骤。打包产物不包含开发测试文件和 node_modules。
