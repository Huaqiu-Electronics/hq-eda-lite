/**
 * @file object_browser_padstacks.js
 * @brief ObjectBrowser 焊盘栈三级数据转换。
 */

function objectBrowserPadstackState(componentRows, pinRows, viaRows, definitionRows, data) {
  const componentRefs = Object.create(null);
  componentRows.forEach(function (row) {
    componentRefs[String(row.component_id || "")] = String(
      row.reference || row.instance_name || row.component_id || ""
    );
  });
  const definitionsById = Object.create(null);
  const definitionsByName = Object.create(null);
  definitionRows.forEach(function (row) {
    const id = String(row.id || "");
    const name = String(row.padstack_name || "").trim();
    definitionsById[id] = row;
    if (name) {
      definitionsByName[name] = row;
    }
  });

  const categories = [
    { id: "padstack_type_all", key: "__all_padstacks__", name: String(data.allText || "All") },
    { id: "padstack_type_through_pin", key: "through", name: String(data.throughPinText || "Through pin") },
    { id: "padstack_type_smd_pin", key: "smd", name: String(data.smdPinText || "SMD pin") },
    { id: "padstack_type_testpoint", key: "testpoint", name: String(data.testpointText || "Testpoint") },
    { id: "padstack_type_via", key: "via", name: String(data.viaText || "Via") },
    { id: "padstack_type_mechanical", key: "mechanical", name: String(data.mechanicalText || "Mechanical") },
    { id: "padstack_type_tooling", key: "tooling", name: String(data.toolingText || "Tooling") },
    { id: "padstack_type_mounting", key: "mounting", name: String(data.mountingText || "Mounting") },
    { id: "padstack_type_fiducial", key: "fiducial", name: String(data.fiducialText || "Fiducial") },
    { id: "padstack_type_bond_finger", key: "bond_finger", name: String(data.bondFingerText || "Bond finger") },
    { id: "padstack_type_die_pad", key: "die_pad", name: String(data.diePadText || "Die pad") },
  ];
  const instancesByCategory = Object.create(null);
  categories.forEach(function (category) {
    instancesByCategory[category.key] = [];
  });

  function trueValue(value) {
    const textValue = String(value == null ? "" : value).trim().toLowerCase();
    return value === true || textValue === "1" || textValue === "true" || textValue === "yes";
  }

  function categoryKey(row, definition, fallback) {
    if (trueValue(row.is_test_point)) {
      return "testpoint";
    }
    const usage = String(definition && definition.usage_raw || "")
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, "_");
    if (usage === "THRU_PIN" || usage === "THROUGH_PIN") {
      return "through";
    }
    if (usage === "SMD_PIN") {
      return "smd";
    }
    if (usage === "VIA" || usage === "BB_VIA" || usage === "MICRO_VIA") {
      return "via";
    }
    if (usage === "TOOLING_HOLE") {
      return "tooling";
    }
    if (usage === "MOUNTING_HOLE") {
      return "mounting";
    }
    if (usage === "FIDUCIAL") {
      return "fiducial";
    }
    if (usage === "BOND_FINGER") {
      return "bond_finger";
    }
    if (usage === "DIE_PAD") {
      return "die_pad";
    }
    if (usage === "MECHANICAL_HOLE" || usage === "SLOT" || trueValue(row.is_mechanical)) {
      return "mechanical";
    }
    const objectType = Number(row.padstack_object_type || (definition && definition.object_type) || 0);
    if (objectType === 1) {
      return "smd";
    }
    if (objectType === 2) {
      return "through";
    }
    return fallback || "through";
  }

  function addInstance(category, modelName, instanceName, rowId, objectType) {
    const model = String(modelName || rowId || "<Unknown>").trim() || "<Unknown>";
    const instance = {
      rowId: String(rowId || ""),
      objectType: String(objectType || ""),
      name: String(instanceName || rowId || model),
      modelName: model,
    };
    instancesByCategory.__all_padstacks__.push(instance);
    instancesByCategory[category].push(instance);
  }

  pinRows.forEach(function (row) {
    const componentId = String(row.component_id || "");
    const reference = componentRefs[componentId] || componentId;
    const pinNumber = String(row.pin_number || row.pin_name || row.pin_id || "");
    const modelName = String(row.padstack_name || pinNumber || "<Unknown>");
    const definition = definitionsByName[modelName];
    addInstance(
      categoryKey(row, definition, "through"),
      modelName,
      reference && pinNumber ? reference + "." + pinNumber : (reference || pinNumber),
      row.pin_id,
      "pin"
    );
  });
  viaRows.forEach(function (row) {
    const definition = definitionsById[String(row.definition_row_id || "")]
      || definitionsByName[String(row.padstack_name || "")];
    const rowId = String(row.row_id || "");
    const modelName = String(
      row.padstack_name || (definition && definition.padstack_name) || row.via_name || rowId
    );
    const viaName = String(row.via_name || "").trim();
    addInstance(
      categoryKey(row, definition, "via"),
      modelName,
      viaName ? viaName + " [" + rowId + "]" : "Via " + rowId,
      rowId,
      "via"
    );
  });

  const typeSource = categories.map(function (category) {
    return {
      id: category.id,
      rangeKey: category.key,
      isAll: category.key === "__all_padstacks__",
      name: category.name,
      count: instancesByCategory[category.key].length,
    };
  });
  const padstackSource = [];
  const padstackInstanceSource = [];
  categories.forEach(function (category, categoryIndex) {
    const models = Object.create(null);
    instancesByCategory[category.key].forEach(function (instance) {
      if (!models[instance.modelName]) {
        models[instance.modelName] = [];
      }
      models[instance.modelName].push(instance);
    });
    Object.keys(models).sort(function (left, right) {
      return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
    }).forEach(function (modelName, modelIndex) {
      const padstackKey = "padstack_" + String(categoryIndex) + "_" + String(modelIndex);
      const instances = models[modelName].slice().sort(function (left, right) {
        return String(left.name).localeCompare(
          String(right.name),
          undefined,
          { numeric: true, sensitivity: "base" }
        );
      });
      padstackSource.push({
        id: padstackKey,
        rangeKey: category.key,
        name: modelName,
        count: instances.length,
      });
      instances.forEach(function (instance, instanceIndex) {
        padstackInstanceSource.push({
          id: padstackKey + "_instance_" + String(instanceIndex + 1),
          padstackKey: padstackKey,
          rowId: instance.rowId,
          objectType: instance.objectType,
          index: instanceIndex + 1,
          name: instance.name,
        });
      });
    });
  });

  const typeRows = typeSource.filter(function (row) {
    return objectBrowserMatch(row.name, data.padstackTypeSearch);
  });
  let selectedType = String(data.selectedPadTypeKey || "");
  if (!typeSource.some(function (row) { return row.rangeKey === selectedType; })) {
    selectedType = "";
  }
  const padstackRows = selectedType ? padstackSource.filter(function (row) {
    return row.rangeKey === selectedType && objectBrowserMatch(row.name, data.padstackNameSearch);
  }) : [];
  let selectedPadstack = String(data.selectedPadstackKey || "");
  if (!padstackRows.some(function (row) { return row.id === selectedPadstack; })) {
    selectedPadstack = "";
  }
  const instanceRows = selectedPadstack ? padstackInstanceSource.filter(function (row) {
    return row.padstackKey === selectedPadstack && objectBrowserMatch(row.name, data.padstackInstanceSearch);
  }) : [];
  const visibleTypeCount = typeRows.filter(function (row) {
    return row.isAll !== true;
  }).length;

  return {
    padstackTypeSource: typeSource,
    padstackTypeRows: typeRows,
    padstackSource: padstackSource,
    padstackRows: padstackRows,
    padstackInstanceSource: padstackInstanceSource,
    padstackInstanceRows: instanceRows,
    selectedPadTypeKey: selectedType,
    selectedPadstackKey: selectedPadstack,
    padstackTypesTitle: countedTitle(visibleTypeCount, data.padstackTypesLabel),
    padstacksTitle: countedTitle(padstackRows.length, data.padstacksLabel),
    padstackInstancesTitle: countedTitle(instanceRows.length, data.instancesLabel),
  };
}

