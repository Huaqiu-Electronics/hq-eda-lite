import { AltiumFontType, type AltiumPt, type AltiumText } from "../types.js";

// ISO/IEC 15417 的码字表。每个码字从黑条开始，交替记录条、空的模块数。
const widths = `212222 222122 222221 121223 121322 131222 122213 122312 132212 221213
221312 231212 112232 122132 122231 113222 123122 123221 223211 221132
221231 213212 223112 312131 311222 321122 321221 312212 322112 322211
212123 212321 232121 111323 131123 131321 112313 132113 132311 211313
231113 231311 112133 112331 132131 113123 113321 133121 313121 211331
231131 213113 213311 213131 311123 311321 331121 312113 312311 332111
314111 221411 431111 111224 111422 121124 121421 141122 141221 112214
112412 122114 122411 142112 142211 241211 221114 413111 241112 134111
111242 121142 121241 114212 124112 124211 411212 421112 421211 212141
214121 412121 111143 111341 131141 114113 114311 411113 411311 113141
114131 311141 411131 211412 211214 211232 2331112`.split(/\s+/);

/** 自动切换 A、B 和双数字 C 集，末尾附加模 103 校验及停止码。 */
export function code128Runs(value: string): string {
  if (!value || /[^\x00-\x7f]/.test(value)) return "";
  const words: number[] = [];
  let set = -1;
  for (let i = 0; i < value.length;) {
    let end = i;
    while (end < value.length && value[end]! >= "0" && value[end]! <= "9") end++;
    const n = end - i;
    // 切到 C 再切回需两个码字，在末端省去一次切换。奇数位留一位给字符集。
    if (n >= 4 || (n === 2 && end === value.length)) {
      words.push(set === -1 ? 105 : 99);
      set = 2;
      while (i + 1 < end) {
        words.push(Number(value.slice(i, i + 2)));
        i += 2;
      }
      continue;
    }
    const c = value.charCodeAt(i++);
    // AD 将 0–95 放入 A，96–127 放入 B。标点与大写字母也会触发 B → A。
    const next = c >= 96 ? 1 : 0;
    if (next !== set) words.push(set === -1 ? 103 + next : 101 - next);
    set = next;
    words.push(c < 32 ? c + 64 : c - 32);
  }
  const check = words.reduce((sum, v, i) => (sum + (i || 1) * v) % 103, 0);
  return [...words, check, 106].map(word => widths[word]).join("");
}

/** 无注字的定宽 Code 128 直接转为制造层上的实心面。反白只生成条间及边缘的墨区。 */
export function barcodeAreas(t: AltiumText): AltiumPt[][] {
  const b = t.barcode;
  if (b.kind !== 1 || b.showText || b.renderMode !== 1 || b.fullWMm <= 0 || b.fullHMm <= 0) return [];
  const runs = code128Runs(t.text);
  if (!runs) return [];
  // 条宽以 AU 表示，只在模块宽度处舍入。边缘坐标从原点累计，避免逐条舍入漂移。
  const count = [...runs].reduce((s, n) => s + Number(n), 0);
  const unit = b.minWMm || Math.round(b.fullWMm / 0.00000254 / count) * 0.00000254;
  if (!(unit > 0)) return [];
  const w = b.fullWMm + 2 * b.marginXMm, h = b.fullHMm + 2 * b.marginYMm;
  const angle = t.angleDeg * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
  const pt = (x: number, y: number): AltiumPt => {
    if (t.mirrored) x = -x;
    return { xMm: t.xMm + c*x - s*y, yMm: t.yMm + s*x + c*y,
      isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false };
  };
  const areas: AltiumPt[][] = [];
  const rect = (x: number, y: number, u: number, v: number) => {
    if (u > x && v > y) areas.push([pt(x,y), pt(u,y), pt(u,v), pt(x,v)]);
  };
  // 上下边覆盖整个留白宽度，左右留白只覆盖条的高度，不跨图元清除丝印。
  const low = b.marginYMm, high = low + b.fullHMm;
  if (b.inverted) {
    rect(0, 0, w, low);
    rect(0, high, w, h);
    rect(0, low, b.marginXMm, high);
  }
  let x = b.marginXMm, modules = 0;
  for (let i = 0; i < runs.length; ++i) {
    modules += Number(runs[i]);
    const end = b.marginXMm + modules * unit;
    if ((i % 2 === 1) === b.inverted) rect(x, low, end, high);
    x = end;
  }
  if (b.inverted) rect(x, low, w, high);
  return areas;
}

/** 带注字的一维条码。固定框与按码高自动扩展的框具有不同的尺寸约束。 */
export function captionedBarcode(t: AltiumText) {
  const b = t.barcode;
  if (!b.showText || (b.kind !== 0 && b.kind !== 1)) return;
  const mx = b.marginXMm, my = b.marginYMm;
  const fixed = t.boxWidthMm > 0 && t.boxHeightMm > 0;
  const width = fixed ? t.boxWidthMm : b.fullWMm + 2 * mx;
  const areaHeight = fixed ? t.boxHeightMm : b.fullHMm + 2 * my;
  const w = width - 2 * mx, h = areaHeight - 2 * my;
  if (!(w > 0 && h > 0 && t.heightMm > 0)) return;
  // 指定最小模块的码制按整段模块总长定位；零模块宽只留下可读文字。
  const bars = b.renderMode !== 0 || b.minWMm > 0;
  let span = w;
  if (bars && b.renderMode === 0 && b.kind === 1) {
    const pattern = code128Runs(t.text);
    if (!pattern) return;
    span = [...pattern].reduce((sum, n) => sum + Number(n), 0) * b.minWMm;
  }
  const a = t.angleDeg * Math.PI / 180, x = t.mirrored ? -mx : mx;
  const label: AltiumText = { ...t, xMm: t.xMm + x * Math.cos(a) - my * Math.sin(a),
    yMm: t.yMm + x * Math.sin(a) + my * Math.cos(a),
    fmt: { ...t.fmt, fontType: AltiumFontType.TrueType, bold: false, italic: false },
    fontFamily: b.fontName, inverted: false, invertedRect: false,
    textAlign: "left", textBaseline: "bottom", originType: "bottom_left",
    boxWidthMm: span, boxHeightMm: fixed ? h : 0 };
  return { label, width, areaHeight, height: bars ? h : 0 };
}
