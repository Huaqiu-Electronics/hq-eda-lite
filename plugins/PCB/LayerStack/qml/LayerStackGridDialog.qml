import QtQuick 6.8
import QtQuick.Controls 2.15
import QtQuick.Layouts 6.8

Item {
    id: root
    width: 1180
    height: 700

    property var physicalRows: (typeof layerStackGridPhysicalRows !== "undefined" && layerStackGridPhysicalRows) ? layerStackGridPhysicalRows : []
    property var systemRows: (typeof layerStackGridSystemRows !== "undefined" && layerStackGridSystemRows) ? layerStackGridSystemRows : []
    property string pageType: (typeof layerStackGridPageType !== "undefined" && layerStackGridPageType) ? String(layerStackGridPageType) : "physical"
    property string selectedNodeId: (typeof layerStackGridSelectedNodeId !== "undefined" && layerStackGridSelectedNodeId) ? String(layerStackGridSelectedNodeId) : ""
    property var selectedNodeIds: (typeof layerStackGridSelectedNodeIds !== "undefined" && layerStackGridSelectedNodeIds)
        ? layerStackGridSelectedNodeIds : (selectedNodeId.length ? [selectedNodeId] : [])
    property var gridTheme: ({
        surface: $e.s("color.window", "#ffffff"),
        text: $e.s("color.text", "#18212b"),
        mutedText: $e.s("color.textMuted", "#5f6873"),
        border: $e.s("color.border", "#b8c0c8"),
        header: $e.s("color.panel", "#e8edf2"),
        selection: $e.s("color.accentBg", "#cfe3f6"),
        focus: $e.s("color.accentBorder", "#165d9c"),
        conductor: "#e53935",
        dielectric: "#2e7d32",
        onAccent: "#ffffff",
        fpc: $e.s("color.secondary", "#7152a3")
    })

    function activeRows() {
        return pageType === "system" ? systemRows : physicalRows
    }

    function pluginGridSourceUrl() {
        if (typeof __pcb_plugin_qml_dir_url !== "undefined" && __pcb_plugin_qml_dir_url) {
            var qmlDirectoryUrl = String(__pcb_plugin_qml_dir_url)
            if (!qmlDirectoryUrl.endsWith("/"))
                qmlDirectoryUrl += "/"
            return qmlDirectoryUrl + "LayerStackGrid.qml"
        }

        if (typeof __pcb_plugin_root !== "undefined" && __pcb_plugin_root) {
            var pluginRootPath = String(__pcb_plugin_root).replace(/\\/g, "/")
            if (!pluginRootPath.startsWith("file:"))
                pluginRootPath = "file:///" + pluginRootPath
            if (!pluginRootPath.endsWith("/"))
                pluginRootPath += "/"
            return pluginRootPath + "qml/LayerStackGrid.qml"
        }

        return ""
    }

    function syncGrid() {
        if (!gridLoader.item)
            return
        gridLoader.item.pageType = root.pageType
        gridLoader.item.rows = root.activeRows()
        gridLoader.item.selectedNodeIds = root.selectedNodeIds
        gridLoader.item.theme = root.gridTheme
    }

    onPageTypeChanged: syncGrid()
    onPhysicalRowsChanged: syncGrid()
    onSystemRowsChanged: syncGrid()
    onSelectedNodeIdChanged: syncGrid()
    onSelectedNodeIdsChanged: syncGrid()

    Rectangle {
        anchors.fill: parent
        color: root.gridTheme.surface
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: 14
        spacing: 10

        RowLayout {
            Layout.fillWidth: true
            Text {
                text: "Layer Stack · Mock · 只读 Grid"
                color: root.gridTheme.text
                font.pixelSize: 18
                font.bold: true
            }
            Item { Layout.fillWidth: true }
            Text {
                text: "🔒 只读；单击任一侧单元格选择稳定 nodeId"
                color: root.gridTheme.mutedText
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 8
            Button {
                text: "Physical · 12 列"
                checkable: true
                checked: root.pageType === "physical"
                onClicked: root.pageType = "physical"
            }
            Button {
                text: "System · 2 列"
                checkable: true
                checked: root.pageType === "system"
                onClicked: root.pageType = "system"
            }
            Text {
                Layout.leftMargin: 8
                color: root.gridTheme.mutedText
                text: root.pageType === "physical"
                    ? "冻结 Layer Name / System ID；主区保留横向滚动。"
                    : "System 不创建主区列。"
            }
        }

        Item {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.minimumWidth: 680
            Layout.minimumHeight: 380

            Loader {
                id: gridLoader
                anchors.fill: parent
                source: root.pluginGridSourceUrl()
                onLoaded: root.syncGrid()
                onStatusChanged: {
                    if (status === Loader.Error)
                        console.error("[LayerStackGrid] component load failed: " + source)
                }
            }

            Text {
                anchors.centerIn: parent
                visible: gridLoader.status === Loader.Error || gridLoader.source.toString().length === 0
                color: root.gridTheme.mutedText
                text: gridLoader.status === Loader.Error
                    ? "LayerStackGrid 加载失败，请查看运行日志。"
                    : "LayerStackGrid 缺少插件 QML 路径。"
            }
        }

        Text {
            Layout.fillWidth: true
            color: root.gridTheme.mutedText
            elide: Text.ElideRight
            text: root.selectedNodeId.length
                ? "同步选择 nodeId: " + root.selectedNodeId + " · 行数: " + root.activeRows().length
                : "尚未选择行 · 行数: " + root.activeRows().length
        }
    }

    Connections {
        target: gridLoader.item
        function onRowSelected(nodeId) {
            const endpoints = nodeId.startsWith("[") ? JSON.parse(nodeId) : [nodeId]
            $d.postEvent("layer_stack_grid.select", JSON.stringify({
                nodeId: endpoints[0], lastNodeId: endpoints[1] || "", tab: root.pageType
            }))
        }
    }
}
