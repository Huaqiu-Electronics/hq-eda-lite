/**
 * Pure schematic interaction, tree indexing, bounds, camera focus, and selection helpers.
 * Shared by schview/app.js, schview/panels.js, and Node unit tests (no DOM dependency).
 */

export const PIN_CONNECT_TOL = 8;
export const CAMERA_MIN_SCALE = 0.02;
export const CAMERA_MAX_SCALE = 40;

const DEFAULT_ICONS = {
  folder: "icons/folder.svg",
  sheet: "icons/sheet.svg",
  page: "icons/page.svg",
  component: "icons/component.svg",
  pin: "icons/pin.svg",
  net: "icons/net.svg",
};

/**
 * Strictly parse a non-negative finite number; rejects null, undefined, "", whitespace, booleans.
 * @param {any} v
 * @returns {number|null}
 */
export function parseNonNegNumber(v) {
  if (v == null || typeof v === "boolean") return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Strictly parse a non-negative safe integer.
 * @param {any} v
 * @returns {number|null}
 */
export function parseNonNegInt(v) {
  const n = parseNonNegNumber(v);
  if (n == null || !Number.isInteger(n)) return null;
  return n;
}

/**
 * @param {any} pt
 * @returns {pt is { x:number, y:number }}
 */
export function isFinitePoint(pt) {
  if (!pt || typeof pt !== "object") return false;
  if (pt.x == null || pt.y == null || typeof pt.x === "boolean" || typeof pt.y === "boolean") {
    return false;
  }
  if ((typeof pt.x === "string" && pt.x.trim() === "") || (typeof pt.y === "string" && pt.y.trim() === "")) {
    return false;
  }
  return Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y));
}

/**
 * @param {number} px
 * @param {number} py
 * @param {number} ax
 * @param {number} ay
 * @param {number} bx
 * @param {number} by
 * @returns {number}
 */
export function distPointSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Normalize and deduplicate a list of group IDs while keeping order.
 * @param {any} gids
 * @returns {number[]}
 */
export function normalizeGroupIds(gids) {
  let raw = [];
  if (Array.isArray(gids)) {
    raw = gids;
  } else if (gids != null) {
    raw = [gids];
  }
  /** @type {number[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = parseNonNegNumber(item);
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * @param {any[]|null|undefined} pages
 * @param {any} index
 * @returns {number}
 */
export function clampPageIndex(pages, index) {
  const len = Array.isArray(pages) ? pages.length : 0;
  if (len <= 0) return 0;
  const parsed = parseNonNegInt(index);
  if (parsed == null) return 0;
  return Math.max(0, Math.min(parsed, len - 1));
}

/**
 * @param {{ minX:number, minY:number, maxX:number, maxY:number }} acc
 * @param {any} x
 * @param {any} y
 */
function extendAcc(acc, x, y) {
  if (x == null || y == null || typeof x === "boolean" || typeof y === "boolean") return;
  if ((typeof x === "string" && x.trim() === "") || (typeof y === "string" && y.trim() === "")) return;
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
  if (nx < acc.minX) acc.minX = nx;
  if (ny < acc.minY) acc.minY = ny;
  if (nx > acc.maxX) acc.maxX = nx;
  if (ny > acc.maxY) acc.maxY = ny;
}

function finalizeAcc(acc) {
  if (!Number.isFinite(acc.minX) || !Number.isFinite(acc.minY)) return null;
  return {
    x: acc.minX,
    y: acc.minY,
    w: Math.max(0, acc.maxX - acc.minX),
    h: Math.max(0, acc.maxY - acc.minY),
  };
}

/**
 * @param {any} b
 * @param {any} extra
 */
function unionBounds(b, extra) {
  if (!b) return extra ? { ...extra } : null;
  if (!extra) return { ...b };
  const minX = Math.min(b.x, extra.x);
  const minY = Math.min(b.y, extra.y);
  const maxX = Math.max(b.x + b.w, extra.x + extra.w);
  const maxY = Math.max(b.y + b.h, extra.y + extra.h);
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * Compute bounds of primitives belonging to group `gid` (ignoring junctions and non-finite points).
 * @param {any} page
 * @param {number} gid
 * @returns {{ x:number, y:number, w:number, h:number }|null}
 */
export function groupBounds(page, gid) {
  const id = parseNonNegNumber(gid);
  if (!page || id == null) return null;
  const acc = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const p of page.prims || []) {
    if (!p || p.role === "junction") continue;
    if (typeof p.groupId !== "number" || p.groupId !== id) continue;
    for (const pt of p.pts || []) {
      if (isFinitePoint(pt)) extendAcc(acc, pt.x, pt.y);
    }
  }
  return finalizeAcc(acc);
}

/**
 * Compute bounds of a symbol pin (falls back to connPts[pinIndex] when pin x/y are absent).
 * @param {any} group
 * @param {number} pinIndex
 * @returns {{ x:number, y:number, w:number, h:number }|null}
 */
export function pinBounds(group, pinIndex) {
  const idx = parseNonNegInt(pinIndex);
  if (!group || idx == null) return null;
  const acc = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const pin = Array.isArray(group.pins) ? group.pins[idx] : null;
  if (pin) {
    extendAcc(acc, pin.x, pin.y);
    extendAcc(acc, pin.x0, pin.y0);
  }
  if (!Number.isFinite(acc.minX) && Array.isArray(group.connPts) && group.connPts[idx]) {
    const c = group.connPts[idx];
    extendAcc(acc, c.x, c.y);
  }
  return finalizeAcc(acc);
}

/**
 * Target bounds for locating a group: uses primitive bounds first, then pins / connPts.
 * @param {any} page
 * @param {any} group
 * @returns {{ x:number, y:number, w:number, h:number }|null}
 */
export function groupTargetBounds(page, group) {
  if (!group) return null;
  const gid = parseNonNegNumber(group.id);
  const primBox = gid != null ? groupBounds(page, gid) : null;
  if (primBox) return primBox;
  const acc = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const pin of Array.isArray(group.pins) ? group.pins : []) {
    if (!pin) continue;
    extendAcc(acc, pin.x, pin.y);
    extendAcc(acc, pin.x0, pin.y0);
  }
  for (const pt of Array.isArray(group.connPts) ? group.connPts : []) {
    if (isFinitePoint(pt)) extendAcc(acc, pt.x, pt.y);
  }
  return finalizeAcc(acc);
}

/**
 * Compute union bounds for a net across all of its wire groups and connected pin references.
 * @param {any} page
 * @param {number[]} wireGroupIds
 * @param {{ groupId:number, pinIndex:number }[]} [pinRefs]
 * @returns {{ x:number, y:number, w:number, h:number }|null}
 */
export function netBounds(page, wireGroupIds, pinRefs) {
  if (!page) return null;
  const ids = new Set(normalizeGroupIds(wireGroupIds));
  /** @type {{ x:number, y:number, w:number, h:number }|null} */
  let acc = null;
  const groups = Array.isArray(page.groups) ? page.groups : [];
  for (const g of groups) {
    if (!g) continue;
    const gid = parseNonNegNumber(g.id);
    if (gid == null || !ids.has(gid)) continue;
    acc = unionBounds(acc, groupTargetBounds(page, g));
  }
  for (const gid of ids) {
    acc = unionBounds(acc, groupBounds(page, gid));
  }
  if (Array.isArray(pinRefs) && pinRefs.length) {
    const groupById = new Map();
    for (const g of groups) {
      const gid = g ? parseNonNegNumber(g.id) : null;
      if (gid != null) groupById.set(gid, g);
    }
    for (const ref of pinRefs) {
      if (!ref) continue;
      const g = groupById.get(parseNonNegNumber(ref.groupId));
      if (!g) continue;
      acc = unionBounds(acc, pinBounds(g, ref.pinIndex));
    }
  }
  return acc;
}

/**
 * Compute the camera that brings `bounds` comfortably back into the viewport after pan/zoom.
 * Leaves camera untouched when bounds are already comfortably visible with margin.
 * @param {{ x:number, y:number, scale:number }} camera
 * @param {{ x:number, y:number, w:number, h:number }|null} bounds
 * @param {number} viewportW
 * @param {number} viewportH
 * @param {{ minPx?:number, desiredFraction?:number, fitMarginPx?:number, minScale?:number, fitFill?:number }} [opts]
 * @returns {{ camera:{ x:number, y:number, scale:number }, changed:boolean }}
 */
export function focusBoundsInView(camera, bounds, viewportW, viewportH, opts) {
  const safeCam = {
    x: camera && Number.isFinite(camera.x) ? camera.x : 0,
    y: camera && Number.isFinite(camera.y) ? camera.y : 0,
    scale: camera && Number.isFinite(camera.scale) && camera.scale > 0 ? camera.scale : 1,
  };
  if (
    !bounds ||
    !Number.isFinite(bounds.x) ||
    !Number.isFinite(bounds.y) ||
    !Number.isFinite(bounds.w) ||
    !Number.isFinite(bounds.h) ||
    !(viewportW > 0) ||
    !(viewportH > 0)
  ) {
    return { camera: safeCam, changed: false };
  }

  const bw = Math.max(0, bounds.w);
  const bh = Math.max(0, bounds.h);
  const cx = bounds.x + bw / 2;
  const cy = bounds.y + bh / 2;

  const pad = Math.min(
    opts?.fitMarginPx ?? 48,
    Math.max(12, Math.min(viewportW, viewportH) * 0.12)
  );
  const availW = Math.max(1, viewportW - pad * 2);
  const availH = Math.max(1, viewportH - pad * 2);
  const minPx = opts?.minPx ?? 28;
  const desiredFraction = opts?.desiredFraction ?? 0.35;
  const fitFill = opts?.fitFill ?? 0.85;
  const clampScale = (s) => Math.max(CAMERA_MIN_SCALE, Math.min(CAMERA_MAX_SCALE, s));

  const sx0 = safeCam.x + bounds.x * safeCam.scale;
  const sy0 = safeCam.y + bounds.y * safeCam.scale;
  const sx1 = safeCam.x + (bounds.x + bw) * safeCam.scale;
  const sy1 = safeCam.y + (bounds.y + bh) * safeCam.scale;

  const inView = sx0 >= pad && sx1 <= viewportW - pad && sy0 >= pad && sy1 <= viewportH - pad;
  const spanW = bw * safeCam.scale;
  const spanH = bh * safeCam.scale;
  const maxWorldSpan = Math.max(bw, bh);
  const tooBig = spanW > availW || spanH > availH;
  const tooSmall = maxWorldSpan > 0 && Math.max(spanW, spanH) < minPx;
  const minScale = opts?.minScale && Number.isFinite(opts.minScale) && opts.minScale > 0
    ? clampScale(opts.minScale)
    : 0;
  const belowMinScale = maxWorldSpan === 0 && minScale > 0 && safeCam.scale < minScale;

  if (inView && !tooBig && !tooSmall && !belowMinScale) {
    return { camera: safeCam, changed: false };
  }

  let nextScale = safeCam.scale;
  if (tooBig) {
    const sx = bw > 0 ? (availW * fitFill) / bw : CAMERA_MAX_SCALE;
    const sy = bh > 0 ? (availH * fitFill) / bh : CAMERA_MAX_SCALE;
    nextScale = clampScale(Math.min(sx, sy));
  } else if (tooSmall) {
    const desiredPx = Math.min(availW, availH) * desiredFraction;
    const fitCapW = bw > 0 ? (availW * fitFill) / bw : CAMERA_MAX_SCALE;
    const fitCapH = bh > 0 ? (availH * fitFill) / bh : CAMERA_MAX_SCALE;
    const targetScale = desiredPx / maxWorldSpan;
    nextScale = clampScale(Math.max(safeCam.scale, Math.min(fitCapW, fitCapH, targetScale)));
  } else if (belowMinScale) {
    nextScale = minScale;
  }

  const nextCam = {
    scale: nextScale,
    x: viewportW / 2 - cx * nextScale,
    y: viewportH / 2 - cy * nextScale,
  };
  const changed =
    Math.abs(nextCam.scale - safeCam.scale) > 1e-9 ||
    Math.abs(nextCam.x - safeCam.x) > 1e-6 ||
    Math.abs(nextCam.y - safeCam.y) > 1e-6;
  return { camera: nextCam, changed };
}

/**
 * Compute collision-free net identifiers for a wire group.
 * Named nets use prefix `n:` / `net_n_`; unnamed nets use `u:` / `net_u_`.
 * @param {any} wireGroup
 * @returns {{ netKey:string, netName:string, nodeId:string, suffix:string }|null}
 */
export function netIdentityForWire(wireGroup) {
  if (!wireGroup) return null;
  const gid = parseNonNegNumber(wireGroup.id);
  const rawName = String(wireGroup.title == null ? "" : wireGroup.title).trim();
  if (rawName) {
    const suffix = "n_" + encodeURIComponent(rawName);
    return {
      netKey: "n:" + rawName,
      netName: rawName,
      nodeId: "net_" + suffix,
      suffix,
    };
  }
  if (gid == null) return null;
  const suffix = "u_" + String(gid);
  return {
    netKey: "u:" + String(gid),
    netName: "N" + String(gid),
    nodeId: "net_" + suffix,
    suffix,
  };
}

/**
 * Format pin display number without losing numeric `0`.
 * @param {any} pin
 * @param {number} index
 * @returns {string}
 */
export function pinNumberLabel(pin, index) {
  if (pin && pin.number != null) {
    const s = String(pin.number).trim();
    if (s !== "") return s;
  }
  return String(index + 1);
}

// Infer generated wire labels from a nearby port or power symbol before
// indexing, so the tree and canvas resolve the same electrical network.
function wireWithLabel(wire, labels) {
  const title = String(wire.title || "").trim();
  if (title && !title.startsWith("$")) return wire;
  for (const pt of wire.connPts || []) {
    if (!isFinitePoint(pt)) continue;
    let distance = 8;
    let name = "";
    for (const label of labels) {
      for (const spot of label.points) {
        const d = Math.hypot(pt.x - spot.x, pt.y - spot.y);
        if (d <= distance) {
          name = label.name;
          distance = d;
        }
      }
    }
    if (name) return { ...wire, title: name };
  }
  return title ? { ...wire, title: "" } : wire;
}

/**
 * Collect symbol pin entries once for fast matching.
 * @param {any} page
 */
function collectSymbolPins(page) {
  /** @type {{ groupId:number, ref:string, pinIndex:number, number:string, name:string, type:string, x:number, y:number }[]} */
  const out = [];
  for (const g of (page && page.groups) || []) {
    if (!g || g.kind !== "symbol") continue;
    const gid = parseNonNegNumber(g.id);
    if (gid == null) continue;
    const ref = g.title != null && String(g.title).trim() !== "" ? String(g.title) : String(gid);
    const pins = Array.isArray(g.pins) ? g.pins : [];
    const connPts = Array.isArray(g.connPts) ? g.connPts : [];
    for (let i = 0; i < pins.length; i++) {
      const pin = pins[i] || {};
      let x = pin.x;
      let y = pin.y;
      if (!isFinitePoint({ x, y })) {
        const c = connPts[i];
        if (!isFinitePoint(c)) continue;
        x = c.x;
        y = c.y;
      }
      out.push({
        groupId: gid,
        ref,
        pinIndex: i,
        number: pinNumberLabel(pin, i),
        name: String(pin.name == null ? "" : pin.name),
        type: String(pin.type == null ? "" : pin.type),
        x: Number(x),
        y: Number(y),
      });
    }
  }
  return out;
}

/**
 * Collect all wire segments (from wire prims and connPts pairs) for a wire group.
 * @param {any} wireGroup
 * @param {Map<number, any[]>} wirePrimsByGroup
 * @returns {{ a:{x:number,y:number}, b:{x:number,y:number} }[]}
 */
function collectWireSegments(wireGroup, wirePrimsByGroup) {
  /** @type {{ a:{x:number,y:number}, b:{x:number,y:number} }[]} */
  const segs = [];
  const gid = parseNonNegNumber(wireGroup && wireGroup.id);
  const prims = gid != null ? wirePrimsByGroup.get(gid) || [] : [];
  for (const p of prims) {
    const pts = Array.isArray(p.pts) ? p.pts : [];
    for (let i = 0; i + 1 < pts.length; i++) {
      if (isFinitePoint(pts[i]) && isFinitePoint(pts[i + 1])) {
        segs.push({
          a: { x: Number(pts[i].x), y: Number(pts[i].y) },
          b: { x: Number(pts[i + 1].x), y: Number(pts[i + 1].y) },
        });
      }
    }
  }
  const cps = Array.isArray(wireGroup && wireGroup.connPts) ? wireGroup.connPts : [];
  for (let i = 0; i + 1 < cps.length; i++) {
    if (isFinitePoint(cps[i]) && isFinitePoint(cps[i + 1])) {
      segs.push({
        a: { x: Number(cps[i].x), y: Number(cps[i].y) },
        b: { x: Number(cps[i + 1].x), y: Number(cps[i + 1].y) },
      });
    }
  }
  return segs;
}

/**
 * Match symbol pins attached to a wire endpoint or lying on a wire segment (T-junction).
 * Includes stacked pins at the same distance (within 0.5 world unit of closest endpoint hit).
 */
function findAttachedPins(wireGroup, symbolPins, wirePrimsByGroup, tol) {
  /** @type {any[]} */
  const hits = [];
  const seen = new Set();
  const addHit = (pin) => {
    const k = pin.groupId + ":" + pin.pinIndex;
    if (seen.has(k)) return;
    seen.add(k);
    hits.push(pin);
  };

  for (const pt of Array.isArray(wireGroup.connPts) ? wireGroup.connPts : []) {
    if (!isFinitePoint(pt)) continue;
    const px = Number(pt.x);
    const py = Number(pt.y);
    let bestDist = Infinity;
    /** @type {{ pin:any, d:number }[]} */
    const cands = [];
    for (const sp of symbolPins) {
      const d = Math.hypot(px - sp.x, py - sp.y);
      if (d <= tol) {
        cands.push({ pin: sp, d });
        if (d < bestDist) bestDist = d;
      }
    }
    for (const c of cands) {
      if (c.d <= bestDist + 0.5) addHit(c.pin);
    }
  }

  const segs = collectWireSegments(wireGroup, wirePrimsByGroup);
  for (const seg of segs) {
    for (const sp of symbolPins) {
      const d = distPointSeg(sp.x, sp.y, seg.a.x, seg.a.y, seg.b.x, seg.b.y);
      if (d <= tol) addHit(sp);
    }
  }
  return hits;
}

/**
 * Build net index strictly for one schematic page.
 * Merges wires sharing the same net name, attaches endpoint and T-junction pins,
 * and deduplicates pins by `groupId:pinIndex` so same-name symbols are preserved.
 * @param {any} page
 * @param {number} [tol]
 */
export function buildPageNetIndex(page, tol = PIN_CONNECT_TOL) {
  /** @type {Map<string, any>} */
  const byKey = new Map();
  /** @type {Map<string, any>} */
  const byId = new Map();
  /** @type {Map<string, any[]>} */
  const byName = new Map();
  /** @type {Map<number, any>} */
  const wireGroupToNet = new Map();
  /** @type {Map<string, string>} */
  const pinKeyToNetPinId = new Map();
  /** @type {Map<string, { netNodeId:string, netKey:string, netName:string, groupId:number, pinIndex:number }>} */
  const netPinById = new Map();

  if (!page || !Array.isArray(page.groups)) {
    return { nets: [], byKey, byId, byName, wireGroupToNet, pinKeyToNetPinId, netPinById };
  }

  /** @type {Map<number, any[]>} */
  const wirePrimsByGroup = new Map();
  for (const p of page.prims || []) {
    if (!p || p.role === "junction") continue;
    if (p.role !== "wire" && p.role !== "wireAlias" && p.kind !== "line" && p.kind !== "poly") continue;
    const gid = parseNonNegNumber(p.groupId);
    if (gid == null) continue;
    let list = wirePrimsByGroup.get(gid);
    if (!list) {
      list = [];
      wirePrimsByGroup.set(gid, list);
    }
    list.push(p);
  }

  const symbolPins = collectSymbolPins(page);
  const labels = page.groups
    .filter(g => g?.kind === "symbol" && ["power", "offpage", "port"].includes(g.symbolKind))
    .map(g => {
      const pins = (g.pins || []).filter(isFinitePoint);
      return { name: String(g.title || g.value || "").trim(),
        points: pins.length ? pins : (g.connPts || []).filter(isFinitePoint) };
    })
    .filter(label => label.name && !label.name.startsWith("$"));

  for (const g of page.groups) {
    if (!g || g.kind !== "wire") continue;
    const gid = parseNonNegNumber(g.id);
    if (gid == null) continue;
    const ident = netIdentityForWire(wireWithLabel(g, labels));
    if (!ident) continue;

    let net = byKey.get(ident.netKey);
    if (!net) {
      net = {
        id: ident.nodeId,
        netKey: ident.netKey,
        netName: ident.netName,
        suffix: ident.suffix,
        groupIds: [],
        _groupSet: new Set(),
        pinRefs: [],
        _pinSet: new Set(),
      };
      byKey.set(ident.netKey, net);
      byId.set(ident.nodeId, net);
      let sameName = byName.get(ident.netName);
      if (!sameName) {
        sameName = [];
        byName.set(ident.netName, sameName);
      }
      sameName.push(net);
    }
    if (!net._groupSet.has(gid)) {
      net._groupSet.add(gid);
      net.groupIds.push(gid);
    }
    wireGroupToNet.set(gid, net);

    const attached = findAttachedPins(g, symbolPins, wirePrimsByGroup, tol);
    for (const hit of attached) {
      const pk = hit.groupId + ":" + hit.pinIndex;
      if (net._pinSet.has(pk)) continue;
      net._pinSet.add(pk);
      const pinId = `netpin_${net.suffix}_${hit.groupId}_${hit.pinIndex}`;
      const pinRef = {
        id: pinId,
        groupId: hit.groupId,
        pinIndex: hit.pinIndex,
        ref: hit.ref,
        number: hit.number,
        name: hit.name,
        type: hit.type,
        title: `${hit.ref}.${hit.number}`,
      };
      net.pinRefs.push(pinRef);
      netPinById.set(pinId, {
        netNodeId: pinId,
        netKey: net.netKey,
        netName: net.netName,
        groupId: hit.groupId,
        pinIndex: hit.pinIndex,
      });
      if (!pinKeyToNetPinId.has(pk)) {
        pinKeyToNetPinId.set(pk, pinId);
      }
    }
  }

  const nets = Array.from(byKey.values())
    .map((n) => {
      n.pinRefs.sort((a, b) => {
        const cmp = String(a.title).localeCompare(String(b.title));
        if (cmp !== 0) return cmp;
        if (a.groupId !== b.groupId) return a.groupId - b.groupId;
        return a.pinIndex - b.pinIndex;
      });
      return {
        id: n.id,
        netKey: n.netKey,
        netName: n.netName,
        groupIds: n.groupIds.slice(),
        pinRefs: n.pinRefs.slice(),
      };
    })
    .sort((a, b) => String(a.netName).localeCompare(String(b.netName)));

  // Refresh maps with clean immutable entries
  byKey.clear();
  byId.clear();
  byName.clear();
  wireGroupToNet.clear();
  for (const n of nets) {
    byKey.set(n.netKey, n);
    byId.set(n.id, n);
    let list = byName.get(n.netName);
    if (!list) {
      list = [];
      byName.set(n.netName, list);
    }
    list.push(n);
    for (const gid of n.groupIds) wireGroupToNet.set(gid, n);
  }

  return { nets, byKey, byId, byName, wireGroupToNet, pinKeyToNetPinId, netPinById };
}

/**
 * Resolve a net selection request strictly against the active page.
 * Returns null when the target does not exist on the active page.
 * @param {any} page
 * @param {any} args
 * @param {any} [precomputedIndex]
 */
export function resolveNetSelection(page, args, precomputedIndex) {
  if (!page || !args || typeof args !== "object") return null;
  const idx = precomputedIndex || buildPageNetIndex(page);
  if (args.nodeId != null && String(args.nodeId) !== "") {
    const hit = idx.byId.get(String(args.nodeId));
    if (hit && hit.groupIds.length) return hit;
  }
  if (args.netKey != null && String(args.netKey) !== "") {
    const hit = idx.byKey.get(String(args.netKey));
    if (hit && hit.groupIds.length) return hit;
  }
  if (args.netName != null && String(args.netName).trim() !== "") {
    const name = String(args.netName).trim();
    const list = idx.byName.get(name);
    if (list && list.length === 1 && list[0].groupIds.length) return list[0];
    // If unnamed net literal collided with named net, prefer exact named net `n:<name>`.
    const named = idx.byKey.get("n:" + name);
    if (named && named.groupIds.length) return named;
    if (list && list.length && list[0].groupIds.length) return list[0];
  }
  const candIds = normalizeGroupIds(args.groupIds);
  if (candIds.length) {
    const valid = candIds.filter((gid) => idx.wireGroupToNet.has(gid));
    if (valid.length) {
      const firstNet = idx.wireGroupToNet.get(valid[0]);
      if (firstNet && firstNet.groupIds.every((id) => valid.includes(id)) && valid.length === firstNet.groupIds.length) {
        return firstNet;
      }
      return {
        id: firstNet ? firstNet.id : "",
        netKey: firstNet ? firstNet.netKey : "",
        netName: firstNet ? firstNet.netName : "",
        groupIds: valid,
        pinRefs: firstNet ? firstNet.pinRefs : [],
      };
    }
  }
  return null;
}

function makeUniqueId(base, seen) {
  let id = base;
  let seq = 2;
  while (seen.has(id)) {
    id = `${base}_${seq++}`;
  }
  seen.add(id);
  return id;
}

/**
 * Occurrence mode file tree builder with unique IDs and full `pageIndexById`.
 * @param {string} fileName
 * @param {any} doc
 * @param {Record<string, string>} [icons]
 */
export function buildFileTreeOcc(fileName, doc, icons = DEFAULT_ICONS) {
  /** @type {{ id:string, index:number }[]} */
  const pageIndexRows = [];
  /** @type {Record<string, number>} */
  const pageIndexById = Object.create(null);
  const seenIds = new Set(["design_resources", "sch_doc"]);
  const nav = doc && doc.navTree;
  if (!nav) {
    return buildFileTreeFlat(fileName, (doc && doc.pages) || [], icons);
  }

  function navToUi(node) {
    if (!node) return null;
    if (node.kind === "sch") {
      const rawId =
        "sch_" +
        String(node.occPath || node.title || "sch")
          .replace(/[^\w./()-]/g, "_")
          .replace(/\//g, "_");
      const id = makeUniqueId(rawId, seenIds);
      const kids = (node.children || []).map((c) => navToUi(c)).filter(Boolean);
      return {
        id,
        title: String(node.title || ""),
        icon: icons.sheet,
        children: kids.length ? kids : undefined,
      };
    }
    if (node.kind === "page") {
      const idx = parseNonNegInt(node.pageIndex);
      const baseId = idx != null ? `page_${idx}` : `page_${String(node.title || "PAGE")}`;
      const leafId = makeUniqueId(baseId, seenIds);
      if (idx != null) {
        pageIndexRows.push({ id: leafId, index: idx });
        pageIndexById[leafId] = idx;
      }
      const kids = (node.children || []).map((c) => navToUi(c)).filter(Boolean);
      return {
        id: leafId,
        title: String(node.title || "PAGE1") + (doc.pages?.[idx]?.dirty ? "*" : ""),
        icon: icons.page,
        children: kids.length ? kids : undefined,
      };
    }
    return null;
  }

  const schRoot = navToUi(nav);
  const siblings = ((doc && doc.navSiblings) || []).map((n) => navToUi(n)).filter(Boolean);
  const docChildren = (schRoot ? [schRoot] : []).concat(siblings);
  const fileTree = [
    {
      id: "design_resources",
      title: "Design Resources",
      icon: icons.folder,
      children: [
        {
          id: "sch_doc",
          title: fileName || "Schematic",
          icon: icons.folder,
          children: docChildren,
        },
      ],
    },
  ];
  return { fileTree, pageIndexRows, pageIndexById };
}

/**
 * Flat file tree builder with complete `pageIndexById`.
 * @param {string} fileName
 * @param {any[]} pages
 * @param {Record<string, string>} [icons]
 */
export function buildFileTreeFlat(fileName, pages, icons = DEFAULT_ICONS) {
  /** @type {Map<string, { id:string, title:string, icon:string, children:any[] }>} */
  const folders = new Map();
  /** @type {any[]} */
  const looseLeaves = [];
  /** @type {{ id:string, index:number }[]} */
  const pageIndexRows = [];
  /** @type {Record<string, number>} */
  const pageIndexById = Object.create(null);
  const seenIds = new Set(["design_resources", "sch_doc"]);

  (Array.isArray(pages) ? pages : []).forEach((pg, i) => {
    const raw = String((pg && pg.title) || `PAGE${i + 1}`).trim() || `PAGE${i + 1}`;
    const parts = raw.split("/").map((s) => String(s || "").trim()).filter(Boolean);
    const leafId = makeUniqueId(`page_${i}`, seenIds);
    pageIndexRows.push({ id: leafId, index: i });
    pageIndexById[leafId] = i;

    if (parts.length >= 2) {
      const folderTitle = parts[0];
      const leafTitle = parts.slice(1).join("/") || parts[parts.length - 1];
      let folder = folders.get(folderTitle);
      if (!folder) {
        const isSheet = /schematic/i.test(folderTitle);
        folder = {
          id: makeUniqueId(`folder_${folderTitle}`, seenIds),
          title: folderTitle,
          icon: isSheet ? icons.sheet : icons.folder,
          children: [],
        };
        folders.set(folderTitle, folder);
      }
      folder.children.push({
        id: leafId,
        title: leafTitle + (pg?.dirty ? "*" : ""),
        icon: icons.page,
      });
    } else {
      looseLeaves.push({
        id: leafId,
        title: (parts[0] || raw) + (pg?.dirty ? "*" : ""),
        icon: icons.page,
      });
    }
  });

  const docChildren = Array.from(folders.values()).concat(looseLeaves);
  const fileTree = [
    {
      id: "design_resources",
      title: "Design Resources",
      icon: icons.folder,
      children: [
        {
          id: "sch_doc",
          title: fileName || "Schematic",
          icon: icons.folder,
          children: docChildren,
        },
      ],
    },
  ];
  return { fileTree, pageIndexRows, pageIndexById };
}

/**
 * Build left-panel trees and lookup tables for `doc` at `pageIndex`.
 * @param {any} doc
 * @param {number} pageIndex
 * @param {Record<string, any>} [extra]
 * @param {Record<string, string>} [icons]
 */
export function buildSchTrees(doc, pageIndex, extra = {}, icons = DEFAULT_ICONS) {
  const pages = Array.isArray(doc && doc.pages) ? doc.pages : [];
  const fileName = doc && doc.path ? String(doc.path).split(/[/\\]/).pop() : "Schematic";
  const built = buildFileTreeOcc(fileName + (doc?.dirty ? "*" : ""), doc, icons);

  if (!pages.length) {
    return {
      fileTree: built.fileTree,
      fileTreeAll: built.fileTree,
      componentTree: [],
      componentTreeAll: [],
      netTree: [],
      netTreeAll: [],
      currentFileId: "",
      pageIndexRows: built.pageIndexRows,
      pageIndexById: { ...built.pageIndexById },
      objIndexRows: [],
      objIndexById: {},
      netIndexRows: [],
      netIndexById: {},
      pageName: "",
      pageNo: "0",
      pageCount: "0",
      ...extra,
    };
  }

  const safeIndex = clampPageIndex(pages, pageIndex);
  const page = pages[safeIndex] || { groups: [], title: "" };
  const groups = Array.isArray(page.groups) ? page.groups : [];
  const symbols = groups.filter((g) => g && g.kind === "symbol" && parseNonNegNumber(g.id) != null);

  /** @type {any[]} */
  const objIndexRows = [];
  /** @type {Record<string, number>} */
  const objIndexById = {};
  /** @type {any[]} */
  const netIndexRows = [];
  /** @type {Record<string, any>} */
  const netIndexById = {};

  const componentTree = [
    {
      id: "comp_root",
      title: `${String(page.title || "SCHEMATIC").split("/").pop()}(${symbols.length})`,
      icon: icons.sheet,
      children: symbols.map((g) => {
        const gid = Number(g.id);
        const ref = g.title != null && String(g.title).trim() !== "" ? String(g.title) : String(gid);
        const objId = `obj_${gid}`;
        objIndexRows.push({ id: objId, kind: "symbol", index: gid, groupId: gid });
        objIndexById[objId] = gid;
        const pins = Array.isArray(g.pins) ? g.pins : [];
        const pinKids = pins.map((pin, i) => {
          const num = pinNumberLabel(pin, i);
          const pinId = `pin_${gid}_${i}`;
          objIndexRows.push({
            id: pinId,
            kind: "pin",
            index: gid,
            groupId: gid,
            pinIndex: i,
          });
          return {
            id: pinId,
            title: `${ref}.${num}`,
            icon: icons.pin,
            groupId: gid,
            pinIndex: i,
          };
        });
        return {
          id: objId,
          title: g.value ? `${ref} (${g.value})` : ref,
          icon: icons.component,
          children: pinKids.length ? pinKids : undefined,
        };
      }),
    },
  ];

  const netIndex = buildPageNetIndex(page, PIN_CONNECT_TOL);
  const netChildren = netIndex.nets.map((net) => {
    const netRow = {
      id: net.id,
      kind: "net",
      netKey: net.netKey,
      netName: net.netName,
      groupIds: net.groupIds.slice(),
      pinRefs: net.pinRefs.slice(),
    };
    netIndexRows.push(netRow);
    netIndexById[net.id] = netRow;
    objIndexRows.push({
      id: net.id,
      kind: "net",
      index: net.groupIds[0],
      groupId: net.groupIds[0],
      groupIds: net.groupIds.slice(),
      netKey: net.netKey,
      netName: net.netName,
      pinRefs: net.pinRefs.slice(),
    });
    const kids = net.pinRefs.map((ref) => {
      objIndexRows.push({
        id: ref.id,
        kind: "netpin",
        index: ref.groupId,
        groupId: ref.groupId,
        pinIndex: ref.pinIndex,
        netKey: net.netKey,
        netName: net.netName,
        netNodeId: ref.id,
      });
      return {
        id: ref.id,
        title: ref.title,
        icon: icons.pin,
        groupId: ref.groupId,
        pinIndex: ref.pinIndex,
        netKey: net.netKey,
        netName: net.netName,
      };
    });
    return {
      id: net.id,
      title: net.netName,
      icon: icons.net,
      children: kids.length ? kids : undefined,
    };
  });

  const netTree = [
    {
      id: "net_root",
      title: `Net(${netChildren.length})`,
      icon: icons.net,
      children: netChildren,
    },
  ];

  const pageTitle = String(page.title || `PAGE${safeIndex + 1}`);
  const pageLeaf = pageTitle.indexOf("/") >= 0 ? pageTitle.split("/").pop() : pageTitle;
  const pageRow = built.pageIndexRows.find((r) => r.index === safeIndex);
  const currentFileId = pageRow ? pageRow.id : `page_${safeIndex}`;

  return {
    fileTree: built.fileTree,
    fileTreeAll: built.fileTree,
    componentTree,
    componentTreeAll: componentTree,
    netTree,
    netTreeAll: netTree,
    currentFileId,
    pageIndexRows: built.pageIndexRows,
    pageIndexById: { ...built.pageIndexById },
    objIndexRows,
    objIndexById,
    netIndexRows,
    netIndexById,
    pageName: pageLeaf || pageTitle,
    pageNo: String(safeIndex + 1),
    pageCount: String(pages.length),
    ...extra,
  };
}

/**
 * Power/ground, off-page, port, title block are not placeable components.
 * @param {any} group
 */
export function isPlainSymbol(group) {
  const k = group && group.symbolKind;
  return k === "power" || k === "offpage" || k === "port" || k === "title";
}

/**
 * Build right-panel (`property`) and left-panel (`left_panel`) selection patches.
 * @param {any} page
 * @param {{ group?:any|null, pinIndex?:number|null, net?:any|null, netNodeId?:string }|null} selection
 * @param {string} [lang]
 * @param {any} [precomputedNetIndex]
 * @returns {{ rightPatch:Record<string, any>, leftPatch:Record<string, any> }}
 */
export function buildSelectionViewState(page, selection, lang = "zh", precomputedNetIndex) {
  const clearRight = {
    hasSelection: false,
    noSelection: true,
    selectedGroupId: -1,
    selectedPinIndex: -1,
    showCompPins: false,
    compPropRows: [],
    compPinRows: [],
  };
  const clearLeft = {
    currentComponentId: "",
    currentNetId: "",
  };

  if (!selection) {
    return { rightPatch: clearRight, leftPatch: clearLeft };
  }

  const netIndex = precomputedNetIndex || buildPageNetIndex(page, PIN_CONNECT_TOL);
  const en = lang === "en";

  // Explicit net selection
  if (selection.net) {
    const net = selection.net;
    const wireCount = Array.isArray(net.groupIds) ? net.groupIds.length : 0;
    const pinRefs = Array.isArray(net.pinRefs) ? net.pinRefs : [];
    const props = [
      { key: en ? "Name" : "名称", value: String(net.netName || "") },
      { key: en ? "Type" : "类型", value: en ? "Net" : "网络" },
      { key: en ? "Wires" : "导线数", value: String(wireCount) },
      { key: en ? "Pins" : "管脚数", value: String(pinRefs.length) },
    ];
    const pinRows = pinRefs.map((ref, i) => ({
      index: i,
      groupId: ref.groupId,
      pinIndex: ref.pinIndex,
      number: ref.title,
      name: ref.name || "",
      type: ref.type || "",
      selected: false,
    }));
    return {
      rightPatch: {
        hasSelection: true,
        noSelection: false,
        selectedGroupId: -1,
        selectedPinIndex: -1,
        showCompPins: pinRows.length > 0,
        generalExpanded: true,
        pinsExpanded: pinRows.length > 0,
        compPropRows: props,
        compPinRows: pinRows,
      },
      leftPatch: {
        currentComponentId: "",
        currentNetId: String(net.id || ""),
      },
    };
  }

  const group = selection.group || null;
  if (!group) {
    return { rightPatch: clearRight, leftPatch: clearLeft };
  }

  const gid = parseNonNegNumber(group.id);
  const isWire = group.kind === "wire";
  if (isWire) {
    const matchedNet = gid != null ? netIndex.wireGroupToNet.get(gid) || null : null;
    let props = Array.isArray(group.props) ? group.props.slice() : [];
    if (!props.length) {
      props = [
        { key: en ? "Name" : "名称", value: String(group.detail || group.value || group.title || "") },
        { key: en ? "Type" : "类型", value: en ? "Wire" : "导线" },
      ].filter((r) => r.value);
    }
    return {
      rightPatch: {
        hasSelection: true,
        noSelection: false,
        selectedGroupId: gid != null ? gid : -1,
        selectedPinIndex: -1,
        showCompPins: false,
        generalExpanded: true,
        pinsExpanded: false,
        compPropRows: props,
        compPinRows: [],
      },
      leftPatch: {
        currentComponentId: "",
        currentNetId: matchedNet ? String(matchedNet.id) : "",
      },
    };
  }

  const plain = isPlainSymbol(group);
  let props = Array.isArray(group.props) ? group.props.slice() : [];
  if (!props.length) {
    props = [
      { key: "名称", value: String(group.detail || group.value || group.title || "") },
      { key: "值", value: String(group.value || "") },
      { key: "位号", value: String(group.title || "") },
      { key: "PCB封装", value: String(group.detail || "") },
    ].filter((r) => r.value);
  }
  if (plain || group.symbolKind === "block") {
    props = props.filter((r) => r.key !== "位号" && r.key !== "PCB封装");
  }
  if (group.symbolKind === "block" && !props.some((r) => r.key === "原理图名称")) {
    const schName = String(group.detail || "");
    if (schName) props.push({ key: "原理图名称", value: schName });
  }
  const parsedPin = parseNonNegInt(selection.pinIndex);
  const pinList = Array.isArray(group.pins) ? group.pins : [];
  const pinSel = parsedPin != null && parsedPin < pinList.length ? parsedPin : -1;
  const pins = !plain
    ? pinList.map((p, i) =>
        Object.assign({}, p || {}, {
          index: i,
          groupId: gid != null ? gid : -1,
          pinIndex: i,
          selected: pinSel >= 0 && i === pinSel,
        })
      )
    : [];

  let currentNetId = "";
  if (pinSel >= 0 && gid != null) {
    const requested = selection.netNodeId ? String(selection.netNodeId) : "";
    const reqInfo = requested ? netIndex.netPinById.get(requested) : null;
    if (reqInfo && reqInfo.groupId === gid && reqInfo.pinIndex === pinSel) {
      currentNetId = requested;
    } else {
      currentNetId = netIndex.pinKeyToNetPinId.get(`${gid}:${pinSel}`) || "";
    }
  }

  return {
    rightPatch: {
      hasSelection: true,
      noSelection: false,
      selectedGroupId: gid != null ? gid : -1,
      selectedPinIndex: plain ? -1 : pinSel,
      showCompPins: !plain,
      generalExpanded: true,
      pinsExpanded: !plain,
      compPropRows: props,
      compPinRows: pins,
    },
    leftPatch: {
      currentComponentId: gid != null ? (pinSel >= 0 ? `pin_${gid}_${pinSel}` : `obj_${gid}`) : "",
      currentNetId,
    },
  };
}
