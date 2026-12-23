/** Binary WideStrings6, SmartUnions and Texts6 readers. */
import { AltiumFontType, AltiumStrokeFont, type AltiumSmartUnion, type AltiumText } from "./types.js";
import { altiumPlotMmFromAu, auToMm, auToMmRaw, parseLenMm, parseProps, rd16, rd32, rdI32, utf16leString, type PropMap } from "./util.js";
import {
  applyAltiumTextAnchor,
  applyAltiumTextJustAlignOnly, applyAutoKnockout, setFreeTextInkSize,
  normalizeAltiumFontFamily,
  strokeLocalInsetDeltaMm,
} from "./textUtil.js";

const kRecText = 5;
const kCompNone = 0xffff;

export function parseAltiumWideStrings(data: Buffer): Map<number, string> {
  const table = new Map<number, string>();
  let pos = 0;
  while (pos + 8 <= data.length) {
    const index = rd32(data, pos);
    const length = rd32(data, pos + 4);
    pos += 8;
    if (length <= 2) {
      table.set(index, "");
      continue;
    }
    if (pos + length > data.length) break;
    let text = utf16leString(data, pos, Math.floor(length / 2));
    text = text.replace(/\0/g, "");
    table.set(index, text);
    pos += length;
  }
  return table;
}

function defaultText(): AltiumText {
  return {
    text: "",
    xMm: 0,
    yMm: 0,
    heightMm: 1,
    angleDeg: 0,
    altiumLayer: 33,
    fontFamily: "",
    textAlign: "left",
    textBaseline: "bottom",
    originType: "bottom_left",
    mirrored: false,
    inverted: false,
    invertedRect: false,
    boxWidthMm: 0,
    boxHeightMm: 0,
    isComment: false,
    isDesignator: false,
    compIndex: -1,
    fmt: { fontType: 0, strokeFont: 1, strokeWidthMm: 0, bold: false, italic: false },
    barcode: {
      present: false,
      kind: 0,
      fullWMm: 0,
      fullHMm: 0,
      marginXMm: 0,
      marginYMm: 0,
      minWMm: 0,
      renderMode: 0,
      inverted: false,
      showText: true,
      fontName: "",
    },
  };
}

/**
 * SmartUnions/Data：记录头 `<type> 05 00 00` + `|PROP=…`。
 * UNIONTYPE=3 = Layer Stack Tables（与 UnionNames 一致）。
 */
export function parseAltiumSmartUnions(data: Buffer): AltiumSmartUnion[] {
  const out: AltiumSmartUnion[] = [];
  if (!data.length) return out;
  let i = 0;
  while (i + 4 < data.length) {
    if (
      data[i + 1] === 0x05 &&
      data[i + 2] === 0x00 &&
      data[i + 3] === 0x00 &&
      data[i + 4] === 0x7c
    ) {
      let next = i + 5;
      while (
        next + 4 < data.length &&
        !(
          data[next + 1] === 0x05 &&
          data[next + 2] === 0x00 &&
          data[next + 3] === 0x00 &&
          data[next + 4] === 0x7c
        )
      ) {
        next++;
      }
      if (!(next + 4 < data.length && data[next + 1] === 0x05)) next = data.length;
      const props = parseProps(data.toString("latin1", i + 4, next));
      out.push({
        layer: (props.get("LAYER") ?? "").trim(),
        unionIndex: Number.parseInt(props.get("UNIONINDEX") ?? "0", 10) || 0,
        unionType: Number.parseInt(props.get("UNIONTYPE") ?? "0", 10) || 0,
        x1Mm: parseLenMm(props.get("X1") ?? ""),
        y1Mm: parseLenMm(props.get("Y1") ?? ""),
        x2Mm: parseLenMm(props.get("X2") ?? ""),
        y2Mm: parseLenMm(props.get("Y2") ?? ""),
      });
      i = next;
      continue;
    }
    i++;
  }
  return out;
}

/** Overlay 层叠表 SmartUnion（UNIONTYPE=3）AABB。 */
function layerStackTableUnions(unions: AltiumSmartUnion[] | null | undefined): AltiumSmartUnion[] {
  if (!unions?.length) return [];
  return unions.filter(
    (u) => u.unionType === 3 && /OVERLAY/i.test(u.layer || ""),
  );
}

function textInLayerStackTableUnion(
  xMm: number,
  yMm: number,
  altiumLayer: number,
  unions: AltiumSmartUnion[],
): boolean {
  const want =
    altiumLayer === 33 ? "TOPOVERLAY" : altiumLayer === 34 ? "BOTTOMOVERLAY" : "";
  if (!want) return false;
  for (const u of unions) {
    if ((u.layer || "").toUpperCase() !== want) continue;
    const minX = Math.min(u.x1Mm, u.x2Mm);
    const maxX = Math.max(u.x1Mm, u.x2Mm);
    const minY = Math.min(u.y1Mm, u.y2Mm);
    const maxY = Math.max(u.y1Mm, u.y2Mm);
    if (xMm >= minX - 1e-3 && xMm <= maxX + 1e-3 && yMm >= minY - 1e-3 && yMm <= maxY + 1e-3) {
      return true;
    }
  }
  return false;
}

/**
 * 层叠表字：二进制 Texts6 存 X1（框左），金标落笔 X=X1+WIDTH；Y 已是基线。
 * 正式条件：SmartUnions UNIONTYPE=3 + Texts6 body[1]==8 + 无框。
 * （勿对 f1=12 误命中框内位号；AD003 无此类 Union 故 DUT f1=8 不受影响。）
 */
export function applyAltiumLayerStackTableTextSwX(
  text: AltiumText,
  flags1: number,
  stackUnions: AltiumSmartUnion[],
): void {
  if (!stackUnions.length) return;
  if (flags1 !== 8) return;
  if ((text.boxWidthMm || 0) > 1e-9 || (text.boxHeightMm || 0) > 1e-9) return;
  const sw = text.fmt.strokeWidthMm;
  if (!(sw > 0) || text.fmt.fontType !== AltiumFontType.Stroke) return;
  if (!textInLayerStackTableUnion(text.xMm, text.yMm, text.altiumLayer, stackUnions)) return;
  const rad = (text.angleDeg * Math.PI) / 180;
  text.xMm += sw * Math.cos(rad);
  text.yMm += sw * Math.sin(rad);
}

interface AltiumV9StackRow {
  name: string;
  copperMm: number;
  dielMm: number;
  dielMaterial: string;
  dielConst: number;
}

/** Board6 V9 全层叠（含介质/阻焊/丝印；不含 Paste）。供层叠表按金标重写单元格。 */
function listAltiumV9StackRows(boardProps: PropMap): AltiumV9StackRow[] {
  const byIdx = new Map<number, Map<string, string>>();
  const re = /^V9_STACK_LAYER(\d+)_(.+)$/;
  for (const [key, val] of boardProps) {
    const m = re.exec(key);
    if (!m) continue;
    const idx = Number.parseInt(m[1]!, 10);
    if (!byIdx.has(idx)) byIdx.set(idx, new Map());
    byIdx.get(idx)!.set(m[2]!, val);
  }
  const rows: AltiumV9StackRow[] = [];
  for (const idx of [...byIdx.keys()].sort((a, b) => a - b)) {
    const f = byIdx.get(idx)!;
    const name = (f.get("NAME") ?? "").trim();
    if (!name) continue;
    if (/paste/i.test(name)) continue;
    rows.push({
      name,
      copperMm: parseLenMm(f.get("COPTHICK") ?? ""),
      dielMm: parseLenMm(f.get("DIELHEIGHT") ?? ""),
      dielMaterial: (f.get("DIELMATERIAL") ?? "").trim(),
      dielConst: Number.parseFloat(f.get("DIELCONST") ?? "") || 0,
    });
  }
  return rows;
}

function formatStackThicknessMm(mm: number): string {
  return `${mm.toFixed(3)}mm`;
}

function formatStackDielConst(v: number): string {
  return String(Number(v.toFixed(3)));
}

/**
 * 二进制 Texts6 层叠表是缓存：Layer 列给每一行编号、Material 写 Copper、小数用逗号。
 * 金标 Gerber / ASCII 按 Board6 V9 现表绘制：仅铜层编号、Material=DIELMATERIAL、小数点。
 * 正式条件：SmartUnions UNIONTYPE=3 + Overlay + 无框。按 Name 列对齐 V9_STACK_LAYER*_NAME。
 */
export function rewriteAltiumLayerStackTableFromBoard6(
  texts: AltiumText[],
  boardProps: PropMap,
  smartUnions: AltiumSmartUnion[] | null | undefined,
): void {
  const unions = layerStackTableUnions(smartUnions);
  if (!unions.length || !boardProps.size) return;
  const stackRows = listAltiumV9StackRows(boardProps);
  if (!stackRows.length) return;
  const byName = new Map(stackRows.map((r) => [r.name, r]));
  let copperSeq = 0;
  const copperIndexByName = new Map<string, number>();
  for (const r of stackRows) {
    if (r.copperMm > 0) {
      copperSeq += 1;
      copperIndexByName.set(r.name, copperSeq);
    }
  }

  const tableIdx: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]!;
    if (t.altiumLayer !== 33 && t.altiumLayer !== 34) continue;
    if ((t.boxWidthMm || 0) > 1e-9 || (t.boxHeightMm || 0) > 1e-9) continue;
    if (!textInLayerStackTableUnion(t.xMm, t.yMm, t.altiumLayer, unions)) continue;
    tableIdx.push(i);
  }
  if (!tableIdx.length) return;

  const headerY = Math.max(...tableIdx.map((i) => texts[i]!.yMm));
  const header = tableIdx
    .map((i) => texts[i]!)
    .filter((t) => Math.abs(t.yMm - headerY) < 0.2);
  const colX = (label: string): number | null => {
    const hit = header.find((t) => t.text === label);
    return hit ? hit.xMm : null;
  };
  const xLayer = colX("Layer");
  const xName = colX("Name");
  const xMaterial = colX("Material");
  const xThickness = colX("Thickness");
  const xConstant = colX("Constant");
  if (xName == null) return;

  const near = (a: number, b: number | null) => b != null && Math.abs(a - b) < 0.4;
  const drop = new Set<number>();

  const rowYs: number[] = [];
  for (const i of tableIdx) {
    const y = texts[i]!.yMm;
    if (Math.abs(y - headerY) < 0.2) continue;
    if (!rowYs.some((yy) => Math.abs(yy - y) < 0.2)) rowYs.push(y);
  }

  for (const y of rowYs) {
    const row = tableIdx.filter((i) => Math.abs(texts[i]!.yMm - y) < 0.2);
    const nameCell = row
      .map((i) => texts[i]!)
      .find((t) => near(t.xMm, xName) || byName.has(t.text));
    if (!nameCell) continue;
    const layer = byName.get(nameCell.text);
    if (!layer) continue;

    for (const i of row) {
      const t = texts[i]!;
      if (near(t.xMm, xLayer)) {
        const idx = copperIndexByName.get(layer.name);
        if (idx) t.text = String(idx);
        else drop.add(i);
      } else if (near(t.xMm, xMaterial)) {
        if (layer.dielMaterial) t.text = layer.dielMaterial;
        else drop.add(i);
      } else if (near(t.xMm, xThickness)) {
        const mm = layer.copperMm > 0 ? layer.copperMm : layer.dielMm;
        if (mm > 0) t.text = formatStackThicknessMm(mm);
        else drop.add(i);
      } else if (near(t.xMm, xConstant)) {
        if (layer.dielConst > 0) t.text = formatStackDielConst(layer.dielConst);
        else drop.add(i);
      }
    }
  }

  if (!drop.size) return;
  const kept: AltiumText[] = [];
  for (let i = 0; i < texts.length; i++) {
    if (!drop.has(i)) kept.push(texts[i]!);
  }
  texts.length = 0;
  texts.push(...kept);
}

export function parseAltiumTexts(
  data: Buffer,
  wideStrings: Map<number, string>,
  texts: AltiumText[],
  notes: string[] | null,
  smartUnions?: AltiumSmartUnion[] | null,
): void {
  if (!data.length) return;
  const stackUnions = layerStackTableUnions(smartUnions);
  let pos = 0;
  let bad = 0;
  while (pos < data.length) {
    if (pos + 1 > data.length) break;
    const type = data[pos]!;
    pos++;
    if (type !== kRecText) break;
    if (pos + 4 > data.length) {
      bad++;
      break;
    }
    const bodyLen = rd32(data, pos);
    pos += 4;
    if (pos + bodyLen > data.length || bodyLen < 45) {
      bad++;
      break;
    }
    const body = data.subarray(pos, pos + bodyLen);
    pos += bodyLen;
    const text = defaultText();
    text.altiumLayer = body[0]!;
    const flags1 = body.length >= 2 ? body[1]! : 0;
    if (body.length >= 9) {
      const comp = rd16(body, 7);
      text.compIndex = comp === kCompNone ? -1 : comp;
    }
    text.xMm = auToMm(rdI32(body, 13));
    text.yMm = auToMm(rdI32(body, 17));
    const storedXMm = text.xMm;
    const storedYMm = text.yMm;
    text.heightMm = auToMm(rdI32(body, 21));
    if (body.length >= 27) {
      text.fmt.strokeFont = rd16(body, 25);
      if (text.fmt.strokeFont < 1 || text.fmt.strokeFont > 3) text.fmt.strokeFont = AltiumStrokeFont.Default;
    }
    if (body.length >= 35) text.angleDeg = body.readDoubleLE(27);
    if (body.length >= 36) text.mirrored = body[35]! !== 0;
    if (body.length >= 40) text.fmt.strokeWidthMm = auToMm(rdI32(body, 36));
    text.fmt.fontType = AltiumFontType.Stroke;
    text.fontFamily = "";
    if (body.length >= 123) {
      text.isComment = body[40]! !== 0;
      text.isDesignator = body[41]! !== 0;
      text.fmt.fontType = body[43]!;
      text.fmt.bold = body[44]! !== 0;
      text.fmt.italic = body[45]! !== 0;
      if (body.length >= 110) {
        const trimmed = utf16leString(body, 46, 32).trim();
        if (trimmed) text.fontFamily = trimmed;
      }
      text.inverted = body[110]! !== 0;
    }
    normalizeAltiumFontFamily(text);
    let wideIndex = 0xffffffff;
    if (body.length >= 119) wideIndex = rd32(body, 115);
    if (wideIndex !== 0xffffffff && wideStrings.has(wideIndex)) {
      text.text = wideStrings.get(wideIndex)!;
    }
    let justCode = 3;
    let justValid = false;
    let boxWidthMm = 0;
    /** 显式框 justCode=6：applyAltiumTextAnchor 之后再旋入 (sw,sw) */
    let strokeJc6InsetAfterAnchor = 0;
    /** KiCad ATEXT6 isFrame：真文本框才内缩；INVRECT 墨区不算框（AD076 EEM）。 */
    let isFrame = false;
    if (body.length >= 137) {
      // 与 ASCII 一样以完整框宽定位，反白边距不改变框锚点。
      text.invertedRect = body[123]! !== 0;
      const boxW = auToMm(rdI32(body, 124));
      const boxH = auToMm(rdI32(body, 128));
      justCode = body[132]!;
      boxWidthMm = boxW;
      text.boxWidthMm = boxW;
      text.boxHeightMm = boxH;
      // body[230]=Frame：仅正式字节为真才是文本框。bodyLen=230 无该字节
      // （AD034 Titan/003 TTF just=5），boxW/H 是墨区 AABB，勿回退成 Frame。
      if (body.length > 230) {
        isFrame = body[230]! !== 0;
      } else {
        isFrame = false;
      }
      // 非 Frame：Texts6 boxW/H 常是墨区/缓存宽（AD049 Vision），不是锚点框。
      // KiCad HelperSetTextAlignment：仅 isFrame 用 rect；自由字勿按存储宽 just。
      // ASCII MULTILINE↔isFrame 已同样不把 INVRECT 当框（AD046 LimeSDR）。
      if (!isFrame && !text.invertedRect) {
        text.boxWidthMm = 0;
        text.boxHeightMm = 0;
        boxWidthMm = 0;
      }
      if (body.length > 240) justValid = body[240]! !== 0;
      // Frame 的对齐码与高级捕捉标志独立。存框锚点，内距与字形边界由光绘统一计算。
      const defaultFrame = isFrame && !text.inverted && !text.invertedRect &&
        text.fmt.fontType === AltiumFontType.Stroke && text.fmt.strokeFont === AltiumStrokeFont.Default;
      if (defaultFrame) {
        justValid = true;
        boxWidthMm = boxW;
      }
      // TrueType 真框（isFrame/反白）非默认码才信任 justCode（AD001 SW1）。
      // Stroke 超宽折行框心在 js-gerbv wrap 路径处理（AD046 12V EXT）。
      if (
        !justValid &&
        (isFrame || text.invertedRect) &&
        text.fmt.fontType === AltiumFontType.TrueType &&
        justCode >= 1 &&
        justCode <= 9 &&
        justCode !== 3
      ) {
        justValid = true;
      }
      // 无框笔画字的 X/Y 已是落笔点，墨区包围盒与对齐码不产生内距。
      const stroke = text.fmt.fontType === AltiumFontType.Stroke;
      const hasFrame = isFrame || text.invertedRect;
      if (stroke && !hasFrame) justValid = false;
      if (hasFrame && !defaultFrame && stroke && justCode === 6) {
        strokeJc6InsetAfterAnchor = text.fmt.strokeWidthMm;
      }
    }
    if (text.invertedRect) text.inverted = true;
    if (body.length >= 230) {
      const kBc = 137;
      // body@137 起是扩展块（含 fontType）；仅 fontType=Barcode 才标 present。
      text.fmt.fontType = body[kBc + 23]!;
      text.barcode.fullWMm = auToMm(rdI32(body, kBc));
      text.barcode.fullHMm = auToMm(rdI32(body, kBc + 4));
      text.barcode.marginXMm = auToMm(rdI32(body, kBc + 8));
      text.barcode.marginYMm = auToMm(rdI32(body, kBc + 12));
      text.barcode.minWMm = auToMm(rdI32(body, kBc + 16));
      text.barcode.kind = body[kBc + 20]!;
      text.barcode.renderMode = body[kBc + 21]!;
      text.barcode.inverted = body[kBc + 22]! !== 0;
      if (body.length >= kBc + 88) {
        text.barcode.fontName = utf16leString(body, kBc + 24, 32).trim();
      }
      text.barcode.present = text.fmt.fontType === AltiumFontType.Barcode;
      if (text.barcode.present && text.barcode.fontName) {
        text.fontFamily = text.barcode.fontName;
      }
      normalizeAltiumFontFamily(text);
    }
    if (pos + 4 <= data.length) {
      const nameLen = rd32(data, pos);
      if (nameLen > 0 && nameLen < 500 && pos + 4 + nameLen <= data.length) {
        const payload = data.subarray(pos + 4, pos + 4 + nameLen);
        pos += 4 + nameLen;
        if (!text.text && payload.length > 0) {
          const n = payload[0]!;
          if (n > 0 && 1 + n <= payload.length) {
            text.text = payload.subarray(1, 1 + n).toString("latin1");
          } else {
            text.text = utf16leString(payload, 0, Math.floor(payload.length / 2)).replace(/\0/g, "");
          }
        }
      }
    }
    text.text = text.text.replace(/\r\n/g, "\n");
    // 自由文字的落笔点与字号在字形变换之前保留源 AU 精度。
    const free = !isFrame && !text.inverted && !text.invertedRect;
    const freeTtf = free && text.fmt.fontType === AltiumFontType.TrueType;
    if (freeTtf || (free && text.fmt.fontType === AltiumFontType.Stroke)) {
      text.xMm = auToMmRaw(rdI32(body, 13));
      text.yMm = auToMmRaw(rdI32(body, 17));
      const height = rdI32(body, 21);
      if (height > 0) text.heightMm = auToMmRaw(height);
    }
    if (text.heightMm < 0) text.heightMm = 1;
    // Texts6 bodyLen≥252：@244/@248 为 JustificationCenter（ASCII JUSTIFICATIONCENETER*）。
    // 高级捕捉的 5 是墨区中心，6 是底边中点。两者的锚点均独立于缓存宽度。
    const centeredTtf = !isFrame && !text.inverted && !text.invertedRect && (justCode === 5 || justCode === 6) &&
      text.fmt.fontType === AltiumFontType.TrueType && body.length > 240 && body[240] !== 0;
    // @111 为单边边距，@119 为联合编号。无框单行文字的宽高是墨区，不能用于折行。
    const inkAnchor = body.length >= 252 && !isFrame && justCode === 3 && body[240] !== 0 &&
      rdI32(body, 111) === 0 &&
      setFreeTextInkSize(text, auToMmRaw(rdI32(body, 124)), auToMmRaw(rdI32(body, 128)), rdI32(body, 119) !== 0);
    // 字号和局部墨区共用 AU 栅格，不能提前吸附到毫米网格。
    if (inkAnchor && rdI32(body, 21) > 0) text.heightMm = auToMmRaw(rdI32(body, 21));
    if (centeredTtf && justCode === 5 && body.length >= 252 && rdI32(body, 111) === 0 && rdI32(body, 119) === 0) {
      const widthMm = auToMmRaw(rdI32(body, 124));
      const heightMm = auToMmRaw(rdI32(body, 128));
      const size = auToMmRaw(rdI32(body, 21));
      if (widthMm > 0 && heightMm > 0 && size > 0) {
        text.inkSize = { widthMm, heightMm };
        text.heightMm = size;
      }
    }
    let usedJc = false;
    if (body.length >= 252 && (isFrame || text.invertedRect || centeredTtf || inkAnchor)) {
      const anchorMm = freeTtf ? auToMmRaw : auToMm;
      const jcX = anchorMm(rdI32(body, 244));
      const jcY = anchorMm(rdI32(body, 248));
      // 自由反白字的左下框角和字形落笔点独立。落笔点已含边距和字形下伸量。
      if (!isFrame && text.invertedRect && justCode === 3 && text.fmt.fontType === AltiumFontType.TrueType) {
        // 反白字的基线与框角分别保存，边距和字面尺寸必须在同一个 AU 网格上。
        const raw = (offset: number) => auToMmRaw(rdI32(body, offset));
        text.xMm = raw(13);
        text.yMm = raw(17);
        text.boxOrigin = { xMm: raw(244), yMm: raw(248) };
        if (rdI32(body, 21) > 0) text.heightMm = raw(21);
        if (rdI32(body, 124) > 0 && rdI32(body, 128) > 0) {
          text.boxWidthMm = raw(124);
          text.boxHeightMm = raw(128);
        }
        text.textBaseline = "baseline";
        usedJc = true;
      } else if (inkAnchor || centeredTtf || Math.abs(jcX - storedXMm) > 1e-6 || Math.abs(jcY - storedYMm) > 1e-6) {
        text.xMm = jcX;
        text.yMm = jcY;
        applyAltiumTextJustAlignOnly(text, justCode);
        usedJc = true;
      }
    }
    // 反白实心区域没有独立对齐点时以 X45 角点定位框。
    if (!usedJc && isFrame && text.invertedRect && text.fmt.fontType === AltiumFontType.TrueType) {
      text.xMm = altiumPlotMmFromAu(rdI32(body, 13));
      text.yMm = altiumPlotMmFromAu(rdI32(body, 17));
    }
    // Texts6 @111 为单边反白边距。无框自由字的缓存矩形会随特殊字符串展开而改变。
    if (!usedJc && !isFrame && text.invertedRect && justCode === 5 &&
        text.fmt.fontType === AltiumFontType.TrueType && rdI32(body, 111) >= 0) {
      applyAutoKnockout(text, auToMm(rdI32(body, 111)));
    } else if (!usedJc) {
      applyAltiumTextAnchor(text, justCode, justValid, boxWidthMm);
    }
    if (strokeJc6InsetAfterAnchor > 0) {
      const d = strokeLocalInsetDeltaMm(
        text.angleDeg,
        strokeJc6InsetAfterAnchor,
        text.mirrored,
        !usedJc,
      );
      text.xMm += d.dx;
      text.yMm += d.dy;
    }
    applyAltiumLayerStackTableTextSwX(text, flags1, stackUnions);
    if (text.text.trim()) texts.push(text);
  }
  if (bad > 0 && notes) notes.push(`Texts6 有 ${bad} 处记录跳过。`);
}
