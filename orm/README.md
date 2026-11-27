# lite/orm — 工程表 ORM（数据字典导出区）

本目录存放 **与数据字典表结构对齐** 的 Node ORM / 文本工程读写。

| 路径 | 归属 | 说明 |
|------|------|------|
| [`generated/`](./generated/) | **数据字典导出** | 表名、列元数据、行 PO 映射；**禁止长期手改** |
| [`codec/`](./codec/) | 运行时稳定层 | `.hqpcbx` 管道转义 / begin-end 帧（格式契约，非表结构） |
| [`load.ts`](./load.ts) | 薄装载器 | 调 codec + generated，产出 `ProjectTables` |

## 约定

1. 字典导出目标根目录：`lite/orm/generated/`（覆盖同名生成文件）。
2. 业务 Scene / HTTP / Gerber **不得**硬编码列名散落各处；读行经 `orm.load*` / `generated` API。
3. 手写过渡实现须落在 `generated/` 且文件头标注 `// GENERATED-STUB`；字典接通后删 stub。
4. 列权威：`getTableMeta(table)` / `TABLE_META`；过渡 stub 可由样例 `.hqpcbx` 的 `begin:` 头再生（`scripts/gen-orm-stub.mjs`）。

## 对外 API

```js
const { loadHqpcbx, getTableMeta, GERBER_TABLES } = require("../orm");
const proj = loadHqpcbx("/abs/a.hqpcbx");
proj.rows("trace_segment"); // → plain objects
getTableMeta("trace_segment").columns; // → 列元数据
```
