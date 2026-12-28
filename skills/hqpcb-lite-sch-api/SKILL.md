---
name: hqpcb-lite-sch-api
description: >-
  Basic schematic REST APIs for hqpcb-lite HQSch: Altium import, scene, pins, wires, parts,
  pages, netlist, PNG. Use when placing wires/parts on .HQSch, querying mil
  coordinates, or schview data APIs. Sessions/viewers in hqpcb-lite-session-view;
  Python in hqpcb-lite-python.
---

# Sch 基础 REST

默认 `BASE=http://127.0.0.1:18760`。坐标：**mil，Y 向下**。仅 **version-4 明文 sexpr**。  
已有 `.HQSch` 用 `POST /api/session`，空白图用 `POST /api/sch/new`，Altium 工程用 `POST /api/sch/import/altium`。

## 导入 Altium 原理图

```bash
curl -sS -X POST "$BASE/api/sch/import/altium" -H 'Content-Type: application/json' \
  -d '{"schdoc":"/abs/Project.PrjPcb","hqsch":"/tmp/Project.HQSch","overwrite":false}'
```

`schdoc` 可传 `.SchDoc` 或 `.PrjPcb`。从响应的 `session.id` 获取原理图会话，`session.viewUrl` 打开 schview。只转换文件时传 `session:false`。检查 `stats.missingSheets` 确认层次子页是否齐全。

## 新建 / 场景 / 保存

```bash
curl -sS -X POST "$BASE/api/sch/new" -H 'Content-Type: application/json' \
  -d '{"path":"/tmp/untitled.HQSch","paper":"B","overwrite":true}'

curl -sS "$BASE/api/sch/scene?session=SID" -o sch-scene.json.gz   # fmt=sch-dto-1

curl -sS -X POST "$BASE/api/sch/save" -H 'Content-Type: application/json' \
  -d '{"session":"SID"}'
# 另存：加 "path":"/abs/copy.HQSch"
```

编辑只更新会话内存。文件名、已修改的页名和对应视图标题显示星号。关闭或切换会话前，AI 根据用户意图决定是否调用 POST /api/sch/save 保存整份文件。未保存的修改随会话关闭丢失，exportOnly 不会保存或清除星号。

SSE `GET /api/sch/events?session=` → `scene.reload`，schview 重拉 scene。

## 查询（出线前常用）

```bash
curl -sS "$BASE/api/sch/pins?session=SID&ref=U2&number=5"
curl -sS "$BASE/api/sch/wires?session=SID&net=-VAA"
curl -sS "$BASE/api/sch/parts?session=SID&page=PAGE1"
curl -sS "$BASE/api/sch/pages?session=SID"
curl -sS "$BASE/api/sch/symbols?session=SID&page=PAGE1"
```

多数接口有 `/api/session/{id}/pins|wires|parts|pages` 别名。

## 放置 / 删除

```bash
# 正交导线（snap_to_grid 默认 true）
curl -sS -X POST "$BASE/api/sch/wire" -H 'Content-Type: application/json' \
  -d '{"session":"SID","page":"PAGE1","points":[[100,-200],[300,-200]],"net":"NET_DEMO"}'
curl -sS -X POST "$BASE/api/sch/wire/delete" -H 'Content-Type: application/json' \
  -d '{"session":"SID","id":10000001}'

# 元件（HQSchLib / kicad_sym / cache）
curl -sS -X POST "$BASE/api/sch/part" -H 'Content-Type: application/json' \
  -d '{"session":"SID","libPath":"samples/libs/Device_R.kicad_sym","part":"R","x":400,"y":-300}'
curl -sS -X POST "$BASE/api/sch/part/delete" -H 'Content-Type: application/json' \
  -d '{"session":"SID","ref":"R99"}'

# 页
curl -sS -X POST "$BASE/api/sch/pages" -H 'Content-Type: application/json' \
  -d '{"session":"SID","schematic":"SCHEMATIC1","page":"PAGE2","paper":"B"}'
curl -sS -X POST "$BASE/api/sch/page/rename" -H 'Content-Type: application/json' \
  -d '{"session":"SID","page":"PAGE2","name":"DEMO"}'
curl -sS -X POST "$BASE/api/sch/page/delete" -H 'Content-Type: application/json' \
  -d '{"session":"SID","page":"DEMO"}'
```

连接符 / 图元 / 层次块：`/api/sch/symbol`、`/api/sch/graphic`、`/api/sch/block`（见 openapi）。

## 移动器件并核对电气连接

在可写的 `.HQSch` 副本操作。用实际会话、页面及器件标识替换示例。直接调用 REST 时，保持连线需要显式开启 `preserveConnections`。

1. 向 `POST /api/sch/connectivity` 发送 `{"session":"SID","action":"snapshot"}`，保存返回的 `token`。
2. 向 `POST /api/sch/part/move` 发送 `{"session":"SID","schematic":"SCHEMATIC1","page":"PAGE1","id":10000001,"dx":100,"dy":0,"preserveConnections":true}`。使用相对位移或绝对坐标 `x,y`，单位 mil。核对 `verification.ok` 和线端位置，冲突时不要自动退回断线移动。
3. 向 `POST /api/sch/connectivity` 发送 `{"session":"SID","action":"compare","token":"TOKEN"}`，检查 `comparison`。令牌绑定当前会话和文件，再次创建快照会替换旧基准。过期时不能用移动后的新快照证明修改前后连接一致。

## 网表 / PNG

```bash
curl -sS "$BASE/api/sch/netlist?session=SID" -o Sample.vnt
curl -sS -X POST "$BASE/api/sch/netlist" -H 'Content-Type: application/json' \
  -d "{\"session\":\"SID\",\"out\":\"$(pwd)/samples/out_netlist/Sample.vnt\"}"

curl -sS "$BASE/api/sch/png?session=SID&pageIndex=0" -o page0.png
curl -sS -X POST "$BASE/api/sch/png" -H 'Content-Type: application/json' \
  -d "{\"session\":\"SID\",\"page\":\"PAGE1\",\"out\":\"/tmp/PAGE1.png\"}"
```

HTML 预览 → `hqpcb-lite-session-view`。  
演示：`demo_hqsch_preview.py`、`demo_add_sch_wire.py`、`demo_sch_png.py`、`demo_export_sch_netlist.py`。
