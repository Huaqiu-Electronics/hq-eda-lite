# gerbv-node

Node N-API 封装 [efa/gerbv](https://github.com/efa/gerbv) 核心导出路径（RS-274X / Excellon）。许可证 GPL-2.0-or-later。

## 布局

```text
prebuilds/<platform>-<arch>/gerbv_node.node   # CI / 本机 pack 产物
build/gerbv_node.node                         # 本地 cmake 输出
index.js                                      # 按平台加载 prebuild 或 build
```

`platform-arch` 例：`darwin-arm64`、`linux-x64`、`win32-x64`。Windows 还会拷贝 glib 等运行时 DLL 到同目录。

## 本机构建

依赖：

| 平台 | 依赖 |
|------|------|
| macOS | `brew install glib pkg-config cmake`；Node ≥ 20（含 headers） |
| Linux | `libglib2.0-dev pkg-config cmake` |
| Windows | MSVC + CMake + [vcpkg](https://vcpkg.io) `glib:x64-windows`；设 `VCPKG_ROOT` |

```bash
# 从 lite/
npm run build:native
# 或
cd native/gerbv-node && npm install && npm run build && npm run smoke
```

## CI

仓库工作流 `.github/workflows/lite-gerbv-node.yml`：

- 矩阵：`macos-14`（arm64）、`ubuntu-22.04`（x64）、`windows-2022`（x64 + vcpkg）
- 产物：`gerbv-node-<platform>-<arch>` artifact（含 `prebuilds/...`）
- `merge-prebuilds` job 汇总各平台目录，便于一次下载整包

不支持单机交叉编译到 Windows；请在对应 OS runner 上编。

## 被 lite 使用

`lite/src/export/gerbvNative.ts` 通过 `require(".../gerbv-node")`（`index.js`）加载。  
`scripts/copy-runtime-assets.mjs` 将当前平台的 `index.js` + `prebuilds/<key>/` 拷入 `dist/native/gerbv-node/`。
