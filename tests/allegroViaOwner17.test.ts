import assert from "node:assert/strict";
import test from "node:test";
import { readVias17 } from "../src/allegro/viaScan17";
import { AllegroUnits } from "../src/allegro/units";
import type { AllegroBoard } from "../src/allegro/types";

test("Native17 只按 VIA 父键排除模板，同坐标、空网和有属性的板级孔仍保留", () => {
  const board = {units:new AllegroUnits(3,1000),comps:[],nets:[],notes:[],
    copperCount:2,fpDefKeys:new Set([77])} as unknown as AllegroBoard;
  // 四条有效实例共用栈键 30，第五条实例的栈键 31 没有 0x1c 定义。
  const bytes = Buffer.alloc(440);
  // +8 引用同链记录或父键，不能据此决定过孔归属。
  [77,0,98,77].forEach((owner,i)=>{
    const at=i*80;
    bytes.writeUInt32LE(0x80120233,at);
    bytes.writeUInt32LE(i+10,at+4);
    bytes.writeUInt32LE(i===1 ? 77 : 10,at+8);
    bytes.writeUInt32LE(owner,at+12);
    bytes.writeUInt32LE(30,at+44);
  });
  // 无真实焊盘栈的记录即使落在板框内，也不能按默认直径发布。
  bytes.writeUInt32LE(0x80120233,320);
  bytes.writeUInt32LE(14,324);
  bytes.writeUInt32LE(98,332);
  bytes.writeUInt32LE(31,364);
  // 共享栈键必须能在文件尾找到对应的 0x1c 记录。
  bytes[400]=0x1c;
  bytes.writeUInt32LE(30,404);
  // 空父键及非 FDEF 父键都保持实例身份，两个定义成员均排除。
  assert.deepEqual(readVias17(board,bytes).map(v=>v.sourceKey),[11,12]);
  assert.match(board.notes[0]!,/definition_only=2/);
  assert.match(board.notes[0]!,/unresolved_pad=1/);
});
