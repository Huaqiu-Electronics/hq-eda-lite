import type { ProjectTables } from "../../orm";
import { boardError, type Row } from "../board/boardEdit";
import { pinOwners } from "../board/objectViews";
import { chainSegments } from "./geomSample";

type Board = Pick<ProjectTables, "rows">;
type Image = {
  name: string;
  places: string[];
  pins: Map<string, string>;
  left: number; bottom: number; right: number; top: number;
};

// Lite 的器件、引脚及板框都以 nm 存储，包括名为 x_mm 的整数字段。
function um(dbu: number) {
  if (!Number.isFinite(dbu)) throw boardError(400, "DSN 坐标无效");
  return (dbu / 1000).toFixed(3);
}

function id(value: string) {
  return /[\s()"\\]/.test(value) || !value ? JSON.stringify(value) : value;
}

/** 同 V5 取第一块板的外轮廓。圆弧按已有几何采样规则转换为 DSN path。 */
function boundary(board: Board) {
  const area = board.rows("area_figure").filter(r => Number(r.figure_type) === 3)
    .sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)))[0];
  if (!area) throw boardError(400, "未找到板框");
  const byOrder = (a: Row, b: Row) => Number(a.seq_no) - Number(b.seq_no);
  const outer = board.rows("area_figure_contour")
    .filter(r => r.area_figure_id === area.id && Number(r.contour_type) === 1).sort(byOrder)[0];
  if (!outer) throw boardError(400, "未找到板框外轮廓");
  const { xs, ys } = chainSegments(board.rows("area_figure_segment")
    .filter(r => r.contour_id === outer.id).sort(byOrder).map(r => ({
      st: Number(r.segment_type), x1: Number(r.x1), y1: Number(r.y1),
      x2: Number(r.x2), y2: Number(r.y2), cx: Number(r.cx), cy: Number(r.cy),
      cw: !!Number(r.clockwise), rad: Number(r.radius),
    })));
  let twiceArea = 0;
  const points = xs.map((x, i) => {
    const next = (i + 1) % xs.length;
    twiceArea += x * ys[next] - xs[next] * ys[i];
    return um(x) + " " + um(ys[i]);
  });
  if (!twiceArea) throw boardError(400, "板框面积无效");
  if (points.at(-1) !== points[0]) points.push(points[0]);
  return points.join("\n        ");
}

function placements(board: Board) {
  const symbols = new Map(board.rows("symbol_def").map(r => [r.id, r]));
  const images = new Map<string, Image>();
  const byRef = new Map<string, Image>();
  const names = new Set<string>();
  const refs = new Map<string, string>();
  const placed = board.rows("component_instance").filter(c => Number(c.placed_flag) && c.refdes?.trim());
  const reserved = new Set(placed.map(c => c.refdes.trim()));
  for (const c of placed) {
    // KiCad 图形封装可能重复使用占位位号。只为 DSN 分配唯一名称，避开真实位号。
    const original = c.refdes.trim();
    let ref = original;
    if (byRef.has(ref)) {
      for (let n = 2; ; n++) {
        ref = original + "_" + n;
        if (!reserved.has(ref) && !byRef.has(ref)) break;
      }
    }
    refs.set(c.id, ref);
    const symbol = symbols.get(c.symbol_def_id);
    const base = symbol?.footprint_name?.trim() || c.package_name?.trim() || ref;
    // 不同库可有同名封装，不能把它们的引脚合并到一个 image。
    const key = symbol ? symbol.id : "ref:" + ref;
    let image = images.get(key);
    if (!image) {
      let name = base;
      for (let n = 2; names.has(name); n++) name = base + "_" + n;
      names.add(name);
      image = { name, places: [], pins: new Map(), left: -500000, bottom: -500000, right: 500000, top: 500000 };
      const left = Number(symbol?.bbox_min_x), right = Number(symbol?.bbox_max_x);
      const bottom = Number(symbol?.bbox_min_y), top = Number(symbol?.bbox_max_y);
      if (left < right && bottom < top) Object.assign(image, { left, right, bottom, top });
      images.set(key, image);
    }
    const side = Number(c.is_mirrored) ? "back" : "front";
    const angle = Number(c.angle_deg || 0);
    if (!Number.isFinite(angle)) throw boardError(400, "器件旋转角度无效 " + ref);
    image.places.push(`(place ${id(ref)} ${um(+c.x_mm)} ${um(+c.y_mm)} ${side} ${angle.toFixed(3)})`);
    byRef.set(ref, image);
  }
  if (!images.size) throw boardError(400, "没有已放置器件");
  return { images, byRef, refs };
}

// Specctra 把位号和引脚号作为两个独立标识符读取，中间的连字符必须留在引号外。
function pinKey(ref: string, no: string) {
  return (ref.includes("-") ? JSON.stringify(ref) : id(ref)) + "-" + id(no);
}

function networks(board: Board, { byRef, refs }: ReturnType<typeof placements>) {
  const owners = pinOwners(board);
  const defs = new Map(board.rows("symbol_pin_def").map(r => [r.id, r]));
  const names = new Map(board.rows("constraint_net").map(r => [r.id, r.netname?.trim()]));
  const connected = new Map<string, string>();
  for (const pin of board.rows("component_pin")) {
    // 按对象树中的器件 ID 绑定，保证同名实例的焊盘不会串网。
    const ref = refs.get(owners.get(pin.id)?.id);
    const image = byRef.get(ref);
    const def = defs.get(pin.symbol_pin_def_id);
    const no = def?.pin_number?.trim();
    if (!image || !no) continue;
    // 封装引脚只定义一次，各实例仍分别绑定网络。
    const x = +def.loc_x_mm, y = +def.loc_y_mm;
    if (!image.pins.has(no)) {
      image.pins.set(no, `(pin Round ${id(no)} ${um(x)} ${um(y)})`);
      image.left = Math.min(image.left, x - 400000);
      image.right = Math.max(image.right, x + 400000);
      image.bottom = Math.min(image.bottom, y - 400000);
      image.top = Math.max(image.top, y + 400000);
    }
    const net = names.get(pin.net_id);
    if (net) connected.set(pinKey(ref, no), net);
  }
  // 旧工程的 netlist 仅补全未绑定的引脚，避免一个引脚出现在两个网络中。
  for (const row of board.rows("netlist")) {
    const ref = row.comp_name?.trim(), no = row.pin_num?.trim(), net = row.net_name?.trim();
    if (!ref || !no) continue;
    const key = pinKey(ref, no);
    if (net && byRef.get(ref)?.pins.has(no) && !connected.has(key)) connected.set(key, net);
  }
  const nets = new Map<string, string[]>();
  for (const [pin, net] of connected) {
    if (!nets.has(net)) nets.set(net, []);
    nets.get(net)!.push(pin);
  }
  return nets;
}

/** 对齐 PCB_V5 FileIO 的双面布线模型。Via 同时在 structure 与 library 声明。 */
export function exportDsn(board: Board): string {
  const outline = boundary(board);
  const layout = placements(board);
  const { images } = layout;
  const nets = networks(board, layout);
  const lines = [
    "(pcb pcb_v5", '  (parser (string_quote ") (space_in_quoted_tokens on) (host_cad PCB_V5) (host_version FileIO))',
    "  (resolution um 10)", "  (unit um)", "  (structure",
    "    (layer F.Cu (type signal))", "    (layer B.Cu (type signal))",
    "    (boundary (path pcb 0", "        " + outline, "    ))",
    "    (via Via)", "    (rule (width 250.000) (clearance 250.000))", "  )", "  (placement",
  ];
  for (const image of images.values()) {
    lines.push(`    (component ${id(image.name)}`, "      " + image.places.join("\n      "), "    )");
  }
  lines.push("  )", "  (library");
  for (const [name, diameter] of [["Round", "1600.000"], ["Via", "800.000"]]) {
    lines.push(`    (padstack ${name} (shape (circle F.Cu ${diameter})) (shape (circle B.Cu ${diameter})) (attach off))`);
  }
  for (const image of images.values()) {
    const x = um(image.left), y = um(image.bottom), X = um(image.right), Y = um(image.top);
    lines.push(`    (image ${id(image.name)}`,
      `      (outline (path signal 0 ${x} ${y} ${X} ${y} ${X} ${Y} ${x} ${Y} ${x} ${y}))`);
    for (const pin of image.pins.values()) lines.push("      " + pin);
    lines.push("    )");
  }
  lines.push("  )", "  (network");
  for (const [name, pins] of nets) lines.push(`    (net ${id(name)} (pins ${pins.join(" ")}))`);
  return [...lines, "  )", ")", ""].join("\n");
}
