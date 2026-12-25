---
name: hqpcb-lite-export
description: >-
  Convert KiCad/Altium/Allegro into .hqpcbx and export Gerber zip or PNG from
  hqpcb-lite. Use when importing foreign boards or calling /api/pcb/gerber,
  /api/pcb/png, /api/sch/png. HTML preview is in hqpcb-lite-session-view.
---

# 文档转换 · Gerber · PNG

默认 `BASE=http://127.0.0.1:18760`。HTML 单一预览见 `hqpcb-lite-session-view`。

## 转换 → `.hqpcbx`（不调用 V5 CLI）

```bash
curl -sS -X POST "$BASE/api/pcb/import/kicad" -H 'Content-Type: application/json' \
  -d '{"kicad":"/abs/board.kicad_pcb","hqpcbx":"/abs/out/board.hqpcbx","overwrite":true}'

curl -sS -X POST "$BASE/api/pcb/import/altium" -H 'Content-Type: application/json' \
  -d '{"pcbdoc":"/abs/Board.PcbDoc","hqpcbx":"/abs/out/Board.hqpcbx","overwrite":true}'
# ASCII PcbDoc 暂不支持；Allegro 见 openapi /api/pcb/import/allegro
```

成功返回带 `viewUrl` 的 `session`。

## Gerber

ORM → `@huaqiu/js-gerbv` → RS-274X / Drill zip。

```bash
curl -sS -OJ "$BASE/api/pcb/gerber?path=$(pwd)/samples/04_all_basics.hqpcbx"
curl -sS -OJ "$BASE/api/pcb/gerber?session=SID"
curl -sS -X POST "$BASE/api/pcb/gerber" -H 'Content-Type: application/json' \
  -d "{\"session\":\"SID\",\"out\":\"$(pwd)/out.gerbers.zip\"}"
```

可选 `vendor` / `exportVendor`（缺省 `kicad`；`auto` 推断）。

### PCB 下单工艺包

在当前板会话向 `POST /api/pcb/gerber` 发送 `{"session":"SID","orderPackage":"preview"}`，用实际 PCB 会话 ID 替换 SID。不要传 `out`。检查 `facts`、`files` 和 `digest`，向用户说明尺寸（mm）、铜重（oz）、缺失项和 `warnings`。需要本地文件内容时改用 `orderPackage: "open"`，每项多出 Base64 的 `data`。两次摘要不一致须重新预览，不在对话中展示文件字节。

本地生成工艺包不上传文件，后续外发前需用户明确确认。

## PNG

```bash
# PCB：layer 用层名（layer_stack.layer_name），不用 layer_id
curl -sS "$BASE/api/pcb/png?session=SID&scale=10" -o board.png
curl -sS -X POST "$BASE/api/pcb/png" -H 'Content-Type: application/json' \
  -d '{"session":"SID","layers":["Conductor1"],"out":"/tmp/c1.png","scale":10}'

# Sch：page / pageIndex / pageName
curl -sS "$BASE/api/sch/png?session=SID&pageIndex=0" -o page0.png
```

有绝对路径 `out` → JSON 落盘；否则 `image/png`。中文丝印可设 `HQPCB_FONT=/path/to.ttf`。

演示：`demo_gerbv_png.py`、`demo_sch_png.py`、`demo_add_track.py`（含 Gerber）。
