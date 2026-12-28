import { resolveBoardText } from "./boardText";
import { resolveText } from "./scanUtil";
import type { KicadBoard, KicadFp } from "./types";

/** EDA_TEXT::SetTextSize 对 PCB 字高和字宽分别限幅，单位为 mm。 */
function textSize(mm: number): number {
  return Math.min(250, Math.max(0.001, mm));
}

/** 在写正式标签前解析封装上下文。局部字段优先，未定义的变量保留原文。 */
export function normalizePlotText(board: KicadBoard): void {
  const owners = new Map<string, KicadFp | undefined>();
  for (const fp of board.footprints) {
    // 重复位号不能用来确定某一焊盘属于哪个实例。
    owners.set(fp.refdes, owners.has(fp.refdes) ? undefined : fp);
  }
  const nets = new Map(board.nets.map(net => [net.id, net.name]));
  for (const text of board.texts) {
    text.heightMm = textSize(text.heightMm);
    // 扫描模型中的零宽沿用字高，和原生导入器使用同一缺省语义。
    if (text.charWidthMm !== 0) text.charWidthMm = textSize(text.charWidthMm);
    if (!text.ownerRef || !text.text.includes("${")) continue;
    const fp = owners.get(text.ownerRef);
    if (!fp) continue;
    text.text = text.text.replace(/\$\{([^{}]*)\}/g, (full, token: string) => {
      // ExpandTextVars：空记号 `${}` 删除，与板级展开同一口径。
      if (!token) return "";
      // FOOTPRINT::ResolveTextVar 按焊盘号匹配，保留路径分隔符和前导零。
      const match = /^(SHORT_NET_NAME|NET_NAME)\((.*)\)$/.exec(token);
      if (match) {
        const pad = fp.pads.find(p => p.number === match[2]);
        if (pad) {
          const name = pad.netName || nets.get(pad.netId) || "";
          return match[1] === "SHORT_NET_NAME" ? name.slice(name.lastIndexOf("/") + 1) : name;
        }
      }
      // REFERENCE、VALUE 和用户字段继续由原写入器展开，避免提前处理百分号转义。
      if (resolveText(full, fp.refdes, fp.value, fp.props) !== full) return full;
      return resolveBoardText(full, board.sheet, board.sourcePath);
    });
  }
}
