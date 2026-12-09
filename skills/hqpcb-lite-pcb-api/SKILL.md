---
name: hqpcb-lite-pcb-api
description: >-
  Basic PCB REST APIs for hqpcb-lite: scene, metadata, components, vias, tracks,
  open/create/save. Use when editing .hqpcbx via HTTP, placing tracks/vias, or
  querying board geometry. For sessions/viewers see hqpcb-lite-session-view;
  Python see hqpcb-lite-python.
---

# PCB 基础 REST

默认 `BASE=http://127.0.0.1:18760`。坐标 / 线宽：**mm**。对象 id：**十进制字符串原样回传**。  
先 `POST /api/session` 拿 `SID`（见 `hqpcb-lite-session-view`）。

## 读

```bash
curl -sS "$BASE/api/pcb/scene?session=SID" -o scene.ndjson.gz   # 头 X-PCB-Revision
curl -sS "$BASE/api/pcb/metadata?session=SID"                   # 网络、焊盘栈、封装
curl -sS "$BASE/api/pcb/components?session=SID&ref=R&limit=50"
curl -sS "$BASE/api/pcb/vias?session=SID&limit=50"
curl -sS "$BASE/api/pcb/components/footprint?session=SID&id=<compId>"
```

亦可用 `path=/abs/board.hqpcbx` 代替 `session`（读磁盘，无草稿）。

## 写

```bash
# 走线（H/V/45°；多段 points；可选 vias[]）
curl -sS -X POST "$BASE/api/pcb/track" -H 'Content-Type: application/json' \
  -d '{"session":"SID","points":[[5,-5],[20,-5],[28,-13]],"width":0.25,"net":"GND","netId":1}'

# 过孔
curl -sS -X POST "$BASE/api/pcb/vias" -H 'Content-Type: application/json' \
  -d '{"session":"SID","action":"add","x":10,"y":-10,"net":"GND"}'
# action=move|delete + id

# 器件 place|move（side=top|bottom；可用 ref 或 id）
curl -sS -X POST "$BASE/api/pcb/components" -H 'Content-Type: application/json' \
  -d '{"session":"SID","action":"move","ref":"R1","dx":2,"angle":90,"side":"bottom"}'

# 移线推孔
curl -sS -X POST "$BASE/api/pcb/track/slide" -H 'Content-Type: application/json' \
  -d '{"session":"SID","pathId":"…","segmentId":"…","delta":0.5,"shoveVias":true}'
```

编辑进工作库；`POST /api/pcb/save` 才写回 `.hqpcbx`。SSE：`GET /api/pcb/events?session=SID&patch=1`。

## 工程文件

```bash
curl -sS -X POST "$BASE/api/pcb/open" -H 'Content-Type: application/json' \
  -d "{\"path\":\"$(pwd)/samples/04_all_basics.hqpcbx\"}"
curl -sS -X POST "$BASE/api/pcb/create" -H 'Content-Type: application/json' \
  -d '{"name":"hqpcb_demo.hqpcbx","layerCount":2,"unit":"mm"}'
curl -sS -X POST "$BASE/api/pcb/load" -H 'Content-Type: application/json' \
  -d '{"session":"SID"}'   # 或 path；可改 netlist / footprintLibraries
curl -sS -X POST "$BASE/api/pcb/save" -H 'Content-Type: application/json' \
  -d '{"session":"SID"}'
# 另存：path= 或 directory+name；exportOnly/returnText 见 openapi
```

## 相关

- 转换 / Gerber / PNG → `hqpcb-lite-export`
- 格式与字典 → `hqpcb-lite-hqpcbx`
- 演示：`python3 samples/demo_add_track.py`
