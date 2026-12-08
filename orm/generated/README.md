# orm/generated — 数据字典导出物

**本目录由数据字典生成链路写入。** 当前为过渡 stub（`GENERATED-STUB`），字典接通后整目录覆盖。

| 文件 | 内容 |
|------|------|
| `HQPCBLite_Table_Initialization.sql` | 按 `-- Version` 建表。打开和新建工程时，`project_meta.dict_version` 必须与该版本一致。`npm run build` 经 `scripts/copy-runtime-assets.mjs` 拷到 `dist/orm/generated/` |
| `tableNames.ts` | `VIEW_TABLES`（装载清单）+ `GERBER_TABLES`（导出优先表） |
| `tableMeta.ts` | `TABLE_META` / `getTableMeta` / `assertColumn` 列元数据 |
| `index.ts` | 聚合导出 |

过渡再生：`npm run gen-orm-stub`（读 `samples/*.hqpcbx` 的 `begin:` 头）。

勿在业务层（`lite/src/**`）复制表名/列名；只依赖本目录导出的 API。
