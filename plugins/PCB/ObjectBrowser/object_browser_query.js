/**
 * @file object_browser_query.js
 * @brief ObjectBrowser 查询、刷新订阅与数据集解析。
 */

var TOPIC_CHANGESET_COMMITTED = "pcb.data.design.changeset.committed";
var TOPIC_DOCUMENT_CHANGED = "pcb.data.document.changed";
var TOPIC_SELECTION_CHANGED = "pcb.data.selection.changed";
var TOPIC_WS_REBIND = "ctrl.mainWindowWorkspaceRebind";
var TOPIC_WS_REBIND_ALT = "mainWindowWorkspaceRebind";
var NODE_TABLE_SHIFT = 281474976710656;
var SQL_OBJECT_BROWSER_COMPONENTS =
  "select * from runtime.object_browser_components order by package_name, reference";
var SQL_OBJECT_BROWSER_COMPONENT_PINS =
  "select * from runtime.object_browser_component_pins order by component_id, pin_number";
var SQL_OBJECT_BROWSER_NETS =
  "select net_id, net_name from runtime.constraints_nets order by net_name";
var SQL_OBJECT_BROWSER_NET_PINS =
  "select row_id, net_row_id, pin_number, component_reference, source_net_name from runtime.property_component_pin";
var SQL_OBJECT_BROWSER_NET_TRACKS =
  "select row_id, net_row_id, net_name from runtime.property_track_segment";
var SQL_OBJECT_BROWSER_NET_ARCS =
  "select row_id, net_id from runtime.property_track_arc";
var SQL_OBJECT_BROWSER_NET_VIAS =
  "select row_id, net_row_id, net_name, definition_row_id, via_name, is_mechanical, is_test_point, padstack_name from runtime.property_via";
var SQL_OBJECT_BROWSER_NET_COPPER =
  "select row_id, net_row_id, net_name from runtime.property_region";
var SQL_OBJECT_BROWSER_PADSTACK_DEFS =
  "select id, padstack_name, usage_raw, object_type from runtime.property_padstack_def";
var SQL_OBJECT_BROWSER_GROUP_RELATIONS =
  "select ordinal, source_id, target_id, kind, role, payload_version, payload_codec, blob_size, payload_json " +
  "from runtime.object_browser_group_relations order by ordinal";
var componentSubscriptionInstalled = false;
var componentReloadTimer = null;
var componentLoadSerial = 0;
var groupReloadTimer = null;
var groupLoadState = null;
var groupRequestSequence = 0;

/** @brief 取消旧工程或旧面板的在途读取；迟到响应不得覆盖新列表。 */
function cancelObjectBrowserGroups(clearRows) {
  const state = groupLoadState;
  groupLoadState = null;
  if (state && state.pending) state.pending.finish(new Error("Group query cancelled"));
  if (clearRows && objectBrowserContainer && !objectBrowserContainer.closed) {
    applyObjectBrowserGroups(objectBrowserContainer, []);
  }
}

/** @brief 将组快照映射为现有单表字段，并保留当前搜索条件和界面语言。 */
function applyObjectBrowserGroups(container, groups) {
  const source = groups.map(function (group) {
    return { id: String(group.id), name: String(group.name), count: Number(group.memberCount) || 0 };
  });
  const data = container.data || {};
  const rows = source.filter(function (row) { return objectBrowserMatch(row.name, data.groupTypeSearch); });
  container.setData({
    groupTypeSource: source,
    groupTypeRows: rows,
    groupTypesTitle: countedTitle(rows.length, data.groupTypesLabel),
  });
}

/** @brief 复用组查询和选择协议；首次捕获身份，后续请求固定到该工程与窗口。 */
function requestObjectBrowserGroups(state, resource, operation, payload) {
  const id = "object-browser-groups-" + Date.now() + "-" + (++groupRequestSequence);
  const binding = state.binding;
  const request = { resource: resource, operation: operation || (binding ? "read" : "scope"), payload: payload || {} };
  if (binding) {
    request.workspaceId = binding.workspaceId;
    request.documentKey = binding.documentKey;
    request.windowId = binding.context.targetWindowId;
  }
  return new Promise(function (resolve, reject) {
    const entry = { id: id, resource: resource, timer: null, finish: function (error, value) {
      if (state.pending !== entry) return;
      state.pending = null;
      if (entry.timer !== null) clearTimeout(entry.timer);
      if (error) reject(error); else resolve(value);
    } };
    state.pending = entry;
    entry.timer = setTimeout(function () { entry.finish(new Error("Group query timed out")); }, 30000);
    try {
      const entryName = request.operation === "select" ? "edit.group.select" : "workspace.request";
      const command = entryName + " " + id + " " + encodeURIComponent(JSON.stringify(request));
      const result = binding
        ? state.runtime.executeCmdlet(command, binding.context) : state.runtime.executeCmdlet(command);
      // 命令返回码只表示执行状态，列表从 workspace.response 的同号响应读取。
      Promise.resolve(result).then(function (rc) {
        if (Number(rc) !== 0) entry.finish(new Error("Group command failed: " + rc));
      }, function (error) { entry.finish(error); });
    } catch (error) { entry.finish(error); }
  });
}

/** @brief 仅接受本次组读取的响应，并校验宿主返回的工作区和文档身份。 */
function receiveObjectBrowserGroups(_topic, payload) {
  let value;
  try { value = typeof payload === "string" ? JSON.parse(payload) : payload; }
  catch (_error) { return; }
  const state = groupLoadState;
  const entry = state && state.pending;
  if (!entry || !value || value.requestId !== entry.id || value.resource !== entry.resource) return;
  if (value.error) entry.finish(new Error(value.error));
  else if (state.binding && (value.workspaceId !== state.binding.workspaceId ||
      value.documentKey !== state.binding.documentKey)) entry.finish(new Error("Group workspace changed"));
  else entry.finish(null, value);
}

/** @brief 从 Edit 的权威快照加载所有组，包含没有成员的空组；失败仅清理组表。 */
function loadObjectBrowserGroups(runtime, reason) {
  cancelObjectBrowserGroups(false);
  const container = objectBrowserContainer;
  if (!container || container.closed || !runtime || typeof runtime.executeCmdlet !== "function" ||
      typeof runtime.subscribeDataEvent !== "function") return Promise.resolve(0);
  installComponentRefresh(runtime);
  const state = { container: container, runtime: runtime, binding: null, pending: null };
  groupLoadState = state;
  function current() {
    return groupLoadState === state && objectBrowserContainer === container && !container.closed;
  }
  return requestObjectBrowserGroups(state, "workspace").then(function (binding) {
    if (!current()) return null;
    if (!binding.workspaceId || !binding.documentKey || !binding.context ||
        !binding.context.targetWorkspaceId || !binding.context.targetWindowId) {
      throw new Error("Incomplete group workspace identity");
    }
    state.binding = binding;
    return requestObjectBrowserGroups(state, "edit.groups");
  }).then(function (value) {
    if (!current() || !value) return 0;
    const groups = typeof value.groups === "string" ? JSON.parse(value.groups) : value.groups;
    if (!Array.isArray(groups) || !value.revision) throw new Error("Invalid group snapshot");
    applyObjectBrowserGroups(container, groups);
    state.ready = true;
    return groups.length;
  }).catch(function (error) {
    if (!current()) return 0;
    applyObjectBrowserGroups(container, []);
    if (typeof runtime.logInfo === "function") {
      runtime.logInfo("[ObjectBrowser] groups query failed reason=" + String(reason || "manual") +
        " error=" + String(error && error.message || error));
    }
    return 0;
  });
}

/** @brief 按稳定组 ID 串行选择真实成员；重复点击可恢复高亮，换工程后丢弃排队请求。 */
function selectObjectBrowserGroup(runtime, request) {
  const state = groupLoadState;
  const id = String(request && request.id || "");
  if (!state || !state.ready || state.runtime !== runtime || !id) return Promise.resolve(0);
  const container = state.container;
  const rows = container.data.groupTypeRows || [];
  if (!rows.some(function (row) { return row.id === id; })) return Promise.resolve(0);
  // 同一窗口的选择命令依次完成，避免快速切组时旧选择覆盖最后一次点击。
  state.selection = (state.selection || Promise.resolve()).then(function () {
    if (groupLoadState !== state || objectBrowserContainer !== container || container.closed) return 0;
    return requestObjectBrowserGroups(state, "edit.groups", "select", { id: id }).then(function () { return 1; });
  }).catch(function (error) {
    if (groupLoadState === state && !container.closed && typeof runtime.logInfo === "function") {
      runtime.logInfo("[ObjectBrowser] groups select failed id=" + id + " error=" + String(error && error.message || error));
    }
    return 0;
  });
  return state.selection;
}

/** @brief 合并同一轮通知；立即作废旧请求，避免换工程后的旧响应抢先落入列表。 */
function scheduleObjectBrowserGroupReload(runtime, reason, clearRows) {
  cancelObjectBrowserGroups(clearRows);
  if (groupReloadTimer !== null) return;
  groupReloadTimer = setTimeout(function () {
    groupReloadTimer = null;
    loadObjectBrowserGroups(gRuntime || runtime, reason);
  }, 0);
}

function objectBrowserArray(value) {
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

function objectBrowserDatasetRows(dataset) {
  if (!dataset || dataset.ok === false || dataset.ok === 0 || dataset.ok === "false") {
    throw new Error(String(dataset && dataset.error ? dataset.error : "Object Browser query failed"));
  }
  const columns = objectBrowserArray(dataset.columns).map(function (column) {
    return String(column || "");
  });
  return objectBrowserArray(dataset.rows).map(function (values) {
    const row = {};
    const cells = objectBrowserArray(values);
    columns.forEach(function (column, index) {
      row[column] = index < cells.length ? cells[index] : null;
    });
    return row;
  });
}

function objectBrowserQuerySafe(runtime, sql) {
  return runtime.query(sql).then(function (dataset) {
    return dataset;
  }, function (error) {
    return {
      ok: false,
      error: String(error && error.message ? error.message : error),
      columns: [],
      rows: [],
    };
  });
}

function objectBrowserOptionalRows(dataset) {
  try {
    return objectBrowserDatasetRows(dataset);
  } catch (error) {
    return [];
  }
}
function logGroupRelations(runtime, reason) {
  if (!runtime || typeof runtime.query !== "function") {
    return Promise.resolve(0);
  }
  objectBrowserAppLog(
    runtime,
    "GroupMembership query begin reason=" + String(reason || "groups-selected")
  );
  return runtime.query(SQL_OBJECT_BROWSER_GROUP_RELATIONS).then(function (dataset) {
    const rows = objectBrowserDatasetRows(dataset);
    objectBrowserAppLog(runtime, "GroupMembership rows=" + String(rows.length));
    rows.forEach(function (row, index) {
      objectBrowserAppLog(
        runtime,
        "GroupMembership row[" + String(index) + "]=" + JSON.stringify(row)
      );
    });
    return rows.length;
  }, function (error) {
    objectBrowserAppLog(
      runtime,
      "GroupMembership query failed error=" +
        String(error && error.message ? error.message : error)
    );
    return 0;
  });
}

function objectBrowserSelectionTableId(rowId) {
  const numeric = Number(rowId);
  return Number.isFinite(numeric) && numeric >= NODE_TABLE_SHIFT
    ? Math.floor(numeric / NODE_TABLE_SHIFT) & 255
    : 0;
}

function logSelectedComponentQuery(runtime, ref) {
  const rowId = String(ref && ref.row_id != null ? ref.row_id : "").trim();
  const kind = Number(ref && ref.kind);
  const tableId = objectBrowserSelectionTableId(rowId);
  if (!rowId || (kind !== 3 && tableId !== 10) || !runtime || typeof runtime.query !== "function") {
    return;
  }
  const sql = "select * from runtime.property_component where row_id = " + rowId;
  objectBrowserAppLog(runtime, "selection component query begin rowId=" + rowId + " sql=" + sql);
  runtime.query(sql).then(function (dataset) {
    const columns = objectBrowserArray(dataset && dataset.columns);
    const rows = objectBrowserArray(dataset && dataset.rows);
    objectBrowserAppLog(
      runtime,
      "selection component query ok=" + String(dataset && dataset.ok) +
        " rowId=" + rowId +
        " columns=" + JSON.stringify(columns) +
        " rows=" + String(rows.length) +
        " firstRow=" + JSON.stringify(rows.length ? rows[0] : []) +
        " error=" + String(dataset && dataset.error ? dataset.error : "")
    );
  }, function (error) {
    objectBrowserAppLog(
      runtime,
      "selection component query rejected rowId=" + rowId +
        " error=" + String(error && error.message ? error.message : error)
    );
  });
}

function logObjectBrowserSelection(runtime, payloadJson) {
  const rawPayload = typeof payloadJson === "string"
    ? payloadJson
    : JSON.stringify(payloadJson || {});
  objectBrowserAppLog(runtime, "selection raw=" + String(rawPayload || "{}").slice(0, 2000));
  let payload = {};
  try {
    payload = typeof payloadJson === "string"
      ? JSON.parse(payloadJson || "{}")
      : (payloadJson || {});
  } catch (error) {
    objectBrowserAppLog(
      runtime,
      "selection payload parse failed error=" + String(error && error.message ? error.message : error)
    );
    return;
  }
  const selection = objectBrowserArray(payload.selection).filter(function (ref) {
    return ref && typeof ref === "object";
  });
  const summary = selection.map(function (ref) {
    const rowId = String(ref.row_id != null ? ref.row_id : "");
    return {
      row_id: rowId,
      kind: Number(ref.kind || 0),
      role: String(ref.role || ""),
      index: Number(ref.index != null ? ref.index : -1),
      table_id: objectBrowserSelectionTableId(rowId),
    };
  });
  objectBrowserAppLog(
    runtime,
    "selection decoded windowId=" + String(payload.window_id || 0) +
      " count=" + String(selection.length) +
      " refs=" + JSON.stringify(summary)
  );
  selection.slice(0, 3).forEach(function (ref) {
    logSelectedComponentQuery(runtime, ref);
  });
}

function clearObjectBrowserComponents(message) {
  const container = objectBrowserContainer;
  if (!container || container.closed || !container.data) {
    return;
  }
  container.setData({
    componentTypeSource: [],
    componentTypeRows: [],
    componentTreeSource: [],
    componentTree: [],
    selectedComponentKey: "",
    componentTypesTitle: countedTitle(0, container.data.componentTypesLabel),
    componentsTitle: countedTitle(0, container.data.componentsLabel),
    componentDataRevision: "0",
    footprintTypeSource: [],
    footprintTypeRows: [],
    footprintTreeSource: [],
    footprintTree: [],
    selectedFootprintKey: "",
    footprintTypesTitle: countedTitle(0, container.data.footprintTypesLabel),
    footprintsTitle: countedTitle(0, container.data.footprintsLabel),
    netTypeSource: [],
    netTypeRows: [],
    netTreeSource: [],
    netTree: [],
    selectedNetKey: "",
    netTypesTitle: countedTitle(0, container.data.netTypesLabel),
    netsTitle: countedTitle(0, container.data.netsLabel),
    padstackTypeSource: [],
    padstackTypeRows: [],
    padstackSource: [],
    padstackRows: [],
    padstackInstanceSource: [],
    padstackInstanceRows: [],
    selectedPadTypeKey: "",
    selectedPadstackKey: "",
    padstackTypesTitle: countedTitle(0, container.data.padstackTypesLabel),
    padstacksTitle: countedTitle(0, container.data.padstacksLabel),
    padstackInstancesTitle: countedTitle(0, container.data.instancesLabel),
    statusText: String(message || ""),
  });
}

function loadObjectBrowserComponents(runtime, reason) {
  const container = objectBrowserContainer;
  if (!container || container.closed || !runtime || typeof runtime.query !== "function") {
    return Promise.resolve(0);
  }
  const serial = ++componentLoadSerial;
  return Promise.all([
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_COMPONENTS),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_COMPONENT_PINS),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_NETS),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_NET_PINS),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_NET_TRACKS),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_NET_ARCS),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_NET_VIAS),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_NET_COPPER),
    objectBrowserQuerySafe(runtime, SQL_OBJECT_BROWSER_PADSTACK_DEFS),
  ]).then(function (datasets) {
    if (serial !== componentLoadSerial || !objectBrowserContainer || objectBrowserContainer.closed) {
      return 0;
    }
    try {
      const dataset = datasets[0];
      const pinDataset = datasets[1];
      const rows = objectBrowserDatasetRows(dataset);
      const pinRows = objectBrowserOptionalRows(pinDataset);
      const componentPatch = objectBrowserComponentState(
        rows,
        pinRows,
        objectBrowserContainer.data || {}
      );
      const footprintPatch = objectBrowserFootprintState(
        rows,
        componentPatch.componentTreeSource,
        objectBrowserContainer.data || {}
      );
      const netPatch = objectBrowserNetState(
        objectBrowserOptionalRows(datasets[2]),
        objectBrowserOptionalRows(datasets[3]),
        objectBrowserOptionalRows(datasets[4]),
        objectBrowserOptionalRows(datasets[5]),
        objectBrowserOptionalRows(datasets[6]),
        objectBrowserOptionalRows(datasets[7]),
        objectBrowserContainer.data || {}
      );
      const padstackPatch = objectBrowserPadstackState(
        rows,
        pinRows,
        objectBrowserOptionalRows(datasets[6]),
        objectBrowserOptionalRows(datasets[8]),
        objectBrowserContainer.data || {}
      );
      const patch = Object.assign({}, componentPatch, footprintPatch, netPatch, padstackPatch);
      objectBrowserContainer.setData(patch);
      // 打开后 / document.changed 重查结果落盘到宿主日志，便于确认空表是否已刷新。
      try {
        if (runtime && typeof runtime.logInfo === "function") {
          runtime.logInfo(
            "[ObjectBrowser] components loaded reason=" +
              String(reason || "manual") +
              " rows=" +
              String(rows.length)
          );
        }
      } catch (_logError) {
        // 日志失败不影响面板数据。
      }
      return rows.length;
    } catch (error) {
      clearObjectBrowserComponents("Component query failed: " + String(error && error.message ? error.message : error));
      objectBrowserAppLog(runtime, "components query failed reason=" + String(reason || "manual") +
        " error=" + String(error && error.message ? error.message : error));
      return 0;
    }
  }, function (error) {
    if (serial !== componentLoadSerial) {
      return 0;
    }
    clearObjectBrowserComponents("Component query failed: " + String(error && error.message ? error.message : error));
    objectBrowserAppLog(runtime, "components query failed reason=" + String(reason || "manual") +
      " error=" + String(error && error.message ? error.message : error));
    return 0;
  });
}

function scheduleComponentReload(runtime, reason) {
  scheduleObjectBrowserGroupReload(runtime, reason,
    reason === "document-changed" || reason === "workspace-rebind");
  if (componentReloadTimer !== null) {
    return;
  }
  componentReloadTimer = setTimeout(function () {
    componentReloadTimer = null;
    loadObjectBrowserComponents(gRuntime || runtime, reason);
  }, 0);
}

function installComponentRefresh(runtime) {
  if (componentSubscriptionInstalled || !runtime || typeof runtime.subscribeDataEvent !== "function") {
    return;
  }
  runtime.subscribeDataEvent("pcb.data.workspace.response", receiveObjectBrowserGroups);
  runtime.subscribeDataEvent("pcb.data.edit.groups.changed", function (_topic, raw) {
    let value;
    try { value = typeof raw === "string" ? JSON.parse(raw) : raw; }
    catch (_error) { return; }
    const binding = groupLoadState && groupLoadState.binding;
    if (!value || (binding && (value.workspaceId !== binding.workspaceId ||
        value.documentKey !== binding.documentKey))) return;
    scheduleObjectBrowserGroupReload(runtime, "groups-changed", false);
  });
  runtime.subscribeDataEvent(TOPIC_CHANGESET_COMMITTED, function () {
    scheduleComponentReload(runtime, "changeset");
  });
  runtime.subscribeDataEvent(TOPIC_DOCUMENT_CHANGED, function () {
    scheduleComponentReload(runtime, "document-changed");
  });
  runtime.subscribeDataEvent(TOPIC_SELECTION_CHANGED, function (_topic, payloadJson) {
    logObjectBrowserSelection(runtime, payloadJson);
  });
  // 多 PCB Tab：换绑 complete 后强制按新工程重查（不依赖 document.changed 是否送达）。
  if (typeof runtime.subscribeControlEvent === "function") {
    function onWsRebind(_topic, payloadJson) {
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
        // 换绑期间不读取旧工作区；complete 后再按当前工程重新捕获身份。
        cancelObjectBrowserGroups(true);
        if (groupReloadTimer !== null) clearTimeout(groupReloadTimer);
        groupReloadTimer = null;
        return;
      }
      scheduleComponentReload(runtime, "workspace-rebind");
    }
    runtime.subscribeControlEvent(TOPIC_WS_REBIND, onWsRebind);
    runtime.subscribeControlEvent(TOPIC_WS_REBIND_ALT, onWsRebind);
  }
  componentSubscriptionInstalled = true;
  objectBrowserAppLog(
    runtime,
    "component refresh subscribed topics=" +
      TOPIC_CHANGESET_COMMITTED + "," + TOPIC_DOCUMENT_CHANGED + "," + TOPIC_SELECTION_CHANGED
  );
}

