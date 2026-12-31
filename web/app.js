import { connectSceneEvents } from "./sceneSync.js";
const qs = new URLSearchParams(location.search);
const sessionId = (qs.get("session") || "").trim();
const boardPath = (qs.get("path") || "").trim();
const readonly = qs.get("readonly") === "1";
const canvas = document.getElementById("board");
const ctx = canvas.getContext("2d");
const titleEl = document.getElementById("title");
const hudEl = document.getElementById("hud");
const statusEl = document.getElementById("status");
let scene = emptyScene();
let camera = { x: 0, y: 0, scale: 10 };
let dragging = false;
let lastPtr = { x: 0, y: 0 };
function emptyScene() {
    return {
        bounds: { min_x: 0, min_y: 0, max_x: 1, max_y: 1 },
        layers: [],
        outlines: [],
        traces: [],
        vias: [],
        pads: [],
        paths: [],
        coppers: [],
        texts: [],
        stats: {},
    };
}
function setStatus(msg) {
    statusEl.textContent = msg;
}
function setHud(text) {
    hudEl.textContent = text;
}
async function readBodyBytes(res) {
    // fetch 在多数浏览器会对 Content-Encoding: gzip 自动解压；
    // 此时 body 已是明文，但 headers 仍可能带 gzip → 不可只认 header，须看魔数。
    const buf = new Uint8Array(await res.arrayBuffer());
    const stillGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    if (!stillGzip)
        return buf;
    if (typeof DecompressionStream === "undefined") {
        throw new Error("浏览器不支持 DecompressionStream，无法解压 scene gzip");
    }
    const ds = new DecompressionStream("gzip");
    const stream = new Blob([buf]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
}
/** 同时接收当前的矢量标注与早期只有原文的场景。 */
function parseNdjson(text) {
    const out = emptyScene();
    for (const line of text.split("\n")) {
        const s = line.trim();
        if (!s)
            continue;
        let obj;
        try {
            obj = JSON.parse(s);
        }
        catch (_) {
            continue;
        }
        const part = obj.part;
        if (part === "meta") {
            out.bounds = obj.bounds || out.bounds;
            out.layers = obj.layers || [];
            out.stats = obj.stats || {};
            out.message = obj.message || "";
        }
        else if (part === "components" || part === "barcodes")
            out[part] = obj[part] || [];
        else if (part === "browser")
            out.browser = obj.browser;
        else if (part === "outlines")
            out.outlines = obj.outlines || [];
        else if (part === "traces")
            out.traces = obj.traces || [];
        else if (part === "vias")
            out.vias = obj.vias || [];
        else if (part === "pads")
            out.pads = obj.pads || [];
        else if (part === "paths")
            out.paths = obj.paths || [];
        else if (part === "texts")
            out.texts = obj.texts || [];
        else if (part === "coppers") {
            const chunk = obj.coppers || [];
            if (obj.append)
                out.coppers = out.coppers.concat(chunk);
            else
                out.coppers = chunk;
        }
    }
    return out;
}
function layerColor(layerId) {
    const lid = (layerId ?? 0) | 0;
    const hit = (scene.layers || []).find((l) => (l.id | 0) === lid);
    if (hit && hit.color)
        return hit.color;
    if (lid === 0)
        return "#c83434";
    if (lid === 1)
        return "#4d7fc4";
    if (lid === 3000)
        return "#dcc828";
    if (lid === 1004)
        return "#f2eda1";
    return "#b4b4b4";
}
function resize() {
    // 设备缩放仅在此处应用，后续相机和鼠标坐标使用 CSS 像素。
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = Math.max(1, Math.floor(w * dpr));
    canvas.height = Math.max(1, Math.floor(h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 窗口变化时自动 fit
    if (scene?.bounds)
        fit();
    else
        paint();
}
function fit() {
    // 服务端边界已包含字形末端和笔宽，不能只根据文字锚点计算适应比例。
    const b = scene.bounds || { min_x: 0, min_y: 0, max_x: 1, max_y: 1 };
    const bw = Math.max(1e-3, b.max_x - b.min_x);
    const bh = Math.max(1e-3, b.max_y - b.min_y);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const pad = 24;
    const sx = (w - pad * 2) / bw;
    const sy = (h - pad * 2) / bh;
    camera.scale = Math.max(0.5, Math.min(sx, sy));
    camera.x = w / 2 - ((b.min_x + b.max_x) / 2) * camera.scale;
    // 文档 Y 向上；Canvas Y 向下 → 翻转
    camera.y = h / 2 + ((b.min_y + b.max_y) / 2) * camera.scale;
    paint();
}
// 屏幕向下为正，单点投影须与矢量路径的矩阵变换一致。
function worldToScreen(x, y) {
    return {
        x: camera.x + x * camera.scale,
        y: camera.y - y * camera.scale,
    };
}
const textPaths = new WeakMap();
function labelPaths(t) {
    const hit = textPaths.get(t);
    if (hit)
        return hit;
    const strokes = new Map();
    const a = t.vector?.lines || [];
    // 每组五个数依次是起点、终点与直径，相同笔宽合并为一次描边。
    for (let i = 0; i < a.length; i += 5) {
        const width = a[i + 4];
        const p = strokes.get(width) || new Path2D();
        p.moveTo(a[i], a[i + 1]);
        p.lineTo(a[i + 2], a[i + 3]);
        strokes.set(width, p);
    }
    // 每个实心岛独立使用奇偶填充，字腔透明，重叠的实心岛保留。
    const faces = (t.vector?.faces || []).map(face => {
        const p = new Path2D();
        for (const ring of face) {
            p.moveTo(...ring[0]);
            for (let i = 1; i < ring.length; i++)
                p.lineTo(...ring[i]);
            p.closePath();
        }
        return p;
    });
    const paths = { strokes, faces };
    textPaths.set(t, paths);
    return paths;
}
function paint() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    for (const o of scene.outlines || []) {
        const pts = o.points || [];
        if (pts.length < 2)
            continue;
        ctx.beginPath();
        const p0 = worldToScreen(pts[0][0], pts[0][1]);
        ctx.moveTo(p0.x, p0.y);
        for (let i = 1; i < pts.length; i++) {
            const p = worldToScreen(pts[i][0], pts[i][1]);
            ctx.lineTo(p.x, p.y);
        }
        // 缓存轮廓包含字腔，往返切线连接的内环按奇偶规则留空。
        if (o.kind === "area" && pts.length >= 3) {
            ctx.closePath();
            ctx.fillStyle = layerColor(o.layer_id);
            ctx.fill("evenodd");
            continue;
        }
        ctx.strokeStyle = layerColor(o.layer_id);
        ctx.lineWidth = o.kind === "board" ? 2 : 1;
        ctx.stroke();
    }
    // 不同层可以有相同的区域编号，合并内孔时保留图层维度。
    const copperRegions = new Map();
    for (const c of scene.coppers || []) {
        const key = c.region_id == null ? c : `${c.layer_id}:${c.region_id}`;
        if (!copperRegions.has(key))
            copperRegions.set(key, []);
        copperRegions.get(key).push(c);
    }
    for (const rings of copperRegions.values()) {
        const outer = rings.find(ring => !ring.hole && (ring.points?.length || 0) >= 3);
        if (!outer)
            continue;
        ctx.beginPath();
        for (const ring of rings) {
            const points = ring.points || [];
            if (points.length < 3)
                continue;
            for (const [index, [x, y]] of points.entries()) {
                const p = worldToScreen(x, y);
                if (index === 0)
                    ctx.moveTo(p.x, p.y);
                else
                    ctx.lineTo(p.x, p.y);
            }
            ctx.closePath();
        }
        ctx.fillStyle = layerColor(outer.layer_id) + "55";
        ctx.fill("evenodd");
    }
    for (const t of scene.traces || []) {
        const a = worldToScreen(t.x1, t.y1);
        const b = worldToScreen(t.x2, t.y2);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = layerColor(t.layer_id);
        ctx.lineWidth = Math.max(1, (t.width || 0.2) * camera.scale);
        ctx.lineCap = "round";
        ctx.stroke();
    }
    for (const t of scene.paths || []) {
        const a = worldToScreen(t.x1, t.y1);
        const b = worldToScreen(t.x2, t.y2);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = layerColor(t.layer_id);
        ctx.lineWidth = Math.max(1, (t.width || 0.15) * camera.scale);
        ctx.stroke();
    }
    for (const p of scene.pads || []) {
        const c = worldToScreen(p.x, p.y);
        const ww = Math.max(2, (p.w || 0.5) * camera.scale);
        const hh = Math.max(2, (p.h || 0.5) * camera.scale);
        ctx.fillStyle = layerColor(p.layer_id);
        ctx.fillRect(c.x - ww / 2, c.y - hh / 2, ww, hh);
    }
    for (const v of scene.vias || []) {
        const c = worldToScreen(v.x, v.y);
        const r = Math.max(1.5, (v.r || 0.2) * camera.scale);
        ctx.beginPath();
        ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
        ctx.fillStyle = "#c8c8c8";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(c.x, c.y, r * 0.45, 0, Math.PI * 2);
        ctx.fillStyle = "#1a1a1a";
        ctx.fill();
    }
    ctx.fillStyle = "#e7eef7";
    ctx.font = Math.max(10, 1.2 * camera.scale) + "px IBM Plex Sans, sans-serif";
    for (const t of scene.texts || []) {
        // KiCad 缓存已经由图形层承载，不能再叠画系统字形。
        if (!t.text || t.renderCache)
            continue;
        if (t.vector) {
            const paths = labelPaths(t);
            // 只对矢量路径应用世界变换，随后恢复像素坐标供旧场景使用。
            ctx.save();
            ctx.translate(camera.x, camera.y);
            ctx.scale(camera.scale, -camera.scale);
            ctx.fillStyle = ctx.strokeStyle = layerColor(t.layer_id);
            // 圆形光圈扫出的端点为半圆，笔宽随板图一同缩放。
            ctx.lineCap = "round";
            for (const [width, path] of paths.strokes) {
                ctx.lineWidth = width;
                ctx.stroke(path);
            }
            for (const face of paths.faces)
                ctx.fill(face, "evenodd");
            ctx.restore();
            continue;
        }
        // 旧场景和无法解析的本机字体仍按原有方式显示文字。
        const c = worldToScreen(t.x, t.y);
        ctx.fillText(String(t.text), c.x, c.y);
    }
}
async function loadScene() {
    const params = new URLSearchParams();
    if (sessionId)
        params.set("session", sessionId);
    else if (boardPath)
        params.set("path", boardPath);
    else
        throw new Error("缺少 session= 或 path=");
    setStatus("loading scene…");
    const res = await fetch("/api/pcb/scene?" + params.toString());
    if (!res.ok)
        throw new Error("scene HTTP " + res.status + " " + (await res.text()));
    const bytes = await readBodyBytes(res);
    const text = new TextDecoder("utf-8").decode(bytes);
    scene = parseNdjson(text);
    // 后续按索引下发的补丁必须对应这次请求的完整场景版本。
    scene.syncRevision = res.headers.get("X-PCB-Revision") ?? undefined;
    updateHud();
    fit();
    setStatus("ok · fmt scene · unit mm");
}
function updateHud() {
    const st = scene.stats || {};
    titleEl.textContent =
        (sessionId ? "session " + sessionId : boardPath) +
            (readonly ? " · readonly" : "");
    setHud([
        "traces " + (st.traces || scene.traces.length),
        "vias " + (st.vias || scene.vias.length),
        "pads " + (st.pads || scene.pads.length),
        "outlines " + (st.outlines || scene.outlines.length),
        "layers " + (scene.layers || []).length,
        ...(st.fontFallbacks ? ["font fallbacks " + st.fontFallbacks] : []),
    ].join("\n"));
}
let requestReload = loadScene;
function bindInput() {
    canvas.addEventListener("pointerdown", (ev) => {
        dragging = true;
        canvas.classList.add("dragging");
        canvas.setPointerCapture(ev.pointerId);
        lastPtr = { x: ev.clientX, y: ev.clientY };
    });
    canvas.addEventListener("pointerup", (ev) => {
        dragging = false;
        canvas.classList.remove("dragging");
        try {
            canvas.releasePointerCapture(ev.pointerId);
        }
        catch (_) { }
    });
    canvas.addEventListener("pointermove", (ev) => {
        if (!dragging)
            return;
        const dx = ev.clientX - lastPtr.x;
        const dy = ev.clientY - lastPtr.y;
        lastPtr = { x: ev.clientX, y: ev.clientY };
        camera.x += dx;
        camera.y += dy;
        paint();
    });
    canvas.addEventListener("wheel", (ev) => {
        ev.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const mx = ev.clientX - rect.left;
        const my = ev.clientY - rect.top;
        // 保留指针下方的板坐标，避免检查小字时焦点随缩放漂移。
        const beforeX = (mx - camera.x) / camera.scale;
        const beforeY = (camera.y - my) / camera.scale;
        const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
        camera.scale = Math.min(5000, Math.max(0.2, camera.scale * factor));
        camera.x = mx - beforeX * camera.scale;
        camera.y = my + beforeY * camera.scale;
        paint();
    }, { passive: false });
    const btnFit = document.getElementById("btnFit");
    const btnReload = document.getElementById("btnReload");
    btnFit.onclick = () => fit();
    btnReload.onclick = () => {
        requestReload().catch((e) => {
            const err = e;
            setStatus(String(err && err.message ? err.message : e));
        });
    };
}
function bindSse() {
    // 保留当前相机位置，便于在同一放大倍率下核对文字更新。
    requestReload = connectSceneEvents(sessionId, () => scene, next => {
        scene = next;
        updateHud();
        paint();
    }, loadScene);
}
window.addEventListener("resize", resize);
bindInput();
resize();
loadScene()
    .then(() => bindSse())
    .catch((e) => {
    const err = e;
    setStatus(String(err && err.message ? err.message : e));
    setHud("加载失败\n" + String(err && err.message ? err.message : e));
});
//# sourceMappingURL=app.js.map