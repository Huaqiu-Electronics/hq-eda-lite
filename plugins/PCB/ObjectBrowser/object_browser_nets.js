/**
 * @file object_browser_nets.js
 * @brief ObjectBrowser 网络树数据转换。
 */

function objectBrowserNetState(netRows, pinRows, trackRows, arcRows, viaRows, copperRows, data) {
  const netsById = Object.create(null);
  const netsByName = Object.create(null);
  const netIdsByName = Object.create(null);
  const netNodes = [];

  function ensureNet(netId, netName) {
    const normalizedName = String(netName || "").trim();
    let id = String(netId || "0");
    if ((id === "0" || !id) && normalizedName && netIdsByName[normalizedName]) {
      id = netIdsByName[normalizedName];
    }
    const noNet = id === "0" && !normalizedName;
    const name = noNet ? "No net" : normalizedName;
    const key = noNet ? "__no_net__" : (id !== "0" ? "net_" + id : "net_name_" + name);
    let node = id !== "0" ? netsById[id] : null;
    if (!node && name) {
      node = netsByName[name];
    }
    if (!node) {
      node = {
        id: key,
        rowId: id,
        nodeKind: "net",
        objectType: "net",
        rangeKey: key,
        title: name || String(netId || "Net"),
        children: [],
      };
      netNodes.push(node);
    }
    if (id !== "0") {
      netsById[id] = node;
    }
    if (name) {
      netsByName[name] = node;
    }
    return node;
  }

  netRows.forEach(function (row) {
    const netId = String(row.net_id || "0");
    const netName = String(row.net_name || "").trim();
    if (netId !== "0" && netName) {
      netIdsByName[netName] = netId;
    }
  });
  netRows.forEach(function (row) {
    ensureNet(row.net_id, row.net_name);
  });

  function addNetObject(row, type, priority, title, icon) {
    const netName = row.net_name || row.source_net_name || "";
    const normalizedName = String(netName || "").trim();
    const netId = row.net_row_id != null && String(row.net_row_id || "0") !== "0"
      ? row.net_row_id
      : (row.net_id != null && String(row.net_id || "0") !== "0"
        ? row.net_id
        : (normalizedName ? netIdsByName[normalizedName] : "0"));
    const node = ensureNet(netId, netName);
    const rowId = String(row.row_id || row.id || "");
    node.children.push({
      id: "net_object_" + type + "_" + rowId,
      rowId: rowId,
      title: String(title || type),
      icon: String(icon || ""),
      objectType: type,
      sortPriority: priority,
    });
  }

  pinRows.forEach(function (row) {
    const reference = String(row.component_reference || row.source_component || "").trim();
    const pinNumber = String(row.pin_number || "").trim();
    const title = reference && pinNumber
      ? reference + "." + pinNumber
      : (reference || pinNumber || "Pin");
    addNetObject(row, "pin", 0, title, "icons/pin.png");
  });
  trackRows.forEach(function (row) {
    addNetObject(row, "track", 1, "Track", "");
  });
  arcRows.forEach(function (row) {
    addNetObject(row, "track_arc", 1, "Track", "");
  });
  viaRows.forEach(function (row) {
    addNetObject(row, "via", 2, "Via", "");
  });
  copperRows.forEach(function (row) {
    addNetObject(row, "copper", 4, "Copper", "");
  });

  netNodes.sort(function (left, right) {
    return String(left.title || "").localeCompare(
      String(right.title || ""),
      undefined,
      { numeric: true, sensitivity: "base" }
    );
  });
  netNodes.forEach(function (node) {
    node.children.sort(function (left, right) {
      const priority = Number(left.sortPriority || 0) - Number(right.sortPriority || 0);
      return priority || String(left.title || "").localeCompare(
        String(right.title || ""),
        undefined,
        { numeric: true, sensitivity: "base" }
      );
    });
  });
  const treeSource = netNodes.filter(function (node) {
    return node.children.length > 0;
  });

  const typeSource = [{
    id: "all_nets",
    rangeKey: "__all_nets__",
    isAll: true,
    name: String(data.allNetsText || "<All Nets>"),
    count: netNodes.length,
  }];
  netNodes.forEach(function (node, index) {
    typeSource.push({
      id: "net_type_" + String(index + 1),
      rangeKey: node.rangeKey,
      isAll: false,
      name: node.title,
      count: 1,
    });
  });

  const typeRows = typeSource.filter(function (row) {
    return objectBrowserMatch(row.name, data.netTypeSearch);
  });
  let selectedKey = String(data.selectedNetKey || "");
  const selectedExists = selectedKey.indexOf("__all_") === 0 || netNodes.some(function (node) {
    return node.rangeKey === selectedKey;
  });
  if (!selectedExists) {
    selectedKey = "";
  }
  const allSelected = selectedKey.indexOf("__all_") === 0;
  const visibleTree = selectedKey ? treeSource.filter(function (node) {
    return allSelected || node.rangeKey === selectedKey;
  }).map(function (node) {
    const parentMatches = objectBrowserMatch(node.title, data.netNameSearch);
    const children = objectBrowserArray(node.children).filter(function (child) {
      return parentMatches || objectBrowserMatch(child.title, data.netNameSearch);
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
    netTypeSource: typeSource,
    netTypeRows: typeRows,
    netTreeSource: treeSource,
    netTree: visibleTree,
    selectedNetKey: selectedKey,
    netTypesTitle: countedTitle(visibleTypeCount, data.netTypesLabel),
    netsTitle: countedTitle(visibleTree.length, data.netsLabel),
  };
}

