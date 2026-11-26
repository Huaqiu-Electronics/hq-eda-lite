import QtQuick 6.8
import QtQuick.Controls 2.15
import QtQuick.Layouts 6.8

Item {
    id: root
    anchors.fill: parent

    // qmllint disable unqualified
    property var physicalRowsSafe: (typeof physicalRows !== "undefined" && physicalRows) ? physicalRows : []
    property var systemRowsSafe: (typeof systemRows !== "undefined" && systemRows) ? systemRows : []
    // qmllint enable unqualified
    property string activeSchema: "physical"
    property string selectedRowId: ""

    function syncGrid() {
        if (!gridLoader.item)
            return
        gridLoader.item.schema = root.activeSchema
        gridLoader.item.rows = root.activeSchema === "physical" ? root.physicalRowsSafe : root.systemRowsSafe
        gridLoader.item.selectedRowId = root.selectedRowId
    }

    onActiveSchemaChanged: syncGrid()
    onPhysicalRowsSafeChanged: syncGrid()
    onSystemRowsSafeChanged: syncGrid()
    onSelectedRowIdChanged: syncGrid()

    implicitWidth: 1180
    implicitHeight: 680

    Rectangle {
        anchors.fill: parent
        color: "#171c23"
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: 14
        spacing: 10

        RowLayout {
            Layout.fillWidth: true
            spacing: 8

            Label {
                text: "Layer Stack Grid · Mock 只读验证"
                color: "#edf2f7"
                font.pixelSize: 18
                font.bold: true
            }

            Item { Layout.fillWidth: true }

            Label {
                text: "🔒 只读 · 单击任意单元格选择整行"
                color: "#b7c3d0"
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 8

            Button {
                text: "Physical · 12 列 · 100 行"
                checkable: true
                checked: root.activeSchema === "physical"
                onClicked: root.activeSchema = "physical"
            }
            Button {
                text: "System · 2 列"
                checkable: true
                checked: root.activeSchema === "system"
                onClicked: root.activeSchema = "system"
            }
            Label {
                text: root.activeSchema === "physical"
                    ? "当前：冻结层名称 / 系统 ID；主区 10 列可横向滚动"
                    : "当前：两列均为冻结区；无主表空白区域"
                color: "#b7c3d0"
                Layout.leftMargin: 8
            }
        }

        Item {
            id: gridHost
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.minimumWidth: 680
            Layout.minimumHeight: 380

            Loader {
                id: gridLoader
                anchors.fill: parent
                // 宿主为文本 QML 对话框提供插件 qml/ 目录 URL；不能依赖被缓存后的文档相对路径。
                // qmllint disable unqualified
                source: typeof __pcb_plugin_qml_dir_url !== "undefined" && __pcb_plugin_qml_dir_url
                    ? String(__pcb_plugin_qml_dir_url) + "LayerStackGrid.qml"
                    : ""
                // qmllint enable unqualified
                onLoaded: root.syncGrid()
                onStatusChanged: {
                    if (status === Loader.Error)
                        console.error("[LayerStackGridDemo] LayerStackGrid load failed: " + source)
                }
            }
        }

        Connections {
            target: gridLoader.item
            function onRowSelected(rowId) {
                root.selectedRowId = rowId;
                console.log("[LayerStackGridDemo] selectedRowId=" + rowId + " schema=" + root.activeSchema);
            }
        }

        Label {
            Layout.fillWidth: true
            text: root.selectedRowId.length ? "当前选中稳定行 ID：" + root.selectedRowId : "未选择行"
            color: "#b7c3d0"
            elide: Text.ElideRight
        }
    }
}
