/*
 * Layer Stack 插件：经 hq.EDAAction(base: LayerStackSetting) 绑定主工程
 * LayerStackSettingAction，消费总线正式层叠快照；页面契约不变。
 * createLayerStackMockApi 仅供 node 单测保留。
 */

(function (root) {
  "use strict";

  const CMD_LAYER_STACK_OPEN = "builtin.layer_stack.open";
  const LAYER_STACK_BUNDLE = "layer_stack";
  const TOPIC_LAYER_STACK_SNAP = "pcb.data.action.layer_stack.snapshot";
  const TOPIC_LAYER_STACK_REQUEST = "pcb.data.action.layer_stack.request";
  const TOPIC_LAYER_STACK_RESULT = "pcb.data.action.layer_stack.result";

  let gRuntime = null;
  let gActiveSession = null;
  let gActionApi = null;
  let gSnapSubRuntime = null;
  let gLastSnap = null;
  const gSnapWaiters = [];

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function error(code, message) {
    return { code: code, message: message };
  }

  function isDashValue(value) {
    const text = String(value === undefined || value === null ? "" : value).trim();
    return text.length === 0
      || text === "—"
      || text === "-"
      || text === "–"
      || text === "﹣"
      || text.toLowerCase() === "n/a";
  }

  function recomputeBoardThickness(template) {
    if (!template) return;
    let sum = 0;
    let any = false;
    (template.physicalNodes || []).forEach(function (row) {
      let text = String(row && row.thickness || "");
      text = text.replace(/mm/ig, "").trim();
      const value = Number(text);
      if (isFinite(value)) {
        sum += value;
        any = true;
      }
    });
    template.boardThickness = any ? (sum.toFixed(2) + " mm") : "—";
  }

  function createTemplate(id, title, thickness, signalLayers, planeLayers) {
    return {
      id: id,
      title: title,
      boardThickness: thickness,
      thicknessWithoutMasks: thickness,
      signalLayers: signalLayers,
      planeLayers: planeLayers,
      physicalNodes: [
        { id: id + "-top", nodeId: id + "-top", name: "Top", systemId: "L1", type: "Conductor", unusedPinSuppression: "Disabled", unusedViaSuppression: "Disabled", function: "Signal", fpcLayer: "No", thickness: "0.035 mm", material: "Copper", conductivity: "5.80e7", dielectricConstant: "—", lossTangent: "—", editable: false },
        { id: id + "-dielectric", nodeId: id + "-dielectric", name: "Prepreg", systemId: "D1", type: "Dielectric", unusedPinSuppression: "Disabled", unusedViaSuppression: "Disabled", function: "Prepreg", fpcLayer: "No", thickness: "0.120 mm", material: "FR-4", conductivity: "—", dielectricConstant: "4.20", lossTangent: "0.018", editable: false },
        { id: id + "-bottom", nodeId: id + "-bottom", name: "Bottom", systemId: "L2", type: "Conductor", unusedPinSuppression: "Disabled", unusedViaSuppression: "Disabled", function: "Signal", fpcLayer: "No", thickness: "0.035 mm", material: "Copper", conductivity: "5.80e7", dielectricConstant: "—", lossTangent: "—", editable: false },
      ],
      systemNodes: [
        { id: id + "-outline", nodeId: id + "-outline", name: "Board Outline", systemId: "S1", editable: false },
        { id: id + "-assembly", nodeId: id + "-assembly", name: "Assembly", systemId: "S2", editable: false },
      ],
      fpcEnabled: false,
      totals: { physical: 3, system: 2, copper: 2, dielectric: 1 },
    };
  }

  function createDenseTemplate(id, title) {
    const template = createTemplate(id, title, "1.60 mm", 25, 25);
    const physicalNodes = [];
    const systemNodes = [];
    for (let index = 0; index < 100; ++index) {
      const ordinal = String(index + 1).padStart(3, "0");
      const isConductor = index % 2 === 0;
      physicalNodes.push({
        id: id + "-physical-" + ordinal,
        nodeId: id + "-physical-" + ordinal,
        name: isConductor ? "Signal " + String((index / 2) + 1) : "Dielectric " + String(((index + 1) / 2)),
        systemId: (isConductor ? "L" : "D") + String((index / 2) + 1),
        type: isConductor ? "Conductor" : "Dielectric",
        unusedPinSuppression: isConductor && index > 0 && index < 98,
        unusedViaSuppression: isConductor && index > 0 && index < 98,
        function: isConductor ? (index % 4 === 0 ? "Signal" : "Plane") : "Prepreg",
        fpcLayer: isConductor && index >= 20 && index <= 30 ? "Yes" : "No",
        thickness: isConductor ? "0.035 mm" : "0.120 mm",
        material: isConductor ? "Copper" : "FR-4",
        conductivity: isConductor ? "5.80e7" : "—",
        dielectricConstant: isConductor ? "—" : "4.20",
        lossTangent: isConductor ? "—" : "0.018",
        editable: false,
      });
      systemNodes.push({
        id: id + "-system-" + ordinal,
        nodeId: id + "-system-" + ordinal,
        name: index < 4 ? ["Board Outline", "Assembly Top", "Assembly Bottom", "Keepout"][index] : "User Layer " + String(index - 3),
        systemId: index < 4 ? "S" + String(index + 1) : "U" + String(index - 3),
        type: index < 4 ? "System" : "User",
        editable: false,
      });
    }
    template.physicalNodes = physicalNodes;
    template.systemNodes = systemNodes;
    template.fpcEnabled = true;
    template.totals = { physical: physicalNodes.length, system: systemNodes.length, copper: 50, dielectric: 50 };
    return template;
  }

  function initialState(scenario) {
    const currentTemplate = scenario === "dense"
      ? createDenseTemplate("current", "100 层 Grid 演示")
      : createTemplate("current", "当前工程", "1.60 mm", 2, 0);
    const defaults = [
      createTemplate("default-4", "四层标准板", "1.60 mm", 4, 2),
      createTemplate("default-fpc", "柔性板", "0.20 mm", 2, 0),
    ];
    const state = {
      revision: 1,
      scope: "current",
      activeTemplateId: currentTemplate.id,
      currentTemplate: clone(currentTemplate),
      defaultTemplates: defaults.map(function (template) {
        return {
          id: template.id,
          title: template.title,
          boardThickness: template.boardThickness,
          signalLayers: template.signalLayers,
          planeLayers: template.planeLayers,
        };
      }),
      activeTemplate: clone(currentTemplate),
      selection: { tab: "physical", selectedNodeIds: [], availableActions: [] },
      validation: { fields: {}, session: [] },
      dirty: false,
      _defaults: defaults,
    };

    if (scenario === "default") {
      applyScope(state, "default", defaults[0].id);
    } else if (scenario === "system") {
      state.selection.tab = "system";
    } else if (scenario === "dirty") {
      state.dirty = true;
      state.revision = 2;
      state.activeTemplate.title += "（已编辑）";
    } else if (scenario === "error") {
      state.validation.session.push(error("mock_validation_error", "演示错误：这是仅用于前端提示的 mock 校验错误。"));
    }
    return state;
  }

  function applyScope(state, scope, templateId) {
    if (scope === "current") {
      state.scope = "current";
      state.activeTemplateId = state.currentTemplate.id;
      state.activeTemplate = clone(state.currentTemplate);
      return true;
    }
    const matched = state._defaults.filter(function (template) { return template.id === templateId; })[0]
      || state._defaults[0];
    if (!matched) {
      return false;
    }
    state.scope = "default";
    state.activeTemplateId = matched.id;
    state.activeTemplate = clone(matched);
    return true;
  }

  function buildCapabilities(state, options) {
    const writeEnabled = !!(options && options.writeEnabled);
    const formal = !!(options && options.formal);
    const defaultsCount = (state._defaults || []).length;
    const structuralEnabled = !formal || writeEnabled;
    return {
      scopeCurrent: { visible: true, enabled: true, disabled: false },
      scopeDefault: { visible: true, enabled: defaultsCount > 0, disabled: defaultsCount < 1 },
      physicalTab: { visible: true, enabled: true, disabled: false },
      systemTab: { visible: true, enabled: true, disabled: false },
      defaultTemplateList: {
        visible: state.scope === "default",
        enabled: state.scope === "default",
        disabled: state.scope !== "default",
      },
      selectDefaultTemplate: {
        visible: state.scope === "default",
        enabled: state.scope === "default" && defaultsCount > 0,
        disabled: !(state.scope === "default" && defaultsCount > 0),
      },
      toggleFpc: { visible: state.scope === "current", enabled: writeEnabled && state.scope === "current", disabled: !(writeEnabled && state.scope === "current") },
      addLayer: { visible: true, enabled: structuralEnabled, disabled: !structuralEnabled },
      insertPosition: { visible: true, enabled: structuralEnabled, disabled: !structuralEnabled },
      layerType: { visible: true, enabled: structuralEnabled, disabled: !structuralEnabled },
      deleteLayer: { visible: true, enabled: structuralEnabled, disabled: !structuralEnabled },
      addSystemLayer: { visible: true, enabled: structuralEnabled, disabled: !structuralEnabled },
      systemInsertPosition: { visible: true, enabled: structuralEnabled, disabled: !structuralEnabled },
      deleteSystemLayer: { visible: true, enabled: structuralEnabled, disabled: !structuralEnabled },
      currentImport: { visible: true, enabled: false, disabled: true },
      saveAsTemplate: { visible: true, enabled: false, disabled: true },
      templateAdd: { visible: true, enabled: false, disabled: true },
      templateCopy: { visible: true, enabled: false, disabled: true },
      templateDelete: { visible: true, enabled: false, disabled: true },
      templateAssign: { visible: true, enabled: false, disabled: true },
      defaultImport: { visible: true, enabled: false, disabled: true },
      restoreDefaults: { visible: true, enabled: false, disabled: true },
      cancel: { visible: true, enabled: true, disabled: false },
      apply: { visible: true, enabled: writeEnabled && state.dirty, disabled: !(writeEnabled && state.dirty) },
      confirm: { visible: true, enabled: writeEnabled && state.dirty, disabled: !(writeEnabled && state.dirty) },
    };
  }

  function publicSnapshot(state, options) {
    const snapshot = clone(state);
    delete snapshot._defaults;
    snapshot.isCurrentScope = state.scope === "current";
    snapshot.isDefaultScope = state.scope === "default";
    snapshot.selection.isPhysical = state.selection.tab === "physical";
    snapshot.selection.isSystem = state.selection.tab === "system";
    snapshot.showPhysical = snapshot.selection.isPhysical;
    snapshot.showSystem = snapshot.selection.isSystem;
    const selectedNodeIds = snapshot.selection.selectedNodeIds || [];
    const selectedNodeId = selectedNodeIds.length ? String(selectedNodeIds[0]) : "";
    snapshot.selection.selectedNodeId = selectedNodeId;
    snapshot.selection.selectedRowLabel = selectedNodeId.length
      ? "已选行：" + selectedNodeId + " · " + (snapshot.selection.isPhysical ? "Physical" : "System")
      : "未选择层。";
    const markSelectedRows = function (rows) {
      return (rows || []).map(function (row) {
        row.__selected = selectedNodeIds.indexOf(String(row.nodeId || "")) >= 0;
        return row;
      });
    };
    snapshot.activeTemplate.physicalNodes = markSelectedRows(snapshot.activeTemplate.physicalNodes);
    snapshot.activeTemplate.systemNodes = markSelectedRows(snapshot.activeTemplate.systemNodes);
    snapshot.activeGridRows = snapshot.selection.isSystem
      ? snapshot.activeTemplate.systemNodes
      : snapshot.activeTemplate.physicalNodes;
    const writeEnabled = !!(options && options.writeEnabled);
    snapshot.gridEditEnabled = writeEnabled && state.scope === "current" ? "true" : "false";
    snapshot.defaultTemplates = snapshot.defaultTemplates.map(function (template) {
      template.isActive = state.scope === "default" && template.id === state.activeTemplateId;
      template.selectEnabled = state.scope === "default";
      template.selectDisabled = !template.selectEnabled;
      return template;
    });
    snapshot.capabilities = buildCapabilities(state, options);
    // 左侧当前工程名称输入框绑定 currentTemplateName。
    snapshot.currentTemplateName = state.currentTemplate && state.currentTemplate.title
      ? String(state.currentTemplate.title)
      : "";
    return snapshot;
  }

  /**
   * scene/总线行字段多为 snake_case；HQML 表绑 camelCase（nodeId/systemId…）。
   * @param {object|null|undefined} row 原始行。
   * @returns {object|null} 规范化行；无法识别 id 时返回 null。
   */
  function mapFormalStackRow(row) {
    if (!row || typeof row !== "object") return null;
    const nodeId = String(row.node_id || row.nodeId || row.id || "");
    if (!nodeId) return null;
    const pin = row.unused_pin_suppression != null ? row.unused_pin_suppression : row.unusedPinSuppression;
    const via = row.unused_via_suppression != null ? row.unused_via_suppression : row.unusedViaSuppression;
    return {
      id: nodeId,
      nodeId: nodeId,
      name: String(row.name || ""),
      systemId: String(row.system_id || row.systemId || ""),
      type: String(row.type || ""),
      function: String(row.function || ""),
      fpcLayer: String(row.fpc_layer || row.fpcLayer || "No"),
      thickness: String(row.thickness || ""),
      material: String(row.material || ""),
      conductivity: String(row.conductivity || "—"),
      dielectricConstant: String(row.dielectric_constant || row.dielectricConstant || "—"),
      lossTangent: String(row.loss_tangent || row.lossTangent || "—"),
      unusedPinSuppression:
        pin === true || pin === "Enabled" || pin === 1 || pin === "1" ? "Enabled" : "Disabled",
      unusedViaSuppression:
        via === true || via === "Enabled" || via === 1 || via === "1" ? "Enabled" : "Disabled",
      editable: false,
    };
  }

  /**
   * 把 physical/system 或已有 Nodes 数组规范成 physicalNodes/systemNodes。
   * @param {object} template 模板对象（就地写回 Nodes）。
   * @returns {void}
   */
  function normalizeTemplateNodes(template) {
    if (!template || typeof template !== "object") return;
    const rawPhys = Array.isArray(template.physicalNodes)
      ? template.physicalNodes
      : (Array.isArray(template.physical) ? template.physical : []);
    const rawSys = Array.isArray(template.systemNodes)
      ? template.systemNodes
      : (Array.isArray(template.system) ? template.system : []);
    template.physicalNodes = rawPhys.map(mapFormalStackRow).filter(Boolean);
    template.systemNodes = rawSys.map(mapFormalStackRow).filter(Boolean);
    if (template.boardThickness == null && template.board_thickness != null) {
      template.boardThickness = String(template.board_thickness);
    }
    if (template.signalLayers == null && template.signal_layers != null) {
      template.signalLayers = Number(template.signal_layers) || 0;
    }
    if (template.planeLayers == null && template.plane_layers != null) {
      template.planeLayers = Number(template.plane_layers) || 0;
    }
  }

  function stateFromFormalSnap(payload) {
    if (!payload || payload.ok === false) {
      return null;
    }
    // 兼容：顶层 current，或总线信封里的 snapshot.currentTemplate / activeTemplate。
    const nested = payload.snapshot && typeof payload.snapshot === "object" ? payload.snapshot : null;
    const current = clone(
      payload.current
        || (nested && (nested.currentTemplate || nested.activeTemplate))
        || {}
    );
    // id=0 在 JS 里是假值，不能用 !current.id。
    if (current.id == null || current.id === "") current.id = "current";
    current.id = String(current.id);
    if (!current.title) current.title = "当前工程";
    // scene 提取用 physical/system；插件态用 physicalNodes/systemNodes（并转 camelCase）。
    normalizeTemplateNodes(current);
    const rawTemplates = Array.isArray(payload.templates)
      ? payload.templates
      : (nested && Array.isArray(nested.defaultTemplates) ? nested.defaultTemplates : []);
    const defaults = rawTemplates.map(function (item) {
      const template = clone(item || {});
      if (template.id == null || template.id === "") template.id = "template";
      template.id = String(template.id);
      if (!template.title) template.title = template.id;
      normalizeTemplateNodes(template);
      return template;
    });
    const revision = Number(payload.revision != null ? payload.revision : (nested && nested.revision));
    return {
      revision: isFinite(revision) && revision > 0 ? revision : 1,
      scope: "current",
      activeTemplateId: current.id,
      currentTemplate: clone(current),
      defaultTemplates: defaults.map(function (template) {
        return {
          id: template.id,
          title: template.title,
          boardThickness: template.boardThickness,
          signalLayers: template.signalLayers,
          planeLayers: template.planeLayers,
        };
      }),
      activeTemplate: clone(current),
      selection: { tab: "physical", selectedNodeIds: [], availableActions: [] },
      validation: { fields: {}, session: [] },
      dirty: false,
      _defaults: defaults,
    };
  }

  function createSessionApi(options) {
    const writeEnabled = !!(options && options.writeEnabled);
    const formal = !!(options && options.formal);
    let state = options && options.initialState ? options.initialState : null;
    let disposed = false;
    let stateListeners = [];
    let errorListeners = [];

    function notifyState() {
      if (!state) return null;
      const snapshot = publicSnapshot(state, { formal: formal, writeEnabled: writeEnabled });
      stateListeners.slice().forEach(function (listener) { listener(snapshot); });
      return snapshot;
    }

    function notifyError(problem) {
      errorListeners.slice().forEach(function (listener) { listener(clone(problem)); });
    }

    function fail(problem) {
      notifyError(problem);
      return { ok: false, error: clone(problem), snapshot: state ? publicSnapshot(state, { formal: formal, writeEnabled: writeEnabled }) : null };
    }

    function requireRevision(request) {
      if (!state) {
        return error("stack_not_loaded", "层叠尚未加载；请关闭后重试。");
      }
      if (!request || Number(request.revision) !== Number(state.revision)) {
        return error("stale_revision", "操作基于过期 revision，已保留当前草稿。请刷新后重试。");
      }
      return null;
    }

    function updateActiveTemplate(mutator) {
      mutator(state.activeTemplate);
      if (state.scope === "current") {
        state.currentTemplate = clone(state.activeTemplate);
        return;
      }
      state._defaults = state._defaults.map(function (template) {
        return template.id === state.activeTemplateId ? clone(state.activeTemplate) : template;
      });
      state.defaultTemplates = state._defaults.map(function (template) {
        return {
          id: template.id,
          title: template.title,
          boardThickness: template.boardThickness,
          signalLayers: template.signalLayers,
          planeLayers: template.planeLayers,
        };
      });
    }

    function changed() {
      state.revision += 1;
      state.dirty = true;
      return { ok: true, snapshot: notifyState() };
    }

    const api = {
      ingestFormal: function (payload) {
        if (disposed) return false;
        // 桌面总线信封带嵌套 snapshot 时，优先用顶层 current/templates。
        const next = stateFromFormalSnap(payload);
        if (!next) {
          state = null;
          notifyError(error("formal_load_failed",
            (payload && payload.error) ? String(payload.error) : "层叠正式数据加载失败。"));
          return false;
        }
        const keepTab = state && state.selection ? state.selection.tab : "physical";
        const keepSelection = state && state.selection ? state.selection.selectedNodeIds.slice() : [];
        state = next;
        state.selection.tab = keepTab === "system" ? "system" : "physical";
        state.selection.selectedNodeIds = keepSelection;
        notifyState();
        return true;
      },
      // WebView / 本地会话：不走总线 attach，仅记录 dialogId。
      attachDialog: function () {
        return { ok: true, snapshot: state ? publicSnapshot(state, { formal: formal, writeEnabled: writeEnabled }) : null };
      },
      // 供 buildHostMethods 统一走 requestHost（与 formal API 对齐）。
      requestHost: function (method, request) {
        if (disposed) {
          return fail(error("session_closed", "Layer Stack 会话已关闭，请重新打开。"));
        }
        const name = String(method || "");
        if (name === "attachDialog") return api.attachDialog(request);
        if (name === "readInitialState") return api.readInitialState();
        if (name === "selectScope") return api.selectScope(request || {});
        if (name === "selectTab") return api.selectTab(request || {});
        if (name === "selectRow") return api.selectRow(request || {});
        if (name === "updatePhysicalField") return api.updatePhysicalField(request || {});
        if (name === "requestAction") return api.mockAction(request || {});
        if (name === "setFpcEnabled") {
          return api.mockEdit({
            field: "fpcEnabled",
            value: !!(request && request.value),
            revision: request && request.revision,
          });
        }
        if (name === "apply") return api.apply(request || {});
        if (name === "confirm") return api.confirm(request || {});
        if (name === "requestClose") return api.requestClose();
        if (name === "setDemoScenario") return api.setDemoScenario(request || {});
        if (name === "dispose") return api.dispose(request && request.reason);
        return fail(error("unknown_method", "未知 Layer Stack 方法：" + name));
      },
      readInitialState: function () {
        if (disposed) {
          return fail(error("disposed", "Layer Stack 会话已关闭。"));
        }
        if (state) {
          const snapshot = notifyState();
          if (snapshot && snapshot.validation && snapshot.validation.session.length) {
            notifyError(snapshot.validation.session[0]);
          }
          return { ok: true, snapshot: snapshot };
        }
        if (!formal) {
          return fail(error("mock_load_failed", "Layer Stack mock 初始化失败；请关闭后重试或切换演示场景。"));
        }
        const self = this;
        if (gLastSnap) {
          if (!self.ingestFormal(gLastSnap)) {
            return fail(error("formal_load_failed",
              (gLastSnap && gLastSnap.error) ? String(gLastSnap.error) : "层叠正式数据加载失败。"));
          }
          return { ok: true, snapshot: notifyState() };
        }
        return new Promise(function (resolve) {
          gSnapWaiters.push(function (payload) {
            if (disposed) {
              resolve(fail(error("disposed", "Layer Stack 会话已关闭。")));
              return;
            }
            if (!self.ingestFormal(payload)) {
              resolve(fail(error("formal_load_failed",
                (payload && payload.error) ? String(payload.error) : "层叠正式数据加载失败。")));
              return;
            }
            resolve({ ok: true, snapshot: notifyState() });
          });
        });
      },
      selectScope: function (request) {
        const problem = requireRevision(request);
        if (problem) return fail(problem);
        if (!applyScope(state, request.scope, request.templateId)) {
          return fail(error("template_missing", "模板不存在，未修改草稿。"));
        }
        state.selection.selectedNodeIds = [];
        state.revision += 1;
        return { ok: true, snapshot: notifyState() };
      },
      selectTab: function (request) {
        const problem = requireRevision(request);
        if (problem) return fail(problem);
        if (request.tab !== "physical" && request.tab !== "system") {
          return fail(error("invalid_tab", "仅支持 Physical 或 System 页签。"));
        }
        state.selection.tab = request.tab;
        state.revision += 1;
        return { ok: true, snapshot: notifyState() };
      },
      selectRow: function (request) {
        if (!state) return fail(error("stack_not_loaded", "层叠尚未加载；请关闭后重试。"));
        const nodeId = String(request && request.nodeId || "");
        const lastNodeId = String(request && request.lastNodeId || nodeId);
        const tab = String(request && request.tab || state.selection.tab);
        const rows = tab === "system" ? state.activeTemplate.systemNodes : state.activeTemplate.physicalNodes;
        const first = rows.findIndex(function (row) { return row.nodeId === nodeId; });
        const last = rows.findIndex(function (row) { return row.nodeId === lastNodeId; });
        if (first < 0 || last < 0) {
          return fail(error("node_missing", "所选节点不存在，未改变选择状态。"));
        }
        state.selection.tab = tab;
        state.selection.selectedNodeIds = rows.slice(Math.min(first, last), Math.max(first, last) + 1)
          .map(function (row) { return row.nodeId; });
        return { ok: true, snapshot: notifyState() };
      },
      mockEdit: function (request) {
        const problem = requireRevision(request);
        if (problem) return fail(problem);
        if (request.field === "templateName") {
          updateActiveTemplate(function (template) { template.title = String(request.value || "未命名模板"); });
        } else if (request.field === "fpcEnabled") {
          updateActiveTemplate(function (template) { template.fpcEnabled = !!request.value; });
        } else {
          return fail(error("field_unsupported", "该编辑字段未实现。"));
        }
        return changed();
      },
      updatePhysicalField: function (request) {
        const problem = requireRevision(request);
        if (problem) return fail(problem);
        if (!(writeEnabled && state.scope === "current")) {
          return fail(error("read_only", "当前作用域为只读，无法修改层叠字段。"));
        }
        const nodeId = String(request && request.nodeId || "");
        const field = String(request && request.field || "");
        const allowed = ["name", "thickness", "conductivity", "dielectricConstant", "lossTangent"];
        if (allowed.indexOf(field) < 0) {
          return fail(error("field_unsupported", "仅支持修改 Layer Name / Thickness / Conductivity / Dielectric Constant / Loss Tangent。"));
        }
        const next = String(request && request.value !== undefined && request.value !== null ? request.value : "").trim();
        if (isDashValue(next)) {
          return fail(error("invalid_value", "可写字段不能保存为空或横杠占位。"));
        }
        let found = false;
        let refusedDash = false;
        updateActiveTemplate(function (template) {
          const patchRows = function (rows) {
            return (rows || []).map(function (row) {
              if (String(row.nodeId || "") !== nodeId) {
                return row;
              }
              found = true;
              if (isDashValue(row[field])) {
                refusedDash = true;
                return row;
              }
              row[field] = next;
              return row;
            });
          };
          template.physicalNodes = patchRows(template.physicalNodes);
          if (!found && field === "name") {
            template.systemNodes = patchRows(template.systemNodes);
          }
          if (found && !refusedDash && field === "thickness") {
            recomputeBoardThickness(template);
          }
        });
        if (!found) {
          return fail(error("node_missing", "所选节点不存在，未修改草稿。"));
        }
        if (refusedDash) {
          return fail(error("cell_not_writable", "横杠占位单元格不可写入。"));
        }
        return changed();
      },
      mockAction: function (request) {
        const problem = requireRevision(request);
        if (problem) return fail(problem);
        if (formal && !writeEnabled) {
          return fail(error("capability_disabled", "当前正式 Layer Stack 会话为只读。"));
        }
        return {
          ok: true,
          snapshot: publicSnapshot(state, { formal: formal, writeEnabled: writeEnabled }),
          notice: { level: "info", message: "该操作尚未接入正式写回：" + String(request && request.intent || "") },
        };
      },
      apply: function (request) {
        const problem = requireRevision(request);
        if (problem) return fail(problem);
        if (!writeEnabled || !formal) {
          return {
            ok: true,
            snapshot: publicSnapshot(state, { formal: formal, writeEnabled: writeEnabled }),
            notice: {
              level: "warning",
              message: formal
                ? "当前为只读演示；未写入工程。"
                : "仅已应用 mock 草稿；尚未接入真实会话，未保存任何工程或模板文件。",
            },
          };
        }
        const payload = {
          revision: state.revision,
          current: state.currentTemplate,
          activeTemplate: state.activeTemplate,
        };
        if (gActionApi && typeof gActionApi.postApply === "function") {
          gActionApi.postApply(payload);
        } else if (gRuntime && typeof gRuntime.postDataBus === "function") {
          gRuntime.postDataBus("pcb.data.action.layer_stack.apply", payload);
        } else {
          return fail(error("apply_unavailable", "无法投递层叠写回请求。"));
        }
        state.dirty = false;
        return {
          ok: true,
          snapshot: notifyState(),
          notice: { level: "info", message: "已保存并写回当前工程层叠。" },
        };
      },
      confirm: function (request) {
        const result = this.apply(request);
        if (result.ok) {
          result.closeAllowed = true;
          if (!formal) {
            result.notice = {
              level: "warning",
              message: "仅已应用 mock 草稿并关闭演示；尚未接入真实会话，未保存任何工程或模板文件。",
            };
          }
        }
        return result;
      },
      requestClose: function () {
        return {
          ok: true,
          snapshot: state ? publicSnapshot(state, { formal: formal, writeEnabled: writeEnabled }) : null,
          closeAllowed: true,
          notice: {
            level: "info",
            message: formal
              ? "关闭 Layer Stack。"
              : "关闭只会丢弃内存 mock 状态；不会写入工程或模板文件。",
          },
        };
      },
      setDemoScenario: function (request) {
        if (formal) {
          return fail(error("demo_unavailable", "正式层叠会话不支持演示场景切换。"));
        }
        const problem = requireRevision(request);
        if (problem) return fail(problem);
        const target = String(request.scenario || "current");
        if (["current", "default", "system", "dense", "dirty", "error", "load_failure"].indexOf(target) < 0) {
          return fail(error("unknown_mock_scenario", "未知 mock 演示场景。"));
        }
        const previousRevision = state ? state.revision : 0;
        state = target === "load_failure" ? null : initialState(target);
        if (state) {
          state.revision = previousRevision + 1;
          return { ok: true, snapshot: notifyState() };
        }
        return fail(error("mock_load_failed", "Layer Stack mock 初始化失败；请关闭后重试或切换演示场景。"));
      },
      onState: function (listener) {
        stateListeners.push(listener);
        return function () { stateListeners = stateListeners.filter(function (item) { return item !== listener; }); };
      },
      onError: function (listener) {
        errorListeners.push(listener);
        return function () { errorListeners = errorListeners.filter(function (item) { return item !== listener; }); };
      },
      dispose: function () {
        disposed = true;
        stateListeners = [];
        errorListeners = [];
        // pageUnloaded 以 Promise.then 衔接；本地会话也返回 thenable。
        return Promise.resolve({ ok: true, closeAllowed: true });
      },
      diagnostics: function () {
        return { stateSubscriptions: stateListeners.length, errorSubscriptions: errorListeners.length, activeTimers: 0 };
      },
    };
    return api;
  }

  function createLayerStackMockApi(options) {
    const scenario = options && options.scenario ? String(options.scenario) : "current";
    return createSessionApi({
      formal: false,
      writeEnabled: !!(options && options.writeEnabled),
      initialState: scenario === "load_failure" ? null : initialState(scenario),
    });
  }

  function createLayerStackFormalBusApi(postRequest) {
    let context = null;
    let nextRequest = 0;
    const pending = {};

    function fail(code, message) {
      return { ok: false, error: { code: code, message: message, fields: [] }, snapshot: context && context.snapshot || null };
    }
    function resolvePendingFailure(code, message) {
      const result = fail(code, message);
      Object.keys(pending).forEach(function (requestId) {
        const resolve = pending[requestId];
        delete pending[requestId];
        resolve(result);
      });
    }
    function request(method, payload) {
      if (!context || !context.workspaceId || !context.sessionId || !context.dialogId) {
        return Promise.resolve(fail("session_not_found", "Layer Stack 宿主会话尚未绑定。"));
      }
      const requestId = "layer-stack-" + String(++nextRequest);
      const envelope = {
        schemaVersion: 1, workspaceId: context.workspaceId, dialogId: context.dialogId,
        sessionId: context.sessionId, requestId: requestId, method: method,
        revision: context.revision, payload: payload || {},
      };
      return new Promise(function (resolve) {
        pending[requestId] = resolve;
        postRequest(TOPIC_LAYER_STACK_REQUEST, envelope);
      });
    }
    return {
      ingestSnapshot: function (event) {
        if (!event || event.schemaVersion !== 1 || !event.workspaceId || !event.sessionId || !event.snapshot) return false;
        const replaced = context && (context.workspaceId !== String(event.workspaceId)
          || context.sessionId !== String(event.sessionId));
        context = {
          workspaceId: String(event.workspaceId), sessionId: String(event.sessionId),
          dialogId: event.dialogId == null ? (context ? context.dialogId : 0) : Number(event.dialogId),
          revision: Number(event.revision), snapshot: clone(event.snapshot),
        };
        if (replaced) {
          resolvePendingFailure("session_not_found", "Layer Stack 会话已重载，请基于最新数据重试。");
        }
        return true;
      },
      attachDialog: function (dialogId) {
        if (!context || !Number(dialogId)) return Promise.resolve(fail("session_not_found", "未收到 Layer Stack 初始快照。"));
        context.dialogId = Number(dialogId);
        return request("attachDialog", {});
      },
      request: request,
      ingestResult: function (result) {
        if (!result || !context || result.workspaceId !== context.workspaceId
          || result.sessionId !== context.sessionId || Number(result.dialogId) !== context.dialogId) return false;
        const resolve = pending[result.requestId];
        if (!resolve) return false;
        delete pending[result.requestId];
        if (result.snapshot) {
          context.snapshot = clone(result.snapshot);
          context.revision = Number(result.snapshot.revision);
        }
        resolve(result);
        return true;
      },
      discardPending: function () {
        Object.keys(pending).forEach(function (requestId) { delete pending[requestId]; });
      },
      context: function () { return context ? clone(context) : null; },
    };
  }

  function createLayerStackFormalApi() {
    const bridge = createLayerStackFormalBusApi(function (topic, payload) {
      if (gRuntime && typeof gRuntime.postDataBus === "function") gRuntime.postDataBus(topic, payload);
    });
    let disposed = false;
    let dialogId = 0;
    let bindResolve = null;
    let attaching = false;
    let binding = null;
    function resetBinding(result) {
      if (bindResolve && result) bindResolve(result);
      binding = new Promise(function (resolve) { bindResolve = resolve; });
    }
    resetBinding();
    function rejectInitialSnapshot(event) {
      const hostError = event && event.error && typeof event.error === "object" ? event.error : {};
      const message = hostError.message || (typeof (event && event.error) === "string" ? event.error : "Layer Stack 初始快照无效。");
      bindResolve({
        ok: false,
        error: {
          code: hostError.code || "formal_load_failed",
          message: String(message),
          fields: hostError.fields || [],
        },
      });
    }
    function beginAttach() {
      if (attaching || !dialogId || !bridge.context()) return;
      attaching = true;
      const resolveBinding = bindResolve;
      bridge.attachDialog(dialogId).then(function (result) { resolveBinding(result); });
    }
    function call(method, payload) {
      if (disposed) return Promise.resolve({ ok: false, error: error("session_not_found", "Layer Stack 会话已关闭。") });
      return binding.then(function (bound) {
        return bound && bound.ok ? bridge.request(method, payload || {}) : bound;
      });
    }
    return {
      ingestFormal: function (event) {
        const previousContext = bridge.context();
        const accepted = bridge.ingestSnapshot(event);
        if (accepted) {
          if (previousContext && (previousContext.workspaceId !== String(event.workspaceId)
            || previousContext.sessionId !== String(event.sessionId))) {
            const nextContext = bridge.context();
            resetBinding({
              ok: false,
              error: error("session_not_found", "Layer Stack 会话已重载，请基于最新数据重试。"),
              snapshot: nextContext && nextContext.snapshot || null,
            });
            attaching = false;
          }
          beginAttach();
        } else {
          rejectInitialSnapshot(event);
        }
        return accepted;
      },
      ingestResult: function (result) { return bridge.ingestResult(result); },
      attachDialog: function (id) {
        dialogId = Number(id) || 0;
        beginAttach();
      },
      readInitialState: function () { return call("readInitialState", {}); },
      selectScope: function (request) { return call("selectScope", request); },
      selectTab: function (request) { return call("selectTab", request); },
      selectRow: function (request) { return call("selectRow", request); },
      requestHost: function (method, request) { return call(method, request); },
      dispose: function (reason) {
        disposed = true;
        if (bindResolve) bindResolve({ ok: false, error: error("session_not_found", "Layer Stack 会话已关闭。") });
        bridge.discardPending();
        if (dialogId) return bridge.request("dispose", { reason: reason || "page_unload" });
        return Promise.resolve({ ok: true, closeAllowed: true });
      },
      diagnostics: function () { return { stateSubscriptions: 0, errorSubscriptions: 0, activeTimers: 0 }; },
    };
  }

  function notifyOpenError(runtime, message) {
    const text = "Layer Stack：" + String(message || "未知错误");
    if (runtime && typeof runtime.showMessage === "function") {
      runtime.showMessage("Layer Stack", text, 3, 8000);
    }
    if (typeof console !== "undefined" && typeof console.error === "function") {
      console.error("[LayerStack] " + text);
    }
  }

  function closeActiveSession(reason) {
    if (!gActiveSession) return { ok: true };
    gActiveSession.api.dispose(reason || "page_unload");
    gActiveSession = null;
    gActionApi = null;
    if (typeof console !== "undefined" && typeof console.log === "function") {
      console.log("[LayerStack] session released: " + String(reason || "unknown"));
    }
    return { ok: true };
  }

  function activeApiResult(operation, request) {
    if (!gActiveSession || !gActiveSession.api) {
      return { ok: false, error: error("session_closed", "Layer Stack 会话已关闭，请重新打开。") };
    }
    return gActiveSession.api[operation](request || {});
  }

  function buildHostMethods() {
    return {
      readInitialState: function () { return activeApiResult("readInitialState"); },
      // WebView HQML 需订阅后续 ingestFormal（异步 snap），否则首屏空表不刷新。
      onState: function (listener) {
        if (!gActiveSession || !gActiveSession.api || typeof gActiveSession.api.onState !== "function") {
          return function () {};
        }
        return gActiveSession.api.onState(listener);
      },
      selectScope: function (request) { return activeApiResult("selectScope", request); },
      selectTab: function (request) { return activeApiResult("selectTab", request); },
      selectRow: function (request) { return activeApiResult("selectRow", request); },
      setFpcEnabled: function (request) {
        return gActiveSession.api.requestHost("setFpcEnabled", request || {});
      },
      updatePhysicalField: function (request) { return gActiveSession.api.requestHost("updatePhysicalField", request || {}); },
      requestAction: function (request) { return gActiveSession.api.requestHost("requestAction", request || {}); },
      apply: function (request) { return gActiveSession.api.requestHost("apply", request || {}); },
      confirm: function (request) { return gActiveSession.api.requestHost("confirm", request || {}); },
      requestClose: function () { return gActiveSession.api.requestHost("requestClose", {}); },
      setDemoScenario: function () { return gActiveSession.api.requestHost("setDemoScenario", {}); },
      showReadOnlyGridDemo: function () { return openReadOnlyGridDemo(gRuntime); },
      pageUnloaded: function (request) {
        const reason = request && request.reason;
        const session = gActiveSession;
        const actionApi = gActionApi;
        if (!session) return Promise.resolve({ ok: true });
        // 先完成宿主会话释放，再结束菜单动作，让 releaseHosted 恢复画布拾取。
        const finish = function () {
          // 旧页面的异步回调不得结束后来打开的动作，也不得在 onEnd 后重复停止。
          if (gActiveSession !== session || gActionApi !== actionApi) return;
          gActiveSession = null;
          gActionApi = null;
          if (actionApi && typeof actionApi.stopCurrentAction === "function") {
            actionApi.stopCurrentAction();
          }
        };
        return session.api.dispose(reason).then(function (result) {
          finish();
          return result;
        }, function (exception) {
          // 页面已关闭，即使释放请求失败，也必须恢复普通选择，避免残留禁用拾取状态。
          finish();
          throw exception;
        });
      },
    };
  }

  function dispatchSnap(payload) {
    gLastSnap = payload || null;
    if (gActiveSession && gActiveSession.api && typeof gActiveSession.api.ingestFormal === "function") {
      gActiveSession.api.ingestFormal(payload);
    }
    const waiters = gSnapWaiters.splice(0, gSnapWaiters.length);
    for (let i = 0; i < waiters.length; ++i) {
      waiters[i](payload);
    }
  }

  function ensureSnapSub(runtime) {
    if (!runtime || typeof runtime.subscribeDataEvent !== "function") {
      return;
    }
    if (gSnapSubRuntime === runtime) {
      return;
    }
    gSnapSubRuntime = runtime;
    // 不在此清空 gLastSnap：startLayerStack 可能已先 publish，清空会导致首开无数据。
    runtime.subscribeDataEvent(TOPIC_LAYER_STACK_SNAP, function (_topic, payloadJson) {
      let payload = {};
      try {
        payload = typeof payloadJson === "string" ? JSON.parse(payloadJson || "{}") : payloadJson || {};
      } catch (_e) {
        payload = {};
      }
      dispatchSnap(payload);
    });
    runtime.subscribeDataEvent(TOPIC_LAYER_STACK_RESULT, function (_topic, payloadJson) {
      let payload = {};
      try {
        payload = typeof payloadJson === "string" ? JSON.parse(payloadJson || "{}") : payloadJson || {};
      } catch (_e) {
        payload = {};
      }
      if (gActiveSession && gActiveSession.api && typeof gActiveSession.api.ingestResult === "function") {
        gActiveSession.api.ingestResult(payload);
      }
    });
  }

  function openReadOnlyGridDemo(runtime) {
    const pending = activeApiResult("readInitialState");
    const proceed = function (stateResult) {
      if (!stateResult || !stateResult.ok) return stateResult;
      if (!runtime || typeof runtime.loadQml !== "function" || typeof runtime.showQmlDialog !== "function") {
        return { ok: false, error: error("qml_grid_unavailable", "宿主未提供 QML 对话框能力，无法打开只读 Grid。") };
      }
      const qmlSource = runtime.loadQml("layer_stack_grid");
      if (!qmlSource) {
        return { ok: false, error: error("qml_grid_load_failed", "无法加载 LayerStackGrid QML 资源。") };
      }
      const snapshot = stateResult.snapshot;
      const dialog = runtime.showQmlDialog("Layer Stack Grid（只读）", qmlSource, {
        __pcb_plugin_owner_id: typeof runtime.pluginId === "function" ? runtime.pluginId() : "builtin.layer_stack",
        layerStackGridPhysicalRows: snapshot.activeTemplate.physicalNodes,
        layerStackGridSystemRows: snapshot.activeTemplate.systemNodes,
        layerStackGridPageType: snapshot.selection.tab,
        layerStackGridSelectedNodeId: snapshot.selection.selectedNodeIds.length ? snapshot.selection.selectedNodeIds[0] : "",
        layerStackGridSelectedNodeIds: snapshot.selection.selectedNodeIds,
      }, true);
      if (!dialog) {
        return { ok: false, error: error("qml_grid_open_failed", "只读 Grid 对话框未能打开。") };
      }
      if (typeof dialog.subscribe === "function") {
        dialog.subscribe("layer_stack_grid.select", function (_topic, payload) {
          let request = {};
          try { request = JSON.parse(String(payload || "{}")); } catch (_ignored) { request = {}; }
          const result = activeApiResult("selectRow", request);
          if (result.ok && typeof dialog.setContextProperty === "function") {
            const selectedNodeId = result.snapshot.selection.selectedNodeIds.length
              ? result.snapshot.selection.selectedNodeIds[0] : "";
            dialog.setContextProperty("layerStackGridSelectedNodeId", selectedNodeId);
            dialog.setContextProperty("layerStackGridSelectedNodeIds", result.snapshot.selection.selectedNodeIds);
          }
        });
      }
      return { ok: true, snapshot: snapshot };
    };
    if (pending && typeof pending.then === "function") {
      return pending.then(proceed);
    }
    return proceed(pending);
  }

  function openLayerStackDialog(runtime, actionApi) {
    if (gActiveSession) {
      // WebView：模态 DOM 被外力摘掉后仍占着会话，会导致「无数据/无法重开」。
      var modalAlive = typeof document === "undefined"
        || !!document.getElementById("pcb-layer-stack-modal");
      if (!modalAlive) {
        closeActiveSession("modal-dom-missing");
      } else {
        notifyOpenError(runtime, "模态页已打开；请先关闭当前 Layer Stack。");
        return false;
      }
    }
    if (!runtime || typeof runtime.startMiniProgram !== "function") {
      notifyOpenError(runtime, "小程序 API 初始化失败，无法打开 Layer Stack。");
      return false;
    }
    // 尽早订阅：宿主可能在 Start 前已 publish snapshot。
    ensureSnapSub(runtime);
    gActionApi = actionApi || null;
    // WebView 可把 scene snap 直接挂在 runtime 上，避免总线时序丢包。
    if (runtime && runtime.__pcbWebLayerStackSnap) {
      gLastSnap = runtime.__pcbWebLayerStackSnap;
    }
    // WebView：本地 formal 只读会话（scene snap），不依赖桌面总线 request/result。
    // 误走 createLayerStackFormalApi 时 attachDialog 会一直等总线，页面就「没数据」。
    const webMode = !!(runtime && (runtime.__pcbWebLayerStack || runtime.__pcbWebLayerStackSnap));
    // 打开前先吃掉已推送的 snap，避免 HQML onLoad 时 state 仍空。
    let initialState = null;
    if (webMode && gLastSnap) {
      initialState = stateFromFormalSnap(gLastSnap);
    }
    const api = webMode
      ? createSessionApi({ formal: true, writeEnabled: false, initialState: initialState })
      : createLayerStackFormalApi();
    // 必须先挂 gActiveSession，再 startMiniProgram/showMPModal（宿主方法按需读会话）。
    gActiveSession = { api: api, dialogId: 0 };
    let miniProgram = null;
    try {
      miniProgram = runtime.startMiniProgram({ methods: buildHostMethods() });
    } catch (exception) {
      api.dispose();
      gActiveSession = null;
      gActionApi = null;
      notifyOpenError(runtime, "小程序 API 初始化失败：" + String(exception && exception.message ? exception.message : exception));
      return false;
    }
    if (!miniProgram || typeof miniProgram.showMPModal !== "function") {
      api.dispose();
      gActiveSession = null;
      gActionApi = null;
      notifyOpenError(runtime, "showMPModal 不可用，无法加载 Layer Stack 页面。");
      return false;
    }
    let result = null;
    try {
      result = miniProgram.showMPModal(LAYER_STACK_BUNDLE, undefined, {
        window_width: 951,
        window_height: 566,
      });
    } catch (exception) {
      closeActiveSession("modal-exception");
      notifyOpenError(runtime, "页面加载失败：" + String(exception && exception.message ? exception.message : exception));
      return false;
    }
    if (!result || !result.ok) {
      closeActiveSession("modal-load-failed");
      notifyOpenError(runtime, "页面加载失败：" + String(result && result.error ? result.error : "未知错误"));
      return false;
    }
    gActiveSession.dialogId = Number(result.dialogId) || 0;
    if (gLastSnap && typeof api.ingestFormal === "function") {
      api.ingestFormal(gLastSnap);
    }
    if (typeof api.attachDialog === "function") {
      api.attachDialog(gActiveSession.dialogId);
    }
    return true;
  }

  function getDiagnostics() {
    const apiDiagnostics = gActiveSession && gActiveSession.api ? gActiveSession.api.diagnostics() : {};
    return {
      activeSession: !!gActiveSession,
      stateSubscriptions: apiDiagnostics.stateSubscriptions || 0,
      errorSubscriptions: apiDiagnostics.errorSubscriptions || 0,
      activeTimers: apiDiagnostics.activeTimers || 0,
      dialogReferences: gActiveSession && gActiveSession.dialogId ? 1 : 0,
    };
  }

  function buildLayerStackActionHandlers() {
    if (typeof hq === "undefined" || !hq || typeof hq.EDAAction !== "function") {
      return null;
    }
    return hq.EDAAction(function (_app, runtime) {
      return {
        base: "LayerStackSetting",
        name: "Layer Stack",
        data: {},
        methods: {},
        lifecycles: {
          onStart: function () {
            if (!openLayerStackDialog(runtime || this.runtime, this)) {
              // 打开失败时同样结束动作，不能留下没有窗口可关闭的编辑模式。
              this.stopCurrentAction();
            }
          },
          onEnd: function () {
            closeActiveSession("action-end");
          },
        },
      };
    });
  }

  root.LayerStackApi = {
    protocolVersion: "t08b-formal-v1",
    getActiveDiagnostics: getDiagnostics,
  };

  if (typeof App === "function") {
    App({
      onAppInit: function () {
        gRuntime = this.runtime;
        // WebView：插件一加载就订 snapshot，避免 startLayerStack 先 publish 后订阅。
        ensureSnapSub(this.runtime);
      },
      lifecycles: {
        onWorkspaceInit: function () {
          ensureSnapSub(this.runtime || gRuntime);
          const handlers = buildLayerStackActionHandlers();
          if (!handlers) {
            console.error("[LayerStack] hq.EDAAction unavailable; LayerStackSetting not registered");
            return;
          }
          this.registerActionCommand(
            CMD_LAYER_STACK_OPEN,
            handlers,
            "Layer Stack",
            "Open the Layer Stack settings dialog with formal stack data"
          );
        },
      },
      onUnload: function () { closeActiveSession("plugin-unload"); },
    });
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      createLayerStackMockApi: createLayerStackMockApi,
      createLayerStackFormalApi: createLayerStackFormalApi,
      createLayerStackFormalBusApi: createLayerStackFormalBusApi,
      getDiagnostics: getDiagnostics,
      openLayerStackDialog: openLayerStackDialog,
      closeActiveSession: closeActiveSession,
    };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
