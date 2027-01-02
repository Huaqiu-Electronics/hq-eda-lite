/** 将工程图元转换为预览和离线 HTML 共用的 fmt=17 场景流。 */
const MM_TO_DBU = 1e6;

/** @param {number} v */
function mm(v) {
  return v / MM_TO_DBU;
}

/** 顶点已经转换到毫米，返回与绘制和框选一致的轴对齐边界。 */
function bbox(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return [minX, minY, maxX, maxY];
}

/** 线段拆开供拾取，文字保留为一个对象，增量更新沿用原来的 texts 下标。 */
export function boardToCloud(scene) {
  const layersOut = scene.layers || [];
  const traces = [];
  const vias = [];
  const pads = [];
  const paths = [];
  const coppers = [];
  const outlines = [];
  const texts = [];
  // 使用稳定的遍历顺序，避免改变部分图元时增量补丁重排整个图层。
  let oid = 1;

  for (const it of scene.items || []) {
    const kind = String(it.kind || "").toLowerCase();
    const lid = it.layer_id | 0;
    const xs = it.xs || [];
    const ys = it.ys || [];
    const wMm = it.width ? mm(it.width) : 0;
    const hMm = it.height ? mm(it.height) : 0;
    const net = it.net || "";

    if (kind === "trace" && xs.length >= 2) {
      for (let i = 0; i < xs.length - 1; i++) {
        traces.push({
          id: oid++,
          layer_id: lid,
          x1: mm(xs[i]),
          y1: mm(ys[i]),
          x2: mm(xs[i + 1]),
          y2: mm(ys[i + 1]),
          width: wMm || 0.2,
          net,
        });
      }
    } else if (kind === "via" && xs.length) {
      vias.push({
        id: it.id,
        to_layer: it.to_layer,
        blind_buried: !!it.blind_buried,
        x: mm(xs[0]),
        y: mm(ys[0]),
        r: Math.max(0.05, (wMm || 0.4) * 0.5),
        from_layer: lid,
        net,
      });
    } else if ((kind === "pad" || kind === "pin") && xs.length) {
      pads.push({
        id: oid++,
        root_id: it.owner?.id,
        refdes: it.owner?.refdes,
        rot: it.angle,
        shape: it.shape,
        x: mm(xs[0]),
        y: mm(ys[0]),
        w: wMm || 0.5,
        h: hMm || wMm || 0.5,
        layer_id: lid,
        net,
        pin_num: it.pin_num || "",
        pin_name: it.pin_name || "",
      });
    } else if ((kind === "path" || kind === "silk") && xs.length >= 2) {
      for (let i = 0; i < xs.length - 1; i++) {
        paths.push({
          layer_id: lid,
          x1: mm(xs[i]),
          y1: mm(ys[i]),
          x2: mm(xs[i + 1]),
          y2: mm(ys[i + 1]),
          width: wMm || 0.15,
        });
      }
    } else if ((kind === "copper" || kind === "pour") && xs.length >= 3) {
      // 同一铜岛的多个环共享 region_id，便于在渲染时恢复挖空区域。
      const pts = xs.map((x, i) => [mm(x), mm(ys[i])]);
      const b = bbox(pts);
      coppers.push({
        id: oid++,
        ...(it.pin_id && { root_id: it.owner?.id, refdes: it.owner?.refdes, pin_id: it.pin_id, pin_num: it.pin_num }),
        layer_id: lid,
        region_id: it.region_id ?? oid,
        ...(it.pour_id && { pour_id: it.pour_id }),
        points: pts,
        hole: !!it.hole,
        min_x: b[0],
        min_y: b[1],
        max_x: b[2],
        max_y: b[3],
        net,
      });
    } else if (
      ["board", "outline", "keepin", "area", "package"].includes(kind) &&
      xs.length >= 2
    ) {
      const pts = xs.map((x, i) => [mm(x), mm(ys[i])]);
      const b = bbox(pts);
      outlines.push({
        // 机械体仍是普通二维外轮廓，只有三维视图使用其挤出参数。
        ...(it.free_body && { free_body: it.free_body }),
        points: pts,
        layer_id: lid,
        kind,
        min_x: b[0],
        min_y: b[1],
        max_x: b[2],
        max_y: b[3],
      });
    } else if (kind === "label" && xs.length) {
      texts.push({
        id: oid++,
        x: mm(xs[0]),
        y: mm(ys[0]),
        text: String(it.text || ""),
        // 原始字符串和锚点用于属性、搜索与旧版查看器。矢量已在板坐标中排版。
        ...(it.vector && { vector: it.vector }),
        // 缓存的轮廓来自导入时保存的区域，旧场景则没有这些扩展字段。
        ...(it.renderCache && { renderCache: true }),
        ...(it.fontFallback && { fontFallback: true }),
        layer_id: lid,
        align: it.align,
        baseline: it.baseline,
        ...(it.boxWidth > 0 && { maxWidth: mm(it.boxWidth) }),
        size: it.boxHeight > 0 ? Math.min(wMm || 1.0, mm(it.boxHeight)) : wMm || 1.0,
        rot: Number(it.angle || 0),
        mirrored: !!it.mirrored,
        designator: !!it.designator,
      });
    }
  }

  // 画布的包围盒按毫米留白，输入物件坐标仍是工程 DBU。
  const pad = 2.0;
  const bounds = scene.hasBounds
    ? {
        min_x: mm(scene.min_x) - pad,
        min_y: mm(scene.min_y) - pad,
        max_x: mm(scene.max_x) + pad,
        max_y: mm(scene.max_y) + pad,
      }
    : { min_x: 0, min_y: 0, max_x: 1, max_y: 1 };

  // 对象浏览器只收集实际出现的网络，与是否显示丝印无关。
  const netSet = new Set();
  for (const arr of [traces, vias, pads, coppers]) {
    for (const x of arr) if (x.net) netSet.add(x.net);
  }
  const nets = [...netSet].sort();

  return {
    fmt: 17,
    unit: "mm",
    bounds,
    layers: layersOut,
    components: scene.components || [],
    vias,
    traces,
    coppers,
    pads,
    paths,
    outlines,
    texts,
    barcodes: [],
    browser: { nets: nets.map((n) => ({ name: n })) },
    stats: {
      components: scene.components?.length || 0,
      vias: vias.length,
      traces: traces.length,
      coppers: coppers.length,
      // 同一铺铜可能含多个外轮廓与避让孔，只计一次。
      copperAreas: new Set(coppers.filter(c => !c.hole).map(c => c.pour_id ?? c.region_id)).size,
      // 覆盖替代字面与浏览器回退两种情况，不向客户端泄漏磁盘路径。
      fontFallbacks: texts.filter(t => t.fontFallback).length,
      pads: pads.length,
      outlines: outlines.length,
      nets: nets.length,
    },
    truncated: false,
    message: "ok",
  };
}

/** 输出 UTF-8 NDJSON，先发送图层和边界，最后以 done 块结束。 */
export function cloudToNdjson(sc) {
  const lines = [];
  const chunk = (obj) => lines.push(JSON.stringify(obj));
  chunk({
    part: "meta",
    fmt: sc.fmt || 17,
    unit: sc.unit || "mm",
    bounds: sc.bounds,
    layers: sc.layers || [],
    stats: sc.stats || {},
    truncated: !!sc.truncated,
    message: sc.message || "ok",
  });
  for (const key of ["outlines", "components", "vias", "traces"]) {
    chunk({ part: key, [key]: sc[key] || [] });
  }
  const coppers = sc.coppers || [];
  // 铜岛通常占据场景的大部分，分批发送以限制流式解析时的单行大小。
  const batch = 2500;
  if (!coppers.length) {
    chunk({ part: "coppers", coppers: [], append: false, more: false });
  } else {
    for (let i = 0; i < coppers.length; i += batch) {
      const end = Math.min(i + batch, coppers.length);
      chunk({
        part: "coppers",
        coppers: coppers.slice(i, end),
        append: i > 0,
        more: end < coppers.length,
        total: coppers.length,
      });
    }
  }
  // fmt=17 的 texts 是整体替换，分块时旧查看器只能收到最后一批文字。
  for (const key of ["pads", "paths", "texts", "barcodes", "browser"]) {
    chunk({ part: key, [key]: sc[key] || (key === "browser" ? {} : []) });
  }
  chunk({ part: "done" });
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}
