---
name: hqpcb-lite-hqpcbx
description: >-
  Explain and validate HQPCB Lite .hqpcbx board files: text table format, samples,
  Python validator (validate_hqpcbx), dict_version checks, ORM table schema. Use when
  inspecting hqpcbx, checking format correctness, opening/creating boards, debugging
  工程数据损坏, project_meta, or data dictionary tables.
---

# hqpcb-lite：`.hqpcbx` 格式 / 样例 / 校验 / 表结构

## Python 格式验证器

对齐服务侧 `inspectHqpcbx`（帧头、`file:finish`、表 begin/end、列头、`project_meta.dict_version`）。

```bash
# 推荐（仓库根为 lite/）
python3 skills/hqpcb-lite-hqpcbx/scripts/validate_hqpcbx.py samples/04_all_basics.hqpcbx
python3 skills/hqpcb-lite-hqpcbx/scripts/validate_hqpcbx.py samples/*.hqpcbx --check-dictionary --json

# 或模块
PYTHONPATH=client/python python3 -m hqpcb_lite.hqpcbx_validate samples/04_all_basics.hqpcbx --strict-rows
```

| 参数 | 作用 |
|------|------|
| `--check-dictionary` | `dict_version` 必须等于 `orm/generated/HQPCBLite_Table_Initialization.sql` 的 `-- Version:` |
| `--expect-dict-version X` | 强制期望版本 |
| `--strict-rows` | 每行字段数不得多于 begin 列数（少列按默认值，与导入一致） |
| `--json` | JSON 输出；进程退出码 0=通过、1=失败 |

```python
from hqpcb_lite import validate_hqpcbx_file
r = validate_hqpcbx_file("samples/04_all_basics.hqpcbx", check_dictionary=True)
assert r.ok, r.issues
```

实现：`client/python/hqpcb_lite/hqpcbx_validate.py`（`npm run build` 拷到 `dist/client/python/`；skills 包装器从 lite/ 或 dist/ 根解析 `client/python`）。

## 格式（明文表转储）

`.hqpcbx` 是 **UTF-8 文本**，按「表」分段，不是 ZIP/SQLite 文件本体。打开时 Lite 按字典建内存 SQLite + RTree。

```text
file:hq-pcbx|version:1.0|encoding:utf-8mb4
begin:<table>|col:TYPE:default|…
<row values, | separated>
end:<table>
…
begin:project_meta|key:TEXT:''|value:TEXT:''
dict_version|1.0
end:project_meta
…
file:finish
```

要点：

- 首行：`file:hq-pcbx|version:1.0|encoding:utf-8mb4`
- 每表：`begin:表名|列头…` → 数据行 → `end:表名`
- 列头形如 `name:INTEGER:0` / `name:TEXT:''` / `name:REAL:0.0`
- 必须有 `project_meta.dict_version`（如 `1.0`）
- 必须以 `file:finish` 结束
- 长度单位在库内多为 **整数微米级 mm 表示**（与字典列 `*_mm` 一致）；REST 对外常用毫米浮点
- 对象 id 可能超过 JS 安全整数：表内保留字符串十进制，**原样回传**；超大 id 不进 RTree

## 样例（仅源码树，**不进 dist**）

| 文件 | 用途 |
|------|------|
| `samples/04_all_basics.hqpcbx` | 主样例（走线/过孔/焊盘/铜皮等） |
| `samples/work_04_all_basics.hqpcbx` | 演示脚本可写副本 |
| `samples/copper_solid_compare.hqpcbx` | 铜区相关 |
| `src/kicad/assets/empty_2layer.hqpcbx` | 空 2 层骨架（进 dist） |
| `src/kicad/assets/headers_only.hqpcbx` | 仅表头骨架（无 `file:finish` / `dict_version`，验证器应 FAIL） |

快速校验：优先跑 Python 验证器；肉眼可看：

```bash
head -1 samples/04_all_basics.hqpcbx
rg -n '^file:finish$|^dict_version\|' samples/04_all_basics.hqpcbx
```

## 打开 / 新建（服务侧校验）

服务需已启动（见 `hqpcb-lite-service`）。

```bash
# 绝对路径打开 → session + viewUrl
curl -sS -X POST "http://127.0.0.1:18760/api/pcb/open" \
  -H 'Content-Type: application/json' \
  -d "{\"path\":\"$(pwd)/samples/04_all_basics.hqpcbx\"}"

# 无磁盘路径：name + 全文 text
# curl …/api/pcb/open -d '{"name":"x.hqpcbx","text":"file:hq-pcbx|…"}'

# 新建（默认 ~/hqpcbprojects/hqpcb_demo.hqpcbx）
curl -sS -X POST "http://127.0.0.1:18760/api/pcb/create" \
  -H 'Content-Type: application/json' \
  -d '{"name":"hqpcb_demo.hqpcbx","layerCount":2,"unit":"mm"}'
```

| 结果 | 含义 |
|------|------|
| 帧头 / `file:finish` / 表未闭合 / 缺 `dict_version` | 「工程数据损坏，不能打开。」 |
| `dict_version` 与 `orm/generated/HQPCBLite_Table_Initialization.sql` 头注释 `-- Version:` **一致** | 建表、导入、建 RTree → 成功 |
| 无对应版本字典脚本或导入失败 | 「打开工程文件失败。」+ detail |

本机字典：`orm/generated/HQPCBLite_Table_Initialization.sql`（build → `dist/orm/generated/`）。当前 Version **1.0**。

会话方式：

```bash
curl -sS -X POST "http://127.0.0.1:18760/api/session" \
  -H 'Content-Type: application/json' \
  -d "{\"board\":\"$(pwd)/samples/04_all_basics.hqpcbx\"}"
```

## 数据表结构

权威 DDL：`orm/generated/HQPCBLite_Table_Initialization.sql`  
表名清单：`orm/generated/tableNames.ts`（`VIEW_TABLES` 全量装载；`GERBER_TABLES` 导出优先）  
列元数据：`orm/generated/tableMeta.ts`  
目录说明：`orm/generated/README.md`

业务代码只依赖 `orm/generated` 导出，勿手抄列名。表清单精简见 [tables.md](tables.md)。

常用表（Scene / 编辑）：

| 表 | 角色 |
|----|------|
| `project_meta` | `dict_version` 等键值 |
| `design` / `layer` / `layer_stack` | 板与层栈 |
| `objects` / `definitions` | 实例与模板 |
| `component_*` / `padstack_def` / `pad_geometry*` | 器件与焊盘 |
| `trace_path` / `trace_segment` / `via` | 走线与过孔 |
| `copper_pour*` / `area_figure*` / `line_figure*` | 铜皮与图形 |
| `constraint_*` / `designrule_*` / `netlist` / `net_node` | 约束与网表 |

过渡再生表头 stub：`npm run gen-orm-stub`（读 `samples/*.hqpcbx` 的 `begin:`）。

## Agent 检查清单

- [ ] `validate_hqpcbx.py <file> --check-dictionary` 退出码 0
- [ ] 首行 `file:hq-pcbx|version:1.0|…`
- [ ] 存在 `dict_version` 且与 SQL `-- Version:` 一致
- [ ] 存在文件级 `file:finish`，表 begin/end 成对且无重名
- [ ] `POST /api/pcb/open` 或 `/api/session` 返回 `ok` + `viewUrl`
- [ ] 改表结构只动字典生成物，不在 `src/` 复制 DDL
