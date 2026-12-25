pragma ComponentBehavior: Bound

import QtQuick 6.8
import QtQuick.Controls 2.15
import QtQuick.Controls.Basic as Basic

/**
 * Layer Stack 高密度表格。
 *
 * 组件仅消费快照行数据和稳定节点标识；不会推断层叠领域规则，也不会发起编辑、保存或草稿写回。
 */
Item {
    id: root

    /** 当前页面类型，仅接受 physical 或 system。 */
    property string pageType: "physical"
    /** 当前页面的只读行快照；每行必须提供稳定的 nodeId。 */
    property var rows: []
    // 选行和提交都会返回新的行数组。表格只跟踪行数，行内容仍由各行的 rowData 读取。
    // 同行数快照不重建鼠标区域和输入框，双击的两次按下可落在同一个单元格。
    readonly property int gridRowCount: safeRows().length
    /** 当前选择的稳定节点标识集合；由宿主快照提供，支持后续多选删除。 */
    property var selectedNodeIds: []
    /** 宿主主题 token；键为 surface、text、mutedText、border、header、selection、hover、focus、conductor、dielectric、onAccent、fpc。 */
    property var theme: ({})
    /** 当前宿主配色方案；正式页面通过 HQSS 变量传入，light 时使用 New Project 对齐的浅色 token。 */
    property string colorScheme: "dark"
    /** 表体与表头共享的行高，单位为逻辑像素。 */
    property int rowHeight: 30
    /**
     * 是否允许编辑厚度等材料字段。
     * 宿主以字符串 "true"/"false" 注入（qml-loader 仅支持 prop-string / prop-list）。
     */
    property string editEnabled: "false"

    /** 单击发送节点 ID，拖选发送包含两个端点 ID 的 JSON 数组。 */
    signal rowSelected(string nodeId)
    /** 拖选中的首末行下标，-1 表示使用宿主已确认的选择。 */
    property int dragStart: -1
    property int dragEnd: -1
    // 旧单元格提交和选行分别回传快照，期间按节点身份保留本次选区。
    property var pendingSelection: []
    property string selectionError: ""
    onPageTypeChanged: {
        dragStart = -1
        pendingSelection = []
    }
    onSelectionErrorChanged: {
        if (selectionError.length)
            pendingSelection = []
    }
    onSelectedNodeIdsChanged: {
        if (pendingSelection.length && selectionMatches(pendingSelection))
            pendingSelection = []
    }

    /** 当前正在编辑的输入框，冻结区和滚动区共用。 */
    property Item activeCellEditor: null

    // 厚度允许零、小数和科学计数法。单位换算及当前工程单位的匹配仍由宿主负责。
    RegularExpressionValidator {
        id: thicknessValidator
        regularExpression: /^\s*\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:\s*(?:mm|mil|in|um|cm|dbu))?\s*$/i
    }

    // 电气参数不带长度单位，保留铜电导率常用的 5.8e7 等写法。
    RegularExpressionValidator {
        id: electricalValidator
        regularExpression: /^\s*\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/
    }

    /** 页面请求检查是否有未保存修改时，用此序号触发当前编辑框提交草稿。 */
    property string closeEditToken: ""
    /** 提交事件发出后回传相同序号，让页面等待草稿更新。 */
    signal closeEditFinished(string token)
    onCloseEditTokenChanged: {
        if (!closeEditToken || closeEditToken === "0")
            return
        if (activeCellEditor)
            activeCellEditor.finishEdit(true)
        closeEditFinished(closeEditToken)
    }
    /**
     * 可写字段提交后发出 JSON 载荷。
     * 载荷形如 {"nodeId":"...","field":"thickness","value":"..."}；
     * 经 qml-loader 窄约定落入页面事件 detail.nodeId。
     */
    signal cellEdited(string payload)

    readonly property bool physicalPage: pageType === "physical"
    readonly property bool fieldsWritable: editEnabled === "true" || editEnabled === "1"
    readonly property var editableFieldKeys: [
        "name",
        "thickness",
        "material",
        "conductivity",
        "dielectricConstant",
        "lossTangent"
    ]
    readonly property var frozenColumns: [
        { title: "Layer Name", key: "name", width: 180 },
        { title: "System ID", key: "systemId", width: 132 }
    ]
    readonly property var physicalColumns: [
        { title: "Layer Name", key: "name", width: 180 },
        { title: "System ID", key: "systemId", width: 132 },
        { title: "Type", key: "type", width: 132 },
        { title: "Unused pin suppression", key: "unusedPinSuppression", width: 174 },
        { title: "Unused via suppression", key: "unusedViaSuppression", width: 174 },
        { title: "Function", key: "function", width: 130 },
        { title: "FPC layer", key: "fpcLayer", width: 116 },
        { title: "Thickness", key: "thickness", width: 118 },
        { title: "Material", key: "material", width: 150 },
        { title: "Conductivity", key: "conductivity", width: 132 },
        { title: "Dielectric Constant", key: "dielectricConstant", width: 164 },
        { title: "Loss Tangent", key: "lossTangent", width: 124 }
    ]

    readonly property int frozenWidth: frozenColumns[0].width + frozenColumns[1].width
    readonly property int mainWidth: physicalColumns.slice(2).reduce(function(total, column) {
        return total + column.width
    }, 0)
    /** Physical 页表体下方水平滚动条轨道高度，单位为逻辑像素。 */
    readonly property int hBarHeight: 10

    clip: true
    implicitWidth: 703
    // 与正式页表格容器保持相同高度，Loader 按隐式尺寸布局时也将滚动条延伸到面板底部。
    implicitHeight: 400

    /** 深色表格统一配色，冻结区、滚动区和编辑文字共用，避免各单元格混用浅色回退值。 */
    readonly property var darkTheme: ({
        surface: "#2e2e2e",
        text: "#e3e3e3",
        mutedText: "#a9a9a9",
        border: "#262626",
        header: "#434343",
        selection: "#444f5e",
        hover: "#3b3b3b",
        focus: "#3295e6",
        conductor: "#ca8a04",
        dielectric: "#087b08",
        onAccent: "#ffffff",
        fpc: "#7152a3"
    })

    readonly property var lightTheme: ({
        surface: "#f8f8f8",
        text: "#383838",
        mutedText: "#808080",
        border: "#d6dde9",
        header: "#d5ddeb",
        selection: "#b6d7f2",
        hover: "#cad4e8",
        focus: "#3295e6",
        conductor: "#a95f00",
        dielectric: "#287a4e",
        fpc: "#7152a3"
    })

    /**
     * 返回指定颜色 token，优先使用调用方显式提供的 token，其次按当前主题选择内建配色。
     * @param name 颜色 token 名称。
     * @param fallback 当前主题未定义该 token 时使用的回退色。
     * @return 可被 QML 颜色属性使用的颜色字符串。
     */
    function token(name, fallback) {
        if (theme && theme[name] !== undefined)
            return theme[name]
        if (colorScheme === "light" && lightTheme[name] !== undefined)
            return lightTheme[name]
        if (colorScheme !== "light" && darkTheme[name] !== undefined)
            return darkTheme[name]
        return fallback
    }

    function safeRows() {
        return rows && rows.length !== undefined ? rows : []
    }

    function nodeIdFor(row) {
        if (!row)
            return ""
        return String(row.nodeId !== undefined ? row.nodeId : (row.id !== undefined ? row.id : ""))
    }

    /** 宿主对正向和反向拖选均按从上到下的顺序返回节点。 */
    function selectionMatches(ids) {
        if (!selectedNodeIds || selectedNodeIds.length !== ids.length)
            return false
        for (let i = 0; i < ids.length; ++i) {
            if (selectedNodeIds[i] !== ids[i])
                return false
        }
        return true
    }

    function isNodeSelected(row, index) {
        if (dragStart >= 0)
            return index >= Math.min(dragStart, dragEnd) && index <= Math.max(dragStart, dragEnd)
        const nodeId = nodeIdFor(row)
        const ids = pendingSelection.length ? pendingSelection : selectedNodeIds
        return nodeId.length > 0 && !!ids && ids.indexOf(nodeId) >= 0
    }

    function layerKind(row) {
        const type = String(row && row.type || "").toLowerCase()
        if (type === "conductor")
            return "conductor"
        if (type === "dielectric")
            return "dielectric"
        return "other"
    }

    function displayText(row, key) {
        if (!row)
            return ""
        if (key === "systemId")
            return String(row.systemId || "—")
        if (key === "type")
            return String(row.type || "Unknown")
        if (key === "fpcLayer") {
            const raw = String(row.fpcLayer || "").trim().toLowerCase()
            return (raw === "yes" || raw === "1" || raw === "true") ? "Yes" : "No"
        }
        if (key === "unusedPinSuppression" || key === "unusedViaSuppression")
            return ""
        const value = row[key]
        return value === undefined || value === null || value === "" ? "—" : String(value)
    }

    /**
     * System ID 列按层类型整格着色；深色主题导体橙、介质绿，其余使用表格背景。
     * @param {*} row 行数据。
     * @param {string} key 列键。
     * @param {bool} selected 行是否选中。
     * @return 单元格背景色。
     */
    function cellFill(row, key, selected) {
        if (selected)
            return token("selection", "#cfe3f6")
        if (key === "systemId") {
            const kind = layerKind(row)
            if (kind === "conductor")
                return token("conductor", "#e53935")
            if (kind === "dielectric")
                return token("dielectric", "#2e7d32")
        }
        return token("surface", "#ffffff")
    }

    /**
     * 着色底上的文字使用浅色，其余使用当前主题正文色。
     * @param {*} row 行数据。
     * @param {string} key 列键。
     * @param {bool} selected 行是否选中。
     * @return 文字颜色。
     */
    function cellTextColor(row, key, selected) {
        if (!selected && key === "systemId") {
            const kind = layerKind(row)
            if (kind === "conductor" || kind === "dielectric")
                return token("onAccent", "#ffffff")
        }
        return token("text", "#18212b")
    }

    function cellAccent(row, key) {
        if (key === "fpcLayer" && String(row && row.fpcLayer || "").toLowerCase() === "yes")
            return token("fpc", "#7152a3")
        return "transparent"
    }

    /** 结束拖选并提交两个端点，连续范围由宿主按有序草稿重建。 */
    function finishSelection() {
        const rowsNow = safeRows()
        const first = nodeIdFor(rowsNow[dragStart])
        const last = nodeIdFor(rowsNow[dragEnd])
        if (!first.length || !last.length) {
            dragStart = -1
            return
        }
        // 在撤掉拖选色之前接管显示，双击的第二次按下也不会露出旧行。
        const ids = []
        for (let i = Math.min(dragStart, dragEnd); i <= Math.max(dragStart, dragEnd); ++i)
            ids.push(nodeIdFor(rowsNow[i]))
        pendingSelection = selectionMatches(ids) ? [] : ids
        dragStart = -1
        // 同一个 TableView 的焦点域可能仍指向旧输入框，选行前显式结束编辑。
        if (activeCellEditor)
            activeCellEditor.finishEdit(true)
        rowSelected(first === last ? first : JSON.stringify([first, last]))
    }

    component RangeArea: MouseArea {
        id: rangeArea
        required property int layerIndex
        required property TableView table
        // 鼠标左键拖动选择，滚轮和滚动条继续由 TableView 处理。
        preventStealing: true
        onPressed: {
            root.dragEnd = rangeArea.layerIndex
            root.dragStart = rangeArea.layerIndex
        }
        onPositionChanged: function(mouse) {
            if (root.dragStart < 0)
                return
            const tableY = mapToItem(rangeArea.table, 0, mouse.y).y
            const visibleY = Math.max(0, Math.min(rangeArea.table.height - 1, tableY))
            const row = rangeArea.layerIndex + Math.floor((mouse.y + visibleY - tableY) / root.rowHeight)
            root.dragEnd = Math.max(0, Math.min(root.safeRows().length - 1, row))
        }
        onReleased: {
            if (root.dragStart < 0)
                return
            root.finishSelection()
            rangeArea.table.forceActiveFocus()
        }
        onCanceled: root.dragStart = -1
    }

    /**
     * 判断原始字段值是否为占位横杠。
     * @param {*} value 行字段原始值。
     * @return {bool} 空或横杠占位时为 true。
     */
    function isDashValue(value) {
        const text = String(value === undefined || value === null ? "" : value).trim()
        return text.length === 0
                || text === "—"
                || text === "-"
                || text === "–"
                || text === "﹣"
                || text.toLowerCase() === "n/a"
    }

    /**
     * 判断单元格是否允许就地编辑。
     * @param {*} row 行数据。
     * @param {string} key 列键。
     * @return {bool} 可写时为 true。
     */
    function canEditCell(row, key) {
        if (!root.fieldsWritable)
            return false
        if (root.editableFieldKeys.indexOf(key) < 0)
            return false
        if (!row)
            return false
        // 改名权限按页签独立于增删权限和无盘工艺开关。
        if (key === "name")
            return root.physicalPage ? row.nameEditable === true : row.editable === true
        return root.physicalPage
    }

    /**
     * 可写字段的编辑框展示文本（不把真实值替换成横杠）。
     * @param {*} row 行数据。
     * @param {string} key 列键。
     * @return {string} 编辑用文本。
     */
    function editText(row, key) {
        if (!row)
            return ""
        const value = row[key]
        return value === undefined || value === null ? "" : String(value)
    }

    /**
     * 提交可写字段修改；值为横杠或未变化时忽略。
     * @param {*} row 行数据。
     * @param {string} key 列键。
     * @param {string} value 用户输入。
     * @return 无。
     */
    function commitCellEdit(row, key, value) {
        if (!canEditCell(row, key))
            return
        const nodeId = nodeIdFor(row)
        if (!nodeId.length)
            return
        const next = String(value === undefined || value === null ? "" : value).trim()
        if (key !== "material" && isDashValue(next))
            return
        const previous = editText(row, key).trim()
        if (next === previous)
            return
        cellEdited(JSON.stringify({
            nodeId: nodeId,
            field: key,
            value: next
        }))
    }

    // 与新建工程的 select 对齐：20px 行高、单箭头和贴合输入框的实色列表。
    component LayerChoice: Basic.ComboBox {
        id: combo
        required property var layerRow
        required property string field
        required property var choices
        readonly property bool light: root.colorScheme === "light"
        readonly property color ink: light ? "#383838" : "#e3e3e3"
        readonly property color listColor: light ? "#f4f4f4" : "#2c2c2e"
        readonly property string node: root.nodeIdFor(layerRow)
        property string openedNode: ""
        readonly property string currentLabel: root.displayText(layerRow, field)
        // FPC 空值仍写回空串，仅在列表中用 No 表示取消标记。
        model: Array.from(choices || [], function(value) { return value === "" ? "No" : String(value) })
        currentIndex: model.indexOf(currentLabel)
        displayText: currentLabel
        leftPadding: 8
        rightPadding: 20
        verticalPadding: 0
        hoverEnabled: true
        background: Rectangle {
            radius: 2
            color: combo.hovered ? (combo.light ? "#e4e4e4" : "#3a3a3c")
                                 : (combo.light ? "#f8f8f8" : "#222222")
        }
        contentItem: Text {
            text: combo.displayText
            color: combo.ink
            verticalAlignment: Text.AlignVCenter
            elide: Text.ElideRight
        }
        indicator: Text {
            x: combo.width - width - 7
            anchors.verticalCenter: parent.verticalCenter
            text: "▾"
            color: combo.ink
        }
        delegate: Basic.ItemDelegate {
            id: option
            required property int index
            width: combo.popup.availableWidth
            height: 20
            hoverEnabled: true
            highlighted: combo.highlightedIndex === index
            leftPadding: 8
            verticalPadding: 0
            background: Rectangle {
                color: option.hovered || option.highlighted
                       ? (combo.light ? "#b6d7f2" : "#315b80") : combo.listColor
            }
            contentItem: Text {
                text: combo.model[option.index] || ""
                color: combo.ink
                verticalAlignment: Text.AlignVCenter
            }
        }
        popup: Basic.Popup {
            y: combo.height
            width: combo.width
            padding: 1
            margins: 6
            height: combo.count * 20 + 2
            background: Rectangle {
                color: combo.listColor
                border.color: combo.light ? "#c5c5c5" : "#444444"
            }
            contentItem: ListView {
                clip: true
                model: combo.popup.visible ? combo.delegateModel : null
                currentIndex: combo.highlightedIndex
                boundsBehavior: Flickable.StopAtBounds
            }
            onAboutToShow: combo.openedNode = combo.node
        }
        // 表格滚动时代理可被复用，不能把旧行的菜单选择写到新行。
        onNodeChanged: if (popup && popup.visible) popup.close()
        onActivated: function(index) {
            if (!node || (openedNode && openedNode !== node) || index < 0 || index >= choices.length) return
            if (model[index] !== currentLabel)
                root.cellEdited(JSON.stringify({ nodeId: node, field: field, value: choices[index] }))
        }
    }

    Rectangle {
        anchors.fill: parent
        color: root.token("surface", "#2e2e2e")
        border.width: 1
        border.color: root.token("border", "#222222")
    }

    Row {
        anchors.fill: parent
        spacing: 0

        Item {
            width: root.frozenWidth
            height: parent.height
            clip: true

            Row {
                id: frozenHeader
                width: parent.width
                height: root.rowHeight
                Repeater {
                    model: root.frozenColumns
                    delegate: Rectangle {
                        required property var modelData
                        width: modelData.width
                        height: root.rowHeight
                        color: root.token("header", "#434343")
                        border.width: 1
                        border.color: root.token("border", "#222222")
                        Text {
                            anchors.fill: parent
                            anchors.leftMargin: 8
                            anchors.rightMargin: 8
                            verticalAlignment: Text.AlignVCenter
                            elide: Text.ElideRight
                            font.bold: true
                            color: root.token("text", "#e3e3e3")
                            text: modelData.title
                        }
                    }
                }
            }

            TableView {
                id: frozenTable
                objectName: "frozenTable"
                anchors.top: frozenHeader.bottom
                anchors.bottom: parent.bottom
                // 与主区底部水平滚动条轨道对齐，避免纵向滚到底时行错位。
                anchors.bottomMargin: root.physicalPage ? root.hBarHeight : 0
                width: parent.width
                clip: true
                model: root.gridRowCount
                // TableView 会复用离屏 delegate；不保留整表的 100 行控件。
                reuseItems: true
                rowHeightProvider: function() { return root.rowHeight }
                columnWidthProvider: function() { return root.frozenWidth }
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AlwaysOff }
                ScrollBar.horizontal: ScrollBar { policy: ScrollBar.AlwaysOff }
                onContentYChanged: scrollSync.syncFromFrozen(contentY)

                delegate: Rectangle {
                    id: frozenRowDelegate
                    required property int row
                    readonly property var rowData: root.safeRows()[row]
                    readonly property bool selected: root.isNodeSelected(rowData, row)
                    /** 当前行是否正被鼠标悬浮；悬浮色仅在未选中时显示。 */
                    readonly property bool hovered: frozenHoverHandler.hovered
                    implicitWidth: root.frozenWidth
                    implicitHeight: root.rowHeight
                    color: "transparent"

                    HoverHandler {
                        id: frozenHoverHandler
                    }

                    Row {
                        anchors.fill: parent
                        Repeater {
                            model: root.frozenColumns
                            delegate: Rectangle {
                                id: frozenCell
                                /** 当前单元格仅在双击后进入编辑；普通点击只选择整行。 */
                                property bool editing: false
                                /** 进入编辑时的节点身份，防止离屏行复用后把编辑态带到其他节点。 */
                                property string editingNodeId: ""
                                required property var modelData
                                width: modelData.width
                                height: root.rowHeight
                                color: frozenRowDelegate.selected ? root.token("selection", "#444f5e")
                                                                  : frozenRowDelegate.hovered ? root.token("hover", "#565656")
                                                                                             : root.cellFill(frozenRowDelegate.rowData, frozenCell.modelData.key, false)
                                border.width: frozenTable.activeFocus && frozenRowDelegate.selected ? 2 : 1
                                border.color: frozenTable.activeFocus && frozenRowDelegate.selected ? root.token("focus", "#222222") : root.token("border", "#222222")

                                Rectangle {
                                    visible: root.cellAccent(frozenRowDelegate.rowData, frozenCell.modelData.key) !== "transparent"
                                    width: 4
                                    anchors.left: parent.left
                                    anchors.top: parent.top
                                    anchors.bottom: parent.bottom
                                    color: root.cellAccent(frozenRowDelegate.rowData, frozenCell.modelData.key)
                                }
                                Text {
                                    anchors.fill: parent
                                    anchors.leftMargin: 10
                                    anchors.rightMargin: 8
                                    verticalAlignment: Text.AlignVCenter
                                    elide: Text.ElideRight
                                    visible: !frozenCellEditor.visible
                                    color: root.cellTextColor(frozenRowDelegate.rowData, frozenCell.modelData.key, frozenRowDelegate.selected)
                                    text: root.displayText(frozenRowDelegate.rowData, frozenCell.modelData.key)
                                }
                                TextInput {
                                    id: frozenCellEditor
                                    anchors.fill: parent
                                    anchors.leftMargin: 10
                                    anchors.rightMargin: 8
                                    verticalAlignment: Text.AlignVCenter
                                    clip: true
                                    selectByMouse: true
                                    visible: frozenCell.editing && frozenCell.editingNodeId === root.nodeIdFor(frozenRowDelegate.rowData)
                                             && root.canEditCell(frozenRowDelegate.rowData, frozenCell.modelData.key)
                                    color: root.cellTextColor(frozenRowDelegate.rowData, frozenCell.modelData.key, frozenRowDelegate.selected)
                                    text: root.editText(frozenRowDelegate.rowData, frozenCell.modelData.key)
                                    /** 关闭编辑框；commit 为 true 时提交仍属于原行的修改。 */
                                    function finishEdit(commit) {
                                        if (root.activeCellEditor !== this)
                                            return
                                        const rowData = frozenRowDelegate ? frozenRowDelegate.rowData : null
                                        const value = text
                                        const sameRow = rowData && frozenCell.editingNodeId === root.nodeIdFor(rowData)
                                        // 先清除活动身份，隐藏导致的失焦不会重复提交。
                                        root.activeCellEditor = null
                                        frozenCell.editing = false
                                        focus = false
                                        if (commit && sameRow)
                                            root.commitCellEdit(rowData, frozenCell.modelData.key, value)
                                    }
                                    // 同行数切换模板或复用行时，旧节点的名称不能带入新节点。
                                    onVisibleChanged: {
                                        if (!visible && root.activeCellEditor === this)
                                            finishEdit(false)
                                    }
                                    onEditingFinished: finishEdit(true)
                                    onAccepted: finishEdit(true)
                                    Keys.onEscapePressed: function(event) {
                                        finishEdit(false)
                                        event.accepted = true
                                    }
                                }
                                RangeArea {
                                    anchors.fill: parent
                                    enabled: !frozenCellEditor.visible
                                    layerIndex: frozenRowDelegate.row
                                    table: frozenTable
                                    onDoubleClicked: {
                                        if (!root.canEditCell(frozenRowDelegate.rowData, frozenCell.modelData.key)) return
                                        root.dragStart = -1
                                        frozenCell.editingNodeId = root.nodeIdFor(frozenRowDelegate.rowData)
                                        if (root.activeCellEditor)
                                            root.activeCellEditor.finishEdit(true)
                                        frozenCellEditor.text = root.editText(frozenRowDelegate.rowData, frozenCell.modelData.key)
                                        root.activeCellEditor = frozenCellEditor
                                        frozenCell.editing = true
                                        Qt.callLater(function() {
                                            if (frozenCellEditor && root.activeCellEditor === frozenCellEditor && frozenCellEditor.visible) { frozenCellEditor.forceActiveFocus(); frozenCellEditor.selectAll() }
                                        })
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Item {
            width: parent.width - root.frozenWidth
            height: parent.height
            clip: true

            Item {
                id: mainHeaderViewport
                width: parent.width
                height: root.rowHeight
                clip: true
                visible: root.physicalPage
                Row {
                    id: mainHeader
                    x: -mainTable.contentX
                    height: root.rowHeight
                    Repeater {
                        model: root.physicalColumns.slice(2)
                        delegate: Rectangle {
                            required property var modelData
                            width: modelData.width
                            height: root.rowHeight
                            color: root.token("header", "#434343")
                            border.width: 1
                            border.color: root.token("border", "#222222")
                            Text {
                                anchors.fill: parent
                                anchors.leftMargin: 8
                                anchors.rightMargin: 8
                                verticalAlignment: Text.AlignVCenter
                                elide: Text.ElideRight
                                font.bold: true
                                color: root.token("text", "#e3e3e3")
                                text: modelData.title
                            }
                        }
                    }
                }
            }

            TableView {
                id: mainTable
                objectName: "mainTable"
                anchors.top: mainHeaderViewport.bottom
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: hBarTrack.top
                visible: root.physicalPage
                clip: true
                model: root.gridRowCount
                // 与冻结区保持同一虚拟化策略，避免滚动时重建整列 delegate。
                reuseItems: true
                rowHeightProvider: function() { return root.rowHeight }
                columnWidthProvider: function() { return root.mainWidth }
                ScrollBar.vertical: ScrollBar {
                    policy: ScrollBar.AsNeeded
                    interactive: true
                }
                // 水平滚动条挂到表体下方轨道，保证列表下方始终可见可拖。
                ScrollBar.horizontal: ScrollBar {
                    id: mainHBar
                    objectName: "mainHorizontalScrollBar"
                    parent: hBarTrack
                    anchors.fill: parent
                    policy: ScrollBar.AlwaysOn
                    interactive: true
                    background: Rectangle {
                        implicitHeight: 10
                        color: root.token("header", "#434343")
                        border.width: 1
                        border.color: root.token("border", "#222222")
                    }
                    contentItem: Rectangle {
                        implicitHeight: 8
                        radius: 3
                        color: mainHBar.pressed
                               ? root.token("focus", "#3295e6")
                               : root.token("mutedText", "#a9a9a9")
                    }
                }
                onContentYChanged: scrollSync.syncFromMain(contentY)

                delegate: Rectangle {
                    id: mainRowDelegate
                    required property int row
                    readonly property var rowData: root.safeRows()[row]
                    readonly property bool selected: root.isNodeSelected(rowData, row)
                    /** 当前行是否正被鼠标悬浮；悬浮色仅在未选中时显示。 */
                    readonly property bool hovered: mainHoverHandler.hovered
                    implicitWidth: root.mainWidth
                    implicitHeight: root.rowHeight
                    color: "transparent"

                    HoverHandler {
                        id: mainHoverHandler
                    }

                    Row {
                        anchors.fill: parent
                        Repeater {
                            model: root.physicalColumns.slice(2)
                            delegate: Rectangle {
                                id: mainCell
                                /** 当前单元格仅在双击后进入编辑；普通点击只选择整行。 */
                                property bool editing: false
                                /** 进入编辑时的节点身份，防止虚拟行复用后沿用旧编辑态。 */
                                property string editingNodeId: ""
                                required property var modelData
                                width: modelData.width
                                height: root.rowHeight
                                color: root.cellFill(mainRowDelegate.rowData, mainCell.modelData.key, mainRowDelegate.selected)
                                border.width: mainTable.activeFocus && mainRowDelegate.selected ? 2 : 1
                                border.color: mainTable.activeFocus && mainRowDelegate.selected ? root.token("focus", "#222222") : root.token("border", "#222222")

                                Rectangle {
                                    visible: root.cellAccent(mainRowDelegate.rowData, mainCell.modelData.key) !== "transparent"
                                    width: 4
                                    anchors.left: parent.left
                                    anchors.top: parent.top
                                    anchors.bottom: parent.bottom
                                    color: root.cellAccent(mainRowDelegate.rowData, mainCell.modelData.key)
                                }
                                // 下拉仅对宿主授权的字段开放，其他单元格继续使用原选行手势。
                                readonly property var choices: {
                                    const row = mainRowDelegate.rowData
                                    return root.fieldsWritable && root.physicalPage && row
                                            ? (row[modelData.key + "Options"] || []) : []
                                }
                                Loader {
                                    id: choiceLoader
                                    active: mainCell.choices.length > 0
                                    anchors.centerIn: parent
                                    width: parent.width - 10
                                    height: 20
                                    z: 2
                                    sourceComponent: LayerChoice {
                                        layerRow: mainRowDelegate.rowData
                                        field: mainCell.modelData.key
                                        choices: mainCell.choices
                                    }
                                }
                                Text {
                                    anchors.fill: parent
                                    anchors.leftMargin: 10
                                    anchors.rightMargin: 8
                                    verticalAlignment: Text.AlignVCenter
                                    elide: Text.ElideRight
                                    visible: !choiceLoader.active && !mainCellEditor.visible
                                    color: root.cellTextColor(mainRowDelegate.rowData, mainCell.modelData.key, mainRowDelegate.selected)
                                    text: root.displayText(mainRowDelegate.rowData, mainCell.modelData.key)
                                }
                                TextInput {
                                    id: mainCellEditor
                                    // 键入和粘贴共用校验，层名称、材料等文本列不受影响。
                                    validator: {
                                        const key = mainCell.modelData.key
                                        if (key === "thickness")
                                            return thicknessValidator
                                        if (key === "conductivity" || key === "dielectricConstant" || key === "lossTangent")
                                            return electricalValidator
                                        return null
                                    }
                                    anchors.fill: parent
                                    anchors.leftMargin: 10
                                    anchors.rightMargin: 8
                                    verticalAlignment: Text.AlignVCenter
                                    clip: true
                                    selectByMouse: true
                                    visible: mainCell.editing && mainCell.editingNodeId === root.nodeIdFor(mainRowDelegate.rowData)
                                             && root.canEditCell(mainRowDelegate.rowData, mainCell.modelData.key)
                                    color: root.cellTextColor(mainRowDelegate.rowData, mainCell.modelData.key, mainRowDelegate.selected)
                                    text: root.editText(mainRowDelegate.rowData, mainCell.modelData.key)
                                    /** 关闭编辑框；commit 为 true 时提交仍属于原行的修改。 */
                                    function finishEdit(commit) {
                                        if (root.activeCellEditor !== this)
                                            return
                                        const rowData = mainRowDelegate ? mainRowDelegate.rowData : null
                                        const value = text
                                        const sameRow = rowData && mainCell.editingNodeId === root.nodeIdFor(rowData)
                                        // 指数溢出时格式仍然合法，避免将无穷值发往宿主触发表格重载。
                                        const submit = commit && sameRow && acceptableInput
                                                && (validator !== electricalValidator || Number.isFinite(Number(value)))
                                        const field = mainCell.modelData.key
                                        // 先清除活动身份，隐藏导致的失焦不会重复提交。
                                        root.activeCellEditor = null
                                        mainCell.editing = false
                                        focus = false
                                        if (submit)
                                            root.commitCellEdit(rowData, field, value)
                                    }
                                    // 空串、小数点等中间态失焦时不会发 editingFinished，放弃草稿并显示原值。
                                    onActiveFocusChanged: {
                                        if (!activeFocus && !acceptableInput)
                                            finishEdit(false)
                                    }
                                    // 表格滚动复用行时解除旧编辑器，防止回到原行后重新显示未提交文本。
                                    onVisibleChanged: {
                                        if (!visible && root.activeCellEditor === this)
                                            finishEdit(false)
                                    }
                                    onEditingFinished: finishEdit(true)
                                    onAccepted: finishEdit(true)
                                    Keys.onEscapePressed: function(event) {
                                        finishEdit(false)
                                        event.accepted = true
                                    }
                                }
                                CheckBox {
                                    id: suppressionCheck
                                    readonly property string field: mainCell.modelData.key
                                    readonly property var layerRow: mainRowDelegate.rowData
                                    readonly property bool darkTheme: root.colorScheme !== "light"
                                    visible: root.physicalPage
                                             && (field === "unusedPinSuppression" || field === "unusedViaSuppression")
                                             && !!layerRow && typeof layerRow[field] === "boolean"
                                    enabled: root.fieldsWritable && !!layerRow && layerRow.editable === true
                                    anchors.centerIn: parent
                                    z: 1
                                    checked: visible && !!layerRow && layerRow[field] === true
                                    indicator: Rectangle {
                                        implicitWidth: 16
                                        implicitHeight: 16
                                        anchors.centerIn: parent
                                        radius: 2
                                        color: suppressionCheck.darkTheme ? "#ffffff"
                                               : suppressionCheck.checked ? suppressionCheck.palette.highlight
                                                                          : suppressionCheck.palette.base
                                        border.color: suppressionCheck.activeFocus ? root.token("focus", "#3295e6")
                                                      : suppressionCheck.darkTheme ? "#b8b8b8" : suppressionCheck.palette.mid
                                        border.width: suppressionCheck.activeFocus ? 2 : 1
                                        Text {
                                            anchors.centerIn: parent
                                            visible: suppressionCheck.checked
                                            text: "✓"
                                            color: suppressionCheck.darkTheme ? "#000000" : suppressionCheck.palette.highlightedText
                                            font.pixelSize: 13
                                            font.bold: true
                                        }
                                    }
                                    // 保持显示以草稿为准，宿主确认更新后再改变勾选状态。
                                    nextCheckState: function() { return checkState }
                                    onClicked: {
                                        if (root.activeCellEditor)
                                            root.activeCellEditor.finishEdit(true)
                                        root.cellEdited(JSON.stringify({
                                            nodeId: root.nodeIdFor(layerRow),
                                            field: field,
                                            value: !checked
                                        }))
                                    }
                                }
                                RangeArea {
                                    anchors.fill: parent
                                    enabled: !mainCellEditor.visible
                                    layerIndex: mainRowDelegate.row
                                    table: mainTable
                                    onDoubleClicked: {
                                        if (!root.canEditCell(mainRowDelegate.rowData, mainCell.modelData.key)) return
                                        root.dragStart = -1
                                        mainCell.editingNodeId = root.nodeIdFor(mainRowDelegate.rowData)
                                        if (root.activeCellEditor)
                                            root.activeCellEditor.finishEdit(true)
                                        mainCellEditor.text = root.editText(mainRowDelegate.rowData, mainCell.modelData.key)
                                        root.activeCellEditor = mainCellEditor
                                        mainCell.editing = true
                                        Qt.callLater(function() {
                                            if (mainCellEditor && root.activeCellEditor === mainCellEditor && mainCellEditor.visible) { mainCellEditor.forceActiveFocus(); mainCellEditor.selectAll() }
                                        })
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Rectangle {
                id: hBarTrack
                objectName: "mainHorizontalScrollTrack"
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                height: root.physicalPage ? root.hBarHeight : 0
                visible: root.physicalPage
                color: root.token("header", "#434343")
                border.width: height > 0 ? 1 : 0
                border.color: root.token("border", "#222222")
            }

        }
    }

    QtObject {
        id: scrollSync
        property bool synchronizing: false
        function syncFromFrozen(value) {
            if (synchronizing || Math.abs(mainTable.contentY - value) < 0.5)
                return
            synchronizing = true
            mainTable.contentY = value
            synchronizing = false
        }
        function syncFromMain(value) {
            if (synchronizing || Math.abs(frozenTable.contentY - value) < 0.5)
                return
            synchronizing = true
            frozenTable.contentY = value
            synchronizing = false
        }
    }
}
