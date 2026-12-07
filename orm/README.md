# lite/orm — 工程表 ORM（数据字典导出区）

本目录存放 **与数据字典表结构对齐** 的 Node ORM / 文本工程读写。

| 路径 | 归属 | 说明 |
|------|------|------|
| [`generated/`](./generated/) | **数据字典导出** | 表名、列元数据、行 PO 映射；**禁止长期手改** |
| [`codec/`](./codec/) | 运行时稳定层 | `.hqpcbx` 管道转义 / begin-end 帧（格式契约，非表结构） |
| [`openHqpcbxProject.ts`](./openHqpcbxProject.ts) | 菜单打开 | 校验完整性，按 `dict_version` 执行初始化脚本，导入并建 RTree |
| [`createHqpcbxProject.ts`](./createHqpcbxProject.ts) | `POST /api/pcb/create`、`POST /api/pcb/load` | 写出新 `.hqpcbx` 并建表、导入、建 RTree。网表和封装可暂缺，还不是 `.vnt` 时只记录路径。同名工程默认沿用；`loadHqpcbxSources` 在路径有效后写入同一文件 |
| [`load.ts`](./load.ts) | 薄装载器 | 调 codec + generated，产出 `ProjectTables` |
| [`RTreeJS/`](./RTreeJS/) | 运行时空间索引 | JS RTree。同目录 C++ 为策略参照，TypeScript 为运行实现 |

## 约定

1. 字典导出目标根目录：`lite/orm/generated/`（覆盖同名生成文件）。
2. 业务 Scene / HTTP / Gerber **不得**硬编码列名散落各处；读行经 `orm.load*` / `generated` API。
3. 手写过渡实现须落在 `generated/` 且文件头标注 `// GENERATED-STUB`；字典接通后删 stub。
4. 列权威：`getTableMeta(table)` / `TABLE_META`；过渡 stub 可由样例 `.hqpcbx` 的 `begin:` 头再生（`scripts/gen-orm-stub.mjs`）。
5. 字段分隔符是 `|`。值以 `/` 开头时写成 `|/name`（例如网络名 `/12Vext`）。字段内的 `|` 写成 `\|`，`|/ ` 不是转义。

## 对外 API

```js
const { loadHqpcbx, getTableMeta, GERBER_TABLES } = require("../orm");
const proj = loadHqpcbx("/abs/a.hqpcbx");
proj.rows("trace_segment"); // → plain objects
getTableMeta("trace_segment").columns; // → 列元数据
```

## RTree 空间索引

[`RTreeJS/`](./RTreeJS/) 按同目录 C++ `RTreeDAO` 实现建树和批量写入。`.h` / `.cpp` 只作策略参照；运行代码是 TypeScript，从 `orm` 入口导出。数据库使用 `node:sqlite` 的 `DatabaseSync`，默认虚表 `hq_eda_objects_rtree`（`id, minx, maxx, miny, maxy, +layer, +net, +type, +parent, +shapetype`）。

| 文件 | 对应 C++ | 职责 |
|------|----------|------|
| [`RTreeDAO.ts`](./RTreeJS/RTreeDAO.ts) | `RTreeDAO.cpp` | 虚表 CRUD、shadow 直写与失败回退 |
| [`RTreeSQLBuilder.ts`](./RTreeJS/RTreeSQLBuilder.ts) | `RTreeSqlBuilder.cpp` | 动态 SQL 与列绑定 |
| [`RTreeStrategy.ts`](./RTreeJS/RTreeStrategy.ts) | `RTreeDAO.cpp` 中的批量策略 | upsert / 重建阈值、行合并、纯平移的包围盒传播 |

其余运行文件：`types.ts`（行与常量）、`bounds.ts`（包围盒）、`codec.ts`（节点字节序）、`pack.ts`（Morton 打包与原地改节点）、`index.ts`（对外导出）。

`id <= 0` 的行在插入或 upsert 前分配 `MAX(id)+1`，并写回调用方对象。

### 建树

- 空表 `batchInsert`：按包围盒中心的 Morton 码打包。节点与 SQLite RTree 一致：根 `nodeno = 1`，单元 24 字节（8 字节 id + 4 个 big-endian float32），坐标向外取整，避免 double 截成 float 后查询漏命中。结果直写 `_node`、`_rowid`、`_parent`。
- 打包失败：STR 排序后逐行 `INSERT`。先按 `layer`、中心 X 排序，再按约 `sqrt(n)` 条切片按 `layer`、中心 Y 排序。
- 表中已有行：只做 STR 排序后插入，不整表重建。

### 批量策略

| 操作 | 选择 | 做法 |
|------|------|------|
| 更新、upsert+delete | 操作行数 ≤ 10000 且 < 全表 50% | `INSERT OR REPLACE` |
| 更新、upsert+delete | 达到任一上限，或覆盖全表 | 先改 shadow 叶单元，并自底向上重算祖先 MBR；失败则合并后 DROP，再打包重建 |
| 批量删除 | shadow 可写 | 从叶节点摘除 id 并重算祖先盒。某个叶被摘空时，过滤全表后重建 |
| `translateObjects` | 纯平移 | 子树直接偏移；祖先按深度从深到浅，用直接子节点的盒重聚合。盒没变的祖先不写回。失败再 `batchUpdate`，仍失败才整表重建 |

原地更新把几何写在 `_node`，把 `layer` / `net` / `type` / `parent` / `shapetype` 写回 `_rowid`，放在同一事务里。平移只改包围盒。

Node 自带 SQLite 默认开启 defensive，会拒绝直接改 RTree 的 shadow 表。DAO 在写 `_node`、`_rowid`、`_parent` 期间暂时关闭 defensive，写完恢复。没有该开关的连接仍走上面的虚表回退。

### 用法

```js
const { RTreeDAO, createRTreeRow } = require("../orm");

const dao = new RTreeDAO(db); // node:sqlite DatabaseSync，表名可省略
dao.createTable();
dao.batchInsert([
  createRTreeRow({ id: 1, minx: 0, maxx: 10, miny: 0, maxy: 10, layer: 1 }),
]);
dao.selectIntersecting(0, 20, 0, 20); // 按 id 升序
dao.selectAtPoint(5, 5);              // id 与辅助列，不含几何
dao.translateObjects([1], 10, 0);     // 未传入 object_node 时内部读取
```

逻辑测试：`node --import tsx --test tests/rtree.test.ts`。
