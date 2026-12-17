import { DOMParser, type Element } from "@xmldom/xmldom";
import { boardError } from "../board/boardEdit";
import { outlineFields } from "../board/padOutline";
import { pskOutline } from "./viaPskOutline";
import { toDbu } from "../board/sections";

const uses = new Map([["regularpad", 1], ["pad", 1], ["antipad", 2], ["thermalpad", 3]]);
const shapes = new Map([["rectangle", 1], ["square", 1], ["circle", 2], ["roundrect", 3],
  ["roundedrectangle", 3], ["rounded_rectangle", 3], ["oval", 4], ["oblong", 4], ["polygon", 5],
  ["shape_symbol", 5], ["shapesymbol", 5], ["regularpolygon", 6], ["octagonal", 6]]);
const attr = (el: Element | undefined, key: string) => el?.getAttribute(key)?.trim() || "";
const tag = (el: Element) => el.tagName.toLowerCase();
const children = (el: Element) => Array.from(el.childNodes).filter(n => n.nodeType === 1) as Element[];

/** PSK 数值只量化一次。非法尺寸或无法表达的几何不允许以空图形保存。 */
function number(el: Element, key: string) {
  const value = Number(attr(el, key));
  if (!Number.isFinite(value)) throw boardError(400, "PSK 数值无效：" + key);
  return value;
}

/** 与 V5 同样只接受一个独立定义，保留用户选择的 XML 供工程再次导出。 */
export function parseViaPsk(xml: unknown) {
  if (typeof xml !== "string" || !xml || xml.length > 256000 || /<!DOCTYPE|<!ENTITY/i.test(xml))
    throw boardError(400, "PSK 文本无效或过大");
  const doc = new DOMParser({ onError: () => { throw boardError(400, "PSK XML 无效"); } })
    .parseFromString(xml, "text/xml");
  const stacks = Array.from(doc.getElementsByTagName("*")).filter(el => tag(el) === "padstack");
  const stack = stacks[0], name = attr(stack, "Name");
  if (stacks.length !== 1 || !name || name.length > 128) throw boardError(400, "PSK 需要一个有名称的焊盘栈");
  const nodes = children(stack);
  const unit = attr(nodes.find(n => tag(n) === "units"), "Type") || "mm";
  const scale = new Map([["mm", 1], ["millimeter", 1], ["mil", .0254], ["mils", .0254],
    ["dbu", 1e-6], ["inch", 25.4], ["in", 25.4]]).get(unit.toLowerCase());
  if (!scale) throw boardError(400, "不支持的 PSK 单位：" + unit);
  const length = (el: Element, key: string) => {
    const dbu = toDbu(number(el, key) * scale);
    if (!Number.isSafeInteger(dbu)) throw boardError(400, "PSK 尺寸越界");
    return dbu;
  };
  // 金属化和孔形是两个独立属性。没有 plating 列的旧库仍由原始 XML 保留来源。
  const drill = nodes.find(n => tag(n) === "drill");
  const holes = drill ? children(drill).filter(n => ["hole", "slot"].includes(tag(n))) : [];
  if (holes.length > 1) throw boardError(400, "PSK 钻孔定义重复");
  const hole = holes[0];
  const drillType = !hole ? 0 : tag(hole) === "slot" ? 2 : 1;
  const diameter = hole ? length(hole, "FinishedSize") : 0;
  const slotX = hole ? length(hole, "XSize") : 0, slotY = hole ? length(hole, "YSize") : 0;
  if ((drillType === 1 && diameter <= 0) || (drillType === 2 && Math.min(slotX, slotY) <= 0))
    throw boardError(400, "PSK 孔尺寸无效");
  const pads = Array.from(stack.getElementsByTagName("*")).filter(el => uses.has(tag(el))).map(el => {
    // 允许 DesignLayers 等容器，层归属取最近的 DesignLayer 或 MaskLayer。
    let layer = el.parentNode as Element;
    while (layer !== stack && !["designlayer", "masklayer"].includes(tag(layer))) layer = layer.parentNode as Element;
    const scope = attr(layer, "Usage") || attr(layer, "Name");
    const shape = el.getElementsByTagName("ShapeSymbol").length ? "ShapeSymbol" : attr(el, "Geometry");
    const kind = shapes.get(shape.toLowerCase());
    if (layer === stack || !scope || !kind) throw boardError(400, "PSK 层或焊盘形状不支持：" + shape);
    const d = length(el, "Diameter");
    const outline = kind === 5 ? pskOutline(el, scale) : undefined;
    const points = outline?.points;
    // 完整圆保存为参数圆，避免在后续编辑中使用离散轮廓代替原始直径。
    if (outline?.circle) {
      const size = toDbu(outline.circle.diameter);
      if (!Number.isSafeInteger(size) || size <= 0) throw boardError(400, "PSK 圆形尺寸无效");
      return { scope, mask: tag(layer) === "masklayer", use: uses.get(tag(el))!, shape: "Circle", kind: 2,
        width: size, height: size, diameter: size, radius: 0, sides: 0, rotation: number(el, "Rotation"),
        x: toDbu(outline.circle.x), y: toDbu(outline.circle.y), raw: "" };
    }
    const bounds = points && outlineFields(points);
    const width = bounds ? Number(bounds.width_mm) : length(el, "Width") || d;
    const height = bounds ? Number(bounds.height_mm) : length(el, "Height") || width;
    if (Math.min(width, height) <= 0) throw boardError(400, "PSK 焊盘尺寸无效");
    return { scope, mask: tag(layer) === "masklayer", use: uses.get(tag(el))!, shape, kind, width, height,
      diameter: kind === 2 ? d || width : d, radius: length(el, "CornerRadius"), points,
      raw: points ? JSON.stringify({ shapeGraphicsXml: outline?.xml, outline: points }) : "",
      x: length(el, "OffsetX"), y: length(el, "OffsetY"), rotation: number(el, "Rotation"),
      sides: shape.toLowerCase() === "octagonal" ? 8 : number(el, "SideCount") };
  });
  if (!pads.length && !hole) throw boardError(400, "PSK 缺少焊盘或孔定义");
  return { name, xml, unit, usage: attr(stack, "Usage"), pads, drillType, diameter, slotX, slotY,
    drillName: attr(drill, "Name"), plating: Number(/^plated$/i.test(attr(drill, "Plating"))) };
}

/** 标准位置按工程真实层号排序展开，底层不能固化为第一个内层。 */
export function resolvePskLayers(layers: { id: string; title: string }[]) {
  const ids = layers.map(layer => Number(layer.id));
  const names = new Map(layers.map(layer => [layer.title, Number(layer.id)]));
  ids.forEach((id, i) => {
    names.set("Conductor" + (i + 1), id);
    if (i > 0 && i < ids.length - 1) names.set("Inner" + i, id);
  });
  for (const key of ["Begin", "Start", "Top", "F.Cu"]) names.set(key, ids[0]);
  for (const key of ["End", "Bottom", "B.Cu"]) names.set(key, ids[ids.length - 1]);
  return (scope: string) => {
    if (scope === "All") return ids;
    if (scope === "Internal") return ids.slice(1, -1);
    if (!names.has(scope)) throw boardError(400, "PSK 引用了不存在的层：" + scope);
    return [names.get(scope)!];
  };
}
