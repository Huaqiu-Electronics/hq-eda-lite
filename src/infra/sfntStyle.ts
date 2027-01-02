/** 从 SFNT OS/2 表读正式 usWeightClass 与 fsSelection（不依赖英文样式名，兼容 Fet/Fett）。 */
export function readSfntOs2Style(blob: Buffer): { weight: number; italic: number; regular: boolean } | null {
  if (blob.length < 12) return null;
  const numTables = blob.readUInt16BE(4);
  if (12 + numTables * 16 > blob.length) return null;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (blob.toString("ascii", rec, rec + 4) === "OS/2") {
      const off = blob.readUInt32BE(rec + 8);
      const len = blob.readUInt32BE(rec + 12);
      if (len >= 64 && off + 64 <= blob.length) {
        const usWeight = blob.readUInt16BE(off + 4);
        const fsSel = blob.readUInt16BE(off + 62);
        const italic = (fsSel & 0x0001) !== 0 ? 1 : 0;
        const weight = usWeight >= 100 && usWeight <= 1000 ? usWeight : (fsSel & 0x0020) !== 0 ? 700 : 400;
        // Regular 表示该族的常规样式，独立于字重。拒绝与粗体、斜体或倾斜体标志冲突的表项。
        return { weight, italic, regular: (fsSel & 0x261) === 0x40 };
      }
      break;
    }
  }
  return null;
}
