import { cellInt, cellNum, type ProjectTables } from "../../orm";
import type { Row } from "../board/boardEdit";
import { code128Runs } from "../altium/write/barcode";
import { mm } from "./gerbvCommon";

// ISO/IEC 16388，按条、空顺序从高位向低位取宽窄标记。
const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%*";
const symbols = [
  0x034,0x121,0x061,0x160,0x031,0x130,0x070,0x025,0x124,0x064,
  0x109,0x049,0x148,0x019,0x118,0x058,0x00d,0x10c,0x04c,0x01c,
  0x103,0x043,0x142,0x013,0x112,0x052,0x007,0x106,0x046,0x016,
  0x181,0x0c1,0x1c0,0x091,0x190,0x0d0,0x085,0x184,0x0c4,0x0a8,
  0x0a2,0x08a,0x02a,0x094,
];

/** Code 39 全 ASCII 模式，起止码不出现在可读注字中。 */
export function code39Runs(value: string): string {
  if (!value) return "";
  let body = "*";
  const letter = (n: number) => String.fromCharCode(65 + n);
  for (const ch of value) {
    const n = ch.charCodeAt(0);
    if (n > 127) return "";
    if (/[A-Z0-9 .-]/.test(ch)) body += ch;
    else if (n === 0) body += "%U";
    else if (n < 27) body += "$" + letter(n - 1);
    else if (n < 32) body += "%" + letter(n - 27);
    else if (n <= 47) body += "/" + letter(n - 33);
    else if (n === 58) body += "/Z";
    else if (n < 64) body += "%" + letter(n - 59 + 5);
    else if (n === 64) body += "%V";
    else if (n < 96) body += "%" + letter(n - 91 + 10);
    else if (n === 96) body += "%W";
    else if (n <= 122) body += "+" + letter(n - 97);
    else body += "%" + letter(n - 123 + 15);
  }
  return [...body + "*"].map(ch => {
    const code = symbols[alphabet.indexOf(ch)]!;
    return Array.from({length: 9}, (_, i) => code & (256 >> i) ? "2" : "1").join("");
  }).join("1");
}

/** 节点父子关系决定注字归属。没有配对的独立标签沿用普通排版。 */
export function barcodeCaptions(proj: Pick<ProjectTables, "rows">) {
  const codes = new Map(proj.rows("graphic_barcode").filter(r => cellInt(r, "showText"))
    .map(r => [String(r.id), r]));
  const byNode = new Map<string, Row>();
  const captions = new Map<string, Row>();
  if (!codes.size) return captions;
  for (const node of proj.rows("object_node")) {
    const row = codes.get(String(node.object_id));
    if (row) byNode.set(String(node.id), row);
  }
  for (const node of proj.rows("object_node")) {
    const row = byNode.get(String(node.parent_node_id));
    if (row) captions.set(String(node.object_id), row);
  }
  return captions;
}

export function barcodeLayout(code: Row, label: Row, x: number, y: number) {
  const kind = cellInt(code, "barcodeType");
  if (kind !== 1 && kind !== 2) return;
  const u = mm(cellNum(code, "originXMm")), v = mm(cellNum(code, "originYMm"));
  const a = cellNum(code, "rotationDeg") * Math.PI / 180;
  const c = Math.cos(a), s = Math.sin(a);
  const span = mm(cellNum(label, "box_width_mm"));
  const content = String(code.content);
  const bars = cellNum(code, "codeHeightMm") > 0;
  const runs = !bars ? "" : kind === 1 ? code39Runs(content) : code128Runs(content);
  if (bars && !runs) throw Error("Invalid linear barcode content");
  return { x: u, y: v, options: {
    width: mm(cellNum(code, "areaWidthMm")), height: mm(cellNum(code, "areaHeightMm")),
    left: ((x-u)*c + (y-v)*s) * (cellInt(code, "isMirrored") ? -1 : 1),
    bottom: (y-v)*c - (x-u)*s, inner: span,
    fixed: cellNum(label, "box_height_mm") > 0, code39: kind === 1, runs, reversed: !!cellInt(code, "isInverted"),
  }};
}
