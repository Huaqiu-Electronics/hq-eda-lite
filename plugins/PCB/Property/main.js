const CMD_PROPERTY = "property";
const CMD_PROPERTY_SELECTION = "property.selection.details";
const PROPERTY_BUNDLE = "property";
const PROPERTY_CHECKBOX_BLACK_CHECKED_ICON = "icons/black/checked.png";
const PROPERTY_CHECKBOX_BLACK_UNCHECKED_ICON = "icons/black/unchecked.png";
const PROPERTY_CHECKBOX_LIGHT_CHECKED_ICON = "icons/light/checked.png";
const PROPERTY_CHECKBOX_LIGHT_UNCHECKED_ICON = "icons/light/unchecked.png";
const DBU_PER_MM = 1000000;
const NODE_TABLE_SHIFT = 281474976710656;

const TOPIC_LANGUAGE_APPLY = "pcb.ctrl.config.language.apply";
const TOPIC_LENGTH_DISPLAY_APPLY = "pcb.ctrl.config.length_display.apply";
const TOPIC_THEME_APPLY = "pcb.ctrl.config.theme.apply";
const TOPIC_WS_REBIND = "ctrl.mainWindowWorkspaceRebind";
const TOPIC_WS_REBIND_ALT = "mainWindowWorkspaceRebind";

/* gRuntime / gPropertyContainer：声明在先打包的 property_i18n.js，避免 usedbeforedeclared。 */
let gLastPropertyTheme = "";
let gLastPropertyLang = "";
let gThemePollStarted = false;
let gLanguagePollStarted = false;
let gLanguageSubscriptionInstalled = false;
let gPropertyFilterSubscribed = false;
let gPropertyFilterPushTimer = null;
let gPropertySelectionSubscribed = false;
let gPropertyWsRebindSubscribed = false;
let gPropertySelectionSyncTimer = null;
let gPropertySelectionLoadSerial = 0;
/** >0 时只改 data、不 pushStateToQml；收齐后 release 再刷一次。 */
let gPropertyUiHold = 0;
let gPropertyUiDirty = false;
/** 延迟 openWithHost 已排队，避免启动连点 / 重复 cmdlet 双开。 */
let gPropertyOpenPending = false;
/** 显式 property select/snap 请求的页签；延迟创建期间也保留，普通打开不强制改页签。 */
let gPropertyOpenTab = "";
let gPropertyEditTarget = null;
let gPropertyLengthDisplay = null;



function subscribePropertySelectionState(runtime) {
  if (gPropertySelectionSubscribed || !runtime || typeof runtime.subscribeDataEvent !== "function") {
    return;
  }
  gPropertySelectionSubscribed = true;
  if (typeof runtime.subscribeControlEvent === "function") {
    runtime.subscribeControlEvent(TOPIC_LENGTH_DISPLAY_APPLY, function () {
      schedulePropertySelectionSync(runtime);
    });
  }
  runtime.subscribeDataEvent("pcb.data.selection.changed", function () {
    schedulePropertySelectionSync(runtime);
  });
  runtime.subscribeDataEvent("pcb.data.design.changeset.committed", function () {
    schedulePropertySelectionSync(runtime);
  });
  runtime.subscribeDataEvent("pcb.data.property.selection.changed", function (_topic, payloadJson) {
    loadPropertySelection(runtime, payloadJson);
  });
  runtime.subscribeDataEvent("pcb.data.document.changed", function () {
    schedulePropertySelectionSync(runtime);
  });
}

/**
 * 多 PCB Tab 换绑后同步属性面板到新工程选中（常为空）。
 * @param {*} runtime 插件 runtime。
 * @returns {void}
 */
function subscribePropertyWorkspaceRebind(runtime) {
  if (gPropertyWsRebindSubscribed || !runtime || typeof runtime.subscribeControlEvent !== "function") {
    return;
  }
  gPropertyWsRebindSubscribed = true;
  function onRebind(_topic, payloadJson) {
    var phase = "";
    try {
      var raw = payloadJson;
      var payload = null;
      if (typeof raw === "string" && raw.length > 0) {
        payload = JSON.parse(raw);
      } else if (raw && typeof raw === "object") {
        payload = raw;
      }
      phase = payload ? String(payload.rebindPhase || "") : "";
    } catch (e) {
      phase = "";
    }
    if (phase && phase !== "complete") {
      return;
    }
    if (!gPropertyContainer || gPropertyContainer.closed) {
      return;
    }
    schedulePropertySelectionSync(runtime);
  }
  runtime.subscribeControlEvent(TOPIC_WS_REBIND, onRebind);
  runtime.subscribeControlEvent(TOPIC_WS_REBIND_ALT, onRebind);
}

function schedulePropertySelectionSync(runtime) {
  if (gPropertySelectionSyncTimer !== null) {
    return;
  }
  gPropertySelectionSyncTimer = setTimeout(function () {
    gPropertySelectionSyncTimer = null;
    if (!gPropertyContainer || gPropertyContainer.closed) {
      return;
    }
    runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
  }, 0);
}

function holdPropertyUi() {
  gPropertyUiHold += 1;
}

function releasePropertyUi() {
  if (gPropertyUiHold > 0) {
    gPropertyUiHold -= 1;
  }
  if (gPropertyUiHold > 0) {
    return;
  }
  if (gPropertyUiDirty) {
    gPropertyUiDirty = false;
    schedulePropertyFilterStatePush();
  }
}

function loadPropertySelection(runtime, payloadJson) {
  // 每次重建属性行时从宿主取得同一份单位、精度和换算倍率。
  if (runtime && typeof runtime.getUnitPreferencesSnapshot === "function") {
    const snapshot = runtime.getUnitPreferencesSnapshot();
    if (snapshot && Number(snapshot.lengthUnitsPerMm) > 0 && Number.isInteger(snapshot.lengthDecimal)) {
      gPropertyLengthDisplay = snapshot;
    }
  }
  const serial = ++gPropertySelectionLoadSerial;
  let payload = {};
  try {
    payload = typeof payloadJson === "string" ? JSON.parse(payloadJson || "{}") : (payloadJson || {});
  } catch (error) {
    gPropertyEditTarget = null;
    applyPropertySelectionState({
      selectSummaryPrimary: propertyT("Unavailable"),
      selectSummarySecondary: propertyT("Invalid selection payload"),
      selectPropertyRows: [propertyRow(propertyT("Error"), errorText(error), "payload_error", "Error")],
      propertyApplyAvailable: false,
    });
    return;
  }

  gPropertyEditTarget = null;

  // WebView：宿主直接推行表（无 runtime.property_* 虚拟表）。
  if (payload && payload.web_mode) {
    applyPropertySelectionState({
      selectSummaryPrimary: String(payload.selectSummaryPrimary || propertySelectionCountText(0)),
      selectSummarySecondary: String(payload.selectSummarySecondary || propertyT("None")),
      selectPropertyRows: toArray(payload.selectPropertyRows),
      propertyApplyAvailable: false,
    });
    return;
  }

  const actionName = gPropertyContainer && gPropertyContainer.data
    ? String(gPropertyContainer.data.actionName || "") : "";
  const showDetails = !actionName || actionName === "idle" ||
    actionName === "BoardIdleAction" || actionName === "IdleAction";
  const selection = (showDetails ? toArray(payload.selection) : []).filter(function (ref) {
    return ref && typeof ref === "object";
  });
  if (!selection.length) {
    applyPropertySelectionState({
      selectSummaryPrimary: propertySelectionCountText(0),
      selectSummarySecondary: propertyT("None"),
      selectPropertyRows: [],
      propertyApplyAvailable: false,
    });
    return;
  }
  if (selection.length > 1) {
    loadMultiPropertySelection(runtime, serial, selection);
    return;
  }

  const ref = selection[0];
  if (ref.footprint_leaf) {
    showFootprintLeaf(ref.footprint_leaf);
    return;
  }
  if (ref.track_properties) {
    const track = trackPropertyItem(ref);
    applyPropertySelectionState({
      selectSummaryPrimary: propertySelectionCountText(1),
      selectSummarySecondary: propertySummaryTypeLabel(track.displayInfo),
      selectPropertyRows: track.rows,
      propertyApplyAvailable: false,
    });
    return;
  }
  const rowId = normalizedRowId(ref.row_id);
  const sourceInfo = propertySourceInfo(ref, rowId);
  const sourceRows = sourceReferenceRows(ref, sourceInfo);
  // 不先刷占位行：等 catalog/typed 查询收齐后再一次 apply。
  if (!rowId || !runtime || typeof runtime.query !== "function") {
    applyPropertySelectionState({
      selectSummaryPrimary: propertySelectionCountText(1),
      selectSummarySecondary: propertySummaryTypeLabel(sourceInfo),
      selectPropertyRows: sourceRows,
      propertyApplyAvailable: false,
    });
    return;
  }

  if (sourceInfo.directTable) {
    loadDirectPropertyTable(runtime, serial, sourceInfo, rowId, sourceRows, ref);
    return;
  }

  holdPropertyUi();
  runtime.query("select * from runtime.property_object_catalog where row_id = " + rowId).then(
    function (catalogDataset) {
      if (serial !== gPropertySelectionLoadSerial) {
        releasePropertyUi();
        return;
      }
      const catalog = firstDatasetObject(catalogDataset);
      if (!catalog) {
        applyPropertySelectionState({
          selectSummaryPrimary: propertySelectionCountText(1),
          selectSummarySecondary: propertySummaryTypeLabel(sourceInfo),
          selectPropertyRows: sourceRows.concat(datasetErrorRows(catalogDataset)),
          propertyApplyAvailable: false,
        });
        releasePropertyUi();
        return;
      }
      const kindInfo = propertyKindInfo(catalog.kind);
      const catalogRows = objectPropertyRows("Catalog", catalog);
      if (!kindInfo.table) {
        applyPropertySelectionState({
          selectSummaryPrimary: propertySelectionCountText(1),
          selectSummarySecondary: propertySummaryTypeLabel(kindInfo),
          selectPropertyRows: v4PropertyRows(kindInfo, catalog, {}),
          propertyApplyAvailable: false,
        });
        releasePropertyUi();
        return;
      }
      const keyColumn = kindInfo.keyColumn || "row_id";
      return queryDirectPropertyTable(runtime, kindInfo, keyColumn, rowId).then(
        function (typedDataset) {
          if (serial !== gPropertySelectionLoadSerial) {
            releasePropertyUi();
            return;
          }
          const typed = firstDatasetObject(typedDataset);
          let rows = sourceRows.concat(catalogRows);
          let displayInfo = kindInfo;
          if (typed) {
            displayInfo = propertyDisplayInfo(kindInfo, typed);
            rows = v4PropertyRows(displayInfo, catalog, typed);
            if (displayInfo.table === "line_figure") {
              gPropertyEditTarget = { rowId: rowId, table: "line_figure" };
            }
          } else {
            Array.prototype.push.apply(rows, datasetErrorRows(typedDataset));
          }
          applyPropertySelectionState({
            selectSummaryPrimary: propertySelectionCountText(1),
            selectSummarySecondary: propertySummaryTypeLabel(displayInfo),
            selectPropertyRows: rows,
            propertyApplyAvailable: gPropertyEditTarget !== null,
          });
          releasePropertyUi();
        },
        function (error) {
          applyPropertyQueryFailure(serial, kindInfo.label, rowId, sourceRows.concat(catalogRows), error);
          releasePropertyUi();
        }
      );
    },
    function (error) {
      applyPropertyQueryFailure(serial, sourceInfo.label, rowId, sourceRows, error);
      releasePropertyUi();
    }
  );
}

function loadMultiPropertySelection(runtime, serial, selection) {
  if (!runtime || typeof runtime.query !== "function") {
    applyPropertySelectionState({
      selectSummaryPrimary: propertySelectionCountText(selection.length),
      selectSummarySecondary: propertyT("Multiple types"),
      selectPropertyRows: [],
      propertyApplyAvailable: false,
    });
    return;
  }

  const uniqueRefs = dedupePropertySelectionRefs(selection);
  if (!uniqueRefs.length) {
    applyPropertySelectionState({
      selectSummaryPrimary: propertySelectionCountText(selection.length),
      selectSummarySecondary: propertyT("Multiple types"),
      selectPropertyRows: [],
      propertyApplyAvailable: false,
    });
    return;
  }

  holdPropertyUi();
  queryMultiPropertySelectionItems(runtime, uniqueRefs).then(function (items) {
    if (serial !== gPropertySelectionLoadSerial) {
      releasePropertyUi();
      return;
    }
    const typeKeys = {};
    items.forEach(function (item) {
      typeKeys[propertySelectionTypeKey(item && item.displayInfo)] = true;
    });
    if (Object.keys(typeKeys).length !== 1) {
      applyPropertySelectionState({
        selectSummaryPrimary: propertySelectionCountText(selection.length),
        selectSummarySecondary: propertyT("Multiple types"),
        selectPropertyRows: [],
        propertyApplyAvailable: false,
      });
      releasePropertyUi();
      return;
    }
    applyPropertySelectionState({
      selectSummaryPrimary: propertySelectionCountText(selection.length),
      selectSummarySecondary: propertySummaryTypeLabel(items[0] && items[0].displayInfo),
      selectPropertyRows: aggregateV4PropertyRows(items.map(function (item) { return item.rows; })),
      propertyApplyAvailable: false,
    });
    releasePropertyUi();
  }, function (error) {
    if (serial !== gPropertySelectionLoadSerial) {
      releasePropertyUi();
      return;
    }
    applyPropertySelectionState({
      selectSummaryPrimary: propertySelectionCountText(selection.length),
      selectSummarySecondary: propertyT("Multiple types"),
      selectPropertyRows: [propertyRow(propertyT("Query / Error"), errorText(error), "query_error", "Query / Error")],
      propertyApplyAvailable: false,
    });
    releasePropertyUi();
  });
}

/**
 * 多选属性：按 row_id 去重，保留首次出现的 ref（框选常对同一 pin 命中多层 pad）。
 */
function dedupePropertySelectionRefs(selection) {
  const uniqueRefs = [];
  const seen = {};
  toArray(selection).forEach(function (ref) {
    const rowId = normalizedRowId(ref && ref.row_id);
    if (!rowId || seen[rowId]) {
      return;
    }
    seen[rowId] = true;
    uniqueRefs.push(ref);
  });
  return uniqueRefs;
}

/**
 * 同类型多选走一次 IN 查询；混合类型仍逐条（极少）。
 */
function queryMultiPropertySelectionItems(runtime, uniqueRefs) {
  const prepared = uniqueRefs.map(function (ref) {
    const rowId = normalizedRowId(ref && ref.row_id);
    return {
      ref: ref,
      rowId: rowId,
      sourceInfo: propertySourceInfo(ref, rowId),
    };
  });

  const typeKeys = {};
  prepared.forEach(function (item) {
    typeKeys[propertySelectionTypeKey(item.sourceInfo)] = true;
  });
  if (Object.keys(typeKeys).length !== 1) {
    return Promise.all(prepared.map(function (item) {
      return queryPropertyRowsForRef(runtime, item.ref).catch(function (error) {
        return {
          displayInfo: item.sourceInfo,
          rows: [propertyRow(propertyT("Query / Error"), errorText(error), "query_error", "Query / Error")],
        };
      });
    }));
  }

  const kindInfo = prepared[0].sourceInfo;
  if (kindInfo.table === "trace_path" && prepared.every(function (item) { return !!item.ref.track_properties; })) {
    return Promise.resolve(prepared.map(function (item) { return trackPropertyItem(item.ref); }));
  }
  const rowIds = prepared.map(function (item) { return item.rowId; }).filter(Boolean);
  if (!rowIds.length) {
    return Promise.resolve(prepared.map(function (item) {
      return { displayInfo: item.sourceInfo, rows: [] };
    }));
  }

  if (kindInfo.directTable) {
    const keyColumn = kindInfo.keyColumn || "row_id";
    return queryDirectPropertyTableIn(runtime, kindInfo, keyColumn, rowIds).then(function (typedDataset) {
      const byId = datasetObjectsByKey(typedDataset, keyColumn, kindInfo.fallbackKeyColumn);
      return prepared.map(function (item) {
        if (item.ref.track_properties) return trackPropertyItem(item.ref);
        const typed = byId[item.rowId];
        if (!typed) {
          return { displayInfo: kindInfo, rows: datasetErrorRows(typedDataset) };
        }
        const displayInfo = propertyDisplayInfo(kindInfo, typed);
        return { displayInfo: displayInfo, rows: v4PropertyRows(displayInfo, {}, typed) };
      });
    });
  }

  return runtime.query(
    "select * from runtime.property_object_catalog where row_id in (" + rowIds.join(",") + ")"
  ).then(function (catalogDataset) {
    const catalogById = datasetObjectsByKey(catalogDataset, "row_id", null);
    const catalogs = prepared.map(function (item) {
      return catalogById[item.rowId] || null;
    });
    const firstCatalog = catalogs.find(function (c) { return !!c; });
    if (!firstCatalog) {
      return prepared.map(function () {
        return { displayInfo: kindInfo, rows: datasetErrorRows(catalogDataset) };
      });
    }
    const typedKind = propertyKindInfo(firstCatalog.kind);
    if (!typedKind.table) {
      return prepared.map(function (item, index) {
        const catalog = catalogs[index] || {};
        return { displayInfo: typedKind, rows: v4PropertyRows(typedKind, catalog, {}) };
      });
    }
    const keyColumn = typedKind.keyColumn || "row_id";
    return queryDirectPropertyTableIn(runtime, typedKind, keyColumn, rowIds).then(function (typedDataset) {
      const typedById = datasetObjectsByKey(typedDataset, keyColumn, typedKind.fallbackKeyColumn);
      return prepared.map(function (item, index) {
        const catalog = catalogs[index] || {};
        const typed = typedById[item.rowId];
        if (!typed) {
          return { displayInfo: typedKind, rows: datasetErrorRows(typedDataset) };
        }
        const displayInfo = propertyDisplayInfo(typedKind, typed);
        return { displayInfo: displayInfo, rows: v4PropertyRows(displayInfo, catalog, typed) };
      });
    });
  });
}

function queryPropertyRowsForRef(runtime, ref) {
  if (ref.track_properties) return Promise.resolve(trackPropertyItem(ref));
  const rowId = normalizedRowId(ref && ref.row_id);
  const sourceInfo = propertySourceInfo(ref, rowId);
  if (!rowId) {
    return Promise.resolve({ displayInfo: sourceInfo, rows: [] });
  }
  if (sourceInfo.directTable) {
    return queryDirectPropertyTable(runtime, sourceInfo, sourceInfo.keyColumn || "row_id", rowId).then(function (typedDataset) {
      const typed = firstDatasetObject(typedDataset);
      if (!typed) {
        return { displayInfo: sourceInfo, rows: datasetErrorRows(typedDataset) };
      }
      const displayInfo = propertyDisplayInfo(sourceInfo, typed);
      return { displayInfo: displayInfo, rows: v4PropertyRows(displayInfo, {}, typed) };
    });
  }
  return runtime.query("select * from runtime.property_object_catalog where row_id = " + rowId).then(function (catalogDataset) {
    const catalog = firstDatasetObject(catalogDataset);
    if (!catalog) {
      return { displayInfo: sourceInfo, rows: datasetErrorRows(catalogDataset) };
    }
    const kindInfo = propertyKindInfo(catalog.kind);
    if (!kindInfo.table) {
      return { displayInfo: kindInfo, rows: v4PropertyRows(kindInfo, catalog, {}) };
    }
    return queryDirectPropertyTable(runtime, kindInfo, kindInfo.keyColumn || "row_id", rowId).then(function (typedDataset) {
      const typed = firstDatasetObject(typedDataset);
      if (!typed) {
        return { displayInfo: kindInfo, rows: datasetErrorRows(typedDataset) };
      }
      const displayInfo = propertyDisplayInfo(kindInfo, typed);
      return { displayInfo: displayInfo, rows: v4PropertyRows(displayInfo, catalog, typed) };
    });
  });
}

/** 整轨快照与普通属性表共用行格式，单选和多选显示一致。 */
function trackPropertyItem(ref) {
  const displayInfo = propertyKindInfo(20);
  return { displayInfo: displayInfo, rows: v4PropertyRows(displayInfo, {}, ref.track_properties) };
}

/** 显示实际选中的单层焊盘、圆钻孔或槽孔。 */
function showFootprintLeaf(leaf) {
  const rows = [];
  function add(label, value, key) {
    rows.push(propertyRow(propertyT(label), value == null ? "" : String(value), key, label));
  }
  function dimension(label, key) {
    add(label, leaf[key] == null ? "" : propertyLengthMm(leaf[key], 3), key);
  }
  add("Coordinate", propertyLengthMm(leaf.x, 3) + "," + propertyLengthMm(leaf.y, 3), "coordinate");
  add("Layer", leaf.layer, "layer");
  if (leaf.label === "Pad") add("Net", leaf.net_name, "net");
  if (leaf.label === "SlotDrill") {
    dimension("Length", "length");
    dimension("Width", "width");
  } else if (leaf.rect_angle != null) {
    add("Rect angle", componentAngleFixedText(leaf.rect_angle, 4), "rect_angle");
    dimension("Rect height", "rect_height");
    dimension("Rect width", "rect_width");
  } else if (leaf.radius != null) {
    dimension("Radius", "radius");
  }
  if (leaf.label === "Pad") add("Thermal connection", leaf.thermal_connection, "thermal_connection");
  applyPropertySelectionState({
    selectSummaryPrimary: propertySelectionCountText(1),
    selectSummarySecondary: propertyT(leaf.label),
    selectPropertyRows: rows,
    propertyApplyAvailable: false,
  });
}

function propertySelectionTypeKey(info) {
  return String(info && info.label ? info.label : "None");
}

function aggregateV4PropertyRows(rowSets) {
  const byKey = {};
  const result = [];
  toArray(rowSets).forEach(function (rows) {
    const seenInSet = {};
    toArray(rows).forEach(function (row) {
      const key = String(row && (row.attrKey || row.property) || "");
      if (!key || seenInSet[key]) {
        return;
      }
      seenInSet[key] = true;
      if (!byKey[key]) {
        byKey[key] = Object.assign({}, row);
        result.push(byKey[key]);
        return;
      }
      if (String(byKey[key].value) !== String(row.value)) {
        byKey[key].value = "*";
      }
    });
  });
  return result;
}

function loadDirectPropertyTable(runtime, serial, kindInfo, rowId, sourceRows, ref) {
  const keyColumn = kindInfo.keyColumn || "row_id";
  holdPropertyUi();
  queryDirectPropertyTable(runtime, kindInfo, keyColumn, rowId).then(
    function (typedDataset) {
      if (serial !== gPropertySelectionLoadSerial) {
        releasePropertyUi();
        return;
      }
      const typed = firstDatasetObject(typedDataset);
      let rows = sourceRows.slice();
      let displayInfo = kindInfo;
      try {
        if (typed) {
          displayInfo = propertyDisplayInfo(kindInfo, typed);
          rows = v4PropertyRows(displayInfo, {}, typed);
          if (displayInfo.table === "line_figure") {
            gPropertyEditTarget = { rowId: rowId, table: "line_figure" };
          }
        } else {
          // 空结果保留精确主键与表名，区分身份不匹配和虚拟表未返回数据。
          rows.push(propertyRow("Selection / Row ID", String(rowId), "selection_row_id", "Selection / Row ID"));
          rows.push(propertyRow("Query / Table", propertyRuntimeTable(kindInfo.table), "query_table", "Query / Table"));
          console.log("[PropertyQuery] " + JSON.stringify({
            row_id: String(rowId), table: propertyRuntimeTable(kindInfo.table),
            sql: directPropertySql(kindInfo, keyColumn, rowId),
            ok: typedDataset && typedDataset.ok,
            columns: typedDataset && typedDataset.columns,
            rows: typedDataset && typedDataset.rows,
            error: typedDataset && typedDataset.error
          }));
          // 仅在器件虚拟表空结果时做同 ID 的文档内存库对照；不以此替代属性来源。
          if (kindInfo.table === "component") {
            runtime.query("select id, refdes, symbol_def_id from pcb.component_instance where id = " + rowId).then(
              function (documentDataset) {
                console.log("[PropertyQueryCompare] " + JSON.stringify({
                  row_id: String(rowId), source: "document-memory",
                  columns: documentDataset && documentDataset.columns,
                  rows: documentDataset && documentDataset.rows,
                  error: documentDataset && documentDataset.error
                }));
              },
              function (error) {
                console.log("[PropertyQueryCompare] row_id=" + rowId + " error=" + errorText(error));
              }
            );
          }
          Array.prototype.push.apply(rows, datasetErrorRows(typedDataset));
        }
      } catch (error) {
        const message = errorText(error);
        rows = sourceRows.concat([
          propertyRow(propertyT("Query / Error"), message, "query_error", "Query / Error")
        ]);
      }
      applyPropertySelectionState({
        selectSummaryPrimary: propertySelectionCountText(1),
        selectSummarySecondary: propertySummaryTypeLabel(displayInfo),
        selectPropertyRows: rows,
        propertyApplyAvailable: gPropertyEditTarget !== null,
      });
      releasePropertyUi();
    },
    function (error) {
      applyPropertyQueryFailure(serial, kindInfo.label, rowId, sourceRows, error);
      releasePropertyUi();
    }
  );
}

function queryDirectPropertyTable(runtime, kindInfo, keyColumn, rowId) {
  if (kindInfo.table === "copper_pour") {
    return queryCopperPropertyTable(runtime, [rowId]);
  }
  const query = runtime.query(directPropertySql(kindInfo, keyColumn, rowId)).then(
    function (dataset) {
      if (firstDatasetObject(dataset) || !kindInfo.fallbackKeyColumn) {
        return dataset;
      }
      return runtime.query(directPropertySql(kindInfo, kindInfo.fallbackKeyColumn, rowId));
    },
    function (error) {
      if (!kindInfo.fallbackKeyColumn) {
        throw error;
      }
      return runtime.query(directPropertySql(kindInfo, kindInfo.fallbackKeyColumn, rowId));
    }
  );
  return kindInfo.table === "via" ? query.then(function (dataset) {
    return withViaPropertyDetails(runtime, dataset);
  }) : query;
}

function queryDirectPropertyTableIn(runtime, kindInfo, keyColumn, rowIds) {
  const ids = toArray(rowIds).filter(Boolean);
  if (!ids.length) {
    return Promise.resolve({ ok: true, columns: [], rows: [] });
  }
  if (kindInfo.table === "copper_pour") {
    return queryCopperPropertyTable(runtime, ids);
  }
  if (ids.length === 1) {
    return queryDirectPropertyTable(runtime, kindInfo, keyColumn, ids[0]);
  }
  const query = runtime.query(directPropertySqlIn(kindInfo, keyColumn, ids)).then(
    function (dataset) {
      if (datasetObjects(dataset).length || !kindInfo.fallbackKeyColumn) {
        return dataset;
      }
      return runtime.query(directPropertySqlIn(kindInfo, kindInfo.fallbackKeyColumn, ids));
    },
    function (error) {
      if (!kindInfo.fallbackKeyColumn) {
        throw error;
      }
      return runtime.query(directPropertySqlIn(kindInfo, kindInfo.fallbackKeyColumn, ids));
    }
  );
  return kindInfo.table === "via" ? query.then(function (dataset) {
    return withViaPropertyDetails(runtime, dataset);
  }) : query;
}

function withViaPropertyDetails(runtime, dataset) {
  const columns = toArray(dataset && dataset.columns);
  const endLayer = columns.indexOf("end_layer_row_id");
  const idColumn = columns.indexOf("id");
  const vias = datasetObjects(dataset);
  if (endLayer < 0 || idColumn < 0 || !vias.length) {
    return dataset;
  }
  const ids = [...new Set(vias.map(function (via) { return normalizedRowId(via.id); }).filter(Boolean))];
  if (!ids.length) return dataset;
  // 过孔表已有起止层 ID，层面板的运行时表提供当前工程的实际层名。
  const layerQuery = runtime.query("select layer_type, title from runtime.layer_schema_layers").catch(function () { return null; });
  // 属性虚拟表的 flags 是占位值，锁定状态按选中的过孔实体读取。
  const lockQuery = runtime.query("select id, is_locked from pcb.via where id in (" + ids.join(",") + ")")
    .catch(function () { return null; });
  return Promise.all([layerQuery, lockQuery]).then(function (details) {
    const names = new Map();
    datasetObjects(details[0]).forEach(function (layer) {
      names.set(String(layer.layer_type), layer.title);
    });
    const locks = datasetObjectsByKey(details[1], "id");
    return Object.assign({}, dataset, {
      columns: columns.concat("end_layer_name", "is_locked"),
      rows: toArray(dataset.rows).map(function (row) {
        const values = toArray(row);
        const via = locks[normalizedRowId(values[idColumn])];
        return values.concat(names.get(String(values[endLayer])) || "", via ? via.is_locked : null);
      }),
    });
  });
}

function queryCopperPropertyTable(runtime, rowIds) {
  const ids = [...new Set(rowIds.map(normalizedRowId).filter(Boolean))];
  if (!ids.length) {
    return Promise.resolve({ ok: true, columns: [], rows: [] });
  }
  const regionIds = ids.filter(function (id) { return encodedNodeTableId(id) === 24; });
  const queryOwners = regionIds.length ? runtime.query(
    "select r.id as row_id, g.pour_id from pcb.copper_pour_region r " +
    "inner join pcb.copper_pour_geometry g on g.id = r.geometry_id " +
    "where r.id in (" + regionIds.join(",") + ")"
  ) : Promise.resolve({ ok: true, columns: [], rows: [] });
  return queryOwners.then(function (regions) {
    if (!regions || !regions.ok) return regions;
    const owners = datasetObjectsByKey(regions, "row_id");
    const pourIds = ids.map(function (id) {
      if (encodedNodeTableId(id) !== 24) return id;
      // 旧版铜区没有几何外键时，区域与主铜皮使用相同的局部 ID。
      return normalizedRowId(owners[id] && owners[id].pour_id) || String(Number(id) - 3 * NODE_TABLE_SHIFT);
    });
    // 旧工程的派生岛可能仍使用铜皮表主键，按 zone_row_id 取回主铜皮。
    return runtime.query(
      "select p.id as picked_id, base.* from pcb.copper_pour p inner join pcb.copper_pour base " +
      "on base.id = case when p.island_index > 0 then p.zone_row_id else p.id end " +
      "where p.id in (" + [...new Set(pourIds)].join(",") + ")"
    ).then(function (pours) {
      return copperPropertyDataset(runtime, pours, pourIds, ids);
    });
  });
}

function copperPropertyDataset(runtime, pours, pourIds, selectionIds) {
  if (!pours || !pours.ok) return pours;
  const poursByPickedId = datasetObjectsByKey(pours, "picked_id");
  const foundIds = [...new Set(datasetObjects(pours).map(function (pour) {
    return normalizedRowId(pour.id);
  }).filter(Boolean))];
  if (!foundIds.length) {
    return { ok: true, columns: [], rows: [] };
  }
  // 使用属性虚拟表的层别名和网络名称，几何与热焊盘参数仍取主铜皮记录。
  return runtime.query(
    "select row_id, layer_name, net_name from runtime.property_region where row_id in (" + foundIds.join(",") + ")"
  ).then(function (names) {
    if (!names || !names.ok) return names;
    const namesById = datasetObjectsByKey(names, "row_id");
    const pourColumns = toArray(pours.columns);
    const columns = ["row_id", "layer_name", "net_name"].concat(pourColumns);
    const rows = [];
    pourIds.forEach(function (pourId, index) {
      const pour = poursByPickedId[pourId];
      if (pour) {
        const labels = namesById[normalizedRowId(pour.id)] || {};
        rows.push([selectionIds[index], labels.layer_name || "", labels.net_name || ""].concat(
          pourColumns.map(function (column) { return pour[column]; })
        ));
      }
    });
    return { ok: true, columns: columns, rows: rows };
  });
}

function directPropertySql(kindInfo, keyColumn, rowId) {
  const runtimeTable = propertyRuntimeTable(kindInfo.table);
  if (runtimeTable) {
    return "select * from " + runtimeTable + " where " + keyColumn + " = " + rowId;
  }
  throw new Error("Property runtime table is not registered for " + String(kindInfo.table || ""));
}

function directPropertySqlIn(kindInfo, keyColumn, rowIds) {
  const runtimeTable = propertyRuntimeTable(kindInfo.table);
  if (runtimeTable) {
    return "select * from " + runtimeTable + " where " + keyColumn + " in (" + toArray(rowIds).join(",") + ")";
  }
  throw new Error("Property runtime table is not registered for " + String(kindInfo.table || ""));
}

function propertyRuntimeTable(table) {
  const tables = {
    component: "runtime.property_component",
    component_pin: "runtime.property_component_pin",
    track_segment: "runtime.property_track_segment",
    trace_segment: "runtime.property_trace_segment",
    track_arc: "runtime.property_track_arc",
    trace_path: "runtime.property_track_arc",
    via: "runtime.property_via",
    free_pad: "runtime.property_free_pad",
    text_object: "runtime.property_text_object",
    dimension_object: "runtime.property_dimension_object",
    area_figure: "runtime.property_area_figure",
    graphic_path: "runtime.property_graphic_path",
    line_figure: "runtime.property_line_figure",
    graphic_shape: "runtime.property_graphic_shape",
    region: "runtime.property_region",
    board_outline: "runtime.property_board_outline",
    annotation: "runtime.property_annotation",
    rat: "runtime.property_rat",
    symbol_def: "runtime.property_symbol_def",
    symbol_pin_def: "runtime.property_symbol_pin_def",
    drill_hole: "runtime.property_drill_hole",
    padstack_def: "runtime.property_padstack_def",
  };
  return tables[table] || "";
}

function propertySourceInfo(ref, rowId) {
  const tableInfo = encodedNodeTableInfo(rowId);
  if (tableInfo) {
    return Object.assign({}, tableInfo);
  }
  return Object.assign({}, propertyKindInfo(ref && ref.kind));
}

function encodedNodeTableInfo(rowId) {
  const tableId = encodedNodeTableId(rowId);
  const infos = {
    1: { label: "Symbol Definition", table: "symbol_def", keyColumn: "id", directTable: true },
    2: { label: "Padstack Definition", table: "padstack_def", keyColumn: "id", directTable: true },
    3: { label: "Symbol Pin Definition", table: "symbol_pin_def", keyColumn: "id", directTable: true },
    4: { label: "Drill hole", table: "drill_hole", keyColumn: "id", directTable: true, skipIdentity: true },
    6: { label: "Area Figure", table: "area_figure", keyColumn: "id", directTable: true },
    7: { label: "Text", table: "text_object", keyColumn: "row_id", directTable: true, skipIdentity: true },
    8: { label: "GraphicPath", table: "graphic_path", keyColumn: "id", directTable: true },
    10: { label: "Component", table: "component", keyColumn: "row_id", directTable: true, skipIdentity: true },
    11: { label: "Pin", table: "component_pin", directTable: true },
    21: { label: "Copper", table: "copper_pour", keyColumn: "row_id", directTable: true, skipIdentity: true },
    24: { label: "Copper", table: "copper_pour", keyColumn: "row_id", directTable: true, skipIdentity: true },
    27: { label: "Rats", table: "rat", keyColumn: "id", directTable: true, skipIdentity: true },
    28: { label: "Track", table: "trace_path", keyColumn: "row_id", directTable: true, skipIdentity: true },
    31: { label: "Track Segment", v4Label: "Track", table: "trace_segment", keyColumn: "id", directTable: true },
    32: { label: "Via", table: "via", keyColumn: "id", fallbackKeyColumn: "row_id", directTable: true },
    54: { label: "LineFigure", table: "line_figure", keyColumn: "id", directTable: true },
  };
  return infos[tableId] || null;
}

function encodedNodeTableId(rowId) {
  const numeric = Number(rowId);
  if (!Number.isFinite(numeric) || numeric < NODE_TABLE_SHIFT) {
    return 0;
  }
  return Math.floor(numeric / NODE_TABLE_SHIFT) & 255;
}

function applyPropertyQueryFailure(serial, label, rowId, rows, error) {
  if (serial !== gPropertySelectionLoadSerial) {
    return;
  }
  applyPropertySelectionState({
    selectSummaryPrimary: propertySelectionCountText(1),
    selectSummarySecondary: propertyT(String(label || "Unknown Object")),
    selectPropertyRows: rows.concat([propertyRow(propertyT("Query / Error"), errorText(error), "query_error", "Query / Error")]),
    propertyApplyAvailable: false,
  });
}

function propertySelectionCountText(count) {
  return propertyT("Multiple objects ( " + String(Math.max(0, Number(count) || 0)) + " )");
}

function propertySummaryTypeLabel(info) {
  const label = String(info && info.label ? info.label : "None");
  return info && info.table === "area_figure" ? areaTypeTitle(label) : propertyT(label);
}

function propertyDisplayInfo(kindInfo, typed) {
  const info = Object.assign({}, kindInfo || {});
  if (info.table === "area_figure") {
    // 多选按未翻译的类型分组，摘要和 General / Type 共用同一显示名称。
    info.label = areaTypeKey(typed);
    info.v4Label = propertySummaryTypeLabel(info);
  } else if (info.table === "copper_pour" && isCopperPourTeardrop(typed)) {
    // V5 泪滴落在 copper_pour（is_teardrop），摘要类型需与 area_figure 泪滴一致显示为 Teardrop。
    info.label = "Teardrop";
  } else if (info.table === "region" && isCopperRegion(typed)) {
    info.label = "Copper";
  } else if (info.table === "text_object" && isComponentSymbolText(typed)) {
    info.label = "SilkscreenXml";
    info.skipIdentity = true;
  } else if (info.table === "text_object") {
    info.label = "RefText";
    info.skipIdentity = true;
  } else if (info.table === "drill_hole") {
    info.label = isSlotDrillHole(typed) ? "Slot hole" : "Drill hole";
  } else if (info.table === "via") {
    info.skipIdentity = true;
    if (!["is_blind_buried", "is_mechanical", "is_test_point"].some(function (field) {
      return truthyValue(fieldValue(typed, field));
    })) {
      info.label = "ThroughVia";
    }
  }
  return info;
}

function applyPropertySelectionState(patch) {
  if (!gPropertyContainer || gPropertyContainer.closed || !gPropertyContainer.data) {
    return;
  }
  Object.keys(patch || {}).forEach(function (key) {
    gPropertyContainer.data[key] = patch[key];
  });
  schedulePropertyFilterStatePush();
}

function schedulePropertyFilterStatePush() {
  if (gPropertyUiHold > 0) {
    gPropertyUiDirty = true;
    return;
  }
  if (gPropertyFilterPushTimer !== null) {
    return;
  }
  gPropertyFilterPushTimer = setTimeout(function () {
    gPropertyFilterPushTimer = null;
    if (!gPropertyContainer || gPropertyContainer.closed) {
      return;
    }
    if (typeof gPropertyContainer.pushStateToQml === "function") {
      gPropertyContainer.pushStateToQml();
    }
  }, 0);
}

function firstDatasetObject(dataset) {
  const objects = datasetObjects(dataset);
  return objects.length ? objects[0] : null;
}

function datasetObjects(dataset) {
  if (!dataset || dataset.ok === false || dataset.ok === 0 || dataset.ok === "false") {
    return [];
  }
  const columns = toArray(dataset.columns);
  const rows = toArray(dataset.rows);
  return rows.map(function (row) {
    const values = toArray(row);
    const object = {};
    columns.forEach(function (column, index) {
      object[String(column)] = index < values.length ? values[index] : null;
    });
    return object;
  });
}

function datasetObjectsByKey(dataset, keyColumn, fallbackKeyColumn) {
  const byId = {};
  datasetObjects(dataset).forEach(function (object) {
    const primary = normalizedRowId(object && object[keyColumn]);
    const fallback = fallbackKeyColumn
      ? normalizedRowId(object && object[fallbackKeyColumn])
      : "";
    if (primary) {
      byId[primary] = object;
    }
    if (fallback) {
      byId[fallback] = object;
    }
  });
  return byId;
}

function toArray(value) {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value;
  }
  const length = Number(value.length);
  if (!Number.isFinite(length) || length < 0) {
    return [];
  }
  const result = [];
  for (let index = 0; index < length; index += 1) {
    result.push(value[index]);
  }
  return result;
}



function objectPropertyRows(group, object) {
  return Object.keys(object || {}).map(function (field) {
    return propertyRow(propertyPathText(group, propertyFieldLabel(field)), propertyValueText(object[field], field), field);
  });
}

function v4PropertyRows(kindInfo, catalog, typed) {
  const rows = [];
  const used = {};
  if (!kindInfo.skipIdentity) {
    appendV4Identity(rows, used, kindInfo, catalog, typed);
  }
  const mapped = appendV4ObjectRows(rows, used, kindInfo, typed);
  const result = mapped ? rows : rows.concat(userPropertyRows(kindInfo.label, typed));
  if (kindInfo.table === "line_figure") {
    markLineFigureEditableRows(result);
  }
  return result;
}

function markLineFigureEditableRows(rows) {
  const editable = { figure_name: true, line_width_mm: true, is_locked: true };
  toArray(rows).forEach(function (row) {
    const key = String(row && row.attrKey || "");
    row.__editableFields = editable[key] ? ["value"] : [];
    if (editable[key]) {
      if (key === "line_width_mm" && gPropertyLengthDisplay) {
        // 编辑保留该行生成时的倍率，提交时先还原毫米再进原有命令。
        row.lengthUnitsPerMm = gPropertyLengthDisplay.lengthUnitsPerMm;
        row.lengthUnit = gPropertyLengthDisplay.lengthUnit;
      }
      row.originalValue = row.value;
    }
  });
}

function appendV4Identity(rows, used, kindInfo, catalog, typed) {
  if (kindInfo.table === "track_segment" || kindInfo.table === "trace_segment") {
    return;
  }
  appendV4Row(rows, used, "General", "Type", kindInfo.v4Label || kindInfo.label, "kind");
  // Pin / Via 的 Layer 由各自的起止端点生成，避免再显示单一的目录层。
  if (kindInfo.table !== "component_pin" && kindInfo.table !== "via") {
    appendV4Row(rows, used, "General", "Layer", firstExistingValue(typed, ["layer_name", "layer_row_id", "layer_id"], firstExistingValue(catalog, ["layer_row_id"])), "layer");
  }
  if (kindInfo.table === "component_pin" || kindInfo.table === "component_pin_detail") {
    // Pin 虚拟表把当前网络名称放在 source_net_name，未连网时保留空值。
    const netName = firstExistingValue(typed, ["source_net_name", "net_name"], "");
    rows.push(propertyRow(propertyPathText("General", "Net"), netName, "net", "Net"));
    return;
  }
  appendV4Row(rows, used, "General", "Net", firstExistingValue(typed, ["net_name", "net_row_id", "net_id"], firstExistingValue(catalog, ["net_row_id"])), "net");
}

function appendV4ObjectRows(rows, used, kindInfo, typed) {
  switch (kindInfo.table) {
  case "track_segment":
    appendV4TrackRows(rows, used, typed);
    return true;
  case "trace_path":
    appendV4TrackRows(rows, used, typed, true);
    return true;
  case "trace_segment":
    appendV4TrackSegmentRows(rows, used, typed);
    return true;
  case "track_arc":
    appendV4Row(rows, used, "Routing", "Width", fieldValue(typed, "width_mm"), "width_mm");
    appendV4Row(rows, used, "Routing", "Etch", fieldValue(typed, "is_etch"), "is_etch");
    appendV4Row(rows, used, "Routing", "Fixed", fieldValue(typed, "is_fixed"), "is_fixed");
    appendV4Row(rows, used, "Routing", "Locked", fieldValue(typed, "is_locked"), "is_locked");
    appendV4Row(rows, used, "Routing", "Read Only", fieldValue(typed, "is_read_only"), "is_read_only");
    appendV4Point(rows, used, "Geometry", "Start", typed, "x1_mm", "y1_mm");
    appendV4Point(rows, used, "Geometry", "End", typed, "x2_mm", "y2_mm");
    appendV4Row(rows, used, "Advanced", "Segment Count", fieldValue(typed, "segment_count"), "segment_count");
    return true;
  case "via":
    appendV4ViaRows(rows, used, typed);
    return true;
  case "rat":
    appendV4RatRows(rows, used, typed);
    return true;
  case "component":
    appendV4RawRow(rows, "Angle", componentAngleFixedText(fieldValue(typed, "rotation_degrees"), 4));
    // V5 component SQLite has no V4 Top/BottomFootprint Height from/to fields yet.
    appendV4RawRow(rows, "BottomFootprint Height(From)", "0.0000");
    appendV4RawRow(rows, "BottomFootprint Height(To)", "0.0000");
    appendV4RawRow(rows, "Component group", "");
    appendV4Row(rows, used, "", "Coordinate", componentCoordinateText(typed), "coordinate");
    appendV4Row(rows, used, "", "Direction", componentPlacementDirectionText(typed), "direction");
    appendV4Row(rows, used, "", "Footprint name", firstExistingValue(typed, ["footprint_name", "definition_key", "footprint_definition_row_id"]), "footprint_name");
    appendV4Row(rows, used, "", "Layer", componentLayerText(typed), "layer");
    appendV4Row(rows, used, "", "Locked", objectLockedText(typed), "locked");
    appendV4Row(rows, used, "", "Part name", firstExistingValue(typed, ["package_name", "footprint_name", "definition_key"]), "package_name");
    appendV4Row(rows, used, "", "Ref-Des", fieldValue(typed, "reference"), "reference");
    // V5 component SQLite has no V4 Top/BottomFootprint Height from/to fields yet.
    appendV4RawRow(rows, "TopFootprint Height(From)", "0.0000");
    appendV4RawRow(rows, "TopFootprint Height(To)", "0.0000");
    return true;
  case "component_pin":
    appendV4RawRow(rows, "Coordinate", componentPinCoordinateText(typed));
    appendV4RawRow(rows, "Direction selection", componentPinDirectionSelectionText(typed));
    appendComponentPinDirectionRows(rows, typed);
    appendV4RawRow(rows, "Mechanical", truthyValue(firstExistingValue(typed, ["is_mechanical", "def_is_mechanical"])) ? "True" : "False");
    appendV4Row(rows, used, "", "Padstack Name", fieldValue(typed, "padstack_name"), "padstack_name");
    appendV4Row(rows, used, "", "Pin Number", firstExistingValue(typed, ["pin_number", "def_pin_number"]), "pin_number");
    appendV4Row(rows, used, "", "Ref-Des", firstExistingValue(typed, ["source_component", "component_reference"]), "source_component");
    appendV4RawRow(rows, "TestPoint", truthyValue(fieldValue(typed, "is_test_point")) ? "True" : "False");
    appendV4RawRow(rows, "Thermal connection", "");
    appendV4Row(rows, used, "", "Type", componentPinTypeText(typed), "padstack_object_type");
    appendV4Row(rows, used, "", "definitionKey", fieldValue(typed, "padstack_definition_key"), "padstack_definition_key");
    appendV4Row(rows, used, "", "definitionName", componentPinDefinitionNameText(typed), "definitionName");
    appendV4RawRow(rows, "m_x", propertyLengthMm(componentPinCoordinateNumber(typed, "x"), 4));
    appendV4RawRow(rows, "m_y", propertyLengthMm(componentPinCoordinateNumber(typed, "y"), 4));
    appendV4Row(rows, used, "", "Layer", componentPinLayerText(typed), "layer");
    appendV4RawRow(rows, "Angle", componentAngleFixedText(componentPinAngleNumber(typed), 4));
    return true;
  case "component_pin_detail":
    appendV4Row(rows, used, "Pin", "Number", fieldValue(typed, "pin_number"), "pin_number");
    appendV4Row(rows, used, "Pin", "Name", fieldValue(typed, "pin_name"), "pin_name");
    appendV4Row(rows, used, "Pin", "Component", fieldValue(typed, "component_row_id"), "component_row_id");
    appendV4Row(rows, used, "Pin", "Pad Definition", fieldValue(typed, "pad_definition_row_id"), "pad_definition_row_id");
    appendV4Row(rows, used, "Source", "Component", fieldValue(typed, "source_component"), "source_component");
    return true;
  case "free_pad":
    appendV4Row(rows, used, "Pad", "Padstack", firstExistingValue(typed, ["padstack_definition_row_id", "padstack_def_row_id"]), "padstack_definition_row_id");
    appendV4Point(rows, used, "Geometry", "Position", typed, "position_x", "position_y");
    appendV4Row(rows, used, "Geometry", "Width", fieldValue(typed, "width"), "width");
    appendV4Row(rows, used, "Geometry", "Height", fieldValue(typed, "height"), "height");
    appendV4Row(rows, used, "Geometry", "Rotation", fieldValue(typed, "rotation_degrees"), "rotation_degrees");
    appendV4Row(rows, used, "Layer", "Side", fieldValue(typed, "side"), "side");
    appendV4Row(rows, used, "Layer", "Scope", fieldValue(typed, "layer_scope"), "layer_scope");
    return true;
  case "text_object":
    if (isComponentSymbolText(typed)) {
      appendV4SilkscreenRows(rows, used, typed);
      return true;
    }
    appendV4TextRows(rows, used, typed);
    return true;
  case "dimension_object":
    appendV4DimensionRows(rows, used, typed);
    return true;
  case "area_figure":
    if (isSilkscreenAreaFigure(typed)) {
      appendV4SilkscreenAreaRows(rows, used, typed);
    } else if (isTeardropAreaFigure(typed)) {
      appendV4TeardropRows(rows, used, typed);
    } else {
      appendV4AreaRows(rows, used, typed);
    }
    return true;
  case "graphic_path":
    appendV4LineRows(rows, used, typed);
    return true;
  case "line_figure":
    appendV4LineRows(rows, used, typed);
    appendV4Row(rows, used, "General", "Name", fieldValue(typed, "figure_name"), "figure_name");
    appendV4Row(rows, used, "Geometry", "Line Width", fieldValue(typed, "line_width_mm"), "line_width_mm");
    appendV4Row(rows, used, "Geometry", "Closed", fieldValue(typed, "is_closed"), "is_closed");
    return true;
  case "graphic_shape":
    appendV4Row(rows, used, "Graphic", "Shape Kind", fieldValue(typed, "shape_kind"), "shape_kind");
    appendV4Row(rows, used, "Graphic", "Stroke Width", fieldValue(typed, "stroke_width"), "stroke_width");
    appendV4Row(rows, used, "Style", "Stroke Color", fieldValue(typed, "stroke_color"), "stroke_color");
    appendV4Row(rows, used, "Style", "Fill Color", fieldValue(typed, "fill_color"), "fill_color");
    appendV4Row(rows, used, "Graphic", "Filled", fieldValue(typed, "filled"), "filled");
    return true;
  case "copper_pour":
    appendV4CopperRows(rows, typed);
    return true;
  case "region":
    if (isCopperRegion(typed)) {
      appendV4AreaRows(rows, used, typed);
      return true;
    }
    appendV4Row(rows, used, "Region", "Kind", fieldValue(typed, "region_kind"), "region_kind");
    appendV4Row(rows, used, "Region", "Priority", fieldValue(typed, "priority"), "priority");
    appendV4Row(rows, used, "Region", "Rule Keys", fieldValue(typed, "rule_keys"), "rule_keys");
    appendV4Row(rows, used, "Fill", "Mode", fieldValue(typed, "fill_mode"), "fill_mode");
    appendV4Row(rows, used, "Fill", "State", fieldValue(typed, "fill_state"), "fill_state");
    appendV4Row(rows, used, "Fill", "Update Mode", fieldValue(typed, "update_mode"), "update_mode");
    return true;
  case "board_outline":
    appendV4Row(rows, used, "Outline", "Shape", "Board Outline", "shape");
    return true;
  case "annotation":
    appendV4Row(rows, used, "Annotation", "Kind", fieldValue(typed, "annotation_kind"), "annotation_kind");
    appendV4Row(rows, used, "Annotation", "Text", fieldValue(typed, "text"), "text");
    appendV4Point(rows, used, "Geometry", "Anchor", typed, "anchor_x", "anchor_y");
    appendV4Point(rows, used, "Geometry", "End", typed, "end_x", "end_y");
    appendV4Row(rows, used, "Text", "Height", fieldValue(typed, "text_height"), "text_height");
    appendV4Row(rows, used, "Text", "Rotation", fieldValue(typed, "rotation_degrees"), "rotation_degrees");
    return true;
  case "route_path":
    appendV4Row(rows, used, "Route", "Name", fieldValue(typed, "route_name"), "route_name");
    appendV4Row(rows, used, "Route", "Branch Key", fieldValue(typed, "branch_key"), "branch_key");
    appendV4Row(rows, used, "Routing", "Width", fieldValue(typed, "width"), "width");
    appendV4Row(rows, used, "Routing", "Segment Count", fieldValue(typed, "segment_count"), "segment_count");
    appendV4Point(rows, used, "Geometry", "Start", typed, "start_x", "start_y");
    appendV4Point(rows, used, "Geometry", "End", typed, "end_x", "end_y");
    appendV4Row(rows, used, "Routing", "Etch", fieldValue(typed, "is_etch"), "is_etch");
    appendV4Row(rows, used, "Routing", "Fixed", fieldValue(typed, "is_fixed"), "is_fixed");
    appendV4Row(rows, used, "Routing", "Locked", fieldValue(typed, "is_locked"), "is_locked");
    appendV4Row(rows, used, "Routing", "Read Only", fieldValue(typed, "is_read_only"), "is_read_only");
    return true;
  case "route_branch":
    appendV4Row(rows, used, "Route", "Path", fieldValue(typed, "route_path_row_id"), "route_path_row_id");
    appendV4Row(rows, used, "Route", "Branch Order", fieldValue(typed, "branch_order"), "branch_order");
    appendV4Row(rows, used, "Route", "Member Count", fieldValue(typed, "member_count"), "member_count");
    return true;
  case "symbol_def":
    appendV4Row(rows, used, "Symbol", "Footprint Name", fieldValue(typed, "footprint_name"), "footprint_name");
    appendV4Row(rows, used, "Symbol", "Package Name", fieldValue(typed, "package_name"), "package_name");
    appendV4Row(rows, used, "Symbol", "Definition Key", fieldValue(typed, "definition_key"), "definition_key");
    appendV4Row(rows, used, "Symbol", "FPT ID", fieldValue(typed, "fpt_id"), "fpt_id");
    appendV4Row(rows, used, "Symbol", "Version", versionText(fieldValue(typed, "version_major"), fieldValue(typed, "version_minor")), "version");
    appendV4Row(rows, used, "Geometry", "Width", fieldValue(typed, "width_mm"), "width_mm");
    appendV4Row(rows, used, "Geometry", "Height", fieldValue(typed, "height_mm"), "height_mm");
    appendV4Row(rows, used, "Symbol", "Test Point", fieldValue(typed, "is_test_point"), "is_test_point");
    return true;
  case "symbol_pin_def":
    appendV4Row(rows, used, "Pin", "Number", fieldValue(typed, "pin_number"), "pin_number");
    appendV4Row(rows, used, "Pin", "Name", fieldValue(typed, "pin_name"), "pin_name");
    appendV4Point(rows, used, "Geometry", "Location", typed, "loc_x_mm", "loc_y_mm");
    appendV4Point(rows, used, "Geometry", "Offset", typed, "offset_x_mm", "offset_y_mm");
    appendV4Row(rows, used, "Geometry", "Rotation", firstExistingValue(typed, ["rotation_deg", "rotation_degrees"]), "rotation_deg");
    appendV4Row(rows, used, "Pin", "Mirrored", fieldValue(typed, "is_mirrored"), "is_mirrored");
    appendV4Row(rows, used, "Pin", "Mechanical", fieldValue(typed, "is_mechanical"), "is_mechanical");
    appendV4Row(rows, used, "Pin", "Padstack Type", fieldValue(typed, "padstack_object_type"), "padstack_object_type");
    return true;
  case "drill_hole":
    appendV4RawRow(rows, "Coordinate", drillCoordinateText(typed));
    appendV4RawRow(rows, "Coordinate X", propertyLengthMm(fieldValue(typed, "center_x_mm"), 4));
    appendV4RawRow(rows, "Coordinate Y", propertyLengthMm(fieldValue(typed, "center_y_mm"), 4));
    appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "padstack_drill_layer_name"], "FP Hole"), "layer_name");
    if (isSlotDrillHole(typed)) {
      appendV4RawRow(rows, "Width", propertyLengthMm(drillSlotDimension(typed, "width"), 4));
      appendV4RawRow(rows, "Height", propertyLengthMm(drillSlotDimension(typed, "height"), 4));
      appendV4RawRow(rows, "Angle", componentAngleFixedText(fieldValue(typed, "param_rotation_deg"), 4));
    } else {
      appendV4RawRow(rows, "Radius", propertyLengthMm(fieldValue(typed, "radius_mm"), 4));
    }
    return true;
  case "padstack_def":
    appendV4Row(rows, used, "Padstack", "Name", fieldValue(typed, "padstack_name"), "padstack_name");
    appendV4Row(rows, used, "Padstack", "Object Type", fieldValue(typed, "object_type"), "object_type");
    appendV4Row(rows, used, "Padstack", "Drill Type", fieldValue(typed, "drill_type"), "drill_type");
    appendV4Row(rows, used, "Padstack", "Drill Layer", fieldValue(typed, "drill_layer_name"), "drill_layer_name");
    appendV4Row(rows, used, "Padstack", "Number", fieldValue(typed, "number"), "number");
    appendV4Row(rows, used, "Layer", "From", fieldValue(typed, "layer_from_id"), "layer_from_id");
    appendV4Row(rows, used, "Layer", "To", fieldValue(typed, "layer_to_id"), "layer_to_id");
    appendV4Row(rows, used, "Geometry", "Rotation", firstExistingValue(typed, ["rotation_deg", "rotation_degrees"]), "rotation_deg");
    appendV4Row(rows, used, "Geometry", "Hole Rotation", fieldValue(typed, "hole_rotation_deg"), "hole_rotation_deg");
    appendV4Row(rows, used, "Padstack", "Suppress UI Pads", fieldValue(typed, "suppress_ui_pads"), "suppress_ui_pads");
    appendV4Row(rows, used, "Padstack", "Unit", fieldValue(typed, "unit_name"), "unit_name");
    return true;
  default:
    appendV4RowsFromKnownFields(rows, used, typed);
    return rows.length > 3;
  }
}



function appendV4TrackRows(rows, used, typed, wholeTrack) {
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_row_id", "layer_id"]), "layer");
  appendV4RawRow(rows, "Line Length", wholeTrack ? trackDimensionText(typed, "line_length_mm", 3) : trackLengthText(typed));
  if (!wholeTrack) {
    appendV4Row(rows, used, "", "Line endcap", firstExistingValue(typed, ["line_endcap", "endcap"], "circle"), "line_endcap");
    appendV4Row(rows, used, "", "Line type", firstExistingValue(typed, ["line_type"], "solid"), "line_type");
  }
  appendV4Row(rows, used, "", "Locked", wholeTrack
    ? propertyT(truthyValue(fieldValue(typed, "is_locked")) ? "True" : "False") : objectLockedText(typed), "locked");
  if (wholeTrack) {
    appendV4RawRow(rows, "Net", firstExistingValue(typed, ["net_name"], ""));
  } else {
    appendV4Row(rows, used, "", "Net", firstExistingValue(typed, ["net_name", "net_row_id", "net_id"]), "net");
  }
  appendV4RawRow(rows, "Line Width", wholeTrack ? trackDimensionText(typed, "width_mm", 3) : trackWidthText(typed));
}

function appendV4TrackSegmentRows(rows, used, typed) {
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_row_id", "layer_id"]), "layer");
  appendV4RawRow(rows, "Length", trackLengthText(typed));
  appendV4RawRow(rows, "LineEnd", trackPointText(typed, "x2_mm", "y2_mm"));
  appendV4RawRow(rows, "LineStart", trackPointText(typed, "x1_mm", "y1_mm"));
  appendV4Row(rows, used, "", "Net", firstExistingValue(typed, ["net_name", "net_row_id", "net_id"]), "net");
  appendV4RawRow(rows, "Line Width", trackWidthText(typed));
}

function appendV4LineRows(rows, used, typed) {
  const x = propertyLengthMm(fieldValue(typed, "origin_x_mm"), 4);
  const y = propertyLengthMm(fieldValue(typed, "origin_y_mm"), 4);
  appendV4RawRow(rows, "Coordinate", x + "," + y);
  appendV4RawRow(rows, "Coordinate X", x);
  appendV4RawRow(rows, "Coordinate Y", y);
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_id"]), "layer");
  appendV4Row(rows, used, "", "Locked", objectLockedText(typed), "is_locked");
  appendV4RawRow(rows, "Net", firstExistingValue(typed, ["net_name", "net"], ""));
}

function appendV4ViaRows(rows, used, typed) {
  appendV4RawRow(rows, "Coordinate", viaCoordinateText(typed));
  const locked = fieldValue(typed, "is_locked");
  appendV4RawRow(rows, "Locked", locked == null || locked === "" ? "" : truthyValue(locked) ? "True" : "False");
  appendV4RawRow(rows, "Mechanical", truthyValue(fieldValue(typed, "is_mechanical")) ? "True" : "False");
  appendV4RawRow(rows, "Net", firstExistingValue(typed, ["net_name"], ""));
  appendV4RawRow(rows, "Padstack Name", firstExistingValue(typed, ["padstack_name", "via_name"], ""));
  appendV4RawRow(rows, "TestPoint", truthyValue(fieldValue(typed, "is_test_point")) ? "True" : "False");
  appendV4RawRow(rows, "Thermal connection", "");
  appendV4RawRow(rows, "m_x", propertyLengthMm(viaCoordinateNumber(typed, "center_x"), 4));
  appendV4RawRow(rows, "m_y", propertyLengthMm(viaCoordinateNumber(typed, "center_y"), 4));
  appendV4RawRow(rows, "Angle", componentAngleFixedText(firstExistingValue(typed, ["rotation_degrees", "rotation_deg"], 0), 4));
  const fromId = firstExistingValue(typed, ["start_layer_row_id", "layer_row_id"]);
  const toId = fieldValue(typed, "end_layer_row_id");
  appendV4Row(rows, used, "", "Layer", propertyLayerSpanText(
    fromId, toId, fieldValue(typed, "layer_name"), fieldValue(typed, "end_layer_name")
  ), "layer");
}

function appendV4RatRows(rows, used, typed) {
  appendV4Row(rows, used, "", "Net", fieldValue(typed, "net_name"), "net_name");
}

function appendV4TextRows(rows, used, typed) {
  appendV4RawRow(rows, "Coordinate", textCoordinateText(typed));
  appendV4RawRow(rows, "Coordinate X", propertyLengthMm(componentCoordinateNumber(fieldValue(typed, "anchor_x"), "anchor_x"), 3));
  appendV4RawRow(rows, "Coordinate Y", propertyLengthMm(componentCoordinateNumber(fieldValue(typed, "anchor_y"), "anchor_y"), 3));
  appendV4RawRow(rows, "Font Size", propertyLengthMm(textHeightMm(typed), 3));
  appendV4RawRow(rows, "Font Space", propertyLengthMm(textFontSpaceMm(typed), 3));
  appendV4Row(rows, used, "", "Layer", textLayerText(typed), "layer");
  appendV4RawRow(rows, "Locked", objectLockedText(typed));
  appendV4Row(rows, used, "", "Text", fieldValue(typed, "text"), "text");
}

function appendV4DimensionRows(rows, used, typed) {
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_row_id"]), "layer");
  appendV4RawRow(rows, "Locked", objectLockedText(typed));
  appendV4Row(rows, used, "", "Text", fieldValue(typed, "label"), "label");
  appendV4RawRow(rows, "Font Size", propertyLengthMm(textHeightMm(typed), 3));
  appendV4RawRow(rows, "Font Space", propertyLengthMm(textFontSpaceMm(typed), 3));
}

function appendV4SilkscreenRows(rows, used, typed) {
  appendV4RawRow(rows, "Coordinate", textCoordinateText(typed));
  appendV4Row(rows, used, "", "Layer", textLayerText(typed), "layer");
  appendV4RawRow(rows, "Negative", "Positive");
  appendV4RawRow(rows, "Ref-Des", firstExistingValue(typed, ["owner_reference", "text"], ""));
  appendV4RawRow(rows, "angle", componentAngleFixedText(fieldValue(typed, "rotation_degrees"), 4));
  appendV4RawRow(rows, "font", propertyLengthMm(textHeightMm(typed), 4));
  appendV4RawRow(rows, "mirror", textMirrorText(typed));
  appendV4RawRow(rows, "type", "RefDes silk");
}

function appendV4TeardropRows(rows, used, typed) {
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_id"]), "layer");
  appendV4RawRow(rows, "Locked", truthyValue(fieldValue(typed, "is_locked")) ? "True" : "False");
  appendV4RawRow(rows, "Net", firstExistingValue(typed, ["net_name", "figure_name", "usage_raw"], ""));
  appendV4RawRow(rows, "Teardrop angle", componentAngleFixedText(fieldValue(typed, "rotation_deg"), 4));
}

/** @brief 显示独立丝印面和器件丝印面共用的 AreaFigure 字段。 */
function appendV4SilkscreenAreaRows(rows, used, typed) {
  appendV4RawRow(rows, "Coordinate", areaCoordinateText(typed));
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_id"]), "layer");
  appendV4RawRow(rows, "Filled", truthyValue(fieldValue(typed, "is_filled")) ? "True" : "False");
  appendV4RawRow(rows, "Locked", truthyValue(fieldValue(typed, "is_locked")) ? "True" : "False");
}

function appendV4CopperRows(rows, typed) {
  const root = parseJsonObject(fieldValue(typed, "raw_geom_json")) || {};
  const intent = parseJsonObject(root.geometry_intent) || {};
  const center = parseJsonObject(intent.center);
  const options = parseJsonObject(root.fill_options_json) || {};
  const bounds = ["min_x", "min_y", "max_x", "max_y"].map(function (field) {
    const value = fieldValue(typed, field);
    return value == null || value === "" ? NaN : Number(value);
  });
  // 多边形没有参数化锚点，用主铜皮包围框的中心显示坐标。
  const point = center ? [Number(center.x), Number(center.y)] :
    [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
  const coordinate = point.every(Number.isFinite)
    ? point.map(function (value) { return propertyLengthMm(value / DBU_PER_MM, 3); }).join(",")
    : "";

  appendV4RawRow(rows, "Area", copperAreaText(root.base || {}, intent));
  appendV4RawRow(rows, "Coordinate", coordinate);
  appendV4RawRow(rows, "Dynamic", Number(root.update_mode) === 1 || truthyValue(options.repourable) ? "True" : "False");
  appendV4RawRow(rows, "Layer", firstExistingValue(typed, ["layer_name", "layer_id"], ""));
  appendV4RawRow(rows, "Locked", truthyValue(fieldValue(typed, "is_locked")) ? "True" : "False");
  appendV4RawRow(rows, "Net", firstExistingValue(typed, ["net_name"], ""));
  if (Number(intent.kind) === 2) {
    // 当前矩形意图只表示轴对齐矩形，任意角度旋转后以多边形存储。
    appendV4RawRow(rows, "Rect angle", "0.0000");
    appendV4RawRow(rows, "Rect height", propertyLengthMm(Number(intent.height) / DBU_PER_MM, 3));
    appendV4RawRow(rows, "Rect width", propertyLengthMm(Number(intent.width) / DBU_PER_MM, 3));
  } else if (Number(intent.kind) === 1) {
    appendV4RawRow(rows, "Radius", propertyLengthMm(Number(intent.radius) / DBU_PER_MM, 3));
  }
  const hasDeleteIsolated = firstExistingValue(options, ["delete_isolated", "removeIslands"], false);
  appendV4RawRow(rows, "Delete isolated copper", truthyValue(hasDeleteIsolated) ? "True" : "False");
  appendCopperThermalRows(rows, areaThermalOptions({ fill_options_json: options }), "copper");
}

function copperAreaText(base, intent) {
  let area;
  if (Number(intent.kind) === 1 && intent.radius > 0) {
    const radius = Number(intent.radius) / DBU_PER_MM;
    area = Math.PI * radius * radius;
  } else if (Number(intent.kind) === 2 && intent.width > 0 && intent.height > 0) {
    area = (intent.width / DBU_PER_MM) * (intent.height / DBU_PER_MM);
  } else {
    area = copperRingAreaMm2(base.outline);
  }
  const holes = base.holes || [];
  if (!Array.isArray(holes)) return "";
  for (const hole of holes) {
    area -= copperRingAreaMm2(hole);
  }
  return Number.isFinite(area) && area >= 0 ? componentFixedText(area, 3) + propertyT("(sq mm)") : "";
}

function copperRingAreaMm2(ring) {
  if (!ring || !Array.isArray(ring.points) || ring.points.length < 3) return NaN;
  // 平移至局部原点再做叉积，避免小轮廓离板原点较远时损失精度。
  const origin = ring.points[0];
  function cross(start, end) {
    if (!origin || !start || !end) return NaN;
    return (start.x - origin.x) * (end.y - origin.y) - (start.y - origin.y) * (end.x - origin.x);
  }
  let twiceArea = 0;
  const segments = ring.segments;
  if (Array.isArray(segments) && segments.length && segments.every(s => s && (s.kind === 1 || s.kind === 2))) {
    for (const segment of segments) {
      twiceArea += cross(segment.start, segment.end);
      if (segment.kind === 2) twiceArea += copperArcTwiceArea(segment);
    }
  } else {
    for (let i = 1; i + 1 < ring.points.length; ++i) {
      twiceArea += cross(ring.points[i], ring.points[i + 1]);
    }
  }
  return Math.abs(twiceArea) / (2 * DBU_PER_MM * DBU_PER_MM);
}

// 弦的叉积已计入轮廓面积，此处只补圆弓形的有符号面积（两倍，平方 DBU）。
function copperArcTwiceArea(segment) {
  if (!segment.start || !segment.end || !segment.center) return NaN;
  const x = segment.start.x - segment.center.x;
  const y = segment.start.y - segment.center.y;
  const endX = segment.end.x - segment.center.x;
  const endY = segment.end.y - segment.center.y;
  const direction = segment.clockwise ? -1 : 1;
  let sweep = direction * Math.abs(segment.sweep_angle) * Math.PI / 180;
  if (!sweep) {
    sweep = Math.atan2(x * endY - y * endX, x * endX + y * endY);
    if (sweep * direction <= 0) sweep += direction * 2 * Math.PI;
  }
  const radiusSquared = segment.radius_x > 0 ? segment.radius_x * segment.radius_x : x * x + y * y;
  return radiusSquared * (sweep - Math.sin(sweep));
}

function appendV4AreaRows(rows, used, typed) {
  appendV4RawRow(rows, "Area", areaFigureAreaText(typed));
  appendV4RawRow(rows, "Coordinate", areaCoordinateText(typed));
  appendV4RawRow(rows, "Coordinate X", areaCoordinateNumberText(typed, "origin_x_mm"));
  appendV4RawRow(rows, "Coordinate Y", areaCoordinateNumberText(typed, "origin_y_mm"));
  appendV4RawRow(rows, "Dynamic", truthyValue(firstExistingValue(typed, ["is_dynamic", "dynamic"], false)) ? "True" : "False");
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_id"]), "layer");
  appendV4RawRow(rows, "Locked", truthyValue(fieldValue(typed, "is_locked")) ? "True" : "False");
  appendV4RawRow(rows, "Net", firstExistingValue(typed, ["net_name", "figure_name", "usage_raw"], ""));
  appendV4RawRow(rows, "Tops", firstExistingValue(typed, ["tops"], ""));
  appendCopperThermalRows(rows, areaThermalOptions(typed), areaFigureTypeText(typed));
}

function appendCopperThermalRows(rows, thermal, typeText) {
  appendV4RawRow(rows, "Fixed Thermal Width", thermal.fixedWidth ? "True" : "False");
  appendV4RawRow(rows, "Smd Pin Thermal", thermalPatternDisplay(thermal.smd.pattern));
  appendV4RawRow(rows, "Smd Pin Thermal Max Connections", String(thermal.smd.max));
  appendV4RawRow(rows, "Smd Pin Thermal Min Connections", String(thermal.smd.min));
  appendV4RawRow(rows, "Thermal Width", thermalWidthText(thermal));
  appendV4RawRow(rows, "Through Pin Thermal", thermalPatternDisplay(thermal.through.pattern));
  appendV4RawRow(rows, "Through Pin Thermal Max Connections", String(thermal.through.max));
  appendV4RawRow(rows, "Through Pin Thermal Min Connections", String(thermal.through.min));
  appendV4RawRow(rows, "type", typeText);
  appendV4RawRow(rows, "Via Thermal", thermalPatternDisplay(thermal.via.pattern));
  appendV4RawRow(rows, "Via Thermal Max Connections", String(thermal.via.max));
  appendV4RawRow(rows, "Via Thermal Min Connections", String(thermal.via.min));
}



function appendV4BaseRows(rows, used, typed) {
  appendV4Row(rows, used, "", "Net", firstExistingValue(typed, ["net_name", "net_row_id", "net_id"]), "net");
  appendV4Row(rows, used, "", "Layer", firstExistingValue(typed, ["layer_name", "layer_row_id", "layer_id"]), "layer");
  appendV4Row(rows, used, "", "Locked", objectLockedText(typed), "locked");
  appendV4CoordinateRow(rows, used, typed);
  appendV4Row(rows, used, "", "Color", firstExistingValue(typed, ["object_color", "color", "m_objectColor"]), "color");
  appendV4Row(rows, used, "", "CustomizeAttributes", firstExistingValue(typed, ["customize_attributes", "customizeAttributes", "m_customizeAttribute"]), "customize_attributes");
}

function appendV4CoordinateRow(rows, used, typed) {
  const xField = firstExistingField(typed, ["coordinate_x_mm", "center_x_mm", "x_mm", "center_x"]);
  const yField = firstExistingField(typed, ["coordinate_y_mm", "center_y_mm", "y_mm", "center_y"]);
  const x = fieldValue(typed, xField);
  const y = fieldValue(typed, yField);
  if (x === undefined || y === undefined) {
    return;
  }
  used[xField] = true;
  used[yField] = true;
  rows.push({
    property: "Coordinate",
    value: formatPointValue(x, y, xField),
    attrKey: String(xField || "") + "+" + String(yField || ""),
    rowKey: propertyRowKey("", "Coordinate", String(xField || "") + "+" + String(yField || "")),
  });
}

function trackLengthText(object) {
  const x1 = Number(fieldValue(object, "x1_mm"));
  const y1 = Number(fieldValue(object, "y1_mm"));
  const x2 = Number(fieldValue(object, "x2_mm"));
  const y2 = Number(fieldValue(object, "y2_mm"));
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
    return "";
  }
  return propertyLengthMm(Math.hypot(x2 - x1, y2 - y1), 4);
}

function trackWidthText(object) {
  return trackDimensionText(object, "width_mm", 4);
}

function trackDimensionText(object, field, digits) {
  const raw = fieldValue(object, field);
  const value = Number(raw);
  return raw != null && raw !== "" && Number.isFinite(value) ? propertyLengthMm(value, digits) : "";
}

function trackPointText(object, xField, yField) {
  const x = Number(fieldValue(object, xField));
  const y = Number(fieldValue(object, yField));
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return "";
  }
  return propertyLengthMm(x, 4) + "," + propertyLengthMm(y, 4);
}

function viaCoordinateText(object) {
  return propertyLengthMm(viaCoordinateNumber(object, "center_x"), 3)
    + "," + propertyLengthMm(viaCoordinateNumber(object, "center_y"), 3);
}

function viaCoordinateNumber(object, field) {
  const value = Number(fieldValue(object, field));
  if (!Number.isFinite(value)) {
    return 0;
  }
  return value / DBU_PER_MM;
}

function areaCoordinateText(object) {
  return areaCoordinateNumberText(object, "origin_x_mm") + "," + areaCoordinateNumberText(object, "origin_y_mm");
}

function areaCoordinateNumberText(object, field) {
  return propertyLengthMm(fieldValue(object, field), 3);
}

function areaFigureAreaText(object) {
  const unit = propertyT("(sq mm)");
  const explicit = firstExistingValue(object, ["area_mm2", "area", "copper_area_mm2"]);
  const explicitNumber = Number(explicit);
  if (Number.isFinite(explicitNumber)) {
    return componentFixedText(explicitNumber, 3) + unit;
  }
  const width = Number(fieldValue(object, "width_mm"));
  const height = Number(fieldValue(object, "height_mm"));
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return componentFixedText(Math.abs(width * height), 3) + unit;
  }
  const diameter = Number(fieldValue(object, "diameter_mm"));
  if (Number.isFinite(diameter) && diameter > 0) {
    const radius = diameter / 2;
    return componentFixedText(Math.PI * radius * radius, 3) + unit;
  }
  return "0.000" + unit;
}

function areaFigureTypeText(object) {
  if (isCopperRegion(object)) {
    return "copper";
  }
  return firstExistingValue(object, ["type", "figure_type", "source_shape_type"], "copper");
}

function areaThermalOptions(object) {
  const defaults = {
    through: { pattern: "diagonal", min: 2, max: 4 },
    smd: { pattern: "orthogonal", min: 2, max: 4 },
    via: { pattern: "diagonal", min: 2, max: 4 },
    fixedWidth: true,
    widthMm: 0.1,
    oversizeMm: 0,
  };
  const root = parseJsonObject(fieldValue(object, "fill_options_json"));
  const thermal = root && typeof root.thermal === "object" && !Array.isArray(root.thermal) ? root.thermal : null;
  if (!thermal) {
    return defaults;
  }
  return {
    through: thermalRowOptions(thermal.through, defaults.through),
    smd: thermalRowOptions(thermal.smd, defaults.smd),
    via: thermalRowOptions(thermal.via, defaults.via),
    fixedWidth: String(thermal.width_mode || "fixed").toLowerCase() !== "oversize",
    widthMm: finiteNumber(thermal.width_mm, defaults.widthMm),
    oversizeMm: finiteNumber(thermal.oversize_mm, defaults.oversizeMm),
  };
}

function thermalRowOptions(row, fallback) {
  const source = row && typeof row === "object" && !Array.isArray(row) ? row : {};
  const min = Math.max(0, Math.floor(finiteNumber(source.min, fallback.min)));
  const max = Math.max(min, Math.floor(finiteNumber(source.max, fallback.max)));
  return {
    pattern: source.pattern === undefined || source.pattern === null || source.pattern === "" ? fallback.pattern : String(source.pattern),
    min: min,
    max: max,
  };
}

function thermalPatternDisplay(pattern) {
  const key = String(pattern || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "full" || key === "fullcontact") {
    return propertyT("Full contact");
  }
  if (key === "orthogonal" || key === "ortho") {
    return propertyT("Orthogonal");
  }
  if (key === "diagonal" || key === "diag") {
    return propertyT("Diagonal");
  }
  if (key === "8way" || key === "eight" || key === "8waycontact") {
    return propertyT("8 Way contact");
  }
  if (key === "none") {
    return propertyT("None");
  }
  return String(pattern || "");
}

function thermalWidthText(thermal) {
  const width = thermal && thermal.fixedWidth ? thermal.widthMm : thermal.oversizeMm;
  return componentFixedText(width, 3);
}

function parseJsonObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    return null;
  }
}

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * @brief 为选中摘要和 General / Type 解析非导体区域类型。
 * @param {Object} object 属性查询返回的 area_figure 记录，数字字段也可能为字符串。
 * @returns {string} 业务类型英文名，无法识别时返回 Area。
 */
function areaTypeKey(object) {
  // 与属性行分派保持相同优先级，保留丝印层上的封装图形及泪滴原有显示。
  if (isSilkscreenAreaFigure(object)) return "Silkscreen";
  if (isTeardropAreaFigure(object)) return "Teardrop";

  // 专用区域按业务类型区分，Route 和 Footprint 等具体用途保留在 Layer 行。
  switch (Number(fieldValue(object, "figure_type"))) {
  case 1: return "Keepin";
  case 2: return "Keepout";
  case 3: return "Board Outline";
  case 4: return "Place Bound";
  case 5: return "Package Geometry";
  case 6: return "Height Area";
  }

  // 普通区域共用 figure_type=0，按 LayerType 合并顶底层，避免层改名影响对象类型。
  const layerId = Number(fieldValue(object, "layer_id"));
  switch (layerId) {
  case 1000: case 1001: return "Soldermask";
  case 1002: case 1003: return "Pastemask";
  case 1006: case 1007: return "Coverlay";
  case 1008: case 1009: return "Stiffener";
  case 3007: return "Panel Outline";
  case 3008: return "Zone Outline";
  case 3009: return "Bend Area";
  case 3010: return "Bend Line";
  case 4004: return "Polar Grid";
  case 4005: case 4006: return "Component Group";
  case 6002: case 6003: return "Prob";
  case 6006: return "Plot Outline";
  case 6007: return "Cross Section Chart";
  case 6008: return "Route Path";
  }
  return layerId >= 7000 && layerId <= 7009 ? "User Layer" : "Area";
}

/** @brief LayerType 的 1004/1005 分别为顶层和底层丝印，层改名时身份不变。 */
function isSilkscreenAreaFigure(object) {
  const layerId = Number(fieldValue(object, "layer_id"));
  return layerId === 1004 || layerId === 1005;
}

function isTeardropAreaFigure(object) {
  const fields = ["figure_type", "figure_name", "source_shape_type", "usage_raw", "geometry_type", "obj_type", "raw_geom_json"];
  for (let index = 0; index < fields.length; index += 1) {
    const text = String(fieldValue(object, fields[index]) || "").toLowerCase();
    if (text.indexOf("teardrop") >= 0) {
      return true;
    }
  }
  return false;
}

/**
 * @brief 判断 copper_pour 是否为泪滴铜形。
 * @param {Object} object 属性查询返回的铜皮记录；数字字段也可能为字符串。
 * @returns {boolean} 主表 is_teardrop / source_kind / 旧 fill_options 任一对上即为泪滴。
 */
function isCopperPourTeardrop(object) {
  // 主表 is_teardrop 是仓库权威分类（与 CopperOpenLoad / CopperActApply 一致）。
  if (truthyValue(fieldValue(object, "is_teardrop"))) {
    return true;
  }
  // CopperSourceKind::Teardrop = 3；部分运行时视图可能只暴露 source_kind。
  if (Number(fieldValue(object, "source_kind")) === 3) {
    return true;
  }
  // 旧工程兼容：fill_options / raw_geom 内 source_copper.kind == teardrop。
  const root = parseJsonObject(fieldValue(object, "raw_geom_json")) || {};
  const options = parseJsonObject(fieldValue(object, "fill_options_json"))
    || parseJsonObject(root.fill_options_json)
    || parseJsonObject(root.fill_options)
    || root;
  const kind = String(
    (((options || {}).source_copper) || {}).kind
    || fieldValue(object, "figure_name")
    || fieldValue(object, "geometry_type")
    || ""
  ).toLowerCase();
  return kind.indexOf("teardrop") >= 0;
}

function isCopperRegion(object) {
  return Number(fieldValue(object, "region_kind")) === 1;
}

function isComponentSymbolText(object) {
  return firstExistingValue(object, ["owner_reference"], "") !== "";
}

function textCoordinateText(object) {
  return propertyLengthMm(componentCoordinateNumber(fieldValue(object, "anchor_x"), "anchor_x"), 6)
    + "," + propertyLengthMm(componentCoordinateNumber(fieldValue(object, "anchor_y"), "anchor_y"), 6);
}

function textLayerText(object) {
  const style = parseJsonObject(fieldValue(object, "style_json"));
  return firstExistingValue(
    {
      layer_name: fieldValue(object, "layer_name"),
      source_layer_name: style && style.layer_name,
      layer_row_id: fieldValue(object, "layer_row_id"),
    },
    ["layer_name", "source_layer_name", "layer_row_id"],
    ""
  );
}

function textHeightMm(object) {
  return componentCoordinateNumber(fieldValue(object, "text_height"), "text_height");
}

function textFontSpaceMm(object) {
  const value = firstExistingValue(object, ["font_space", "font_spacing", "spacing", "line_gap"], 0);
  return componentCoordinateNumber(value, "font_space");
}

function textMirrorText(object) {
  const style = parseJsonObject(fieldValue(object, "style_json")) || {};
  const value = firstExistingValue(style, ["mirror", "mirrored", "is_mirror", "is_mirrored"], undefined);
  if (value !== undefined) {
    return truthyValue(value) ? "True" : "False";
  }
  return truthyValue(fieldValue(object, "owner_mirrored")) ? "True" : "False";
}

function appendV4RowsFromKnownFields(rows, used, typed) {
  appendV4Row(rows, used, "General", "Name", firstExistingValue(typed, ["name", "label", "route_name", "branch_key"]), "name");
  appendV4Row(rows, used, "Routing", "Width", firstExistingValue(typed, ["width_mm", "width"]), "width");
  appendV4Point(rows, used, "Geometry", "Start", typed, "x1_mm", "y1_mm");
  appendV4Point(rows, used, "Geometry", "End", typed, "x2_mm", "y2_mm");
  appendV4Point(rows, used, "Geometry", "Position", typed, "position_x", "position_y");
  appendV4Point(rows, used, "Geometry", "Center", typed, "center_x", "center_y");
  appendV4Row(rows, used, "Geometry", "Rotation", fieldValue(typed, "rotation_degrees"), "rotation_degrees");
}

function appendV4Point(rows, used, group, label, object, xField, yField) {
  const x = fieldValue(object, xField);
  const y = fieldValue(object, yField);
  if (x === undefined && y === undefined) {
    return;
  }
  used[xField] = true;
  used[yField] = true;
  rows.push({
    property: propertyPathText(group, label),
    value: formatPointValue(x, y, xField),
    attrKey: String(xField || "") + "+" + String(yField || ""),
    rowKey: propertyRowKey(group, label, String(xField || "") + "+" + String(yField || "")),
    __editableFields: [],
  });
}

function appendV4Row(rows, used, group, label, value, field) {
  if (value === undefined || value === null || value === "") {
    return;
  }
  if (field) {
    used[field] = true;
  }
  rows.push({
    property: propertyPathText(group, label),
    value: propertyValueText(value, field),
    attrKey: String(field || label || ""),
    rowKey: propertyRowKey(group, label, field || label),
    __editableFields: [],
  });
}

function appendV4RawRow(rows, property, value, attrKey) {
  rows.push(propertyRow(propertyT(property), propertyDisplayValue(value), attrKey || property, property));
}

function propertyRow(property, value, attrKey, rowKeyLabel) {
  const key = String(attrKey || property || "");
  return {
    property: property,
    value: value,
    attrKey: key,
    rowKey: propertyRowKey("", rowKeyLabel || property, key),
    __editableFields: [],
  };
}

function propertyRowKey(group, label, attrKey) {
  return [String(group || ""), String(label || ""), String(attrKey || "")].join("::");
}

/**
 * @brief 翻译属性单元格显示值（True/False、方向枚举等）。
 * @param {*} value 原始值。
 * @returns {string}
 */
function propertyDisplayValue(value) {
  if (value === null || value === undefined) {
    return propertyT("(null)");
  }
  const text = String(value);
  if (text === "True" || text === "False" || text === "Yes" || text === "No") {
    return propertyT(text);
  }
  if (text.indexOf("|") >= 0) {
    return propertyPipeText(text);
  }
  return propertyT(text);
}

function firstExistingValue(object, fields, fallback) {
  for (let index = 0; index < fields.length; index += 1) {
    const value = fieldValue(object, fields[index]);
    if (value !== undefined && value !== null && value !== "") {
      return value;
    }
  }
  return fallback;
}

function fieldValue(object, field) {
  return object && Object.prototype.hasOwnProperty.call(object, field) ? object[field] : undefined;
}

function firstExistingField(object, fields) {
  for (let index = 0; index < fields.length; index += 1) {
    if (fieldValue(object, fields[index]) !== undefined) {
      return fields[index];
    }
  }
  return fields[0];
}

function userPropertyRows(group, object) {
  const rows = [];
  Object.keys(object || {}).forEach(function (field) {
    if (isInternalPropertyField(field)) {
      return;
    }
    rows.push({
      property: propertyPathText(group, propertyFieldLabel(field)),
      value: propertyValueText(object[field], field),
      attrKey: String(field || ""),
      rowKey: propertyRowKey(group, propertyFieldLabel(field), field),
      __editableFields: [],
    });
  });
  return rows;
}

function isInternalPropertyField(field) {
  return /^(id|row_id|uuid|revision|owner_row_id|definition_row_id|flags)$/.test(String(field || ""))
    || /(_id|_row_id)$/.test(String(field || ""))
    || /^raw_|_raw$|raw_/.test(String(field || ""));
}

function sourceReferenceRows(ref, sourceInfo) {
  const rows = [];
  rows.push(propertyRow(propertyT("Selection / Kind"), propertyT(sourceInfo.label), "selection_kind", "Selection / Kind"));
  if (ref.role) {
    rows.push(propertyRow(propertyT("Selection / Role"), String(ref.role), "selection_role", "Selection / Role"));
  }
  if (Number(ref.index) >= 0) {
    rows.push(propertyRow(propertyT("Selection / Index"), String(ref.index), "selection_index", "Selection / Index"));
  }
  return rows;
}

function datasetErrorRows(dataset) {
  if (dataset && dataset.error) {
    return [propertyRow(propertyT("Query / Error"), String(dataset.error), "query_error", "Query / Error")];
  }
  return [propertyRow(propertyT("Query / Result"), propertyT("No matching row"), "query_result", "Query / Result")];
}

function normalizedRowId(value) {
  const text = String(value == null ? "" : value).trim();
  return /^[0-9]+$/.test(text) && !/^0+$/.test(text) ? text : "";
}

function lineFigurePatchFromRows(rows) {
  const patch = {};
  toArray(rows).forEach(function (row) {
    if (!row || String(row.value) === String(row.originalValue)) {
      return;
    }
    const key = String(row.attrKey || "");
    if (key === "figure_name") {
      patch.figure_name = String(row.value == null ? "" : row.value);
    } else if (key === "line_width_mm") {
      const input = String(row.value).trim();
      const unit = row.lengthUnit || "mm";
      const value = input.endsWith(" " + unit) ? input.slice(0, -(unit.length + 1)) : input;
      const width = Number(value) / (Number(row.lengthUnitsPerMm) || 1);
      if (!Number.isFinite(width) || width <= 0) {
        throw new Error("Line Width must be positive (" + unit + ")");
      }
      patch.line_width_mm = width;
    } else if (key === "is_locked") {
      const value = String(row.value == null ? "" : row.value).trim().toLowerCase();
      if (value !== "true" && value !== "false" && value !== "1" && value !== "0"
          && value !== "yes" && value !== "no") {
        throw new Error("Locked must be True or False");
      }
      patch.is_locked = value === "true" || value === "1" || value === "yes";
    }
  });
  return patch;
}

function applyLineFigureProperties(runtime, rows) {
  if (!gPropertyEditTarget || gPropertyEditTarget.table !== "line_figure") {
    return runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
  }
  const patch = lineFigurePatchFromRows(rows);
  if (!Object.keys(patch).length) {
    return runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
  }
  const encoded = encodeURIComponent(JSON.stringify(patch));
  return runtime.executeCmdlet(
    "line_figure.properties " + String(gPropertyEditTarget.rowId) + " " + encoded
  ).then(function () {
    return runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
  });
}

function sourceRoleSuffix(ref) {
  const parts = [];
  if (ref && ref.role) {
    parts.push(String(ref.role));
  }
  if (ref && Number(ref.index) >= 0) {
    parts.push(propertyT("index") + " " + String(ref.index));
  }
  return parts.length ? " (" + parts.join(", ") + ")" : "";
}

function propertyFieldLabel(field) {
  return String(field || "")
    .split("_")
    .filter(Boolean)
    .map(function (part) { return part.charAt(0).toUpperCase() + part.slice(1); })
    .join(" ");
}

function propertyValueText(value, field) {
  if (value === null || value === undefined) {
    return propertyT("(null)");
  }
  if (typeof value === "boolean") {
    return propertyT(value ? "Yes" : "No");
  }
  if (value === 0 || value === 1) {
    const fieldName = String(field || "");
    if (/^(is_|.*_flag$|mirrored$|clockwise$|filled$|arrow_flipped$)/.test(fieldName)) {
      return propertyT(value ? "Yes" : "No");
    }
  }
  if (isLengthField(field)) {
    return formatLengthValue(value, field);
  }
  if (isAngleField(field)) {
    return formatNumber(normalizedComponentAngleDegrees(value)) + " " + propertyT("deg");
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch (_error) {
      return String(value);
    }
  }
  return propertyDisplayValue(value);
}

function versionText(major, minor) {
  const majorText = major === undefined || major === null || major === "" ? "" : String(major);
  const minorText = minor === undefined || minor === null || minor === "" ? "" : String(minor);
  if (!majorText && !minorText) {
    return "";
  }
  return majorText + "." + (minorText || "0");
}

function formatPointValue(x, y, field) {
  return formatCoordinateValue(x, field) + ", " + formatCoordinateValue(y, field);
}

function formatCoordinateValue(value, field) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  return formatLengthValue(value, field);
}

function formatLengthValue(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return String(value);
  }
  const mm = isMillimeterField(field) ? number : number / DBU_PER_MM;
  return gPropertyLengthDisplay ? propertyLengthMm(mm) : formatNumber(mm) + " mm";
}

/** 按当前单位格式化毫米值；仅用于显示，源属性仍保留原值。 */
function propertyLengthMm(value, fallbackDigits) {
  if (value == null || value === "") return "";
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  const format = gPropertyLengthDisplay;
  if (!format) return componentFixedText(number, fallbackDigits == null ? 4 : fallbackDigits);
  return (number * Number(format.lengthUnitsPerMm)).toFixed(format.lengthDecimal) + " " + format.lengthUnit;
}

function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return String(value);
  }
  const text = number.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return text || "0";
}

function isAngleField(field) {
  return /(^|_)rotation(_degrees)?$|_degrees$|_deg$/.test(String(field || ""));
}

function isLengthField(field) {
  const fieldName = String(field || "");
  return isMillimeterField(fieldName)
    || /(^|_)(width|height|diameter|drill|radius|gap|offset|overshoot)$/.test(fieldName)
    || /(^|_)(center|anchor|position|start|end)_(x|y)$/.test(fieldName);
}

function isMillimeterField(field) {
  return /_mm$|^(x|y)[0-9]*_mm$|^(cx|cy)_mm$/.test(String(field || ""));
}

function segmentTypeText(value) {
  const numeric = Number(value);
  if (numeric === 1) {
    return propertyT("Line");
  }
  if (numeric === 2) {
    return propertyT("Arc");
  }
  return propertyValueText(value);
}

function dimensionKindText(value) {
  const numeric = Number(value);
  if (numeric === 1 || String(value).toLowerCase() === "linear") {
    return propertyT("Linear");
  }
  if (numeric === 2 || String(value).toLowerCase() === "angular") {
    return propertyT("Angular");
  }
  if (numeric === 3 || String(value).toLowerCase() === "radial") {
    return propertyT("Radial");
  }
  return propertyValueText(value);
}

function drillCoordinateText(object) {
  return propertyLengthMm(fieldValue(object, "center_x_mm"), 4)
    + "," + propertyLengthMm(fieldValue(object, "center_y_mm"), 4);
}

function isSlotDrillHole(object) {
  const shapeText = [
    fieldValue(object, "shape_name"),
    fieldValue(object, "drill_name"),
  ].map(function (value) { return String(value || "").toLowerCase(); }).join(" ");
  if (shapeText.indexOf("slot") >= 0 || shapeText.indexOf("rect") >= 0) {
    return true;
  }
  const paramKind = Number(fieldValue(object, "param_kind"));
  if (paramKind === 3 || paramKind === 4 || paramKind === 6) {
    return true;
  }
  const slotWidth = Number(fieldValue(object, "slot_width_mm"));
  const slotHeight = Number(fieldValue(object, "slot_height_mm"));
  if ((Number.isFinite(slotWidth) && slotWidth > 0) || (Number.isFinite(slotHeight) && slotHeight > 0)) {
    return true;
  }
  const drillType = Number(fieldValue(object, "drill_type"));
  // V5 SQLite has no standalone BoardSlot object yet, so Property separates
  // Slot hole from the existing drill definition fields exposed by QueryService.
  return drillType === 2;
}

function drillSlotDimension(object, axis) {
  const field = axis === "height" ? "slot_height_mm" : "slot_width_mm";
  const paramField = axis === "height" ? "param_height_mm" : "param_width_mm";
  const direct = Number(fieldValue(object, field));
  if (Number.isFinite(direct) && direct > 0) {
    return direct;
  }
  const parametric = Number(fieldValue(object, paramField));
  return Number.isFinite(parametric) && parametric > 0 ? parametric : 0;
}

function componentCoordinateText(object) {
  const x = fieldValue(object, "x_mm");
  const y = fieldValue(object, "y_mm");
  // 老投影缺少毫米列时，position_* 是 DBU，先换回毫米再显示。
  const xMm = x == null || x === "" ? componentCoordinateNumber(fieldValue(object, "position_x"), "position_x") : x;
  const yMm = y == null || y === "" ? componentCoordinateNumber(fieldValue(object, "position_y"), "position_y") : y;
  return propertyLengthMm(xMm, 4) + "," + propertyLengthMm(yMm, 4);
}

function componentCoordinateNumber(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  return isMillimeterField(field) ? number : number / DBU_PER_MM;
}

function componentDirectionText(object) {
  return propertyT(truthyValue(firstExistingValue(object, ["is_mirrored", "mirrored"])) ? "Bottom" : "Top");
}

function componentPlacementDirectionText(object) {
  const angle = Number(firstExistingValue(object, ["rotation_degrees", "angle_deg"], 0));
  if (!Number.isFinite(angle)) {
    return propertyT("Up");
  }
  const normalized = ((Math.round(angle) % 360) + 360) % 360;
  if (normalized === 90) {
    return propertyT("Right");
  }
  if (normalized === 180) {
    return propertyT("Down");
  }
  if (normalized === 270) {
    return propertyT("Left");
  }
  return propertyT("Up");
}

function componentPinCoordinateText(object) {
  return propertyLengthMm(componentPinCoordinateNumber(object, "x"), 4)
    + "," + propertyLengthMm(componentPinCoordinateNumber(object, "y"), 4);
}

function componentPinCoordinateNumber(object, axis) {
  const explicitField = axis === "x" ? "abs_x_mm" : "abs_y_mm";
  const explicit = fieldValue(object, explicitField);
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    return componentCoordinateNumber(explicit, explicitField);
  }
  const componentField = axis === "x" ? "component_position_x" : "component_position_y";
  const locationField = axis === "x" ? "def_loc_x_mm" : "def_loc_y_mm";
  const offsetField = axis === "x" ? "def_offset_x_mm" : "def_offset_y_mm";
  const component = componentCoordinateNumber(fieldValue(object, componentField), componentField);
  const location = Number(firstExistingValue(object, [locationField, offsetField], 0));
  return component + (Number.isFinite(location) ? location : 0);
}

function componentPinDirectionSelectionText(object) {
  const dirs = [];
  ["North", "Northeast", "East", "SouthEast", "South", "SouthWest", "West", "NorthWest"].forEach(function (name) {
    if (componentPinDirectionEnabled(object, name)) {
      dirs.push(propertyT(name));
    }
  });
  return dirs.join("|");
}

function appendComponentPinDirectionRows(rows, object) {
  ["North", "Northeast", "East", "SouthEast", "South", "SouthWest", "West", "NorthWest"].forEach(function (name) {
    appendV4RawRow(rows, name, componentPinDirectionEnabled(object, name) ? "True" : "False");
  });
}

function componentPinDirectionEnabled(object, name) {
  const type = Number(firstExistingValue(object, ["padstack_object_type", "def_padstack_object_type"], 0));
  if (name === "SouthWest") {
    return type !== 1;
  }
  return true;
}

function componentPinTypeText(object) {
  const type = Number(firstExistingValue(object, ["padstack_object_type", "def_padstack_object_type"], 0));
  if (type === 1) {
    return propertyT("SMD_PIN");
  }
  if (type === 2) {
    return propertyT("THROUGH_PIN");
  }
  return type ? String(type) : "";
}

function componentPinDefinitionNameText(object) {
  return firstExistingValue(object, ["def_pin_name", "pin_name", "padstack_name"], "");
}

function componentPinLayerText(object) {
  return propertyLayerSpanText(
    fieldValue(object, "padstack_layer_from_id"), fieldValue(object, "padstack_layer_to_id"),
    fieldValue(object, "layer_from_name"), fieldValue(object, "layer_to_name")
  ) || componentDirectionText({ is_mirrored: fieldValue(object, "component_mirrored") });
}

function propertyLayerSpanText(fromId, toId, fromName, toName) {
  // 导体顶层 ID 允许为 0；负值和缺值才表示端点无效。
  const layerText = function (id, name) {
    return id != null && id !== "" && Number(id) >= 0 ? String(name || id) : "";
  };
  const from = layerText(fromId, fromName);
  const to = layerText(toId, toName);
  if (from && to && String(fromId) !== String(toId)) {
    return from + "-" + to;
  }
  return from || to || String(fromName || toName || "");
}

function componentPinAngleNumber(object) {
  const componentAngle = Number(firstExistingValue(object, ["component_rotation_degrees"], 0));
  const pinAngle = Number(firstExistingValue(object, ["def_rotation_deg", "padstack_rotation_deg"], 0));
  const angle = (Number.isFinite(componentAngle) ? componentAngle : 0)
    + (Number.isFinite(pinAngle) ? pinAngle : 0);
  return angle;
}

function componentLayerText(object) {
  const layer = fieldValue(object, "layer_id");
  if (layer === undefined || layer === null || layer === "") {
    return componentDirectionText(object);
  }
  const numeric = Number(layer);
  if (Number.isFinite(numeric) && numeric === 0) {
    return componentDirectionText(object);
  }
  return String(layer);
}

function componentLockedText(object) {
  return objectLockedText(object);
}

function objectLockedText(object) {
  // 线等图形直接提供锁定位，器件属性表通过 flags 的最低位传递实例锁定状态。
  const locked = fieldValue(object, "is_locked");
  if (locked != null && locked !== "") return propertyT(truthyValue(locked) ? "True" : "False");
  const flags = Number(fieldValue(object, "flags"));
  if (Number.isFinite(flags) && (flags & 1) !== 0) {
    return propertyT("True");
  }
  return propertyT("False");
}

function componentFixedText(value, digits) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return Number(0).toFixed(digits);
  }
  return number.toFixed(digits);
}

/**
 * @brief 将显示角度归一到 [0, 360) 度，与 Component report 的旋转角口径一致。
 * @param {*} value 原始角度值（度），允许为负或超过一圈。
 * @returns {number} 归一化后的角度；非有限值按 0 度处理。
 */
function normalizedComponentAngleDegrees(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  const normalized = ((number % 360) + 360) % 360;
  return normalized === 0 ? 0 : normalized;
}

/** @brief 按固定小数位显示归一化后的角度（度），仅影响显示，不改动存储值。 */
function componentAngleFixedText(value, digits) {
  return componentFixedText(normalizedComponentAngleDegrees(value), digits);
}

function truthyValue(value) {
  return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

function errorText(error) {
  return String(error && error.message ? error.message : error || propertyT("Unknown error"));
}



function propertyKindInfo(kind) {
  const infos = {
    1: { label: "Track Segment", v4Label: "Track", table: "trace_segment", keyColumn: "id", directTable: true },
    2: { label: "Via", table: "via", keyColumn: "id", fallbackKeyColumn: "row_id", directTable: true },
    3: { label: "Component", table: "component", keyColumn: "row_id", directTable: true, skipIdentity: true },
    4: { label: "Symbol Definition", table: "symbol_def", keyColumn: "id" },
    5: { label: "Symbol Pin Definition", table: "symbol_pin_def", keyColumn: "id" },
    6: { label: "Board Outline", table: "board_outline" },
    7: { label: "Free Pad", v4Label: "Pad", table: "free_pad" },
    8: { label: "Region", table: "region" },
    9: { label: "Annotation", table: "annotation" },
    10: { label: "Track Arc", table: "track_arc" },
    11: { label: "Route Path", table: "" },
    12: { label: "Route Branch", table: "" },
    13: { label: "Graphic Shape", table: "graphic_shape" },
    14: { label: "Text", table: "text_object", keyColumn: "row_id", directTable: true, skipIdentity: true },
    15: { label: "Dimension", table: "dimension_object" },
    16: { label: "Padstack Definition", table: "padstack_def", keyColumn: "id" },
    17: { label: "Area Figure", table: "area_figure", keyColumn: "id" },
    18: { label: "Graphic Path", table: "graphic_path", keyColumn: "id", directTable: true },
    20: { label: "Track", table: "trace_path", keyColumn: "row_id", directTable: true, skipIdentity: true },
    21: { label: "Pin", table: "component_pin", directTable: true },
    22: { label: "Via", table: "via", keyColumn: "id", fallbackKeyColumn: "row_id", directTable: true },
    23: { label: "LineFigure", table: "line_figure", keyColumn: "id", directTable: true },
    27: { label: "Rats", table: "rat", keyColumn: "id", directTable: true, skipIdentity: true },
  };
  const numericKind = Number(kind) || 0;
  return infos[numericKind] || { label: numericKind ? "Object Kind " + String(numericKind) : "Unknown Object", table: "" };
}

function subscribePropertyFilterState(runtime) {
  if (gPropertyFilterSubscribed || !runtime || typeof runtime.subscribeDataEvent !== "function") {
    return;
  }
  gPropertyFilterSubscribed = true;
  runtime.subscribeDataEvent("pcb.data.property.filter.changed", function (_topic, payloadJson) {
    if (!gPropertyContainer || gPropertyContainer.closed || !gPropertyContainer.data) {
      return;
    }
    try {
      const state = typeof payloadJson === "string" ? JSON.parse(payloadJson || "{}") : (payloadJson || {});
      const oldAction = gPropertyContainer.data.actionName;
      Object.keys(state).forEach(function (key) {
        gPropertyContainer.data[key] = state[key];
      });
      if (state.actionName && state.actionName !== oldAction) {
        // 作废前一动作仍在加载的属性；普通选择会重新请求当前对象明细。
        loadPropertySelection(runtime, { selection: [] });
        schedulePropertySelectionSync(runtime);
      }
      schedulePropertyFilterStatePush();
    } catch (error) {
      console.log("[Property] filter state update failed", String(error && error.message ? error.message : error));
    }
  });
}

function currentPropertyHostTheme(runtime) {
  try {
    return String(runtime.hostTheme() || "light");
  } catch (_error) {
    return "light";
  }
}

function normalizePropertyTheme(theme) {
  return String(theme || "").toLowerCase().indexOf("dark") >= 0 ? "dark" : "light";
}

function applyPropertyThemeIcons(data, theme) {
  if (!data || typeof data !== "object") {
    return;
  }
  const normalized = normalizePropertyTheme(theme);
  data.host_theme = normalized;
  data.snapCheckboxCheckedIcon =
    normalized === "dark" ? PROPERTY_CHECKBOX_BLACK_CHECKED_ICON : PROPERTY_CHECKBOX_LIGHT_CHECKED_ICON;
  data.snapCheckboxUncheckedIcon =
    normalized === "dark" ? PROPERTY_CHECKBOX_BLACK_UNCHECKED_ICON : PROPERTY_CHECKBOX_LIGHT_UNCHECKED_ICON;
}

function refreshPropertyTheme(runtime, themeHint) {
  const container = gPropertyContainer;
  if (!container || container.closed || !container.data || !container.stash) {
    return;
  }
  const theme = normalizePropertyTheme(themeHint || currentPropertyHostTheme(runtime));
  if (theme === gLastPropertyTheme) {
    return;
  }
  gLastPropertyTheme = theme;
  applyPropertyThemeIcons(container.data, theme);
  container.stash.lastTheme = theme;
  try {
    if (typeof HqHtmlToQml !== "undefined" && typeof HqHtmlToQml.processHqss === "function") {
      const viewport = container.stash.vp || {};
      const result = HqHtmlToQml.processHqss(
        container.stash.hqssText || "",
        container.stash.bundleDir || "",
        container.stash.pluginRoot || "",
        {
          window_width: Number(viewport.window_width || viewport.width || 1024),
          window_height: Number(viewport.window_height || viewport.height || 768),
          color_scheme: theme,
          locale: String(container.data.host_lang || container.data.hostLang || container.data.lang || "en-US"),
        },
        container.stash.globalHqss || ""
      );
      if (result && result.ok) {
        container._activeSheet = String(result.active_sheet || "");
        if (result.vars && typeof result.vars === "object") {
          container.data.hqss = container.data.hqss || {};
          container.data.hqss.vars = result.vars;
        }
      }
    }
    if (typeof container.recompileAndSwapInnerQmlForLayoutBinding === "function" &&
        container.recompileAndSwapInnerQmlForLayoutBinding()) {
      return;
    }
    if (typeof container.pushStateToQml === "function") {
      container.pushStateToQml();
    }
  } catch (error) {
    console.log("[Property] live theme refresh failed", String(error && error.message ? error.message : error));
  }
}

/**
 * @brief 从语言 apply 事件载荷解析语言。
 * @param {*} payloadJson 控制总线载荷。
 * @returns {string}
 */
function langFromLanguageApplyPayload(payloadJson) {
  try {
    const payload = typeof payloadJson === "string" ? JSON.parse(payloadJson || "{}") : (payloadJson || {});
    return propertyNormLang(payload.language || payload.lang || payload.value || "");
  } catch (_error) {
    return "";
  }
}

/**
 * @brief 刷新属性面板语言与静态文案，并重载当前选择行。
 * @param {*} runtime 插件 runtime。
 * @param {*} langHint 可选语言提示。
 * @param {*} themeHint 可选主题提示。
 * @returns {void}
 */
function refreshPropertyUi(runtime, langHint, themeHint) {
  const container = gPropertyContainer;
  if (!container || container.closed || !container.data) {
    return;
  }
  const lang = propertyNormLang(langHint || (runtime && typeof runtime.hostLang === "function" ? runtime.hostLang() : gPropertyLang));
  const theme = normalizePropertyTheme(themeHint || currentPropertyHostTheme(runtime));
  const langChanged = lang !== gLastPropertyLang;
  const themeChanged = theme !== gLastPropertyTheme;
  if (!langChanged && !themeChanged) {
    return;
  }
  gPropertyLang = lang;
  gLastPropertyLang = lang;
  container.data.host_lang = lang;
  container.data.hostLang = lang;
  container.data.lang = lang;
  propertyApplyI18nToData(container.data, lang);
  if (themeChanged) {
    gLastPropertyTheme = theme;
    applyPropertyThemeIcons(container.data, theme);
    if (container.stash) {
      container.stash.lastTheme = theme;
      container.stash.lastLang = lang;
      try {
        if (typeof HqHtmlToQml !== "undefined" && typeof HqHtmlToQml.processHqss === "function") {
          const viewport = container.stash.vp || {};
          const result = HqHtmlToQml.processHqss(
            container.stash.hqssText || "",
            container.stash.bundleDir || "",
            container.stash.pluginRoot || "",
            {
              window_width: Number(viewport.window_width || viewport.width || 1024),
              window_height: Number(viewport.window_height || viewport.height || 768),
              color_scheme: theme,
              locale: lang,
            },
            container.stash.globalHqss || ""
          );
          if (result && result.ok) {
            container._activeSheet = String(result.active_sheet || "");
            if (result.vars && typeof result.vars === "object") {
              container.data.hqss = container.data.hqss || {};
              container.data.hqss.vars = result.vars;
            }
          }
        }
      } catch (error) {
        console.log("[Property] live theme process failed", String(error && error.message ? error.message : error));
      }
    }
  }
  if (typeof container.recompileAndSwapInnerQmlForLayoutBinding === "function") {
    try {
      container.recompileAndSwapInnerQmlForLayoutBinding();
    } catch (error) {
      console.log("[Property] live UI recompile failed", String(error && error.message ? error.message : error));
    }
  } else if (typeof container.pushStateToQml === "function") {
    container.pushStateToQml();
  }
  if (langChanged && runtime && typeof runtime.executeCmdlet === "function") {
    runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
  }
}

/**
 * @brief 轮询宿主语言变化并刷新面板。
 * @param {*} runtime 插件 runtime。
 * @returns {void}
 */
function startPropertyLanguagePolling(runtime) {
  if (gLanguagePollStarted || !runtime) {
    return;
  }
  gLanguagePollStarted = true;
  function poll() {
    try {
      if (gPropertyContainer && !gPropertyContainer.closed) {
        const lang = propertyNormLang(runtime.hostLang ? runtime.hostLang() : gPropertyLang);
        if (lang !== gLastPropertyLang) {
          refreshPropertyUi(gRuntime || runtime, lang, currentPropertyHostTheme(gRuntime || runtime));
        }
      }
    } catch (error) {
      console.log("[Property] language poll failed", String(error && error.message ? error.message : error));
    }
    setTimeout(poll, 250);
  }
  setTimeout(poll, 250);
}

/**
 * @brief 订阅语言/主题 apply 事件以即时刷新。
 * @param {*} runtime 插件 runtime。
 * @returns {void}
 */
function installPropertyLanguageLiveRefresh(runtime) {
  if (gLanguageSubscriptionInstalled || !runtime || typeof runtime.subscribeControlEvent !== "function") {
    return;
  }
  setTimeout(function () {
    if (gLanguageSubscriptionInstalled) {
      return;
    }
    try {
      runtime.subscribeControlEvent(TOPIC_LANGUAGE_APPLY, function (_topic, payloadJson) {
        refreshPropertyUi(gRuntime || runtime, langFromLanguageApplyPayload(payloadJson), "");
      });
      runtime.subscribeControlEvent(TOPIC_THEME_APPLY, function () {
        refreshPropertyUi(gRuntime || runtime, "", currentPropertyHostTheme(gRuntime || runtime));
      });
      gLanguageSubscriptionInstalled = true;
    } catch (error) {
      console.log("[Property] language live refresh subscribe failed", String(error && error.message ? error.message : error));
    }
  }, 0);
}

function startPropertyThemePolling(runtime) {
  if (gThemePollStarted || !runtime) {
    return;
  }
  gThemePollStarted = true;
  function poll() {
    try {
      if (gPropertyContainer && !gPropertyContainer.closed) {
        refreshPropertyTheme(gRuntime || runtime, currentPropertyHostTheme(gRuntime || runtime));
      }
    } catch (error) {
      console.log("[Property] theme poll failed", String(error && error.message ? error.message : error));
    }
    setTimeout(poll, 250);
  }
  setTimeout(poll, 250);
}



App({
  onAppInit() {
    gRuntime = this.runtime;
    gPropertyLang = propertyNormLang(gRuntime && gRuntime.hostLang ? gRuntime.hostLang() : "en-US");
    gRuntime.registerCommandCallback(
      CMD_PROPERTY,
      function (args) {
        try {
          const tab = String((args || [])[0] || "");
          if (tab && tab !== "select" && tab !== "snap") {
            return 1;
          }
          return openPropertyPanel(gRuntime, tab);
        } catch (error) {
          console.log(
            "[Property] openPropertyPanel threw",
            String(error && error.stack ? error.stack : error && error.message ? error.message : error)
          );
          return 1;
        }
      },
      propertyT("Property"),
      propertyT("Open the property panel")
    );
  },
});

/**
 * 打开属性面板：命令立即返回，openWithHost 延到下一拍，避免堵住 startup_panels_done。
 * @param {*} runtime 插件 runtime。
 * @param {string} tab 显式请求的 select/snap；空值保持现有页签。
 * @returns {number} 0 成功（含已打开/已排队），1 失败。
 */
function openPropertyPanel(runtime, tab) {
  if (tab === "select" || tab === "snap") {
    gPropertyOpenTab = tab;
  }
  if (gPropertyContainer && gPropertyContainer.dlg && !gPropertyContainer.closed) {
    if (gPropertyOpenTab) {
      gPropertyContainer.data.activeTab = gPropertyOpenTab;
      gPropertyOpenTab = "";
      schedulePropertyFilterStatePush();
    }
    // 切 PCB Tab：同步本窗选中与过滤到新工程（可能为空选）。
    holdPropertyUi();
    try {
      runtime.executeCmdlet("property.filter.sync");
      runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
    } finally {
      setTimeout(function () {
        releasePropertyUi();
      }, 0);
    }
    return 0;
  }
  if (gPropertyOpenPending) {
    return 0;
  }
  const HB =
    typeof HqmlBundle !== "undefined" && HqmlBundle
      ? HqmlBundle
      : typeof globalThis !== "undefined"
        ? globalThis.HqmlBundle
        : null;
  if (!runtime || !HB || typeof HB.createContainer !== "function") {
    console.log("[Property] HqmlBundle unavailable");
    return 1;
  }
  if (typeof setTimeout !== "function") {
    return presentPropertyPanel(runtime, HB);
  }
  gPropertyOpenPending = true;
  setTimeout(function () {
    gPropertyOpenPending = false;
    if (gPropertyContainer && gPropertyContainer.dlg && !gPropertyContainer.closed) {
      return;
    }
    presentPropertyPanel(runtime, HB);
  }, 0);
  return 0;
}

/**
 * 同步注入 Property HQML 到右侧宿主（重活；应由 openPropertyPanel 延迟调用）。
 * @param {*} runtime 插件 runtime。
 * @param {*} HB HqmlBundle API。
 * @returns {number} 0 成功，1 失败。
 */
function presentPropertyPanel(runtime, HB) {
  const theme = normalizePropertyTheme(currentPropertyHostTheme(runtime));
  const container = HB.createContainer(runtime, PROPERTY_BUNDLE, {
    host_lang: propertyNormLang(runtime.hostLang ? runtime.hostLang() : "en-US"),
    host_theme: theme,
  }, {
    hostMethods: {
      applyProperties: function (rows) {
        return applyLineFigureProperties(runtime, rows || []);
      },
      setFilter: function (filterKey, selected) {
        return runtime.executeCmdlet(
          "property.filter.set " + String(filterKey || "") + " " + (!!selected ? "true" : "false")
        );
      },
      syncFilters: function () {
        return runtime.executeCmdlet("property.filter.sync");
      },
      syncSelection: function () {
        return runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
      },
    },
  });
  const lang = propertyNormLang(runtime.hostLang ? runtime.hostLang() : "en-US");
  gPropertyLang = lang;
  gLastPropertyLang = lang;
  container.data.host_lang = lang;
  container.data.hostLang = lang;
  container.data.lang = lang;
  propertyApplyI18nToData(container.data, lang);
  applyPropertyThemeIcons(container.data, theme);
  // Mirror 的显式 Select 请求在首次加载和已排队打开时都必须生效。
  if (gPropertyOpenTab) {
    container.data.activeTab = gPropertyOpenTab;
    gPropertyOpenTab = "";
  }
  const dialogId = container.openWithHost(function (qml, context) {
    const propertyContext = Object.assign({}, context || {}, {
      __pcb_command_panel_slot: "property",
    });
    return runtime.showCommandPanel(qml, propertyContext);
  });
  if (container.dlg) {
    gPropertyContainer = container;
    gLastPropertyTheme = theme;
    startPropertyThemePolling(runtime);
    startPropertyLanguagePolling(runtime);
    installPropertyLanguageLiveRefresh(runtime);
    subscribePropertyFilterState(runtime);
    subscribePropertySelectionState(runtime);
    subscribePropertyWorkspaceRebind(runtime);
    holdPropertyUi();
    try {
      runtime.executeCmdlet("property.filter.sync");
      runtime.executeCmdlet(CMD_PROPERTY_SELECTION);
    } finally {
      setTimeout(function () {
        releasePropertyUi();
      }, 0);
    }
    console.log("[Property] panel presented (deferred open)");
  }
  return dialogId ? 0 : 1;
}
