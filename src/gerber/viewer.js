// 此脚本也在 file:// 单文件中运行。SVG 只作为独立图像加载，隔离各层的光圈和遮罩 ID。
module.exports = function startViewer(filmName, filmHeader, previewSvg) {
  const el = id => document.getElementById(id);
  const stage = el("stage");
  const group = el("films");
  const en = document.documentElement.lang === "en";
  const t = (zh, english) => en ? english : zh;
  const online = el("online");
  const template = online && document.documentElement.cloneNode(true);
  let doc, bounds, scale = 1, fitScale = 1, left = 0, top = 0, drag;
  let images = [], rows = [], visible = [];
  // 保留纳米级残片的非零尺寸，避免用户误把极小图层看作空文件。
  const digits = b => Math.min(b.w, b.h) < 0.001 ? 6 : 3;
  const size = b => Number(b.w.toFixed(digits(b))) + " × " + Number(b.h.toFixed(digits(b))) + " mm";

  function notice(message) {
    el("notice").hidden = !message;
    el("notice").textContent = message;
  }

  function update() {
    if (!doc) return;
    const current = doc.layers[doc.active];
    const count = visible.filter(Boolean).length;
    el("count").textContent = count + " / " + rows.length;
    rows.forEach((row, i) => {
      row.classList.toggle("active", i === doc.active);
      row.classList.toggle("off", !visible[i]);
      row.querySelector("input").checked = visible[i];
      images[i].hidden = !visible[i];
      images[i].style.zIndex = i === doc.active ? "1" : "0";
      images[i].style.opacity = String(el("alpha").value / 100);
    });
    el("percent").textContent = el("alpha").value + "%";
    const polarity = current.negative ? t(" · IPNEG 负片", " · IPNEG negative") : "";
    el("meta").textContent = (current.drill ? "Excellon" : "RS-274X") + polarity + " · " + current.unit +
      (current.format ? " · " + current.format : "") + "\n" + size(current);
  }

  function display(i, only) {
    doc.active = i;
    if (only) visible.fill(false);
    visible[i] = true;
    update();
  }

  function layerRow(layer, i) {
    const row = document.createElement("div");
    row.className = "layer";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.setAttribute("aria-label", layer.name);
    check.onchange = () => { visible[i] = check.checked; update(); };
    const swatch = document.createElement("i");
    swatch.style.background = layer.color;
    const name = document.createElement("button");
    name.className = "name";
    name.textContent = (layer.negative ? "[IPNEG] " : "") + layer.name;
    name.title = [layer.name, size(layer), ...layer.notes].join("\n");
    name.onclick = () => display(i, false);
    const solo = document.createElement("button");
    solo.className = "solo";
    solo.textContent = t("单显", "Solo");
    solo.onclick = () => display(i, true);
    row.append(check, swatch, name, solo);
    return row;
  }

  function paint() {
    if (!bounds) return;
    // 单显微小图层时整板可能超过浏览器布局上限。用双精度先抵消原点，再提交屏幕坐标。
    images.forEach((img, i) => {
      const layer = doc.layers[i];
      const w = layer.w * scale, h = layer.h * scale;
      // 浏览器会把不足半像素的图像短边舍入为零。只给短边对称留白，
      // 由 SVG viewBox 等比居中，长边、毫米原点和各层的相对位置不变。
      const min = Math.min(1, Math.max(w, h));
      const dx = Math.max(0, min - w), dy = Math.max(0, min - h);
      img.style.left = left + (layer.x - bounds.x) * scale - dx / 2 + "px";
      img.style.top = top + (bounds.y + bounds.h - layer.y - layer.h) * scale - dy / 2 + "px";
      img.style.width = w + dx + "px";
      img.style.height = h + dy + "px";
    });
    el("scale").textContent = Math.round(scale / fitScale * 100) + "%";
  }

  // 浮动工具栏会盖住竖长板的下缘。按实际布局留出底部空间，缩放及离线视图共用同一中心。
  const drawingHeight = () => Math.max(1, el("zoom").offsetTop);

  function fit() {
    if (!doc) return;
    // 适应当前可见层；单显时可以放大查看远小于整板的钻孔或局部图层。
    const on = doc.layers.filter((_, i) => visible[i]);
    const area = on.length ? extent(on) : bounds;
    const height = drawingHeight();
    scale = fitScale = 0.88 * Math.min(stage.clientWidth / area.w, height / area.h);
    left = stage.clientWidth / 2 - (area.x - bounds.x + area.w / 2) * scale;
    top = height / 2 - (bounds.y + bounds.h - area.y - area.h / 2) * scale;
    paint();
  }

  function zoom(factor, x = stage.clientWidth / 2, y = drawingHeight() / 2) {
    if (!doc) return;
    const next = Math.min(fitScale * 100, Math.max(fitScale / 10, scale * factor));
    left = x - (x - left) * next / scale;
    top = y - (y - top) * next / scale;
    scale = next;
    paint();
  }

  function extent(layers) {
    const x = Math.min(...layers.map(l => l.x));
    const y = Math.min(...layers.map(l => l.y));
    return { x, y, w: Math.max(...layers.map(l => l.x + l.w)) - x,
      h: Math.max(...layers.map(l => l.y + l.h)) - y };
  }

  function mount(data) {
    images.forEach(img => URL.revokeObjectURL(img.src));
    doc = data;
    if (doc.opacity) el("alpha").value = doc.opacity;
    bounds = extent(doc.layers);
    visible = doc.visible || doc.layers.map(() => true);
    document.title = doc.title + " · Gerber";
    el("title").textContent = doc.title;
    el("dimensions").textContent = size(bounds);
    el("empty").hidden = true;
    if (online) el("save").disabled = false;
    // 可绘层的风险提示排在空层清单之前，避免自交警告藏在折叠区里。
    const notes = doc.layers.flatMap(l => l.notes.map(note => l.name + " — " + note));
    // 坐标超宽或重复指令无效会拒绝整层，在普通空层之前展示并自动展开处理建议。
    const drillError = reason => reason.includes("LZ 钻孔坐标超出定点位数") || reason.includes("重复孔指令无效");
    const rejected = doc.skipped.filter(drillError);
    const warnings = [...rejected, ...notes, ...doc.skipped.filter(reason => !drillError(reason))];
    el("warnings").hidden = !warnings.length;
    el("warnings").open = rejected.length > 0 || notes.some(note =>
      note.includes("G36 轮廓自交") || note.includes("零刀径钻铣指令"));
    el("warnings").querySelector("summary").textContent = t("解析提示", "Plot notes") + " (" + warnings.length + ")";
    el("warnings").querySelector("pre").textContent = warnings.join("\n");
    // 使用图像自身的 viewBox 处理层内翻转。层间位置按毫米原点和上边缘对齐。
    images = doc.layers.map(layer => {
      const img = new Image();
      img.alt = layer.name;
      img.onerror = () => notice(t("图层加载失败", "Failed to load") + " · " + layer.name);
      img.src = URL.createObjectURL(new Blob([previewSvg(layer)], { type: "image/svg+xml" }));
      return img;
    });
    group.replaceChildren(...images);
    rows = doc.layers.map(layerRow);
    el("list").replaceChildren(...rows);
    rows[doc.active].scrollIntoView({ block: "nearest" });
    update();
    fit();
    // 离线文件使用保存时的物理中心点和相对缩放，不依赖导出电脑的窗口大小。
    if (doc.view) {
      scale = fitScale * doc.view.zoom;
      left = stage.clientWidth / 2 - doc.view.x * scale;
      top = drawingHeight() / 2 - doc.view.y * scale;
      paint();
    }
  }

  el("all").onclick = () => { visible.fill(true); update(); };
  el("none").onclick = () => { visible.fill(false); update(); };
  el("alpha").oninput = update;
  el("fit").onclick = fit;
  el("minus").onclick = () => zoom(0.8);
  el("plus").onclick = () => zoom(1.25);
  stage.ondblclick = event => { if (event.target === stage) fit(); };
  stage.addEventListener("wheel", event => {
    event.preventDefault();
    const rect = stage.getBoundingClientRect();
    zoom(Math.exp(-Math.sign(event.deltaY) * 0.18), event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });
  stage.onpointerdown = event => {
    if (event.target !== stage || !doc || event.button !== 0) return;
    stage.setPointerCapture(event.pointerId);
    stage.classList.add("dragging");
    drag = { x: event.clientX - left, y: event.clientY - top };
  };
  stage.onlostpointercapture = () => { drag = null; stage.classList.remove("dragging"); };
  stage.onpointermove = event => {
    if (!doc) return;
    if (drag) {
      left = event.clientX - drag.x;
      top = event.clientY - drag.y;
      paint();
    }
    const rect = stage.getBoundingClientRect();
    const x = bounds.x + (event.clientX - rect.left - left) / scale;
    const y = bounds.y + bounds.h - (event.clientY - rect.top - top) / scale;
    const places = digits(doc.layers[doc.active]);
    el("coords").textContent = `X ${x.toFixed(places)}   Y ${y.toFixed(places)} mm`;
  };
  window.addEventListener("resize", fit);
  window.addEventListener("keydown", e => { if (e.key.toLowerCase() === "f" && !e.ctrlKey && !e.metaKey) fit(); });

  // 离线包不访问本地服务，也不需要再解析 Gerber。
  if (!online) {
    mount(JSON.parse(el("data").textContent));
    return;
  }
  let request;
  async function load(files, folder) {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    try {
      const form = files && new FormData();
      if (files) {
        const layers = [];
        // 读取文件头是异步的。先复制 FileList，避免重置选择框时丢失后面的文件。
        for (const f of Array.from(files)) {
          if (signal.aborted) return;
          if (/(^|\/)(?:__MACOSX\/|\.)/.test(f.webkitRelativePath || f.name)) continue;
          if (/\.zip$/i.test(f.name)) {
            if (!folder) layers.push(f);
          } else if (filmName.test(f.name) || filmHeader(await f.slice(0, 8192).text())) layers.push(f);
        }
        if (!layers.length) throw Error(t("未找到 Gerber 或钻孔文件", "No Gerber or drill files found"));
        for (const f of layers) {
          form.append("files", f);
          if (folder) form.append("paths", f.webkitRelativePath.split("/").slice(1).join("/"));
        }
        if (folder) form.append("title", layers[0].webkitRelativePath.split("/")[0]);
      }
      if (signal.aborted) return;
      notice(t("正在解析图层…", "Reading layers…"));
      const res = await fetch("/api/gerber/preview" + (files ? "" : location.search), {
        method: files ? "POST" : "GET", body: form, signal,
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error);
      notice("");
      mount(result);
    } catch (error) {
      if (!signal.aborted) notice(error.message);
    }
  }
  el("open").onclick = el("browse").onclick = () => el("files").click();
  el("folder").onclick = () => el("directory").click();
  for (const input of [el("files"), el("directory")]) {
    input.onchange = () => {
      if (input.files.length) load(input.files, input.id === "directory");
      input.value = "";
    };
  }
  document.ondragover = e => { e.preventDefault(); stage.classList.add("over"); };
  document.ondragleave = e => { if (!e.relatedTarget) stage.classList.remove("over"); };
  document.ondrop = e => { e.preventDefault(); stage.classList.remove("over"); load(e.dataTransfer.files); };
  el("save").onclick = () => {
    // 从未挂载图层的模板生成快照，不把临时 blob 地址或本机路径带入离线文件。
    const page = template.cloneNode(true);
    page.querySelector("#online").remove();
    page.querySelector("title").textContent = document.title;
    const view = { zoom: scale / fitScale, x: (stage.clientWidth / 2 - left) / scale,
      y: (drawingHeight() / 2 - top) / scale };
    page.querySelector("#data").textContent = JSON.stringify({ ...doc, visible, view, opacity: el("alpha").value }).replace(/</g, "\\u003c");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob(["<!doctype html>\n", page.outerHTML], { type: "text/html;charset=utf-8" }));
    link.download = doc.title + ".gerber.html";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  };
  const query = new URLSearchParams(location.search);
  if (query.has("session") || query.has("path") || query.has("board")) load();
}
