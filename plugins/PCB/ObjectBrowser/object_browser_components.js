/**
 * @file object_browser_components.js
 * @brief ObjectBrowser 器件与封装数据转换。
 */

function objectBrowserMatch(value, query) {
  const keyword = String(query || "").trim().toLowerCase();
  return !keyword || String(value || "").toLowerCase().indexOf(keyword) >= 0;
}

function objectBrowserComponentState(rows, pinRows, data) {
  const sortedRows = rows.slice().sort(function (left, right) {
    const packageCompare = String(left.package_name || "").localeCompare(String(right.package_name || ""));
    return packageCompare || String(left.reference || "").localeCompare(String(right.reference || ""));
  });
  const groups = [];
  const groupByName = Object.create(null);
  const pinsByComponent = Object.create(null);
  pinRows.forEach(function (pin) {
    const componentId = String(pin.component_id || "");
    if (!pinsByComponent[componentId]) {
      pinsByComponent[componentId] = [];
    }
    pinsByComponent[componentId].push(pin);
  });
  Object.keys(pinsByComponent).forEach(function (componentId) {
    pinsByComponent[componentId].sort(function (left, right) {
      return String(left.pin_number || "").localeCompare(
        String(right.pin_number || ""),
        undefined,
        { numeric: true, sensitivity: "base" }
      );
    });
  });
  sortedRows.forEach(function (row) {
    const packageName = String(row.package_name || "<Unknown>");
    let group = groupByName[packageName];
    if (!group) {
      group = {
        name: packageName,
        children: [],
      };
      groupByName[packageName] = group;
      groups.push(group);
    }
    const componentId = String(row.component_id || "");
    const reference = String(row.reference || row.instance_name || componentId);
    const pinChildren = (pinsByComponent[componentId] || []).map(function (pin) {
      const pinId = String(pin.pin_id || "");
      const pinNumber = String(pin.pin_number || pin.pin_name || pinId);
      const netName = String(pin.net_name || "");
      return {
        id: "component_pin_" + pinId,
        rowId: pinId,
        nodeKind: "componentPin",
        objectType: "pin",
        title: reference + "." + pinNumber + (netName ? "(" + netName + ")" : ""),
        icon: "icons/pin.png",
        pinNumber: pinNumber,
        pinName: String(pin.pin_name || ""),
        netId: String(pin.net_id || "0"),
        netName: netName,
      };
    });
    group.children.push({
      id: "component_" + componentId,
      rowId: componentId,
      nodeKind: "component",
      objectType: "component",
      rangeKey: packageName,
      title: reference,
      children: pinChildren,
      revision: String(row.revision || "0"),
      placed: String(row.placed_flag || "0") === "1",
      footprintName: String(row.footprint_name || ""),
      symbolDefId: String(row.symbol_def_id || "0"),
    });
  });

  const typeSource = [{
    id: "all_components",
    rangeKey: "__all_components__",
    isAll: true,
    name: String(data.allComponentsText || "<All Components>"),
    count: sortedRows.length,
  }];
  const treeSource = [];
  groups.forEach(function (group, index) {
    typeSource.push({
      id: "component_type_" + String(index + 1),
      rangeKey: group.name,
      isAll: false,
      name: group.name,
      count: group.children.length,
    });
    group.children.forEach(function (component) {
      treeSource.push(component);
    });
  });

  const typeRows = typeSource.filter(function (row) {
    return objectBrowserMatch(row.name, data.componentTypeSearch);
  });
  let selectedKey = String(data.selectedComponentKey || "");
  const selectedExists = selectedKey.indexOf("__all_") === 0 || groups.some(function (group) {
    return group.name === selectedKey;
  });
  if (!selectedExists) {
    selectedKey = "";
  }
  const allSelected = selectedKey.indexOf("__all_") === 0;
  const visibleTree = selectedKey ? treeSource.filter(function (node) {
    return allSelected || node.rangeKey === selectedKey;
  }).map(function (node) {
    const parentMatches = objectBrowserMatch(node.title, data.componentNameSearch);
    const children = objectBrowserArray(node.children).filter(function (child) {
      return parentMatches || objectBrowserMatch(child.title, data.componentNameSearch);
    });
    return parentMatches || children.length
      ? Object.assign({}, node, { children: children })
      : null;
  }).filter(function (node) {
    return !!node;
  }) : [];
  const visibleTypeCount = typeRows.filter(function (row) {
    return row.isAll !== true;
  }).length;
  const visibleComponentCount = visibleTree.length;
  const revision = sortedRows.length ? String(sortedRows[0].revision || "0") : "0";

  return {
    componentTypeSource: typeSource,
    componentTypeRows: typeRows,
    componentTreeSource: treeSource,
    componentTree: visibleTree,
    selectedComponentKey: selectedKey,
    componentTypesTitle: countedTitle(visibleTypeCount, data.componentTypesLabel),
    componentsTitle: countedTitle(visibleComponentCount, data.componentsLabel),
    componentDataRevision: revision,
    statusText: sortedRows.length ? "" : "No open project or no components.",
  };
}

function objectBrowserFootprintState(rows, componentNodes, data) {
  const nodesByComponent = Object.create(null);
  componentNodes.forEach(function (node) {
    nodesByComponent[String(node.rowId || "")] = node;
  });
  const sortedRows = rows.slice().sort(function (left, right) {
    const footprintCompare = String(left.footprint_name || "").localeCompare(
      String(right.footprint_name || "")
    );
    return footprintCompare || String(left.reference || "").localeCompare(String(right.reference || ""));
  });
  const groups = [];
  const groupByName = Object.create(null);
  sortedRows.forEach(function (row) {
    const footprintName = String(row.footprint_name || "<Unknown>");
    let group = groupByName[footprintName];
    if (!group) {
      group = {
        name: footprintName,
        children: [],
      };
      groupByName[footprintName] = group;
      groups.push(group);
    }
    const componentId = String(row.component_id || "");
    const component = nodesByComponent[componentId];
    if (component) {
      group.children.push(Object.assign({}, component, {
        rangeKey: footprintName,
      }));
    }
  });

  const typeSource = [{
    id: "all_footprints",
    rangeKey: "__all_footprints__",
    isAll: true,
    name: String(data.allFootprintsText || "<All Footprints>"),
    count: sortedRows.length,
  }];
  const treeSource = [];
  groups.forEach(function (group, index) {
    typeSource.push({
      id: "footprint_type_" + String(index + 1),
      rangeKey: group.name,
      isAll: false,
      name: group.name,
      count: group.children.length,
    });
    group.children.forEach(function (component) {
      treeSource.push(component);
    });
  });

  const typeRows = typeSource.filter(function (row) {
    return objectBrowserMatch(row.name, data.footprintTypeSearch);
  });
  let selectedKey = String(data.selectedFootprintKey || "");
  const selectedExists = selectedKey.indexOf("__all_") === 0 || groups.some(function (group) {
    return group.name === selectedKey;
  });
  if (!selectedExists) {
    selectedKey = "";
  }
  const allSelected = selectedKey.indexOf("__all_") === 0;
  const visibleTree = selectedKey ? treeSource.filter(function (node) {
    return allSelected || node.rangeKey === selectedKey;
  }).map(function (node) {
    const parentMatches = objectBrowserMatch(node.title, data.footprintNameSearch);
    const children = objectBrowserArray(node.children).filter(function (child) {
      return parentMatches || objectBrowserMatch(child.title, data.footprintNameSearch);
    });
    return parentMatches || children.length
      ? Object.assign({}, node, { children: children })
      : null;
  }).filter(function (node) {
    return !!node;
  }) : [];
  const visibleTypeCount = typeRows.filter(function (row) {
    return row.isAll !== true;
  }).length;

  return {
    footprintTypeSource: typeSource,
    footprintTypeRows: typeRows,
    footprintTreeSource: treeSource,
    footprintTree: visibleTree,
    selectedFootprintKey: selectedKey,
    footprintTypesTitle: countedTitle(visibleTypeCount, data.footprintTypesLabel),
    footprintsTitle: countedTitle(visibleTree.length, data.footprintsLabel),
  };
}

