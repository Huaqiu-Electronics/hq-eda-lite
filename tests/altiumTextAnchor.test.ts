import test from "node:test";
import { createTextLayout } from "../src/export/textLayout";
import { GERBER_EXPORT_PROFILES } from "../src/export/gerberExportProfile";
import assert from "node:assert/strict";
import { emptyText, fillAsciiText } from "../src/altium/asciiText";
import { parseAltiumTexts } from "../src/altium/textScan";
import { AltiumFontType, emptyAltiumBoard, type AltiumText } from "../src/altium/types";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { projectToGerberFiles } from "../src/export/toGerbv";

// 相同非零 @111 在旧记录只给反白留边，新版也能给正字框设置内距。
test("legacy TrueType frames keep their full area while knockouts retain the border", () => {
  for (const length of [232, 240, 252]) for (const inverted of [false, true]) {
    const data = Buffer.alloc(5 + length);
    data[0] = 5;
    data.writeUInt32LE(length, 1);
    const body = data.subarray(5);
    body[0] = 33;
    body[43] = body[160] = body[230] = 1;
    body[110] = body[123] = Number(inverted);
    body[132] = 3;
    body.writeInt32LE(300000, 21);
    body.writeInt32LE(70000, 111);
    body.writeInt32LE(1200000, 124);
    body.writeInt32LE(600000, 128);
    const texts: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, "ABC"]]), texts, null);
    const t = texts[0]!;
    const inset = length === 252 && !inverted ? 14 : 0;
    assert.ok(Math.abs(t.boxWidthMm - (120 - inset) * 0.0254) < 1e-9);
    assert.ok(Math.abs(t.boxHeightMm - (60 - inset) * 0.0254) < 1e-9);
    if (inverted) {
      assert.ok(t.wrapInvertedText);
      assert.ok(Math.abs(t.fmt.strokeWidthMm - 14 * 0.0254) < 1e-9);
    }
  }
});

// 只改变框标志、缓存宽度和捕捉选项。X/Y 是自由文字的落笔原点，不能再加笔宽。
function readBoth(frame: boolean, width: number, snap: boolean, font = 1, explicit = true, inset = 0, justify = 6, value = "AB") {
  const data = Buffer.alloc(257);
  data[0] = 5;
  data.writeUInt32LE(252, 1);
  const body = data.subarray(5);
  body[0] = 33;
  body.writeUInt16LE(0xffff, 7);
  body.writeInt32LE(1000000, 13);
  body.writeInt32LE(2000000, 17);
  body.writeInt32LE(400000, 21);
  body.writeUInt16LE(font, 25);
  body.writeDoubleLE(90, 27);
  body[35] = 1;
  body.writeInt32LE(100000, 36);
  body.writeInt32LE(inset * 10000, 111);
  body.writeInt32LE(width * 10000, 124);
  body.writeInt32LE(600000, 128);
  // 对齐码和缓存宽度都存在时，仅显式框标志启用框内对齐。
  body[132] = justify;
  body[230] = Number(frame);
  body[240] = Number(snap);
  // 故意令框中心偏离 X/Y，以便检出自由文字误取框中心。
  body.writeInt32LE(explicit ? 1500000 : 1000000, 244);
  body.writeInt32LE(explicit ? 1800000 : 2000000, 248);
  const texts: AltiumText[] = [];
  parseAltiumTexts(data, new Map([[0, value]]), texts, null);
  assert.equal(texts.length, 1);
  const ascii = emptyText();
  // ASCII 属性名保留源格式的 CENETER 拼写。
  const fields = new Map(Object.entries({
    LAYER: "TOPOVERLAY", TEXT: value, X: "100mil", Y: "200mil", HEIGHT: "40mil",
    INVERTEDTTTEXTBORDER: inset + "mil", WIDTH: "10mil", FONT: ["", "DEFAULT", "SANSSERIF", "SERIF"][font]!, MIRROR: "TRUE", ROTATION: "90",
    TTFINVERTEDTEXTJUSTIFY: String(justify), INVRECTWIDTH: width + "mil", INVRECTHEIGHT: "60mil",
    ADVANCESNAPPING: String(snap), MULTILINE: String(frame),
    JUSTIFICATIONCENETERX: "150mil", JUSTIFICATIONCENETERY: "180mil",
  }));
  if (!explicit) {
    fields.delete("JUSTIFICATIONCENETERX");
    fields.delete("JUSTIFICATIONCENETERY");
  }
  assert.ok(fillAsciiText(fields, ascii).ok);
  return [texts[0]!, ascii];
}

test("free stroke parameters use the explicit corner independently of cached width", () => {
  for (const snap of [true, false]) for (const width of [0, 400]) {
    for (const code of [1, 3]) for (const t of readBoth(false, width, snap, 1, true, 0, code, code === 1 ? "v'.Rev'" : ".Title")) {
      // 保留外角。旋转、镜像和字形最高点均在局部排版时一次应用。
      assert.equal(t.textBaseline, snap ? (code === 1 ? "top" : "bottom") : "baseline");
      assert.equal(t.originType, snap && code === 1 ? "top_left" : "bottom_left");
      assert.equal(Math.round(t.xMm / .0254), snap ? 150 : 100);
      assert.equal(Math.round(t.yMm / .0254), snap ? 180 : 200);
      assert.equal(t.boxWidthMm, 0);
    }
  }
});

test("all stroke frames preserve the last AU of the wrapping width", () => {
  for (const font of [1, 2, 3]) {
    // 此宽度吸附到公制网格会丢掉 5 AU，恰好装下的一行会被折断。
    for (const t of readBoth(true, 996.9336, false, font, true, 0, 4)) {
      assert.equal(Math.round(t.boxWidthMm * 10000 / 0.0254), 9969336);
    }
  }
});

for (const kind of ["stroke", "TrueType", "centered TrueType"]) {
  test(`free ${kind} anchors and positive height retain source AU before plotting`, () => {
    const data = Buffer.alloc(257);
    data[0] = 5;
    data.writeUInt32LE(252, 1);
    const body = data.subarray(5);
    body[0] = 33;
    const centered = kind === "centered TrueType";
    if (kind !== "stroke") body[43] = body[160] = 1;
    if (centered) {
      body[132] = 5;
      body[240] = 1;
      body.writeInt32LE(1000001, 244);
      body.writeInt32LE(-2000002, 248);
    }
    body.writeInt32LE(1000003, 13);
    body.writeInt32LE(-2000004, 17);
    body.writeInt32LE(400005, 21);
    body.writeUInt16LE(1, 25);
    body.writeInt32LE(100000, 36);
    const texts: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, "XY"]]), texts, null);
    assert.equal(texts.length, 1);
    const ascii = emptyText();
    assert.ok(fillAsciiText(new Map(Object.entries({
      LAYER: "TOPOVERLAY", TEXT: "XY", WIDTH: "10mil",
      ...(kind === "stroke" ? { FONT: "DEFAULT" } : { TEXTKIND: "1", USETTFONTS: "TRUE" }),
      ...(centered ? {
        TTFINVERTEDTEXTJUSTIFY: "5", ADVANCESNAPPING: "TRUE",
        JUSTIFICATIONCENETERX: "100.0001mil", JUSTIFICATIONCENETERY: "-200.0002mil",
      } : {}),
      X: "100.0003mil", Y: "-200.0004mil", HEIGHT: "40.0005mil",
    })), ascii).ok);
    for (const t of [texts[0]!, ascii]) {
      assert.ok(Math.abs(t.xMm - (centered ? 2.54000254 : 2.54000762)) < 1e-12);
      assert.ok(Math.abs(t.yMm + (centered ? 5.08000508 : 5.08001016)) < 1e-12);
      assert.ok(Math.abs(t.heightMm - 1.0160127) < 1e-12);
    }
  });
}

test("both source axes survive reopening and only a complete AU origin enables stroke plotting", () => {
  const board = emptyAltiumBoard();
  board.copperCount = 2;
  // 两个源坐标均落在图纸的零毫米格上，不能从毫米字段反推它们。
  Object.assign(board.sheet, { valid: true, xMm: 0, yMm: 0, originAu: { x: -1, y: 0 } });
  board.texts.push(readBoth(false, 0, false)[0]!);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(board, edit);
  const saved = new BoardEdit(edit.serialize());
  const meta = saved.rows("project_meta");
  assert.equal(meta.find(r => r.key === "altium_origin_x_au")?.value, "-1");
  assert.equal(meta.find(r => r.key === "altium_origin_y_au")?.value, "0");
  function silk(axes: typeof meta) {
    const project = { path: "", kind: "hqpcbx", rows: (name: string) => name === "project_meta" ? axes : saved.rows(name),
      tableNames: () => [], stepBlob: () => null };
    return String(projectToGerberFiles(project, { vendor: "altium" }).files.find(f => f.name === "SilkTop.GTO")!.data);
  }
  const old = silk(meta.filter(r => !String(r.key).startsWith("altium_origin_")));
  assert.notEqual(silk(meta), old);
  assert.equal(silk(meta.filter(r => r.key !== "altium_origin_y_au")), old);
  for (const value of ["", "0.5", "2147483648"]) {
    assert.equal(silk(meta.map(r => r.key === "altium_origin_y_au" ? { ...r, value } : r)), old);
  }
});

test("free stroked text ignores cached box width and stored justification center", () => {
  for (const width of [20, 400]) for (const snap of [false, true]) {
    for (const t of readBoth(false, width, snap)) {
      assert.deepEqual([t.xMm, t.yMm, t.boxWidthMm, t.textAlign], [2.54, 5.08, 0, "left"]);
    }
  }
});

test("a declared frame keeps its explicit justification center independent of snapping", () => {
  for (const snap of [false, true]) for (const t of readBoth(true, 400, snap)) {
    assert.deepEqual([t.xMm, t.yMm, t.boxWidthMm, t.textAlign], [3.81, 4.572, 10.16, "center"]);
  }
});

test("TrueType top right uses the full frame despite a stored inverted border", () => {
  // 231 字节文本有框标志，没有显式捕捉中心。源框宽 100mil，残留边距 20mil。
  const data = Buffer.alloc(236);
  data[0] = 5;
  data.writeUInt32LE(231, 1);
  const body = data.subarray(5);
  body[0] = 33;
  body[43] = 1;
  body.writeInt32LE(400000, 21);
  body.writeInt32LE(200000, 111);
  body.writeInt32LE(1000000, 124);
  body.writeInt32LE(600000, 128);
  body[132] = 7;
  body[230] = 1;
  const texts: AltiumText[] = [];
  parseAltiumTexts(data, new Map([[0, "AB"]]), texts, null);
  const ascii = emptyText();
  assert.ok(fillAsciiText(new Map(Object.entries({
    LAYER: "TOPOVERLAY", TEXT: "AB", X: "0mil", Y: "0mil", HEIGHT: "40mil",
    TEXTKIND: "1", USETTFONTS: "TRUE", MULTILINE: "TRUE", TTFINVERTEDTEXTJUSTIFY: "7",
    INVRECTWIDTH: "100mil", INVRECTHEIGHT: "60mil",
  })),ascii).ok);
  for (const t of [texts[0]!,ascii]) {
    assert.equal(t.originType,"top_right");
    assert.ok(Math.abs(t.xMm-2.54)<1e-12 && Math.abs(t.yMm-1.524)<1e-12);
  }
});

test("bottom-center stroke frames rotate and mirror about their declared midpoint", () => {
  // 镜像后旋转 90°，底边的法向笔宽映射到板 -X，沿框方向的半宽映射到板 -Y。
  for (const face of [2, 3]) for (const snap of [false, true]) {
    for (const width of [40, 400]) {
      for (const t of readBoth(true, width, snap, face, false)) {
        assert.equal(t.fmt.strokeFont, face);
        assert.deepEqual([t.textAlign, t.textBaseline, t.originType], ["center", "bottom", "bottom_center"]);
        assert.ok(Math.abs(t.xMm - (2.54 - 0.254)) < 1e-9);
        assert.ok(Math.abs(t.yMm - (5.08 - width * 0.0254 / 2)) < 1e-9);
      }
      // 显式给出锚点时只需法向内距，不得叠加框宽。
      for (const t of readBoth(true, width, snap, face, true)) {
        assert.ok(Math.abs(t.xMm - (3.81 - 0.254)) < 1e-9);
        assert.ok(Math.abs(t.yMm - 4.572) < 1e-9);
      }
    }
  }
});

test("unframed centered TrueType stores the explicit anchor regardless of cached ink dimensions", () => {
  for (const snap of [false, true]) for (const present of [false, true]) {
    const data = Buffer.alloc(257);
    data[0] = 5;
    data.writeUInt32LE(252, 1);
    const body = data.subarray(5);
    body[0] = 33;
    body[43] = 1;
    // 长记录的扩展区会覆盖首段字体类型，两个字段都按 TrueType 写入。
    body[160] = 1;
    body[132] = 5;
    body[240] = Number(snap);
    body.writeInt32LE(1000000, 13);
    body.writeInt32LE(2000000, 17);
    body.writeInt32LE(400000, 21);
    body.writeInt32LE(3000000, 124);
    body.writeInt32LE(123457, 128);
    body.writeInt32LE(0, 244);
    body.writeInt32LE(1800000, 248);
    // 短记录仅含中心 X，不能把缺省的 Y 当作零。
    const bytes = present ? data : data.subarray(0, 253);
    bytes.writeUInt32LE(bytes.length - 5, 1);
    const texts: AltiumText[] = [];
    parseAltiumTexts(bytes, new Map([[0, "AB"]]), texts, null);
    const ascii = emptyText();
    const props = new Map(Object.entries({
      LAYER: "TOPOVERLAY", TEXT: "AB", X: "100mil", Y: "200mil", HEIGHT: "40mil",
      USETTFONTS: "TRUE", TEXTKIND: "1", TTFINVERTEDTEXTJUSTIFY: "5",
      ADVANCESNAPPING: String(snap), INVRECTWIDTH: "300mil", INVRECTHEIGHT: "12.3457mil",
      JUSTIFICATIONCENETERX: "0mil",
    }));
    // 与二进制默认值 0 对应的元件文字不作为独立基线字参与尺寸核验。
    props.set("COMPONENT", "0");
    if (present) props.set("JUSTIFICATIONCENETERY", "180mil");
    assert.ok(fillAsciiText(props, ascii).ok);
    for (const t of [texts[0]!, ascii]) {
      assert.deepEqual([t.boxWidthMm, t.boxHeightMm], [0, 0]);
      // 墨区保留源 AU 的精度，不改变九点锚点，也不产生折行框。
      assert.deepEqual(t.inkSize, present && snap
        ? { widthMm: 300 * 0.0254, heightMm: 12.3457 * 0.0254 } : undefined);
      assert.deepEqual([t.xMm, t.yMm, t.textAlign, t.textBaseline], present && snap
        ? [0, 4.572, "center", "middle"] : [2.54, 5.08, "left", "baseline"]);
    }
  }
});

test("free TrueType bottom center uses the fixed margin along the rotated normal", () => {
  for (const code of [5, 6]) {
    const data = Buffer.alloc(257);
    data[0] = 5;
    data.writeUInt32LE(252, 1);
    const body = data.subarray(5);
    body[0] = 33;
    body[43] = body[160] = body[240] = body[35] = 1;
    body[132] = code;
    body.writeInt32LE(400000, 21);
    body.writeDoubleLE(90, 27);
    body.writeInt32LE(118110, 111);
    body.writeInt32LE(1000000, 244);
    body.writeInt32LE(2000000, 248);
    const rows: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, "AB"]]), rows, null);
    const ascii = emptyText();
    assert.ok(fillAsciiText(new Map(Object.entries({
      LAYER: "TOPOVERLAY", TEXT: "AB", TEXTKIND: "1", HEIGHT: "40mil", ROTATION: "90", MIRROR: "TRUE",
      X: "0mil", Y: "0mil", TTFINVERTEDTEXTJUSTIFY: String(code), ADVANCESNAPPING: "TRUE",
      JUSTIFICATIONCENETERX: "100mil", JUSTIFICATIONCENETERY: "200mil", TEXTBORDERMARGIN: "11.811mil",
    })), ascii).ok);
    // 镜像不翻转局部纵轴。中点不内缩，底边的正向法线转到负 X。
    for (const t of [rows[0]!, ascii]) {
      assert.ok(Math.abs(t.xMm - (code === 6 ? 2.2400006 : 2.54)) < 1e-10);
      assert.deepEqual([t.yMm, t.boxWidthMm, t.boxHeightMm], [5.08, 0, 0]);
    }
  }
});

test("baseline ink dimensions do not create a frame or move a free label", () => {
  for (const grouped of [false, true]) {
    const data = Buffer.alloc(257);
    data[0] = 5;
    data.writeUInt32LE(252, 1);
    const body = data.subarray(5);
    body[0] = 2;
    body.writeUInt16LE(65535, 7);
    body[43] = body[160] = 1;
    body[132] = 5;
    body.writeInt32LE(1000000, 13);
    body.writeInt32LE(2000000, 17);
    body.writeInt32LE(400000, 21);
    body.writeInt32LE(Number(grouped), 119);
    body.writeInt32LE(1300001, 124);
    body.writeInt32LE(350003, 128);
    const rows: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, "AB"]]), rows, null);
    const ascii = emptyText();
    // 关闭高级捕捉后 ASCII 没有中心坐标，二进制仍有两个缓存字段。
    assert.ok(fillAsciiText(new Map(Object.entries({
      LAYER: "MID1", TEXT: "AB", X: "100mil", Y: "200mil", HEIGHT: "40mil", TEXTKIND: "1",
      TTFINVERTEDTEXTJUSTIFY: "5", ADVANCESNAPPING: "FALSE", UNIONINDEX: String(Number(grouped)),
      INVRECTWIDTH: "130.0001mil", INVRECTHEIGHT: "35.0003mil",
    })), ascii).ok);
    for (const t of [rows[0]!, ascii]) {
      assert.deepEqual([t.xMm, t.yMm, t.textBaseline, t.boxWidthMm], [2.54, 5.08, "baseline", 0]);
      assert.deepEqual(t.inkSize, grouped ? undefined :
        { widthMm: 130.0001 * 0.0254, heightMm: 35.0003 * 0.0254 });
    }
  }
});

test("free inverted TrueType retains the source baseline and its separate lower-left corner", () => {
  // Include a zero coordinate in the corner and a non-symmetric baseline offset.
  const data = Buffer.alloc(257);
  data[0] = 5;
  data.writeUInt32LE(252, 1);
  const body = data.subarray(5);
  body[0] = 33;
  body[43] = body[160] = 1;
  body[110] = body[123] = 1;
  body[132] = 3;
  body.writeInt32LE(50001, 13);
  body.writeInt32LE(260002, 17);
  body.writeInt32LE(400003, 21);
  body.writeInt32LE(1000004, 124);
  body.writeInt32LE(600005, 128);
  body.writeInt32LE(200006, 248);
  const texts: AltiumText[] = [];
  parseAltiumTexts(data, new Map([[0, "g"]]), texts, null);
  const ascii = emptyText();
  assert.ok(fillAsciiText(new Map(Object.entries({
    LAYER: "TOPOVERLAY", TEXT: "g", X: "5.0001mil", Y: "26.0002mil", HEIGHT: "40.0003mil",
    TEXTKIND: "1", USETTFONTS: "TRUE", INVERTED: "TRUE", USEINVERTEDRECTANGLE: "TRUE",
    TTFINVERTEDTEXTJUSTIFY: "3", INVRECTWIDTH: "100.0004mil", INVRECTHEIGHT: "60.0005mil",
    JUSTIFICATIONCENETERX: "0mil", JUSTIFICATIONCENETERY: "20.0006mil",
  })), ascii).ok);
  for (const t of [texts[0]!, ascii]) {
    assert.equal(t.textBaseline, "baseline");
    const au = (mm: number) => Math.round(mm * 10000 / 0.0254);
    assert.deepEqual([t.xMm, t.yMm, t.heightMm, t.boxOrigin!.xMm, t.boxOrigin!.yMm,
      t.boxWidthMm, t.boxHeightMm].map(au), [50001, 260002, 400003, 0, 200006, 1000004, 600005]);
  }
  // 基线和捕捉点重合时，边距来自原始 AU，不能由文字宽度反推。
  body.writeInt32LE(50001, 244);
  body.writeInt32LE(260002, 248);
  body.writeInt32LE(200000, 111);
  const coincident: AltiumText[] = [];
  parseAltiumTexts(data, new Map([[0, "g"]]), coincident, null);
  assert.deepEqual(coincident[0]!.boxOrigin, { xMm: coincident[0]!.xMm, yMm: coincident[0]!.yMm });
  const source = {
    LAYER: "TOPOVERLAY", TEXT: "g", X: "5.0001mil", Y: "26.0002mil", HEIGHT: "40.0003mil",
    TEXTKIND: "1", USETTFONTS: "TRUE", INVERTED: "TRUE", USEINVERTEDRECTANGLE: "TRUE",
    TTFINVERTEDTEXTJUSTIFY: "3", INVRECTWIDTH: "100mil", INVRECTHEIGHT: "60mil",
    INVERTEDTTTEXTBORDER: "20mil",
  };
  // ASCII 缺少框角与明确写在板原点是两种输入，后者必须保持绝对坐标。
  const missing = emptyText(), atZero = emptyText();
  assert.ok(fillAsciiText(new Map(Object.entries(source)), missing).ok);
  assert.deepEqual(missing.boxOrigin, { xMm: missing.xMm, yMm: missing.yMm });
  assert.equal(Math.round(missing.fmt.strokeWidthMm / 0.00000254), 200000);
  assert.ok(fillAsciiText(new Map(Object.entries({...source,
    JUSTIFICATIONCENETERX: "0mil", JUSTIFICATIONCENETERY: "0mil" })), atZero).ok);
  assert.deepEqual(atZero.boxOrigin, { xMm: 0, yMm: 0 });
  assert.equal(Math.round(coincident[0]!.fmt.strokeWidthMm * 10000 / 0.0254), 200000);
  body.writeInt32LE(0, 111);
  // 零边距时仍保留重合锚点，防止后续排版引入默认笔宽。
  const flush: AltiumText[] = [];
  parseAltiumTexts(data, new Map([[0, "g"]]), flush, null);
  assert.equal(Math.round(flush[0]!.boxOrigin!.xMm * 10000 / 0.0254), 50001);
});

test("old Texts6 preserves declared bounds only for multiline strokes without a frame byte", () => {
  function read(value: string, size = 230, font = 0) {
    const data = Buffer.alloc(5 + size);
    data[0] = 5;
    data.writeUInt32LE(size, 1);
    const body = data.subarray(5);
    body[0] = 34;
    body[43] = body[160] = font;
    body.writeInt32LE(400000, 21);
    body.writeInt32LE(50000, 36);
    body.writeInt32LE(1200000, 124);
    body.writeInt32LE(600000, 128);
    body[132] = 3;
    const rows: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, value]]), rows, null);
    return [rows[0]!.boxWidthMm, rows[0]!.boxHeightMm];
  }
  // A terminating CR still belongs to the source paragraph.
  for (const s of ["IN\r", "A\nB", "X\r\nY"]) assert.deepEqual(read(s), [3.048, 1.524]);
  assert.deepEqual(read("IN"), [0, 0]);
  assert.deepEqual(read("IN\r", 230, 1), [0, 0]);
  // A newer explicit free-text flag supersedes the old layout.
  assert.deepEqual(read("IN\r", 252), [0, 0]);
});

test("a paragraph uses the same face grid but cannot supply a single-line measurement", () => {
  const board = emptyAltiumBoard();
  for (const value of ["Front\nBack", "Ref"]) {
    const t = emptyText();
    t.text = value;
    t.fontFamily = "Open Sans";
    t.fmt.fontType = AltiumFontType.TrueType;
    t.heightMm = 2.54;
    if (value.includes("\n")) {
      t.boxWidthMm = 12;
      t.boxHeightMm = 8;
    } else t.inkSize = { widthMm: 2, heightMm: 1 };
    board.texts.push(t);
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(board, edit);
  const saved = new BoardEdit(edit.serialize());
  const proj = { path: "", kind: "hqpcbx", rows: (name: string) => name === "project_meta"
    ? ["x", "y"].map(axis => ({key:"altium_origin_" + axis + "_au", value:"0"})) : saved.rows(name),
    tableNames: () => [], stepBlob: () => null };
  const labels = saved.rows("graphic_label");
  const layout = createTextLayout(proj, labels, new Map(), GERBER_EXPORT_PROFILES.altium);
  const groups = labels.map(label => layout(label, {source:"altium"}, false).textOpts.altiumFaceGroup);
  // The paragraph reads the board-wide face, but never measures its own wrapping box.
  assert.deepEqual(groups[0]?.map(t => t.text), ["Ref"]);
  assert.deepEqual(groups[1], groups[0]);

  // Put a second free label of the same size on another film. It can inform the
  // paragraph but neither free label can change the other's device grid.
  const other = { ...labels[1]!, id: "other", layer_id: "1001", text: "Mask", is_mirrored: "1" };
  const same = { ...labels[1]!, id: "same", text: "Top" };
  const rows = [...labels, other, same];
  const render = createTextLayout(proj, rows, new Map(), GERBER_EXPORT_PROFILES.altium);
  const options = rows.map(row => render(row, {source:"altium"}, false).textOpts);
  assert.deepEqual(options[0]?.altiumFaceGroup?.map(t => t.text), ["Ref", "Mask", "Top"]);
  for (const key of ["altiumFaceGroup", "altiumInkGroup"] as const) {
    assert.deepEqual(options[1]?.[key]?.map(t => t.text), ["Ref", "Top"]);
    assert.deepEqual(options[2]?.[key]?.map(t => t.text), ["Mask"]);
    assert.equal(options[3]?.[key], options[1]?.[key]);
  }
  // 同字族、字号和层的不同样式可有不同字形。合成样式仍需保留原有宽高。
  const styles = [same, { ...same, id: "b", is_bold: "1" }, { ...same, id: "i", is_italic: "1" }];
  const styled = createTextLayout(proj, styles, new Map(), GERBER_EXPORT_PROFILES.altium);
  const opts = styles.map(t => styled(t, {source:"altium"}, false).textOpts);
  assert.deepEqual(opts.map(t => t.altiumInkGroup?.length), [1, 1, 1]);
  assert.equal(opts[0]?.inkSize, "auto");
  assert.deepEqual(opts[1]?.inkSize, { width: 2, height: 1 });
  // 基线字须按同层同字面跨字号核验。框和左下锚点不能向该组提供尺寸。
  const baseline = [
    { ...same, id: "title", text_baseline: "baseline", font_size_mm: "3048000" },
    { ...same, id: "name", text: "Name", text_baseline: "baseline" },
    { ...other, text_baseline: "baseline" }, ...labels,
  ];
  const draw = createTextLayout(proj, baseline, new Map(), GERBER_EXPORT_PROFILES.altium);
  const faces = baseline.map(row => draw(row, {source:"altium"}, false).textOpts.altiumFaceGroup);
  assert.equal(faces[0], faces[1]);
  assert.deepEqual(faces[0]?.map(t => [t.text, t.size]), [["Top", 1200000], ["Name", 1000000]]);
  assert.deepEqual(faces[2]?.map(t => t.text), ["Mask"]);
  assert.deepEqual(faces[3]?.map(t => t.text), ["Ref"]);
});

test("inverted free text without a saved corner retains the baseline, even when rotated", () => {
  for (const code of [1, 3]) {
    const data = Buffer.alloc(245);
    data[0] = 5;
    data.writeUInt32LE(240, 1);
    const b = data.subarray(5);
    b[0] = 33;
    b[43] = b[110] = b[123] = b[160] = 1;
    b[132] = code;
    b.writeDoubleLE(90, 27);
    for (const [offset, value] of [[13,123456],[17,654321],[21,400000],[111,70001],[124,2000000],[128,800000]] as const) {
      b.writeInt32LE(value, offset);
    }
    const rows: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, "Ag"]]), rows, null);
    const t = emptyText();
    assert.ok(fillAsciiText(new Map(Object.entries({
      TEXT: "Ag", LAYER: "TOPOVERLAY", TEXTKIND: "1", USETTFONTS: "TRUE",
      ROTATION: "90", X: "12.3456mil", Y: "65.4321mil", HEIGHT: "40mil", INVERTED: "TRUE",
      USEINVERTEDRECTANGLE: "TRUE", INVERTEDTTTEXTBORDER: "7.0001mil", TTFINVERTEDTEXTJUSTIFY: String(code),
      INVRECTWIDTH: "200mil", INVRECTHEIGHT: "80mil",
    })), t).ok);
    for (const item of [t, rows[0]!]) {
      assert.equal(item.textBaseline, "baseline");
      assert.deepEqual(item.boxOrigin, {xMm:item.xMm, yMm:item.yMm});
      assert.equal(Math.round(item.fmt.strokeWidthMm / 0.00000254), 70001);
    }
    // An explicit fixed frame has its own alignment and must not inherit this interpretation.
    b[230] = 1;
    parseAltiumTexts(data, new Map([[0, "Ag"]]), rows, null);
    assert.notEqual(rows[1]!.textBaseline, "baseline");
  }
});

test("explicit zero stroke height stays distinct from an absent ASCII height", () => {
  const props = new Map(Object.entries({ LAYER: "TOPOVERLAY", TEXT: "R6", HEIGHT: "0mil" }));
  const t = emptyText();
  assert.ok(fillAsciiText(props, t).ok);
  assert.equal(t.heightMm, 0);
  props.delete("HEIGHT");
  assert.ok(fillAsciiText(props, t).ok);
  assert.equal(t.heightMm, 1);
});

test("a free negative label follows its baseline and border instead of the saved text extent", () => {
  // Texts6 保留与落点重合的 JC，ASCII 无 JC。两者的缓存框宽故意不同。
  for (const margin of [0, 4]) {
    const data = Buffer.alloc(257);
    data[0] = 5;
    data.writeUInt32LE(252, 1);
    const b = data.subarray(5);
    b[0] = 33;
    b[43] = b[160] = b[110] = b[123] = 1;
    b[132] = 5;
    b.writeDoubleLE(90, 27);
    for (const offset of [13, 244]) b.writeInt32LE(1000000, offset);
    for (const offset of [17, 248]) b.writeInt32LE(2000000, offset);
    b.writeInt32LE(400000, 21);
    b.writeInt32LE(margin * 10000, 111);
    b.writeInt32LE(3000000, 124);
    b.writeInt32LE(300000, 128);
    const rows: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, "REV"]]), rows, null);
    const ascii = emptyText();
    const attrs = new Map(Object.entries({
      LAYER: "TOPOVERLAY", TEXT: "REV", ROTATION: "90", X: "100mil", Y: "200mil", HEIGHT: "40mil",
      USETTFONTS: "TRUE", TEXTKIND: "1", INVERTED: "TRUE", USEINVERTEDRECTANGLE: "TRUE",
      INVRECTWIDTH: "125mil", INVRECTHEIGHT: "30mil", TTFINVERTEDTEXTJUSTIFY: "5",
      INVERTEDTTTEXTBORDER: margin + "mil",
    }));
    assert.ok(fillAsciiText(attrs, ascii).ok);
    for (const text of [rows[0]!, ascii]) {
      assert.deepEqual([text.textAlign, text.textBaseline], ["left", "baseline"]);
      assert.deepEqual([text.xMm, text.yMm, text.angleDeg], [2.54, 5.08, 90]);
      assert.deepEqual([text.inverted, text.invertedRect], [true, false]);
      assert.deepEqual([text.boxWidthMm, text.boxHeightMm], [0, 0]);
      assert.ok(Math.abs(text.fmt.strokeWidthMm - 2 * margin * 0.0254) < 1e-12);
    }
    // 对应的正式框仍以声明的尺寸及中心对齐，边距不能改写它。
    attrs.set("MULTILINE", "TRUE");
    const fixed = emptyText();
    assert.ok(fillAsciiText(attrs, fixed).ok);
    assert.equal(fixed.invertedRect, true);
    assert.equal(fixed.textBaseline, "middle");
    assert.equal(fixed.boxWidthMm, 3.175);
    b[230] = 1;
    const framed: AltiumText[] = [];
    parseAltiumTexts(data, new Map([[0, "REV"]]), framed, null);
    for (const t of [fixed, framed[0]!]) {
      assert.equal(t.wrapInvertedText, true);
      assert.ok(Math.abs(t.fmt.strokeWidthMm - 2 * margin * 0.0254) < 1e-12);
    }
    // 固定矩形即使带有旧边距字段也不能自动改行。
    attrs.set("BORDERSPACETYPE", "1");
    const legacy = emptyText();
    assert.ok(fillAsciiText(attrs, legacy).ok);
    b[231] = 1;
    parseAltiumTexts(data, new Map([[0, "REV"]]), framed, null);
    assert.ok(!legacy.wrapInvertedText && !framed.at(-1)!.wrapInvertedText);
  }
});

test("free TrueType ink has a separate size and lower left anchor in both encodings", () => {
  // 左下角落在板原点，基线高于它。刻意让字号、墨区和实际框使用不同的量。
  for (const mode of ["free", "frame", "union", "single", "surrogate", "margin", "rotated", "mirror", "legacy", "component"]) {
    const data = Buffer.alloc(257);
    data[0] = 5;
    data.writeUInt32LE(252, 1);
    const b = data.subarray(5);
    b[0] = 33;
    b[43] = b[160] = 1;
    b[132] = 3;
    b[240] = mode === "legacy" ? 0 : 1;
    b[230] = mode === "frame" ? 1 : 0;
    // 使用源文件的组件空值，区分自由文字和第零号组件。
    b.writeUInt16LE(mode === "component" ? 0 : 0xffff, 7);
    b.writeInt32LE(20000, 17);
    b.writeInt32LE(400001, 21);
    b.writeDoubleLE(mode === "rotated" ? 90 : 0, 27);
    b[35] = mode === "mirror" ? 1 : 0;
    b.writeInt32LE(mode === "margin" ? 10000 : 0, 111);
    b.writeInt32LE(mode === "union" ? 2 : 0, 119);
    b.writeInt32LE(1200001, 124);
    b.writeInt32LE(300001, 128);
    const rows: AltiumText[] = [];
    // 两个 UTF-16 单元可能是一个补充平面的码点，也可能是有字距的两个字符。
    const value = mode === "single" ? "A" : mode === "surrogate" ? "𠀀" : "Ab";
    parseAltiumTexts(data, new Map([[0, value]]), rows, null);
    const ascii = emptyText();
    const attrs = new Map(Object.entries({
      LAYER: "TOPOVERLAY", TEXT: value, TEXTKIND: "1", X: "0mil", Y: "2mil", HEIGHT: "40.0001mil",
      ADVANCESNAPPING: String(mode !== "legacy"), TTFINVERTEDTEXTJUSTIFY: "3",
      JUSTIFICATIONCENETERX: "0mil", JUSTIFICATIONCENETERY: "0mil",
      MIRROR: String(mode === "mirror"), ROTATION: mode === "rotated" ? "90" : "0", COMPONENT: mode === "component" ? "0" : "",
      MULTILINE: String(mode === "frame"), UNIONINDEX: mode === "union" ? "2" : "0",
      TEXTBORDERMARGIN: mode === "margin" ? "1mil" : "0mil",
      INVRECTWIDTH: "120.0001mil", INVRECTHEIGHT: "30.0001mil",
    }));
    assert.ok(fillAsciiText(attrs, ascii).ok);
    for (const t of [rows[0]!, ascii]) {
      if (mode !== "free" && mode !== "rotated" && mode !== "mirror") {
        // 联合只保留捕捉点，不用显示矩形约束自然字距。旧记录则沿用基线。
        if (mode === "union" || mode === "single" || mode === "surrogate") {
          assert.equal(t.text, value);
          assert.deepEqual([t.xMm, t.yMm, t.textBaseline], [0, 0, "bottom"]);
          assert.equal(t.heightMm, 40.0001 * 0.0254);
        }
        if (mode === "legacy") assert.deepEqual([t.yMm, t.textBaseline], [0.0508, "baseline"]);
        assert.equal(t.inkSize, undefined, mode);
        continue;
      }
      // 自由墨区不创建排版框。零值捕捉点与缺失值必须分开处理。
      assert.deepEqual([t.xMm, t.yMm, t.boxWidthMm, t.boxHeightMm], [0, 0, 0, 0]);
      // 多出的一个 AU 不能在导入时被吸附到整 mil，否则跨标签网格校验会失真。
      assert.equal(t.inkSize!.widthMm, 120.0001 * 0.0254);
      assert.equal(t.inkSize!.heightMm, 30.0001 * 0.0254);
      assert.equal(t.heightMm, 40.0001 * 0.0254);
      assert.equal(t.mirrored, mode === "mirror");
    }
    attrs.delete("JUSTIFICATIONCENETERY");
    const incomplete = emptyText();
    assert.ok(fillAsciiText(attrs, incomplete).ok);
    assert.equal(incomplete.inkSize, undefined);
  }
});

test("bottom center uses the declared axes, even for a mirrored quarter turn", () => {
  const attrs = new Map(Object.entries({
    LAYER: "BOTTOMSOLDER", TEXT: "g", TEXTKIND: "1", USETTFONTS: "TRUE",
    X: "200mil", Y: "110mil", HEIGHT: "100mil", ADVANCESNAPPING: "TRUE",
    MIRROR: "TRUE", ROTATION: "270", TTFINVERTEDTEXTJUSTIFY: "6",
    JUSTIFICATIONCENETERX: "0mil", JUSTIFICATIONCENETERY: "80mil",
    INVRECTWIDTH: "180mil", INVRECTHEIGHT: "90mil",
  }));
  const text = emptyText();
  assert.ok(fillAsciiText(attrs, text).ok);
  assert.deepEqual([text.xMm, text.yMm, text.textAlign, text.textBaseline],
    [0, 2.032, "center", "bottom"]);
  assert.equal(text.inkSize, undefined);
  // 缺少任一轴都不能拼接存储落笔点与高级捕捉点。
  attrs.delete("JUSTIFICATIONCENETERY");
  const noAxis = emptyText();
  assert.ok(fillAsciiText(attrs, noAxis).ok);
  assert.equal(noAxis.xMm, 5.08);
  assert.equal(noAxis.textAlign, "left");
});

test("free upright AD text uses natural ink at the anchor after reopening", () => {
  function silk(mirror: boolean, width: number, size: number, bold = false) {
    const board = emptyAltiumBoard();
    const text = emptyText();
    text.text = "Agy";
    text.fontFamily = "Open Sans";
    text.fmt.bold = bold;
    text.fmt.fontType = AltiumFontType.TrueType;
    text.mirrored = mirror;
    text.heightMm = size;
    // 模拟另一个显示设备保存了不同的宽高。编辑用的缓存仍可回读。
    if (width) text.inkSize = { widthMm: width, heightMm: 0.4 };
    board.texts.push(text);
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const saved = new BoardEdit(edit.serialize());
    assert.equal(Number(saved.rows("graphic_label")[0]!.text_width_mm || 0), width * 1e6);
    const project = { path: "", kind: "hqpcbx", rows: (name: string) => saved.rows(name),
      tableNames: () => [], stepBlob: () => null };
    const { files } = projectToGerberFiles(project, { vendor: "altium" });
    const plot = String(files.find(f => f.name === "SilkTop.GTO")!.data);
    assert.match(plot, /G36[*]/);
    return plot;
  }
  for (const mirror of [true, false]) {
    const reference = silk(mirror, 0, 2);
    assert.equal(silk(mirror, 8, 2), reference);
    // 字号仍应控制轮廓，即使两条记录显示框完全一样。
    assert.notEqual(silk(mirror, 8, 3), reference);
    // 粗体不能套用普通字面的度量约束，保持既有的墨区约束。
    assert.notEqual(silk(mirror, 8, 2, true), silk(mirror, 0, 2, true));
  }
});

test("a lone carriage return is stored as a line break", () => {
  const ascii = emptyText();
  fillAsciiText(new Map(Object.entries({
    LAYER: "TOPOVERLAY", TEXT: "\rStatus", X: "100mil", Y: "200mil", HEIGHT: "78.7402mil",
    FONT: "DEFAULT", USETTFONTS: "TRUE", FONTNAME: "Arial",
  })), ascii);
  assert.equal(ascii.text, "\nStatus");
  const data = Buffer.alloc(257);
  data[0] = 5;
  data.writeUInt32LE(252, 1);
  data[5] = 33;
  data.writeInt32LE(1000000, 18);
  data.writeInt32LE(2000000, 22);
  data.writeInt32LE(400000, 26);
  const texts: AltiumText[] = [];
  parseAltiumTexts(data, new Map([[0, "\rStatus"]]), texts, null);
  assert.equal(texts[0]?.text, "\nStatus");
});

test("a whitespace inverted TrueType rectangle is kept and stroke inverted labels stay positive", () => {
  const data = Buffer.alloc(257);
  data[0] = 5;
  data.writeUInt32LE(252, 1);
  const body = data.subarray(5);
  body[0] = 33;
  body.writeInt32LE(90400002, 13);
  body.writeInt32LE(23020000, 17);
  body.writeInt32LE(1574803, 21);
  body.writeDoubleLE(90, 27);
  body[110] = 1;
  body[123] = 1;
  body.writeInt32LE(4435236, 124);
  body.writeInt32LE(893754, 128);
  body[132] = 5;
  body[160] = 1;
  body[230] = 1;
  const blank: AltiumText[] = [];
  parseAltiumTexts(data, new Map([[0, "      "]]), blank, null);
  assert.equal(blank.length, 1);
  assert.equal(blank[0]!.invertedRect, true);
  const strokeBody = Buffer.from(data);
  strokeBody[5 + 160] = 0;
  const stroke: AltiumText[] = [];
  parseAltiumTexts(strokeBody, new Map([[0, "      "]]), stroke, null);
  assert.equal(stroke.length, 0);
  const ascii = emptyText();
  assert.ok(fillAsciiText(new Map(Object.entries({
    LAYER: "TOPOVERLAY", TEXT: "      ", WIDESTRING: "32,32,32,32,32,32",
    HEIGHT: "157.4803mil", TEXTKIND: "1", USETTFONTS: "TRUE", INVERTED: "TRUE",
    USEINVERTEDRECTANGLE: "TRUE", MULTILINE: "TRUE", INVRECTWIDTH: "443.5236mil",
    INVRECTHEIGHT: "89.3754mil", TTFINVERTEDTEXTJUSTIFY: "5", X: "9040mil", Y: "2302mil",
    ROTATION: "90", FONTNAME: "Consolas",
  })), ascii).ok);
  assert.equal(ascii.invertedRect, true);
  const strokeAscii = emptyText();
  assert.equal(fillAsciiText(new Map(Object.entries({
    LAYER: "TOPOVERLAY", TEXT: "      ", HEIGHT: "40mil", TEXTKIND: "0", USETTFONTS: "FALSE",
    INVERTED: "TRUE", USEINVERTEDRECTANGLE: "TRUE", MULTILINE: "TRUE",
    INVRECTWIDTH: "443.5236mil", INVRECTHEIGHT: "89.3754mil",
  })), strokeAscii).ok, false);
});

test("both readers inset a mirrored bottom-centre stroke frame along its rotated normal", () => {
  for (const frame of [true, false]) {
    const before = readBoth(frame, 180, true);
    readBoth(frame, 180, true, 1, true, 5).forEach((text, i) => {
      const a = before[i]!;
      const step = frame ? 0.127 : 0;
      assert.ok(Math.abs(text.xMm - a.xMm + step) < 1e-9);
      assert.ok(Math.abs(text.yMm - a.yMm) < 1e-9);
      assert.ok(Math.abs(text.boxWidthMm - a.boxWidthMm + 2 * step) < 1e-9);
    });
  }
});

test("a single-line stroke frame keeps its center when advanced snapping is off", () => {
  // 两侧均缺独立中心点。沿局部轴取半框宽高，再镜像并逆时针旋转九十度。
  for (const face of [2, 3]) {
    for (const t of readBoth(true, 120, false, face, false, 0, 5)) {
      assert.deepEqual([t.textAlign, t.textBaseline], ["center", "middle"]);
      assert.ok(Math.abs(t.xMm - 1.778) < 1e-9);
      assert.ok(Math.abs(t.yMm - 3.556) < 1e-9);
    }
    // 去掉正式框后，同一组缓存宽高和对齐码不再改变自由文字原点。
    for (const t of readBoth(false, 120, false, face, false, 0, 5)) {
      assert.deepEqual([t.xMm, t.yMm, t.textAlign], [2.54, 5.08, "left"]);
    }
  }
});
