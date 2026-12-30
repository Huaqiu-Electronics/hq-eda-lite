import font from "@huaqiu/js-gerbv/lib/allegro-stick.json";

type Stroke = [number, number][];

/**
 * 将 NC 工具号投影到以孔心为原点的 BRD 网格。字框边长为源单位。
 * 十字的首字从孔心起笔，其他样式按字框总宽居中，定位宽度不含字间进给。
 */
export function ncGlyphStrokes(text: string, cell: number, quadrant: boolean): Stroke[] {
  const { cellWidth, cellHeight, capHeight } = font;
  const strokes: Stroke[] = [];
  const left = quadrant ? 0 : -Math.floor(text.length * cell / 2);
  const base = quadrant ? 0 : -Math.floor(cell / 2);
  for (let n = 0; n < text.length; ++n) {
    const lines = font.glyphs[text[n] as keyof typeof font.glyphs]?.s;
    // 字形缺失时由调用方保留完整标签，不能单独发布前几个字符。
    if (!lines?.length || lines.some(s => s.length < 4 || s.length % 2)) return [];
    const x0 = left + n * (cell + 1);
    for (const line of lines) {
      const points: Stroke = [];
      // 将字形还原到 ansifont 整数字格。Y 从基线向上，抬笔前后不连线。
      for (let i = 0; i < line.length; i += 2) {
        const x = Math.round(line[i]! * cellWidth / capHeight);
        const y = cellHeight - Math.round(line[i + 1]! * cellHeight / capHeight);
        points.push([Math.floor(x0 + x * cell / cellWidth + 0.5),base + Math.round(y * cell / cellHeight)]);
      }
      strokes.push(points);
    }
  }
  return strokes;
}
