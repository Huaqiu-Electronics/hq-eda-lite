// A document revision survives tab remounts. An occurrence distinguishes
// repeated hierarchical sheets, even when their source and title are identical.
function schPageKey(page) {
  return JSON.stringify([page.occPath, page.baseKey || page.navTitle || page.title]);
}

export function saveSchView(storage, viewKey, pages, index, camera, width, height) {
  if (!viewKey || !pages[index] || !width || !height) return;
  storage.setItem("sch-view:" + viewKey, JSON.stringify({
    index, key: schPageKey(pages[index]), scale: camera.scale,
    dx: camera.x - width / 2, dy: camera.y - height / 2,
  }));
}

export function readSchView(storage, viewKey, pages, width, height) {
  if (!viewKey) return null;
  try {
    const data = JSON.parse(storage.getItem("sch-view:" + viewKey));
    if (!data || ![data.scale, data.dx, data.dy].every(Number.isFinite) || data.scale <= 0) return null;
    let index = data.index;
    if (!Number.isInteger(index) || !pages[index] || schPageKey(pages[index]) !== data.key) {
      index = pages.findIndex(p => schPageKey(p) === data.key);
    }
    if (index < 0) return null;
    return { index, camera: { x: data.dx + width / 2, y: data.dy + height / 2, scale: data.scale } };
  } catch { return null; }
}
