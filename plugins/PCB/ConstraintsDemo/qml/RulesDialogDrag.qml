import QtQuick

// 标题栏拖动在 QML 本地处理，移动期间不向页面脚本发送事件。
Item {
    id: handle

    readonly property Item loaderHost: findLoaderHost(handle.parent)
    readonly property Item dialogFrame: findDialogFrame(loaderHost)

    // qml-loader 的大小由已加载组件的隐式尺寸决定。读取外层
    // 已定位的标题栏槽位，避免 Loader 与内容互相等待而保持零尺寸。
    implicitWidth: loaderHost && loaderHost.parent ? loaderHost.parent.width : 0
    implicitHeight: loaderHost && loaderHost.parent ? loaderHost.parent.height : 0

    function findLoaderHost(item) {
        while (item && item["__hqmlTagName"] !== "qml-loader")
            item = item.parent
        return item
    }

    function findDialogFrame(loader) {
        // 沿 DOM 父路径找到弹框和遮罩，移动弹框的绝对定位层。
        if (!loader)
            return null

        const handlePath = loader["__hqmlNodeId"]
        const dialogPath = handlePath.slice(0, handlePath.lastIndexOf("/"))
        const shadePath = dialogPath.slice(0, dialogPath.lastIndexOf("/"))
        let frame = null
        for (let item = loader.parent; item; item = item.parent) {
            if (item["__hqmlNodeId"] === shadePath)
                return frame
            if (item["__hqmlNodeId"] === dialogPath ||
                    (frame && item["__pcbExplicitHeightHost"] === true))
                frame = item
        }
        return null
    }

    HoverHandler {
        enabled: handle.dialogFrame !== null
        cursorShape: Qt.SizeAllCursor
    }

    DragHandler {
        acceptedButtons: Qt.LeftButton
        target: handle.dialogFrame
        enabled: target !== null
        xAxis.minimum: 0
        yAxis.minimum: 0
        xAxis.maximum: target && target.parent ? Math.max(0, target.parent.width - target.width) : 0
        yAxis.maximum: target && target.parent ? Math.max(0, target.parent.height - target.height) : 0
    }
}
