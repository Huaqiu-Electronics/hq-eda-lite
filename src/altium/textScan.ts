/** Binary WideStrings6, SmartUnions and Texts6 readers. */
import { inflateSync } from "node:zlib";
import { DOMParser, type Element } from "@xmldom/xmldom";
import { altiumLayerFromName } from "./layers.js";
import { AltiumFontType, AltiumStrokeFont, type AltiumSmartUnion, type AltiumText } from "./types.js";
import { altiumPlotMmFromAu, auToMm, auToMmRaw, parseLenMm, parseProps, rd16, rd32, rdI32, utf16leString, type PropMap } from "./util.js";
import {
  applyAltiumTextAnchor,
  applyAltiumTextJustAlignOnly, applyAutoKnockout, insetTextFrame, keepAltiumImportedText, setFreeTextInkSize,
  hasAltiumParameter, normalizeAltiumFontFamily,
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

/** 四字节小端长度包含完整的属性正文。嵌套图元的层和联合编号不能覆盖父记录。 */
export function parseAltiumSmartUnions(data: Buffer): AltiumSmartUnion[] {
  const out: AltiumSmartUnion[] = [];
  let pos = 0;
  while (pos + 4 <= data.length) {
    const size = rd32(data, pos);
    pos += 4;
    if (!size || pos + size > data.length) break;
    const record = data.toString("latin1", pos, pos + size);
    pos += size;
    const nested = record.toUpperCase().indexOf("|SELECTION=", 1);
    const props = parseProps(nested < 0 ? record : record.slice(0, nested));
    if (!props.has("UNIONTYPE")) continue;
    const units = props.get("UNITS");
    out.push({
      layer: (props.get("LAYER") ?? "").trim(),
      unionIndex: Number(props.get("UNIONINDEX")) || 0,
      unionType: Number(props.get("UNIONTYPE")) || 0,
      units: units === "0" || units === "1" ? Number(units) : -1,
      angle: Number(props.get("ROTATION") ?? 0),
      x1Mm: parseLenMm(props.get("X1") ?? ""),
      y1Mm: parseLenMm(props.get("Y1") ?? ""),
      x2Mm: parseLenMm(props.get("X2") ?? ""),
      y2Mm: parseLenMm(props.get("Y2") ?? ""),
    });
  }
  return out;
}

function layerStackTableUnions(unions?: AltiumSmartUnion[] | null) {
  return unions?.filter(u => u.unionType === 3 && u.unionIndex > 0) ?? [];
}

// Texts6 @119 指向联合对象，同一层上的重叠文字不能据坐标归入表格。
function stackTableOf(text: AltiumText, unions: AltiumSmartUnion[]) {
  if (!text.unionIndex) return;
  const matches = unions.filter(u => u.unionIndex === text.unionIndex &&
    u.unionType === 3 && altiumLayerFromName(u.layer) === text.altiumLayer);
  return matches.length === 1 ? matches[0] : undefined;
}

/** 层叠表单元格的笔画从文字框左边缘沿局部横轴内移一个 WIDTH。 */
export function applyAltiumLayerStackTableTextSwX(
  text: AltiumText, flags1: number, stackUnions: AltiumSmartUnion[],
): void {
  if (flags1 !== 8 || text.boxWidthMm || text.boxHeightMm) return;
  const sw = text.fmt.strokeWidthMm;
  if (!(sw > 0) || text.fmt.fontType !== AltiumFontType.Stroke || !stackTableOf(text, stackUnions)) return;
  const rad = (text.angleDeg * Math.PI) / 180;
  text.xMm += sw * Math.cos(rad);
  text.yMm += sw * Math.sin(rad);
}

/** V9 铜箔材料可能只保存在层叠管理器中。多套叠层有同名层时不跨栈取值。 */
function stackMaterials(value: string | undefined): Map<string, string> {
  if (!value || value.length > 8 * 1024 * 1024) return new Map();
  try {
    const packed = Buffer.from(value, "base64");
    if (packed.toString("base64") !== value) return new Map();
    // 部分 Board6 用单个问号序列化文档开头的字节顺序标记。
    const xml = inflateSync(packed, { maxOutputLength: 8 * 1024 * 1024 })
      .toString("utf8").replace(/^\?(?=<StackupDocument\b)/, "");
    if (xml.includes("<!DOCTYPE")) return new Map();
    const root = new DOMParser({ onError: () => { throw Error("invalid stack XML"); } })
      .parseFromString(xml, "application/xml").documentElement;
    if (!root || root.localName !== "StackupDocument") return new Map();
    // 只遍历物理叠层，不从材料库、阻抗配置或相邻层推断材料。
    const children = (node: Element, name: string) => Array.from(node.childNodes)
      .filter((n): n is Element => n.nodeType === 1 && (n as Element).localName === name);
    let layers = [root];
    for (const tag of ["Stackup", "Stacks", "Stack", "Layers", "Layer"])
      layers = layers.flatMap(node => children(node, tag));
    const result = new Map<string, string>();
    const seen = new Set<string>();
    for (const layer of layers) {
      const name = layer.getAttribute("Name")?.trim();
      if (!name) continue;
      if (seen.has(name)) { result.delete(name); continue; }
      seen.add(name);
      const materials = children(layer, "Properties").flatMap(n => children(n, "Property"))
        .filter(n => n.getAttribute("Name") === "Material");
      if (materials.length !== 1) continue;
      const prop = materials[0]!;
      const text = prop.textContent?.trim() ?? "";
      const type = prop.getAttribute("Type");
      // EntityReference 为 UUID:名称，String 本身就是显示名。
      if (type === "String") result.set(name, text);
      if (type === "EntityReference" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:/i.test(text))
        result.set(name, text.slice(37).trim());
    }
    return result;
  } catch {
    // 扩展块损坏时仍使用独立的 V9_STACK_LAYER 字段。
    return new Map();
  }
}

interface AltiumV9StackRow {
  name: string;
  copperMm: number;
  dielMm: number;
  dielMaterial: string;
  dielConst: number;
}

/** Board6 V9 全层叠（含介质/阻焊/丝印；不含 Paste）。供层叠表按工程声明刷新单元格。 */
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
  const materials = stackMaterials(boardProps.get("V9_STACKCUSTOMDATA"));
  for (const idx of [...byIdx.keys()].sort((a, b) => a - b)) {
    const f = byIdx.get(idx)!;
    const name = (f.get("NAME") ?? "").trim();
    if (!name) continue;
    const copperMm = parseLenMm(f.get("COPTHICK") ?? "");
    rows.push({
      name,
      copperMm,
      dielMm: parseLenMm(f.get("DIELHEIGHT") ?? ""),
      dielMaterial: (f.get("DIELMATERIAL") ?? (copperMm > 0 ? materials.get(name) : "") ?? "").trim(),
      dielConst: Number.parseFloat(f.get("DIELCONST") ?? "") || 0,
    });
  }
  return rows;
}

/** 逐表重建同一行的 V9 层叠数据，未声明单位时保留原厚度文字。 */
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

  const drop = new Set<number>();
  for (const table of unions) {
    const angle = table.angle ?? 0;
    if (!Number.isInteger(angle / 90)) continue;
    const turn = ((angle / 90) % 4 + 4) % 4;
    const rows = new Map<number, Map<number, number>>();
    let valid = true;
    // 直角旋转只交换轴和符号，行列坐标必须精确相等。
    for (const [i, cell] of texts.entries()) {
      if (cell.boxWidthMm || cell.boxHeightMm || stackTableOf(cell, unions) !== table) continue;
      const x = [cell.xMm, cell.yMm, -cell.xMm, -cell.yMm][turn]!;
      const y = [cell.yMm, -cell.xMm, -cell.yMm, cell.xMm][turn]!;
      const row = rows.get(y) ?? new Map<number, number>();
      if (row.has(x)) { valid = false; break; }
      row.set(x, i);
      rows.set(y, row);
    }
    if (!valid || !rows.size) continue;
    // 表头列名唯一，Name 列和 V9 层名必须完整匹配。
    const top = Math.max(...rows.keys());
    const header = rows.get(top)!;
    rows.delete(top);
    const columns = new Map<string, number>();
    for (const [x, i] of header) columns.set(texts[i]!.text, x);
    const nameX = columns.get("Name");
    if (columns.size !== header.size || nameX == null) continue;
    for (const row of rows.values()) {
      const id = row.get(nameX);
      if (id == null) continue;
      const layer = byName.get(texts[id]!.text);
      if (!layer) continue;
      // 缺列不补，明确为空的字段去掉缓存文字。
      const write = (key: string, value: string) => {
        const x = columns.get(key);
        const i = x == null ? undefined : row.get(x);
        if (i == null) return;
        if (value) texts[i]!.text = value;
        else drop.add(i);
      };
      write("Layer", String(copperIndexByName.get(layer.name) ?? ""));
      write("Material", layer.dielMaterial);
      write("Constant", layer.dielConst > 0 ? String(Number(layer.dielConst.toPrecision(4))) : "");
      // UNITS 仅控制此表的厚度文字，与 Gerber 的文件单位互相独立。
      const mm = layer.copperMm > 0 ? layer.copperMm : layer.dielMm;
      if (table.units === 0 || table.units === 1) {
        const value = table.units === 1 ? (mm / 0.0254).toFixed(2) + "mil" : mm.toFixed(3) + "mm";
        write("Thickness", mm > 0 ? value : "");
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
    if (body.length >= 123) text.unionIndex = rdI32(body, 119);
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
      // 新格式以扩展区的 TEXTKIND 为准。文字反白字段只属于 TrueType。
      text.fmt.fontType = body.length >= 230 ? body[160]! : body[43]!;
      text.fmt.bold = body[44]! !== 0;
      text.fmt.italic = body[45]! !== 0;
      if (body.length >= 110) {
        const trimmed = utf16leString(body, 46, 32).trim();
        if (trimmed) text.fontFamily = trimmed;
      }
      text.inverted = text.fmt.fontType === AltiumFontType.TrueType && body[110]! !== 0;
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
    let isFrame = false, defaultFrame = false;
    if (body.length >= 137) {
      // 与 ASCII 一样以完整框宽定位，反白边距不改变框锚点。
      // 旧 Texts6 的 @110 指定实际反白极性。矩形属性不会把正字变成负字。
      text.invertedRect = text.fmt.fontType === AltiumFontType.TrueType && body[123]! !== 0 &&
        (body.length > 230 || text.inverted);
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
      defaultFrame = isFrame && !text.inverted && !text.invertedRect &&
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
      text.barcode.fullWMm = auToMm(rdI32(body, kBc));
      text.barcode.fullHMm = auToMm(rdI32(body, kBc + 4));
      text.barcode.marginXMm = auToMm(rdI32(body, kBc + 8));
      text.barcode.marginYMm = auToMm(rdI32(body, kBc + 12));
      text.barcode.minWMm = auToMmRaw(rdI32(body, kBc + 16));
      text.barcode.kind = body[kBc + 20]!;
      text.barcode.renderMode = body[kBc + 21]!;
      text.barcode.inverted = body[kBc + 22]! !== 0;
      // 固定 32 个 UTF-16 码元的条码字体后紧随可读文字开关。
      text.barcode.showText = body[kBc + 88]! !== 0;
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
    // 有 Frame 位、声明自由笔画字且给出墨区时，单行内的 CR 占一个字格。
    // 旧记录无 Frame 位，仍须让下方的段落处理恢复换行和排版范围。
    text.text = text.text.replace(/\r\n/g, "\n");
    const inlineStroke = body.length > 230 && !isFrame && text.fmt.fontType === AltiumFontType.Stroke &&
      !text.text.includes("\n") && rdI32(body, 124) > 0 && rdI32(body, 128) > 0;
    if (!inlineStroke) text.text = text.text.replace(/\r/g, "\n");
    // 自由文字的落笔点与字号在字形变换之前保留源 AU 精度。
    const legacyLines = body.length === 230 && text.fmt.fontType === AltiumFontType.Stroke &&
      text.text.includes("\n") && rdI32(body, 124) > 0 && rdI32(body, 128) > 0;
    // 旧版没有 Frame 字节。显式换行的笔画段落保留已存排版范围，单行墨区仍不参与排版。
    if (legacyLines) {
      text.boxWidthMm = auToMm(rdI32(body, 124));
      text.boxHeightMm = auToMm(rdI32(body, 128));
    }
    const free = !isFrame && !legacyLines && !text.inverted && !text.invertedRect;
    const freeTtf = free && text.fmt.fontType === AltiumFontType.TrueType;
    if (freeTtf || (free && text.fmt.fontType === AltiumFontType.Stroke)) {
      text.xMm = auToMmRaw(rdI32(body, 13));
      text.yMm = auToMmRaw(rdI32(body, 17));
      const height = rdI32(body, 21);
      if (height > 0) text.heightMm = auToMmRaw(height);
    }
    // 正片框的字号、宽高和笔宽参与整 AU 折行，不能先吸附到公制制片网格。
    const strokeFrame = isFrame && !text.invertedRect && !text.inverted && text.fmt.fontType === AltiumFontType.Stroke;
    if (strokeFrame || (isFrame && !text.invertedRect && !text.inverted && text.fmt.fontType === AltiumFontType.TrueType)) {
      if (strokeFrame) text.fmt.strokeWidthMm = auToMmRaw(rdI32(body, 36));
      if (rdI32(body, 21) > 0) text.heightMm = auToMmRaw(rdI32(body, 21));
      text.boxWidthMm = auToMmRaw(rdI32(body, 124));
      text.boxHeightMm = auToMmRaw(rdI32(body, 128));
      boxWidthMm = text.boxWidthMm;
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
    // 高级捕捉关闭时保留基线。两轴尺寸只用于校验字形，不能令锚点移动。
    if (freeTtf && !text.fmt.bold && !text.fmt.italic && body.length >= 252 && justCode === 5 &&
        body[240] === 0 && rdI32(body, 111) === 0 && rdI32(body, 119) === 0) {
      setFreeTextInkSize(text, auToMmRaw(rdI32(body, 124)), auToMmRaw(rdI32(body, 128)), false);
    }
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
    const hasAxes = body.length >= 252;
    // 工程参数的左侧捕捉点不随串展开而移动。静态笔画字直接使用已排好的基线。
    const variableStroke = free && text.fmt.fontType === AltiumFontType.Stroke && hasAltiumParameter(text.text);
    const snapStroke = variableStroke && text.compIndex < 0 && hasAxes && body[240] !== 0 &&
      (justCode === 1 || justCode === 3);
    if (snapStroke) text.fmt.strokeWidthMm = auToMmRaw(rdI32(body, 36));
    // 有自由文字标志而没有独立框角时，X/Y 是基线。中心自动反白继续按实际字形包围。
    const baselineRect = body.length > 230 && !isFrame && text.invertedRect &&
      (hasAxes ? justCode === 3 : justCode !== 5);
    if (baselineRect) {
      const raw = (offset: number) => auToMmRaw(rdI32(body, offset));
      text.xMm = raw(13);
      text.yMm = raw(17);
      // 真实框角可以在板原点。旧记录不读越界的两轴，直接保留源基线锚点。
      text.boxOrigin = hasAxes ? { xMm: raw(244), yMm: raw(248) } : { xMm: text.xMm, yMm: text.yMm };
      if (text.boxOrigin.xMm === text.xMm && text.boxOrigin.yMm === text.yMm) {
        text.fmt.strokeWidthMm = Math.max(0, raw(111));
      }
      if (rdI32(body, 21) > 0) text.heightMm = raw(21);
      if (rdI32(body, 124) > 0 && rdI32(body, 128) > 0) {
        text.boxWidthMm = raw(124);
        text.boxHeightMm = raw(128);
      }
      text.textBaseline = "baseline";
      usedJc = true;
    } else if (hasAxes && (isFrame || text.invertedRect || centeredTtf || inkAnchor || snapStroke)) {
      const anchorMm = freeTtf || snapStroke ? auToMmRaw : auToMm;
      const jcX = anchorMm(rdI32(body, 244));
      const jcY = anchorMm(rdI32(body, 248));
      if (inkAnchor || centeredTtf || snapStroke || Math.abs(jcX - storedXMm) > 1e-6 || Math.abs(jcY - storedYMm) > 1e-6) {
        text.xMm = jcX;
        text.yMm = jcY;
        applyAltiumTextJustAlignOnly(text, justCode);
        usedJc = true;
      }
    }
    // 只有存在 @230 且明确标为自由字，才允许从固定反白框切换到自动边距。
    const explicitRect = text.invertedRect && (isFrame || body.length <= 230);
    // Texts6 的 Frame 与 BorderSpaceType 分别声明文本框和内距模式。
    // 自动排版的单边距用正式反白描边的一半表示，旧版固定框保留其已有锚点。
    if (isFrame && text.invertedRect && body[231] === 0 && rdI32(body, 111) >= 0) {
      text.wrapInvertedText = true;
      text.fmt.strokeWidthMm = 2 * auToMm(rdI32(body, 111));
    }
    // 反白实心区域没有独立对齐点时以 X45 角点定位框。
    if (!usedJc && explicitRect && text.fmt.fontType === AltiumFontType.TrueType) {
      text.xMm = altiumPlotMmFromAu(rdI32(body, 13));
      text.yMm = altiumPlotMmFromAu(rdI32(body, 17));
    }
    // Texts6 @111 为单边反白边距。无框自由字的缓存矩形会随特殊字符串展开而改变。
    // 旧记录无 Frame 字节。INVERTED 单独启用时，单边距同样由 @111 给出。
    const negative = text.invertedRect || (body.length <= 230 && text.inverted);
    // Texts6 没有 ASCII 的两角坐标。高级捕捉的自由特殊串仅以中心、墨迹和边距排版。
    const variableCenter = usedJc && hasAxes && body[240] !== 0 && /^\.[A-Za-z_]\w*$/.test(text.text);
    if ((!usedJc || variableCenter) && !explicitRect && negative && justCode === 5 &&
        text.fmt.fontType === AltiumFontType.TrueType && rdI32(body, 111) >= 0) {
      applyAutoKnockout(text, auToMm(rdI32(body, 111)));
      if (usedJc) applyAltiumTextJustAlignOnly(text, justCode);
    } else if (!usedJc) {
      applyAltiumTextAnchor(text, justCode, justValid, boxWidthMm);
      if (variableStroke) text.textBaseline = "baseline";
    }
    // 自由字的底中捕捉点位于外缘。沿局部纵轴应用单边距，不创建排版框。
    if (centeredTtf && hasAxes && justCode === 6 && body[231] === 0) {
      insetTextFrame(text, auToMmRaw(rdI32(body, 111)));
    }
    // 232/240 字节的 TrueType 框只有反白留边。新版正字框才用 @111 缩进。
    // 反白框的描边与折行在上方处理，不受正字内距影响。
    const legacyTtf = (body.length === 232 || body.length === 240) &&
      text.fmt.fontType === AltiumFontType.TrueType;
    if (isFrame && !legacyTtf && body[231] === 0) {
      const inset = rdI32(body, 111);
      insetTextFrame(text, strokeFrame ? auToMmRaw(inset) : auToMm(inset));
    }
    if (strokeJc6InsetAfterAnchor > 0 && (text.inverted || text.invertedRect || !/\n[\s\S]/.test(text.text))) {
      const d = strokeLocalInsetDeltaMm(
        text.angleDeg,
        strokeJc6InsetAfterAnchor,
        text.mirrored,
        !usedJc,
      );
      text.xMm += d.dx;
      text.yMm += d.dy;
    }
    // 条码的局部原点不受文字框对齐码影响。
    if (text.fmt.fontType === AltiumFontType.Barcode) {
      text.xMm = storedXMm;
      text.yMm = storedYMm;
    }
    // 带独立对齐轴的表格把框角写在 @244/@248，X/Y 已包含单元格内距。
    if (!hasAxes) applyAltiumLayerStackTableTextSwX(text, flags1, stackUnions);
    if (keepAltiumImportedText(text)) texts.push(text);
  }
  if (bad > 0 && notes) notes.push(`Texts6 有 ${bad} 处记录跳过。`);
}
