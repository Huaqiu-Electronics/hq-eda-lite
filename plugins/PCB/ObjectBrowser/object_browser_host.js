/**
 * @file object_browser_host.js
 * @brief ObjectBrowser 选择、缩放、半显与宿主命令。
 */

function objectBrowserSelectObjects(runtime, request, sourceName) {
  const objects = Array.isArray(request && request.objects) ? request.objects : [];
  const supportedTypes = ["component", "pin", "track", "track_arc", "via", "copper"];
  const validObjects = objects.filter(function (object) {
    const rowId = String(object && object.rowId || "").trim();
    const objectType = String(object && object.objectType || "").trim();
    return /^[1-9][0-9]*$/.test(rowId) && supportedTypes.indexOf(objectType) >= 0;
  });
  const logName = String(sourceName || "selectObjects");
  if (validObjects.length === 0 || typeof runtime.executeCmdlet !== "function") {
    return 0;
  }
  const select = request && request.select === true;
  const singleObjectZoom = validObjects.length === 1 && request && request.zoom === true;
  if (select || singleObjectZoom) {
    validObjects.forEach(function (object, index) {
      const mode = select
        ? (index === 0 && request && request.append !== true ? "replace" : "append")
        : "none";
      const commandZoom = singleObjectZoom ? "true" : "false";
      runtime.executeCmdlet(
        "objectbrowser.selection.object " + String(object.rowId) + " " +
        String(object.objectType) + " " + mode + " " + commandZoom
      );
    });
  }
  const ids = validObjects.map(function (object) {
    return String(object.rowId);
  }).join(",");
  const zoom = singleObjectZoom ? "false" : (request && request.zoom === true ? "true" : "false");
  const dim = select ? (request && request.dim === true ? "on" : "off") : "keep";
  const mode = "none";
  return runtime.executeCmdlet(
    "objectbrowser.view.objects " + ids + " " + zoom + " " + dim + " " + mode
  );
}

function objectBrowserHostMethods(runtime) {
  return {
        reloadObjects(request) {
          const reason = request && request.reason
            ? String(request.reason)
            : "host-reload";
          objectBrowserAppLog(runtime, "host reloadObjects reason=" + reason);
          scheduleComponentReload(runtime, reason);
          return 1;
        },
        reloadGroups(request) {
          const reason = request && request.reason
            ? String(request.reason)
            : "groups-selected";
          scheduleObjectBrowserGroupReload(runtime, reason, false);
          return 1;
        },
        selectGroup(request) {
          return selectObjectBrowserGroup(runtime, request);
        },
        selectObject(request) {
          const rowId = String(request && request.rowId || "").trim();
          const objectType = String(request && request.objectType || "").trim();
          const supportedTypes = ["component", "pin", "track", "track_arc", "via", "copper"];
          if (!/^[1-9][0-9]*$/.test(rowId) ||
              supportedTypes.indexOf(objectType) < 0 ||
              typeof runtime.executeCmdlet !== "function") {
            return 0;
          }
          return objectBrowserSelectObjects(runtime, {
            objects: [{
              rowId: rowId,
              objectType: objectType,
            }],
            select: request && request.select === true,
            append: request && request.append === true,
            zoom: request && request.zoom === true,
            dim: request && request.dim === true,
          }, "selectObject");
        },
        selectObjects(request) {
          return objectBrowserSelectObjects(runtime, request, "selectObjects");
        },
        selectNet(request) {
          return objectBrowserSelectObjects(runtime, request, "selectNet");
        },
      };
}
