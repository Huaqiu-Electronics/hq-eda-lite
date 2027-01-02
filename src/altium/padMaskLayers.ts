import { type PropMap, readPropRecords } from "./util.js";

// SPM 编号只是属性组序号，工艺层由 LAYER 明确指定。自定义形状不属于基本盘的外扩。
const layers = new Map([["TOPPASTE", 35], ["BOTTOMPASTE", 36], ["TOPSOLDER", 37], ["BOTTOMSOLDER", 38]]);

export function padMaskLayers(props: PropMap, result?: Set<number>) {
  for (const [key, name] of props) {
    if (!key.startsWith("SPM") || !/^SPM\d+\.LAYER$/.test(key)) continue;
    const id = layers.get(name.toUpperCase());
    const group = key.slice(0, -5);
    // 缺少形状或尺寸的残缺属性不能取消基本开窗。显式零尺寸仍占有该层。
    if (!id || !props.get(group + "SHAPE") ||
        !["XSIZE", "YSIZE"].every(k => /^\d+$/.test(props.get(group + k) ?? ""))) continue;
    (result ??= new Set()).add(id);
  }
  return result;
}

/** 以原焊盘流序号合并分批记录，层号不从元件面或相邻焊盘推断。 */
export function customPadMasks(data: Buffer) {
  const result = new Map<number, Set<number>>();
  for (const props of readPropRecords(data)) {
    const raw = props.get("PRIMITIVEINDEX");
    if (!raw || !/^\d+$/.test(raw)) continue;
    const index = Number(raw);
    const ids = padMaskLayers(props, result.get(index));
    if (ids) result.set(index, ids);
  }
  return result;
}
