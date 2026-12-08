import QtQuick 2.15
import QtQuick 2.15 as Qq
import QtQuick.Controls 2.15
import QtQuick.Layouts 1.15
import Framework.Ui.Dom 1.0

Item {
    id: chromeRoot
    property bool miniProgramChrome: true
    // hq_nav_bar_* 仅由根 QQmlContext 注入，勿在此声明同名 property，否则会遮蔽上下文导致首帧标题等恒为默认值。
    property string chromeNavTitle: miniProgramChrome ? hq_nav_bar_title : ""
    property color chromeNavFrontColor: miniProgramChrome ? hq_nav_bar_front_color : "#f5f5f5"
    property color chromeNavBackgroundColor: miniProgramChrome ? hq_nav_bar_background_color : "transparent"
    property bool chromeNavLoading: miniProgramChrome ? hq_nav_bar_loading : false
    property bool chromeNavCanBack: miniProgramChrome ? hq_nav_bar_stack_can_back : false
    property bool chromeNavShowHomeButton: miniProgramChrome ? hq_nav_bar_show_home_button : false
    property bool chromeNavHomeHidden: miniProgramChrome ? hq_nav_bar_home_hidden : true
    property int desiredTitleBarH: (typeof hq_mp_title_bar_height !== "undefined" && hq_mp_title_bar_height > 0) ? hq_mp_title_bar_height : 40
    property int mpNavBarH: miniProgramChrome ? desiredTitleBarH : 0
    // 页面 yaml window.width/height 经 hq_mp_window_width/height 注入；未声明（0）时回退默认 980×620。
    property int desiredW: (typeof hq_mp_window_width !== "undefined" && hq_mp_window_width > 0) ? hq_mp_window_width : 980
    property int desiredH: (typeof hq_mp_window_height !== "undefined" && hq_mp_window_height > 0) ? hq_mp_window_height : 620
    implicitWidth: desiredW
    implicitHeight: desiredH + mpNavBarH

    Rectangle {
        id: mpTitleBar
        visible: chromeRoot.miniProgramChrome
        height: mpNavBarH
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        color: chromeRoot.chromeNavBackgroundColor

        // 无边框壳的标题栏拖动：空白处按下交给系统移动；按钮各有 MouseArea 在上层不受影响。
        MouseArea {
            anchors.fill: parent
            onPressed: function() { $d.startChromeWindowDrag(); }
        }

        RowLayout {
            anchors.fill: parent
            anchors.leftMargin: 6
            anchors.rightMargin: 6
            spacing: 4

            Item {
                visible: chromeRoot.miniProgramChrome && chromeRoot.chromeNavCanBack
                Layout.preferredWidth: visible ? 36 : 0
                Layout.fillHeight: true
                Qq.Text {
                    anchors.centerIn: parent
                    text: "\u2190"
                    color: chromeRoot.chromeNavFrontColor
                    font.pixelSize: 18
                }
                MouseArea {
                    anchors.fill: parent
                    onClicked: function() {
                        $d.postEvent("hq.mp.bar_action", "{\"action\":\"back\"}");
                    }
                }
            }

            Item {
                visible: chromeRoot.miniProgramChrome && chromeRoot.chromeNavShowHomeButton && !chromeRoot.chromeNavHomeHidden
                Layout.preferredWidth: visible ? 36 : 0
                Layout.fillHeight: true
                Qq.Text {
                    anchors.centerIn: parent
                    text: "\u2302"
                    color: chromeRoot.chromeNavFrontColor
                    font.pixelSize: 20
                    font.bold: true
                }
                MouseArea {
                    anchors.fill: parent
                    onClicked: function() {
                        $d.postEvent("hq.mp.bar_action", "{\"action\":\"home\"}");
                    }
                }
            }

            BusyIndicator {
                visible: chromeRoot.chromeNavLoading
                running: chromeRoot.chromeNavLoading
                Layout.preferredWidth: visible ? 22 : 0
                Layout.preferredHeight: 22
            }

            Item {
                Layout.fillWidth: true
                Layout.fillHeight: true
                Qq.Text {
                    anchors.left: parent.left
                    anchors.right: parent.right
                    anchors.verticalCenter: parent.verticalCenter
                    horizontalAlignment: Text.AlignHCenter
                    text: chromeRoot.chromeNavTitle
                    color: chromeRoot.chromeNavFrontColor
                    font.pixelSize: 14
                    elide: Text.ElideRight
                }
            }

            Item {
                Layout.preferredWidth: 30
                Layout.fillHeight: true
                Qq.Text {
                    anchors.centerIn: parent
                    text: "\u25a1"
                    color: chromeRoot.chromeNavFrontColor
                    font.pixelSize: 13
                }
                MouseArea {
                    anchors.fill: parent
                    hoverEnabled: true
                    onClicked: function() { $d.toggleChromeWindow(); }
                }
            }

            Item {
                Layout.preferredWidth: 30
                Layout.fillHeight: true
                Qq.Text {
                    anchors.centerIn: parent
                    text: "\u2715"
                    color: chromeRoot.chromeNavFrontColor
                    font.pixelSize: 12
                }
                MouseArea {
                    anchors.fill: parent
                    hoverEnabled: true
                    // 关闭先经会话脚本决策（如 Hotkey 的 closeDialog 未保存确认），
                    // 由 hq.mp.bar_action 的 close 动作统一收口；不再直接 dismiss。
                    onClicked: function() { $d.postEvent("hq.mp.bar_action", "{\"action\":\"close\"}"); }
                }
            }
        }
    }

    Item {
        id: contentHost
        objectName: "pcb_plugin_modal_content_host"
        z: 100
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.top: chromeRoot.miniProgramChrome ? mpTitleBar.bottom : parent.top
Item {
  id: pcbHqMiniProgramRoot
  objectName: "pcb_miniprogram_container"
  readonly property bool __pcbMiniProgramContainer: true
  anchors.fill: parent
  property string __pcbRuntimePageBg: ""
  readonly property string __pcbHqPageBg: ($d.hqSyncRev, ((((typeof hq_s_hqss__vars__hq_upage_ubackground !== "undefined" ? hq_s_hqss__vars__hq_upage_ubackground : "") && String((typeof hq_s_hqss__vars__hq_upage_ubackground !== "undefined" ? hq_s_hqss__vars__hq_upage_ubackground : "")).indexOf("var(") !== 0) ? (typeof hq_s_hqss__vars__hq_upage_ubackground !== "undefined" ? hq_s_hqss__vars__hq_upage_ubackground : "") : ((typeof hq_s_hqss__vars__hq_ubg !== "undefined" ? hq_s_hqss__vars__hq_ubg : "") || "#ffffff"))))
  Rectangle {
    anchors.fill: parent
    color: pcbHqMiniProgramRoot.__pcbRuntimePageBg || pcbHqMiniProgramRoot.__pcbHqPageBg
    z: -1
  }
  ScrollView {
    id: pcbHqMiniProgramScroll
    anchors.fill: parent
    anchors.margins: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 0 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
    clip: true
    ScrollBar.vertical.policy: ScrollBar.AsNeeded
    ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
    Column {
      id: pcbHqMiniProgramCol
      width: (pcbHqMiniProgramScroll && pcbHqMiniProgramScroll.width > 0) ? pcbHqMiniProgramScroll.width : implicitWidth
      spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 10 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
          Item {
            width: (parent ? parent.width * 1 : implicitWidth)
            implicitWidth: __pcbMmSz_1.implicitWidth
            implicitHeight: __pcbMmSz_1.implicitHeight
            Item {
              id: __pcbMmSz_1
              property bool __pcbExplicitWidthHost: true
              property bool __pcbExplicitHeightHost: false
              width: (parent ? parent.width : implicitWidth)
              implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
              implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
              Column {
          readonly property string __hqmlNodeId: "0/0"
          readonly property string __hqmlTagName: "div"
                spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                Item {
                                  width: (parent ? parent.width : implicitWidth)
                                  implicitHeight: 0 + 0 + __pcbBoxPad_2.implicitHeight
                                  Item {
                                    id: __pcbBoxPad_2
                                    anchors.left: parent.left
                                    anchors.right: parent.right
                                    anchors.top: parent.top
                                    anchors.leftMargin: 0
                                    anchors.rightMargin: 0
                                    anchors.topMargin: 0
                                    anchors.bottomMargin: 0
                                    implicitHeight: 4 + 8 + __pcbBoxIn_2.implicitHeight
                                    Item {
                                      id: __pcbBoxIn_2
                                      anchors.fill: parent
                                      anchors.leftMargin: 0
                                      anchors.rightMargin: 0
                                      anchors.topMargin: 4
                                      anchors.bottomMargin: 8
                                      implicitHeight: childrenRect.height
                                      Column {
                              readonly property string __hqmlNodeId: "0/0/0"
                              readonly property string __hqmlTagName: "div"
                                        spacing: 0
                                        width: (parent ? parent.width : implicitWidth)
                                                                Item {
                                                                  width: (parent ? parent.width * 1 : implicitWidth)
                                                                  implicitWidth: __pcbMmSz_3.implicitWidth
                                                                  implicitHeight: __pcbMmSz_3.implicitHeight
                                                                  Item {
                                                                    id: __pcbMmSz_3
                                                                    property bool __pcbExplicitWidthHost: true
                                                                    property bool __pcbExplicitHeightHost: false
                                                                    width: (parent ? parent.width : implicitWidth)
                                                                    implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                    implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                    Column {
                                                        readonly property string __hqmlNodeId: "0/0/0/0"
                                                        readonly property string __hqmlTagName: "div"
                                                                      spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                      width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                      Item {
                                                                                                        id: __pcbHqPtrWrap_4
                                                                                                        enabled: true
                                                                                                        width: (parent ? parent.width : implicitWidth)
                                                                                                        implicitWidth: __pcbHqPtrInner_4.implicitWidth
                                                                                                        implicitHeight: __pcbHqPtrInner_4.implicitHeight
                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : Math.max(implicitHeight, __pcbHqPtrInner_4.height)
                                                                                                        MouseArea {
                                                                                                          id: __pcbHqPtrMouse_4
                                                                                                          anchors.fill: parent
                                                                                                          z: -1
                                                                                                          hoverEnabled: true
                                                                                                          acceptedButtons: Qt.LeftButton
                                                                                                          cursorShape: Qt.ArrowCursor
                                                                                                          onClicked: function(mouse) {
                                                                                                            if (mouse.button === Qt.RightButton) return
                                                                                                            if (mouse.button === Qt.MiddleButton) return
                                                                                                            if (mouse.button === Qt.LeftButton) { $d.postEvent("hq.event", JSON.stringify({ handler: "toggleSection", currentTarget: { dataset: { section:"filter" } } })); return }
                                                                                                          }
                                                                                                        }
                                                                                                        Item {
                                                                                                          id: __pcbHqPtrInner_4
                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                          height: 28
                                                                                                          implicitHeight: 28
                                                                                                          Item {
                                                                                                            id: __pcbMmSz_4
                                                                                                            property bool __pcbExplicitWidthHost: false
                                                                                                            property bool __pcbExplicitHeightHost: true
                                                                                                            width: (parent ? parent.width : implicitWidth)
                                                                                                            height: (parent ? parent.height : implicitHeight)
                                                                                                            implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                            implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                            Item {
                                                                                                              width: (parent ? parent.width : implicitWidth)
                                                                                                              implicitHeight: 0 + 0 + __pcbBoxPad_4.implicitHeight
                                                                                                              Item {
                                                                                                                id: __pcbBoxPad_4
                                                                                                                anchors.left: parent.left
                                                                                                                anchors.right: parent.right
                                                                                                                anchors.top: parent.top
                                                                                                                anchors.leftMargin: 0
                                                                                                                anchors.rightMargin: 0
                                                                                                                anchors.topMargin: 0
                                                                                                                anchors.bottomMargin: 0
                                                                                                                implicitHeight: 0 + 0 + __pcbBoxIn_4.implicitHeight
                                                                                                                Item {
                                                                                                                  id: __pcbBoxIn_4
                                                                                                                  anchors.fill: parent
                                                                                                                  anchors.leftMargin: 8
                                                                                                                  anchors.rightMargin: 8
                                                                                                                  anchors.topMargin: 0
                                                                                                                  anchors.bottomMargin: 0
                                                                                                                  implicitHeight: childrenRect.height
                                                                                                                  RowLayout {
                                                                                                  readonly property string __hqmlNodeId: "0/0/0/0/0"
                                                                                                  readonly property string __hqmlTagName: "div"
                                                                                                                    spacing: 6
                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                      Item {
                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                        Layout.fillWidth: false
                                                                                                                                        implicitWidth: 12
                                                                                                                                        implicitHeight: 28
                                                                                                                                      Qq.Text {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/0/0"
                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                        color: "#202020"
                                                                                                                                        font.pixelSize: 10
                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                        text: ($d.hqSyncRev, ((((((typeof hq_b_filterExpanded !== "undefined") ? String(!!hq_b_filterExpanded) : ((typeof hq_s_filterExpanded !== "undefined") ? String(hq_s_filterExpanded) : ""))) !== "" && (((typeof hq_b_filterExpanded !== "undefined") ? String(!!hq_b_filterExpanded) : ((typeof hq_s_filterExpanded !== "undefined") ? String(hq_s_filterExpanded) : ""))) !== "false" && (((typeof hq_b_filterExpanded !== "undefined") ? String(!!hq_b_filterExpanded) : ((typeof hq_s_filterExpanded !== "undefined") ? String(hq_s_filterExpanded) : ""))) !== "0") ? "▼" : "▶")))
                                                                                                                                      }
                                                                                                                                      }
                                                                                                                                      Item {
                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                        Layout.fillWidth: false
                                                                                                                                        implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                        implicitHeight: 28
                                                                                                                                      Qq.Text {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/0/1"
                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                        color: "#202020"
                                                                                                                                        font.pixelSize: 12
                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                        font.bold: true
                                                                                                                                        text: ($d.hqSyncRev, (((typeof hq_b_sectionFilter !== "undefined") ? String(!!hq_b_sectionFilter) : ((typeof hq_s_sectionFilter !== "undefined") ? String(hq_s_sectionFilter) : ""))))
                                                                                                                                      }
                                                                                                                                      }
                                                                                                                                      Item {
                                                                                                                                        Layout.fillWidth: true
                                                                                                                                        Layout.minimumWidth: 0
                                                                                                                                        Layout.horizontalStretchFactor: 1
                                                                                                                                      }
                                                                                                                  }
                                                                                                                }
                                                                                                              }
                                                                                                            }
                                                                                                          }
                                                                                                        }
                                                                                                      }
                                                                                    Loader {
                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                      active: (typeof hq_b_filterExpanded !== "undefined" ? hq_b_filterExpanded : false)
                                                                                      height: active && item ? item.implicitHeight : 0
                                                                                      sourceComponent: Component {
                                                                                        Item {
                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                          implicitHeight: 0 + 0 + __pcbBoxPad_7.implicitHeight
                                                                                          Item {
                                                                                            id: __pcbBoxPad_7
                                                                                            anchors.left: parent.left
                                                                                            anchors.right: parent.right
                                                                                            anchors.top: parent.top
                                                                                            anchors.leftMargin: 0
                                                                                            anchors.rightMargin: 0
                                                                                            anchors.topMargin: 0
                                                                                            anchors.bottomMargin: 0
                                                                                            implicitHeight: 6 + 10 + __pcbBoxIn_7.implicitHeight
                                                                                            Item {
                                                                                              id: __pcbBoxIn_7
                                                                                              anchors.fill: parent
                                                                                              anchors.leftMargin: 8
                                                                                              anchors.rightMargin: 8
                                                                                              anchors.topMargin: 6
                                                                                              anchors.bottomMargin: 10
                                                                                              implicitHeight: childrenRect.height
                                                                                              Column {
                                                                                                                readonly property string __hqmlNodeId: "0/0/0/0/1"
                                                                                                                readonly property string __hqmlTagName: "div"
                                                                                                spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                                width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                    Flow {
                                                                                                          readonly property string __hqmlNodeId: "0/0/0/0/1/0"
                                                                                                          readonly property string __hqmlTagName: "div"
                                                                                                                      spacing: 4
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                  Item {
                                                                                                                                    width: 48
                                                                                                                                    implicitWidth: 48
                                                                                                                                    height: Math.max(22, 22)
                                                                                                                                    implicitHeight: Math.max(22, 22)
                                                                                                                                    Item {
                                                                                                                                      id: __pcbMmSz_9
                                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                                      property bool __pcbExplicitHeightHost: true
                                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                      height: (parent ? parent.height : implicitHeight)
                                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                      Item {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/1/0/0"
                                                                                                                                        readonly property string __hqmlTagName: "button"
                                                                                                                                        id: pcbHqBtn_9_0_0_0_0_1_0_0
                                                                                                                                        property bool checked: !!((typeof hq_b_filterAll !== "undefined" ? hq_b_filterAll : false))
                                                                                                                                        enabled: true
                                                                                                                                        opacity: enabled ? 1.0 : 0.55
                                                                                                                                        implicitWidth: Math.ceil(__pcbHqTapLbl_1.contentWidth) + 8
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        implicitHeight: Math.max(1, __pcbHqTapLbl_1.implicitHeight + 0)
                                                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                        readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                        readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                        Rectangle {
                                                                                                                                          z: -1
                                                                                                                                          anchors.fill: parent
                                                                                                                                          radius: 2
                                                                                                                                          color: parent.__pcbHqBtnBg
                                                                                                                                        }
                                                                                                                                        Text {
                                                                                                                                          id: __pcbHqTapLbl_1
                                                                                                                                          text: ($d.hqSyncRev, (((typeof hq_b_filterAllLabel !== "undefined") ? String(!!hq_b_filterAllLabel) : ((typeof hq_s_filterAllLabel !== "undefined") ? String(hq_s_filterAllLabel) : ""))))
                                                                                                                                          x: 4
                                                                                                                                          y: 0
                                                                                                                                          width: Math.max(0, parent.width - 8)
                                                                                                                                          height: Math.max(0, parent.height - 0)
                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                          font.pixelSize: 11
                                                                                                                                          color: parent.__pcbHqBtnFg
                                                                                                                                          horizontalAlignment: Text.AlignHCenter
                                                                                                                                          verticalAlignment: Text.AlignVCenter
                                                                                                                                          wrapMode: Text.NoWrap
                                                                                                                                          elide: Text.ElideRight
                                                                                                                                        }
                                                                                                                                        Connections {
                                                                                                                                          target: $d
                                                                                                                                          function onHqSyncRevChanged() { pcbHqBtn_9_0_0_0_0_1_0_0.checked = !!((typeof hq_b_filterAll !== "undefined" ? hq_b_filterAll : false)) }
                                                                                                                                        }
                                                                                                                                        Rectangle {
                                                                                                                                          anchors.fill: parent
                                                                                                                                          color: "transparent"
                                                                                                                                          z: 2
                                                                                                                                          TapHandler {
                                                                                                                                            gesturePolicy: TapHandler.DragThreshold
                                                                                                                                            onTapped: function() { pcbHqBtn_9_0_0_0_0_1_0_0.checked = !pcbHqBtn_9_0_0_0_0_1_0_0.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "filterAll", value: pcbHqBtn_9_0_0_0_0_1_0_0.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "toggleFilter", currentTarget: { dataset: { filter:"filterAll" } } })); }
                                                                                                                                          }
                                                                                                                                          HoverHandler {
                                                                                                                                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                            cursorShape: Qt.PointingHandCursor
                                                                                                                                          }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                  Item {
                                                                                                                                    width: 48
                                                                                                                                    implicitWidth: 48
                                                                                                                                    height: Math.max(22, 22)
                                                                                                                                    implicitHeight: Math.max(22, 22)
                                                                                                                                    Item {
                                                                                                                                      id: __pcbMmSz_10
                                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                                      property bool __pcbExplicitHeightHost: true
                                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                      height: (parent ? parent.height : implicitHeight)
                                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                      Item {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/1/0/1"
                                                                                                                                        readonly property string __hqmlTagName: "button"
                                                                                                                                        id: pcbHqBtn_10_0_0_0_0_1_0_1
                                                                                                                                        property bool checked: !!((typeof hq_b_filterWire !== "undefined" ? hq_b_filterWire : false))
                                                                                                                                        enabled: true
                                                                                                                                        opacity: enabled ? 1.0 : 0.55
                                                                                                                                        implicitWidth: Math.ceil(__pcbHqTapLbl_2.contentWidth) + 8
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        implicitHeight: Math.max(1, __pcbHqTapLbl_2.implicitHeight + 0)
                                                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                        readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                        readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                        Rectangle {
                                                                                                                                          z: -1
                                                                                                                                          anchors.fill: parent
                                                                                                                                          radius: 2
                                                                                                                                          color: parent.__pcbHqBtnBg
                                                                                                                                        }
                                                                                                                                        Text {
                                                                                                                                          id: __pcbHqTapLbl_2
                                                                                                                                          text: ($d.hqSyncRev, (((typeof hq_b_filterWireLabel !== "undefined") ? String(!!hq_b_filterWireLabel) : ((typeof hq_s_filterWireLabel !== "undefined") ? String(hq_s_filterWireLabel) : ""))))
                                                                                                                                          x: 4
                                                                                                                                          y: 0
                                                                                                                                          width: Math.max(0, parent.width - 8)
                                                                                                                                          height: Math.max(0, parent.height - 0)
                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                          font.pixelSize: 11
                                                                                                                                          color: parent.__pcbHqBtnFg
                                                                                                                                          horizontalAlignment: Text.AlignHCenter
                                                                                                                                          verticalAlignment: Text.AlignVCenter
                                                                                                                                          wrapMode: Text.NoWrap
                                                                                                                                          elide: Text.ElideRight
                                                                                                                                        }
                                                                                                                                        Connections {
                                                                                                                                          target: $d
                                                                                                                                          function onHqSyncRevChanged() { pcbHqBtn_10_0_0_0_0_1_0_1.checked = !!((typeof hq_b_filterWire !== "undefined" ? hq_b_filterWire : false)) }
                                                                                                                                        }
                                                                                                                                        Rectangle {
                                                                                                                                          anchors.fill: parent
                                                                                                                                          color: "transparent"
                                                                                                                                          z: 2
                                                                                                                                          TapHandler {
                                                                                                                                            gesturePolicy: TapHandler.DragThreshold
                                                                                                                                            onTapped: function() { pcbHqBtn_10_0_0_0_0_1_0_1.checked = !pcbHqBtn_10_0_0_0_0_1_0_1.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "filterWire", value: pcbHqBtn_10_0_0_0_0_1_0_1.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "toggleFilter", currentTarget: { dataset: { filter:"filterWire" } } })); }
                                                                                                                                          }
                                                                                                                                          HoverHandler {
                                                                                                                                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                            cursorShape: Qt.PointingHandCursor
                                                                                                                                          }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                  Item {
                                                                                                                                    width: 72
                                                                                                                                    implicitWidth: 72
                                                                                                                                    height: Math.max(22, 22)
                                                                                                                                    implicitHeight: Math.max(22, 22)
                                                                                                                                    Item {
                                                                                                                                      id: __pcbMmSz_11
                                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                                      property bool __pcbExplicitHeightHost: true
                                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                      height: (parent ? parent.height : implicitHeight)
                                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                      Item {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/1/0/2"
                                                                                                                                        readonly property string __hqmlTagName: "button"
                                                                                                                                        id: pcbHqBtn_11_0_0_0_0_1_0_2
                                                                                                                                        property bool checked: !!((typeof hq_b_filterNetLabel !== "undefined" ? hq_b_filterNetLabel : false))
                                                                                                                                        enabled: true
                                                                                                                                        opacity: enabled ? 1.0 : 0.55
                                                                                                                                        implicitWidth: Math.ceil(__pcbHqTapLbl_3.contentWidth) + 8
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        implicitHeight: Math.max(1, __pcbHqTapLbl_3.implicitHeight + 0)
                                                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                        readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                        readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                        Rectangle {
                                                                                                                                          z: -1
                                                                                                                                          anchors.fill: parent
                                                                                                                                          radius: 2
                                                                                                                                          color: parent.__pcbHqBtnBg
                                                                                                                                        }
                                                                                                                                        Text {
                                                                                                                                          id: __pcbHqTapLbl_3
                                                                                                                                          text: ($d.hqSyncRev, (((typeof hq_b_filterNetLabelLabel !== "undefined") ? String(!!hq_b_filterNetLabelLabel) : ((typeof hq_s_filterNetLabelLabel !== "undefined") ? String(hq_s_filterNetLabelLabel) : ""))))
                                                                                                                                          x: 4
                                                                                                                                          y: 0
                                                                                                                                          width: Math.max(0, parent.width - 8)
                                                                                                                                          height: Math.max(0, parent.height - 0)
                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                          font.pixelSize: 11
                                                                                                                                          color: parent.__pcbHqBtnFg
                                                                                                                                          horizontalAlignment: Text.AlignHCenter
                                                                                                                                          verticalAlignment: Text.AlignVCenter
                                                                                                                                          wrapMode: Text.NoWrap
                                                                                                                                          elide: Text.ElideRight
                                                                                                                                        }
                                                                                                                                        Connections {
                                                                                                                                          target: $d
                                                                                                                                          function onHqSyncRevChanged() { pcbHqBtn_11_0_0_0_0_1_0_2.checked = !!((typeof hq_b_filterNetLabel !== "undefined" ? hq_b_filterNetLabel : false)) }
                                                                                                                                        }
                                                                                                                                        Rectangle {
                                                                                                                                          anchors.fill: parent
                                                                                                                                          color: "transparent"
                                                                                                                                          z: 2
                                                                                                                                          TapHandler {
                                                                                                                                            gesturePolicy: TapHandler.DragThreshold
                                                                                                                                            onTapped: function() { pcbHqBtn_11_0_0_0_0_1_0_2.checked = !pcbHqBtn_11_0_0_0_0_1_0_2.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "filterNetLabel", value: pcbHqBtn_11_0_0_0_0_1_0_2.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "toggleFilter", currentTarget: { dataset: { filter:"filterNetLabel" } } })); }
                                                                                                                                          }
                                                                                                                                          HoverHandler {
                                                                                                                                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                            cursorShape: Qt.PointingHandCursor
                                                                                                                                          }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                  Item {
                                                                                                                                    width: 48
                                                                                                                                    implicitWidth: 48
                                                                                                                                    height: Math.max(22, 22)
                                                                                                                                    implicitHeight: Math.max(22, 22)
                                                                                                                                    Item {
                                                                                                                                      id: __pcbMmSz_12
                                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                                      property bool __pcbExplicitHeightHost: true
                                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                      height: (parent ? parent.height : implicitHeight)
                                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                      Item {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/1/0/3"
                                                                                                                                        readonly property string __hqmlTagName: "button"
                                                                                                                                        id: pcbHqBtn_12_0_0_0_0_1_0_3
                                                                                                                                        property bool checked: !!((typeof hq_b_filterPin !== "undefined" ? hq_b_filterPin : false))
                                                                                                                                        enabled: true
                                                                                                                                        opacity: enabled ? 1.0 : 0.55
                                                                                                                                        implicitWidth: Math.ceil(__pcbHqTapLbl_4.contentWidth) + 8
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        implicitHeight: Math.max(1, __pcbHqTapLbl_4.implicitHeight + 0)
                                                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                        readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                        readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                        Rectangle {
                                                                                                                                          z: -1
                                                                                                                                          anchors.fill: parent
                                                                                                                                          radius: 2
                                                                                                                                          color: parent.__pcbHqBtnBg
                                                                                                                                        }
                                                                                                                                        Text {
                                                                                                                                          id: __pcbHqTapLbl_4
                                                                                                                                          text: ($d.hqSyncRev, (((typeof hq_b_filterPinLabel !== "undefined") ? String(!!hq_b_filterPinLabel) : ((typeof hq_s_filterPinLabel !== "undefined") ? String(hq_s_filterPinLabel) : ""))))
                                                                                                                                          x: 4
                                                                                                                                          y: 0
                                                                                                                                          width: Math.max(0, parent.width - 8)
                                                                                                                                          height: Math.max(0, parent.height - 0)
                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                          font.pixelSize: 11
                                                                                                                                          color: parent.__pcbHqBtnFg
                                                                                                                                          horizontalAlignment: Text.AlignHCenter
                                                                                                                                          verticalAlignment: Text.AlignVCenter
                                                                                                                                          wrapMode: Text.NoWrap
                                                                                                                                          elide: Text.ElideRight
                                                                                                                                        }
                                                                                                                                        Connections {
                                                                                                                                          target: $d
                                                                                                                                          function onHqSyncRevChanged() { pcbHqBtn_12_0_0_0_0_1_0_3.checked = !!((typeof hq_b_filterPin !== "undefined" ? hq_b_filterPin : false)) }
                                                                                                                                        }
                                                                                                                                        Rectangle {
                                                                                                                                          anchors.fill: parent
                                                                                                                                          color: "transparent"
                                                                                                                                          z: 2
                                                                                                                                          TapHandler {
                                                                                                                                            gesturePolicy: TapHandler.DragThreshold
                                                                                                                                            onTapped: function() { pcbHqBtn_12_0_0_0_0_1_0_3.checked = !pcbHqBtn_12_0_0_0_0_1_0_3.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "filterPin", value: pcbHqBtn_12_0_0_0_0_1_0_3.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "toggleFilter", currentTarget: { dataset: { filter:"filterPin" } } })); }
                                                                                                                                          }
                                                                                                                                          HoverHandler {
                                                                                                                                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                            cursorShape: Qt.PointingHandCursor
                                                                                                                                          }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                  Item {
                                                                                                                                    width: 48
                                                                                                                                    implicitWidth: 48
                                                                                                                                    height: Math.max(22, 22)
                                                                                                                                    implicitHeight: Math.max(22, 22)
                                                                                                                                    Item {
                                                                                                                                      id: __pcbMmSz_13
                                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                                      property bool __pcbExplicitHeightHost: true
                                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                      height: (parent ? parent.height : implicitHeight)
                                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                      Item {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/1/0/4"
                                                                                                                                        readonly property string __hqmlTagName: "button"
                                                                                                                                        id: pcbHqBtn_13_0_0_0_0_1_0_4
                                                                                                                                        property bool checked: !!((typeof hq_b_filterComponent !== "undefined" ? hq_b_filterComponent : false))
                                                                                                                                        enabled: true
                                                                                                                                        opacity: enabled ? 1.0 : 0.55
                                                                                                                                        implicitWidth: Math.ceil(__pcbHqTapLbl_5.contentWidth) + 8
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        implicitHeight: Math.max(1, __pcbHqTapLbl_5.implicitHeight + 0)
                                                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                        readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                        readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                        Rectangle {
                                                                                                                                          z: -1
                                                                                                                                          anchors.fill: parent
                                                                                                                                          radius: 2
                                                                                                                                          color: parent.__pcbHqBtnBg
                                                                                                                                        }
                                                                                                                                        Text {
                                                                                                                                          id: __pcbHqTapLbl_5
                                                                                                                                          text: ($d.hqSyncRev, (((typeof hq_b_filterComponentLabel !== "undefined") ? String(!!hq_b_filterComponentLabel) : ((typeof hq_s_filterComponentLabel !== "undefined") ? String(hq_s_filterComponentLabel) : ""))))
                                                                                                                                          x: 4
                                                                                                                                          y: 0
                                                                                                                                          width: Math.max(0, parent.width - 8)
                                                                                                                                          height: Math.max(0, parent.height - 0)
                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                          font.pixelSize: 11
                                                                                                                                          color: parent.__pcbHqBtnFg
                                                                                                                                          horizontalAlignment: Text.AlignHCenter
                                                                                                                                          verticalAlignment: Text.AlignVCenter
                                                                                                                                          wrapMode: Text.NoWrap
                                                                                                                                          elide: Text.ElideRight
                                                                                                                                        }
                                                                                                                                        Connections {
                                                                                                                                          target: $d
                                                                                                                                          function onHqSyncRevChanged() { pcbHqBtn_13_0_0_0_0_1_0_4.checked = !!((typeof hq_b_filterComponent !== "undefined" ? hq_b_filterComponent : false)) }
                                                                                                                                        }
                                                                                                                                        Rectangle {
                                                                                                                                          anchors.fill: parent
                                                                                                                                          color: "transparent"
                                                                                                                                          z: 2
                                                                                                                                          TapHandler {
                                                                                                                                            gesturePolicy: TapHandler.DragThreshold
                                                                                                                                            onTapped: function() { pcbHqBtn_13_0_0_0_0_1_0_4.checked = !pcbHqBtn_13_0_0_0_0_1_0_4.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "filterComponent", value: pcbHqBtn_13_0_0_0_0_1_0_4.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "toggleFilter", currentTarget: { dataset: { filter:"filterComponent" } } })); }
                                                                                                                                          }
                                                                                                                                          HoverHandler {
                                                                                                                                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                            cursorShape: Qt.PointingHandCursor
                                                                                                                                          }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                  Item {
                                                                                                                                    width: 72
                                                                                                                                    implicitWidth: 72
                                                                                                                                    height: Math.max(22, 22)
                                                                                                                                    implicitHeight: Math.max(22, 22)
                                                                                                                                    Item {
                                                                                                                                      id: __pcbMmSz_14
                                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                                      property bool __pcbExplicitHeightHost: true
                                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                      height: (parent ? parent.height : implicitHeight)
                                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                      Item {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/0/1/0/5"
                                                                                                                                        readonly property string __hqmlTagName: "button"
                                                                                                                                        id: pcbHqBtn_14_0_0_0_0_1_0_5
                                                                                                                                        property bool checked: !!((typeof hq_b_filterPower !== "undefined" ? hq_b_filterPower : false))
                                                                                                                                        enabled: true
                                                                                                                                        opacity: enabled ? 1.0 : 0.55
                                                                                                                                        implicitWidth: Math.ceil(__pcbHqTapLbl_6.contentWidth) + 8
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        implicitHeight: Math.max(1, __pcbHqTapLbl_6.implicitHeight + 0)
                                                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                        readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                        readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                        Rectangle {
                                                                                                                                          z: -1
                                                                                                                                          anchors.fill: parent
                                                                                                                                          radius: 2
                                                                                                                                          color: parent.__pcbHqBtnBg
                                                                                                                                        }
                                                                                                                                        Text {
                                                                                                                                          id: __pcbHqTapLbl_6
                                                                                                                                          text: ($d.hqSyncRev, (((typeof hq_b_filterPowerLabel !== "undefined") ? String(!!hq_b_filterPowerLabel) : ((typeof hq_s_filterPowerLabel !== "undefined") ? String(hq_s_filterPowerLabel) : ""))))
                                                                                                                                          x: 4
                                                                                                                                          y: 0
                                                                                                                                          width: Math.max(0, parent.width - 8)
                                                                                                                                          height: Math.max(0, parent.height - 0)
                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                          font.pixelSize: 11
                                                                                                                                          color: parent.__pcbHqBtnFg
                                                                                                                                          horizontalAlignment: Text.AlignHCenter
                                                                                                                                          verticalAlignment: Text.AlignVCenter
                                                                                                                                          wrapMode: Text.NoWrap
                                                                                                                                          elide: Text.ElideRight
                                                                                                                                        }
                                                                                                                                        Connections {
                                                                                                                                          target: $d
                                                                                                                                          function onHqSyncRevChanged() { pcbHqBtn_14_0_0_0_0_1_0_5.checked = !!((typeof hq_b_filterPower !== "undefined" ? hq_b_filterPower : false)) }
                                                                                                                                        }
                                                                                                                                        Rectangle {
                                                                                                                                          anchors.fill: parent
                                                                                                                                          color: "transparent"
                                                                                                                                          z: 2
                                                                                                                                          TapHandler {
                                                                                                                                            gesturePolicy: TapHandler.DragThreshold
                                                                                                                                            onTapped: function() { pcbHqBtn_14_0_0_0_0_1_0_5.checked = !pcbHqBtn_14_0_0_0_0_1_0_5.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "filterPower", value: pcbHqBtn_14_0_0_0_0_1_0_5.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "toggleFilter", currentTarget: { dataset: { filter:"filterPower" } } })); }
                                                                                                                                          }
                                                                                                                                          HoverHandler {
                                                                                                                                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                            cursorShape: Qt.PointingHandCursor
                                                                                                                                          }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                    }
                                                                                              }
                                                                                            }
                                                                                          }
                                                                                        }
                                                                                      }
                                                                                    }
                                                                    }
                                                                  }
                                                                }
                                                                Item {
                                                                  width: (parent ? parent.width * 1 : implicitWidth)
                                                                  implicitWidth: __pcbMmSz_15.implicitWidth
                                                                  implicitHeight: __pcbMmSz_15.implicitHeight
                                                                  Item {
                                                                    id: __pcbMmSz_15
                                                                    property bool __pcbExplicitWidthHost: true
                                                                    property bool __pcbExplicitHeightHost: false
                                                                    width: (parent ? parent.width : implicitWidth)
                                                                    implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                    implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                    Column {
                                                        readonly property string __hqmlNodeId: "0/0/0/1"
                                                        readonly property string __hqmlTagName: "div"
                                                                      spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                      width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                      Item {
                                                                                                        id: __pcbHqPtrWrap_16
                                                                                                        enabled: true
                                                                                                        width: (parent ? parent.width : implicitWidth)
                                                                                                        implicitWidth: __pcbHqPtrInner_16.implicitWidth
                                                                                                        implicitHeight: __pcbHqPtrInner_16.implicitHeight
                                                                                                        height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : Math.max(implicitHeight, __pcbHqPtrInner_16.height)
                                                                                                        MouseArea {
                                                                                                          id: __pcbHqPtrMouse_16
                                                                                                          anchors.fill: parent
                                                                                                          z: -1
                                                                                                          hoverEnabled: true
                                                                                                          acceptedButtons: Qt.LeftButton
                                                                                                          cursorShape: Qt.ArrowCursor
                                                                                                          onClicked: function(mouse) {
                                                                                                            if (mouse.button === Qt.RightButton) return
                                                                                                            if (mouse.button === Qt.MiddleButton) return
                                                                                                            if (mouse.button === Qt.LeftButton) { $d.postEvent("hq.event", JSON.stringify({ handler: "toggleSection", currentTarget: { dataset: { section:"grid" } } })); return }
                                                                                                          }
                                                                                                        }
                                                                                                        Item {
                                                                                                          id: __pcbHqPtrInner_16
                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                          height: 28
                                                                                                          implicitHeight: 28
                                                                                                          Item {
                                                                                                            id: __pcbMmSz_16
                                                                                                            property bool __pcbExplicitWidthHost: false
                                                                                                            property bool __pcbExplicitHeightHost: true
                                                                                                            width: (parent ? parent.width : implicitWidth)
                                                                                                            height: (parent ? parent.height : implicitHeight)
                                                                                                            implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                            implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                            Item {
                                                                                                              width: (parent ? parent.width : implicitWidth)
                                                                                                              implicitHeight: 0 + 0 + __pcbBoxPad_16.implicitHeight
                                                                                                              Item {
                                                                                                                id: __pcbBoxPad_16
                                                                                                                anchors.left: parent.left
                                                                                                                anchors.right: parent.right
                                                                                                                anchors.top: parent.top
                                                                                                                anchors.leftMargin: 0
                                                                                                                anchors.rightMargin: 0
                                                                                                                anchors.topMargin: 0
                                                                                                                anchors.bottomMargin: 0
                                                                                                                implicitHeight: 0 + 0 + __pcbBoxIn_16.implicitHeight
                                                                                                                Item {
                                                                                                                  id: __pcbBoxIn_16
                                                                                                                  anchors.fill: parent
                                                                                                                  anchors.leftMargin: 8
                                                                                                                  anchors.rightMargin: 8
                                                                                                                  anchors.topMargin: 0
                                                                                                                  anchors.bottomMargin: 0
                                                                                                                  implicitHeight: childrenRect.height
                                                                                                                  RowLayout {
                                                                                                  readonly property string __hqmlNodeId: "0/0/0/1/0"
                                                                                                  readonly property string __hqmlTagName: "div"
                                                                                                                    spacing: 6
                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                      Item {
                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                        Layout.fillWidth: false
                                                                                                                                        implicitWidth: 12
                                                                                                                                        implicitHeight: 28
                                                                                                                                      Qq.Text {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/1/0/0"
                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                        color: "#202020"
                                                                                                                                        font.pixelSize: 10
                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                        text: ($d.hqSyncRev, ((((((typeof hq_b_gridExpanded !== "undefined") ? String(!!hq_b_gridExpanded) : ((typeof hq_s_gridExpanded !== "undefined") ? String(hq_s_gridExpanded) : ""))) !== "" && (((typeof hq_b_gridExpanded !== "undefined") ? String(!!hq_b_gridExpanded) : ((typeof hq_s_gridExpanded !== "undefined") ? String(hq_s_gridExpanded) : ""))) !== "false" && (((typeof hq_b_gridExpanded !== "undefined") ? String(!!hq_b_gridExpanded) : ((typeof hq_s_gridExpanded !== "undefined") ? String(hq_s_gridExpanded) : ""))) !== "0") ? "▼" : "▶")))
                                                                                                                                      }
                                                                                                                                      }
                                                                                                                                      Item {
                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                        Layout.fillWidth: false
                                                                                                                                        implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                        implicitHeight: 28
                                                                                                                                      Qq.Text {
                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/1/0/1"
                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                        color: "#202020"
                                                                                                                                        font.pixelSize: 12
                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                        font.bold: true
                                                                                                                                        text: ($d.hqSyncRev, (((typeof hq_b_sectionGrid !== "undefined") ? String(!!hq_b_sectionGrid) : ((typeof hq_s_sectionGrid !== "undefined") ? String(hq_s_sectionGrid) : ""))))
                                                                                                                                      }
                                                                                                                                      }
                                                                                                                                      Item {
                                                                                                                                        Layout.fillWidth: true
                                                                                                                                        Layout.minimumWidth: 0
                                                                                                                                        Layout.horizontalStretchFactor: 1
                                                                                                                                      }
                                                                                                                  }
                                                                                                                }
                                                                                                              }
                                                                                                            }
                                                                                                          }
                                                                                                        }
                                                                                                      }
                                                                                    Loader {
                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                      active: (typeof hq_b_gridExpanded !== "undefined" ? hq_b_gridExpanded : false)
                                                                                      height: active && item ? item.implicitHeight : 0
                                                                                      sourceComponent: Component {
                                                                                        Item {
                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                          implicitHeight: 0 + 0 + __pcbBoxPad_19.implicitHeight
                                                                                          Item {
                                                                                            id: __pcbBoxPad_19
                                                                                            anchors.left: parent.left
                                                                                            anchors.right: parent.right
                                                                                            anchors.top: parent.top
                                                                                            anchors.leftMargin: 0
                                                                                            anchors.rightMargin: 0
                                                                                            anchors.topMargin: 0
                                                                                            anchors.bottomMargin: 0
                                                                                            implicitHeight: 6 + 10 + __pcbBoxIn_19.implicitHeight
                                                                                            Item {
                                                                                              id: __pcbBoxIn_19
                                                                                              anchors.fill: parent
                                                                                              anchors.leftMargin: 8
                                                                                              anchors.rightMargin: 8
                                                                                              anchors.topMargin: 6
                                                                                              anchors.bottomMargin: 10
                                                                                              implicitHeight: childrenRect.height
                                                                                              Column {
                                                                                                                readonly property string __hqmlNodeId: "0/0/0/1/1"
                                                                                                                readonly property string __hqmlTagName: "div"
                                                                                                spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                                width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                    Item {
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                      implicitHeight: Math.max(26, __pcbMmSz_20.implicitHeight)
                                                                                                                      Item {
                                                                                                                        id: __pcbMmSz_20
                                                                                                                        property bool __pcbExplicitWidthHost: false
                                                                                                                        property bool __pcbExplicitHeightHost: false
                                                                                                                        width: (parent ? parent.width : implicitWidth)
                                                                                                                        implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                        implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                        Item {
                                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                                          implicitHeight: 0 + 4 + __pcbBoxPad_20.implicitHeight
                                                                                                                          Item {
                                                                                                                            id: __pcbBoxPad_20
                                                                                                                            anchors.left: parent.left
                                                                                                                            anchors.right: parent.right
                                                                                                                            anchors.top: parent.top
                                                                                                                            anchors.leftMargin: 0
                                                                                                                            anchors.rightMargin: 0
                                                                                                                            anchors.topMargin: 0
                                                                                                                            anchors.bottomMargin: 4
                                                                                                                            implicitHeight: 0 + 0 + __pcbBoxIn_20.implicitHeight
                                                                                                                            Item {
                                                                                                                              id: __pcbBoxIn_20
                                                                                                                              anchors.fill: parent
                                                                                                                              anchors.leftMargin: 0
                                                                                                                              anchors.rightMargin: 0
                                                                                                                              anchors.topMargin: 0
                                                                                                                              anchors.bottomMargin: 0
                                                                                                                              implicitHeight: childrenRect.height
                                                                                                                              RowLayout {
                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/0"
                                                                                                                    readonly property string __hqmlTagName: "div"
                                                                                                                                spacing: 8
                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: 48
                                                                                                                                              Layout.minimumHeight: 26
                                                                                                                                              implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/1/1/0/0"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 12
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              text: ($d.hqSyncRev, (((typeof hq_b_styleLabel !== "undefined") ? String(!!hq_b_styleLabel) : ((typeof hq_s_styleLabel !== "undefined") ? String(hq_s_styleLabel) : ""))))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                              Layout.minimumHeight: 26
                                                                                                                                              implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                            RowLayout {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/1/1/0/1"
                                                                                                                                              readonly property string __hqmlTagName: "div"
                                                                                                                                                              spacing: 2
                                                                                                                                                              width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillHeight: true
                                                                                                                                                                                Layout.fillWidth: false
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                Layout.minimumHeight: 22
                                                                                                                                                                                implicitHeight: 22
                                                                                                                                                                              Item {
                                                                                                                                                                                width: 40
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                height: Math.max(22, 22)
                                                                                                                                                                                implicitHeight: Math.max(22, 22)
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbMmSz_23
                                                                                                                                                                                  property bool __pcbExplicitWidthHost: true
                                                                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                  Item {
                                                                                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/0/1/0"
                                                                                                                                                                                    readonly property string __hqmlTagName: "button"
                                                                                                                                                                                    id: pcbHqBtn_23_0_0_0_1_1_0_1_0
                                                                                                                                                                                    property bool checked: !!((typeof hq_b_gridStyleDot !== "undefined" ? hq_b_gridStyleDot : false))
                                                                                                                                                                                    enabled: true
                                                                                                                                                                                    opacity: enabled ? 1.0 : 0.55
                                                                                                                                                                                    implicitWidth: Math.ceil(__pcbHqTapLbl_7.contentWidth) + 0
                                                                                                                                                                                    width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                    implicitHeight: Math.max(1, __pcbHqTapLbl_7.implicitHeight + 0)
                                                                                                                                                                                    height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                                                    readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                                                                    readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      z: -1
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      radius: 2
                                                                                                                                                                                      color: parent.__pcbHqBtnBg
                                                                                                                                                                                    }
                                                                                                                                                                                    Text {
                                                                                                                                                                                      id: __pcbHqTapLbl_7
                                                                                                                                                                                      text: ($d.hqSyncRev, (((typeof hq_b_styleDot !== "undefined") ? String(!!hq_b_styleDot) : ((typeof hq_s_styleDot !== "undefined") ? String(hq_s_styleDot) : ""))))
                                                                                                                                                                                      x: 0
                                                                                                                                                                                      y: 0
                                                                                                                                                                                      width: Math.max(0, parent.width - 0)
                                                                                                                                                                                      height: Math.max(0, parent.height - 0)
                                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                                      font.pixelSize: 11
                                                                                                                                                                                      color: parent.__pcbHqBtnFg
                                                                                                                                                                                      horizontalAlignment: Text.AlignHCenter
                                                                                                                                                                                      verticalAlignment: Text.AlignVCenter
                                                                                                                                                                                      wrapMode: Text.NoWrap
                                                                                                                                                                                      elide: Text.ElideRight
                                                                                                                                                                                    }
                                                                                                                                                                                    Connections {
                                                                                                                                                                                      target: $d
                                                                                                                                                                                      function onHqSyncRevChanged() { pcbHqBtn_23_0_0_0_1_1_0_1_0.checked = !!((typeof hq_b_gridStyleDot !== "undefined" ? hq_b_gridStyleDot : false)) }
                                                                                                                                                                                    }
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      color: "transparent"
                                                                                                                                                                                      z: 2
                                                                                                                                                                                      TapHandler {
                                                                                                                                                                                        gesturePolicy: TapHandler.DragThreshold
                                                                                                                                                                                        onTapped: function() { pcbHqBtn_23_0_0_0_1_1_0_1_0.checked = !pcbHqBtn_23_0_0_0_1_1_0_1_0.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "gridStyleDot", value: pcbHqBtn_23_0_0_0_1_1_0_1_0.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "setGridStyle", currentTarget: { dataset: { style:"dot" } } })); }
                                                                                                                                                                                      }
                                                                                                                                                                                      HoverHandler {
                                                                                                                                                                                        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                                                                        cursorShape: Qt.PointingHandCursor
                                                                                                                                                                                      }
                                                                                                                                                                                    }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                                                              }
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillHeight: true
                                                                                                                                                                                Layout.fillWidth: false
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                Layout.minimumHeight: 22
                                                                                                                                                                                implicitHeight: 22
                                                                                                                                                                              Item {
                                                                                                                                                                                width: 40
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                height: Math.max(22, 22)
                                                                                                                                                                                implicitHeight: Math.max(22, 22)
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbMmSz_24
                                                                                                                                                                                  property bool __pcbExplicitWidthHost: true
                                                                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                  Item {
                                                                                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/0/1/1"
                                                                                                                                                                                    readonly property string __hqmlTagName: "button"
                                                                                                                                                                                    id: pcbHqBtn_24_0_0_0_1_1_0_1_1
                                                                                                                                                                                    property bool checked: !!((typeof hq_b_gridStyleLine !== "undefined" ? hq_b_gridStyleLine : false))
                                                                                                                                                                                    enabled: true
                                                                                                                                                                                    opacity: enabled ? 1.0 : 0.55
                                                                                                                                                                                    implicitWidth: Math.ceil(__pcbHqTapLbl_8.contentWidth) + 0
                                                                                                                                                                                    width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                    implicitHeight: Math.max(1, __pcbHqTapLbl_8.implicitHeight + 0)
                                                                                                                                                                                    height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                                                    readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                                                                    readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      z: -1
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      radius: 2
                                                                                                                                                                                      color: parent.__pcbHqBtnBg
                                                                                                                                                                                    }
                                                                                                                                                                                    Text {
                                                                                                                                                                                      id: __pcbHqTapLbl_8
                                                                                                                                                                                      text: ($d.hqSyncRev, (((typeof hq_b_styleLine !== "undefined") ? String(!!hq_b_styleLine) : ((typeof hq_s_styleLine !== "undefined") ? String(hq_s_styleLine) : ""))))
                                                                                                                                                                                      x: 0
                                                                                                                                                                                      y: 0
                                                                                                                                                                                      width: Math.max(0, parent.width - 0)
                                                                                                                                                                                      height: Math.max(0, parent.height - 0)
                                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                                      font.pixelSize: 11
                                                                                                                                                                                      color: parent.__pcbHqBtnFg
                                                                                                                                                                                      horizontalAlignment: Text.AlignHCenter
                                                                                                                                                                                      verticalAlignment: Text.AlignVCenter
                                                                                                                                                                                      wrapMode: Text.NoWrap
                                                                                                                                                                                      elide: Text.ElideRight
                                                                                                                                                                                    }
                                                                                                                                                                                    Connections {
                                                                                                                                                                                      target: $d
                                                                                                                                                                                      function onHqSyncRevChanged() { pcbHqBtn_24_0_0_0_1_1_0_1_1.checked = !!((typeof hq_b_gridStyleLine !== "undefined" ? hq_b_gridStyleLine : false)) }
                                                                                                                                                                                    }
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      color: "transparent"
                                                                                                                                                                                      z: 2
                                                                                                                                                                                      TapHandler {
                                                                                                                                                                                        gesturePolicy: TapHandler.DragThreshold
                                                                                                                                                                                        onTapped: function() { pcbHqBtn_24_0_0_0_1_1_0_1_1.checked = !pcbHqBtn_24_0_0_0_1_1_0_1_1.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "gridStyleLine", value: pcbHqBtn_24_0_0_0_1_1_0_1_1.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "setGridStyle", currentTarget: { dataset: { style:"line" } } })); }
                                                                                                                                                                                      }
                                                                                                                                                                                      HoverHandler {
                                                                                                                                                                                        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                                                                        cursorShape: Qt.PointingHandCursor
                                                                                                                                                                                      }
                                                                                                                                                                                    }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                                                              }
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillHeight: true
                                                                                                                                                                                Layout.fillWidth: false
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                Layout.minimumHeight: 22
                                                                                                                                                                                implicitHeight: 22
                                                                                                                                                                              Item {
                                                                                                                                                                                width: 40
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                height: Math.max(22, 22)
                                                                                                                                                                                implicitHeight: Math.max(22, 22)
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbMmSz_25
                                                                                                                                                                                  property bool __pcbExplicitWidthHost: true
                                                                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                  Item {
                                                                                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/0/1/2"
                                                                                                                                                                                    readonly property string __hqmlTagName: "button"
                                                                                                                                                                                    id: pcbHqBtn_25_0_0_0_1_1_0_1_2
                                                                                                                                                                                    property bool checked: !!((typeof hq_b_gridStyleNone !== "undefined" ? hq_b_gridStyleNone : false))
                                                                                                                                                                                    enabled: true
                                                                                                                                                                                    opacity: enabled ? 1.0 : 0.55
                                                                                                                                                                                    implicitWidth: Math.ceil(__pcbHqTapLbl_9.contentWidth) + 0
                                                                                                                                                                                    width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                    implicitHeight: Math.max(1, __pcbHqTapLbl_9.implicitHeight + 0)
                                                                                                                                                                                    height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                                                    readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                                                                    readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      z: -1
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      radius: 2
                                                                                                                                                                                      color: parent.__pcbHqBtnBg
                                                                                                                                                                                    }
                                                                                                                                                                                    Text {
                                                                                                                                                                                      id: __pcbHqTapLbl_9
                                                                                                                                                                                      text: ($d.hqSyncRev, (((typeof hq_b_styleNone !== "undefined") ? String(!!hq_b_styleNone) : ((typeof hq_s_styleNone !== "undefined") ? String(hq_s_styleNone) : ""))))
                                                                                                                                                                                      x: 0
                                                                                                                                                                                      y: 0
                                                                                                                                                                                      width: Math.max(0, parent.width - 0)
                                                                                                                                                                                      height: Math.max(0, parent.height - 0)
                                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                                      font.pixelSize: 11
                                                                                                                                                                                      color: parent.__pcbHqBtnFg
                                                                                                                                                                                      horizontalAlignment: Text.AlignHCenter
                                                                                                                                                                                      verticalAlignment: Text.AlignVCenter
                                                                                                                                                                                      wrapMode: Text.NoWrap
                                                                                                                                                                                      elide: Text.ElideRight
                                                                                                                                                                                    }
                                                                                                                                                                                    Connections {
                                                                                                                                                                                      target: $d
                                                                                                                                                                                      function onHqSyncRevChanged() { pcbHqBtn_25_0_0_0_1_1_0_1_2.checked = !!((typeof hq_b_gridStyleNone !== "undefined" ? hq_b_gridStyleNone : false)) }
                                                                                                                                                                                    }
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      color: "transparent"
                                                                                                                                                                                      z: 2
                                                                                                                                                                                      TapHandler {
                                                                                                                                                                                        gesturePolicy: TapHandler.DragThreshold
                                                                                                                                                                                        onTapped: function() { pcbHqBtn_25_0_0_0_1_1_0_1_2.checked = !pcbHqBtn_25_0_0_0_1_1_0_1_2.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "gridStyleNone", value: pcbHqBtn_25_0_0_0_1_1_0_1_2.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "setGridStyle", currentTarget: { dataset: { style:"none" } } })); }
                                                                                                                                                                                      }
                                                                                                                                                                                      HoverHandler {
                                                                                                                                                                                        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                                                                        cursorShape: Qt.PointingHandCursor
                                                                                                                                                                                      }
                                                                                                                                                                                    }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                                                              }
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillWidth: true
                                                                                                                                                                                Layout.minimumWidth: 0
                                                                                                                                                                                Layout.horizontalStretchFactor: 1
                                                                                                                                                                              }
                                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.fillWidth: true
                                                                                                                                              Layout.minimumWidth: 0
                                                                                                                                              Layout.horizontalStretchFactor: 1
                                                                                                                                            }
                                                                                                                              }
                                                                                                                            }
                                                                                                                          }
                                                                                                                        }
                                                                                                                      }
                                                                                                                    }
                                                                                                                    Item {
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                      implicitHeight: Math.max(26, __pcbMmSz_26.implicitHeight)
                                                                                                                      Item {
                                                                                                                        id: __pcbMmSz_26
                                                                                                                        property bool __pcbExplicitWidthHost: false
                                                                                                                        property bool __pcbExplicitHeightHost: false
                                                                                                                        width: (parent ? parent.width : implicitWidth)
                                                                                                                        implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                        implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                        Item {
                                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                                          implicitHeight: 0 + 4 + __pcbBoxPad_26.implicitHeight
                                                                                                                          Item {
                                                                                                                            id: __pcbBoxPad_26
                                                                                                                            anchors.left: parent.left
                                                                                                                            anchors.right: parent.right
                                                                                                                            anchors.top: parent.top
                                                                                                                            anchors.leftMargin: 0
                                                                                                                            anchors.rightMargin: 0
                                                                                                                            anchors.topMargin: 0
                                                                                                                            anchors.bottomMargin: 4
                                                                                                                            implicitHeight: 0 + 0 + __pcbBoxIn_26.implicitHeight
                                                                                                                            Item {
                                                                                                                              id: __pcbBoxIn_26
                                                                                                                              anchors.fill: parent
                                                                                                                              anchors.leftMargin: 0
                                                                                                                              anchors.rightMargin: 0
                                                                                                                              anchors.topMargin: 0
                                                                                                                              anchors.bottomMargin: 0
                                                                                                                              implicitHeight: childrenRect.height
                                                                                                                              RowLayout {
                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/1"
                                                                                                                    readonly property string __hqmlTagName: "div"
                                                                                                                                spacing: 8
                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: 120
                                                                                                                                              Layout.minimumHeight: 26
                                                                                                                                              implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/1/1/1/0"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 12
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              text: ($d.hqSyncRev, (((typeof hq_b_electricalSnapLabel !== "undefined") ? String(!!hq_b_electricalSnapLabel) : ((typeof hq_s_electricalSnapLabel !== "undefined") ? String(hq_s_electricalSnapLabel) : ""))))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                              Layout.minimumHeight: 26
                                                                                                                                              implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                            RowLayout {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/1/1/1/1"
                                                                                                                                              readonly property string __hqmlTagName: "div"
                                                                                                                                                              spacing: 2
                                                                                                                                                              width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillHeight: true
                                                                                                                                                                                Layout.fillWidth: false
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                Layout.minimumHeight: 22
                                                                                                                                                                                implicitHeight: 22
                                                                                                                                                                              Item {
                                                                                                                                                                                width: 40
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                height: Math.max(22, 22)
                                                                                                                                                                                implicitHeight: Math.max(22, 22)
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbMmSz_29
                                                                                                                                                                                  property bool __pcbExplicitWidthHost: true
                                                                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                  Item {
                                                                                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/1/1/0"
                                                                                                                                                                                    readonly property string __hqmlTagName: "button"
                                                                                                                                                                                    id: pcbHqBtn_29_0_0_0_1_1_1_1_0
                                                                                                                                                                                    property bool checked: !!((typeof hq_b_electricalSnap11 !== "undefined" ? hq_b_electricalSnap11 : false))
                                                                                                                                                                                    enabled: true
                                                                                                                                                                                    opacity: enabled ? 1.0 : 0.55
                                                                                                                                                                                    implicitWidth: Math.ceil(__pcbHqTapLbl_10.contentWidth) + 0
                                                                                                                                                                                    width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                    implicitHeight: Math.max(1, __pcbHqTapLbl_10.implicitHeight + 0)
                                                                                                                                                                                    height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                                                    readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                                                                    readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      z: -1
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      radius: 2
                                                                                                                                                                                      color: parent.__pcbHqBtnBg
                                                                                                                                                                                    }
                                                                                                                                                                                    Text {
                                                                                                                                                                                      id: __pcbHqTapLbl_10
                                                                                                                                                                                      text: ($d.hqSyncRev, ("1/1"))
                                                                                                                                                                                      x: 0
                                                                                                                                                                                      y: 0
                                                                                                                                                                                      width: Math.max(0, parent.width - 0)
                                                                                                                                                                                      height: Math.max(0, parent.height - 0)
                                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                                      font.pixelSize: 11
                                                                                                                                                                                      color: parent.__pcbHqBtnFg
                                                                                                                                                                                      horizontalAlignment: Text.AlignHCenter
                                                                                                                                                                                      verticalAlignment: Text.AlignVCenter
                                                                                                                                                                                      wrapMode: Text.NoWrap
                                                                                                                                                                                      elide: Text.ElideRight
                                                                                                                                                                                    }
                                                                                                                                                                                    Connections {
                                                                                                                                                                                      target: $d
                                                                                                                                                                                      function onHqSyncRevChanged() { pcbHqBtn_29_0_0_0_1_1_1_1_0.checked = !!((typeof hq_b_electricalSnap11 !== "undefined" ? hq_b_electricalSnap11 : false)) }
                                                                                                                                                                                    }
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      color: "transparent"
                                                                                                                                                                                      z: 2
                                                                                                                                                                                      TapHandler {
                                                                                                                                                                                        gesturePolicy: TapHandler.DragThreshold
                                                                                                                                                                                        onTapped: function() { pcbHqBtn_29_0_0_0_1_1_1_1_0.checked = !pcbHqBtn_29_0_0_0_1_1_1_1_0.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "electricalSnap11", value: pcbHqBtn_29_0_0_0_1_1_1_1_0.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "setElectricalSnap", currentTarget: { dataset: { snap:"1/1" } } })); }
                                                                                                                                                                                      }
                                                                                                                                                                                      HoverHandler {
                                                                                                                                                                                        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                                                                        cursorShape: Qt.PointingHandCursor
                                                                                                                                                                                      }
                                                                                                                                                                                    }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                                                              }
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillHeight: true
                                                                                                                                                                                Layout.fillWidth: false
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                Layout.minimumHeight: 22
                                                                                                                                                                                implicitHeight: 22
                                                                                                                                                                              Item {
                                                                                                                                                                                width: 40
                                                                                                                                                                                implicitWidth: 40
                                                                                                                                                                                height: Math.max(22, 22)
                                                                                                                                                                                implicitHeight: Math.max(22, 22)
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbMmSz_30
                                                                                                                                                                                  property bool __pcbExplicitWidthHost: true
                                                                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                  Item {
                                                                                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/1/1/1"
                                                                                                                                                                                    readonly property string __hqmlTagName: "button"
                                                                                                                                                                                    id: pcbHqBtn_30_0_0_0_1_1_1_1_1
                                                                                                                                                                                    property bool checked: !!((typeof hq_b_electricalSnap12 !== "undefined" ? hq_b_electricalSnap12 : false))
                                                                                                                                                                                    enabled: true
                                                                                                                                                                                    opacity: enabled ? 1.0 : 0.55
                                                                                                                                                                                    implicitWidth: Math.ceil(__pcbHqTapLbl_11.contentWidth) + 0
                                                                                                                                                                                    width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                    implicitHeight: Math.max(1, __pcbHqTapLbl_11.implicitHeight + 0)
                                                                                                                                                                                    height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                                                    readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                                                                    readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      z: -1
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      radius: 2
                                                                                                                                                                                      color: parent.__pcbHqBtnBg
                                                                                                                                                                                    }
                                                                                                                                                                                    Text {
                                                                                                                                                                                      id: __pcbHqTapLbl_11
                                                                                                                                                                                      text: ($d.hqSyncRev, ("1/2"))
                                                                                                                                                                                      x: 0
                                                                                                                                                                                      y: 0
                                                                                                                                                                                      width: Math.max(0, parent.width - 0)
                                                                                                                                                                                      height: Math.max(0, parent.height - 0)
                                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                                      font.pixelSize: 11
                                                                                                                                                                                      color: parent.__pcbHqBtnFg
                                                                                                                                                                                      horizontalAlignment: Text.AlignHCenter
                                                                                                                                                                                      verticalAlignment: Text.AlignVCenter
                                                                                                                                                                                      wrapMode: Text.NoWrap
                                                                                                                                                                                      elide: Text.ElideRight
                                                                                                                                                                                    }
                                                                                                                                                                                    Connections {
                                                                                                                                                                                      target: $d
                                                                                                                                                                                      function onHqSyncRevChanged() { pcbHqBtn_30_0_0_0_1_1_1_1_1.checked = !!((typeof hq_b_electricalSnap12 !== "undefined" ? hq_b_electricalSnap12 : false)) }
                                                                                                                                                                                    }
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      color: "transparent"
                                                                                                                                                                                      z: 2
                                                                                                                                                                                      TapHandler {
                                                                                                                                                                                        gesturePolicy: TapHandler.DragThreshold
                                                                                                                                                                                        onTapped: function() { pcbHqBtn_30_0_0_0_1_1_1_1_1.checked = !pcbHqBtn_30_0_0_0_1_1_1_1_1.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "electricalSnap12", value: pcbHqBtn_30_0_0_0_1_1_1_1_1.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "setElectricalSnap", currentTarget: { dataset: { snap:"1/2" } } })); }
                                                                                                                                                                                      }
                                                                                                                                                                                      HoverHandler {
                                                                                                                                                                                        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                                                                        cursorShape: Qt.PointingHandCursor
                                                                                                                                                                                      }
                                                                                                                                                                                    }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                                                              }
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillHeight: true
                                                                                                                                                                                Layout.fillWidth: false
                                                                                                                                                                                implicitWidth: 44
                                                                                                                                                                                Layout.minimumHeight: 22
                                                                                                                                                                                implicitHeight: 22
                                                                                                                                                                              Item {
                                                                                                                                                                                width: 44
                                                                                                                                                                                implicitWidth: 44
                                                                                                                                                                                height: Math.max(22, 22)
                                                                                                                                                                                implicitHeight: Math.max(22, 22)
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbMmSz_31
                                                                                                                                                                                  property bool __pcbExplicitWidthHost: true
                                                                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                  Item {
                                                                                                                                                                                    readonly property string __hqmlNodeId: "0/0/0/1/1/1/1/2"
                                                                                                                                                                                    readonly property string __hqmlTagName: "button"
                                                                                                                                                                                    id: pcbHqBtn_31_0_0_0_1_1_1_1_2
                                                                                                                                                                                    property bool checked: !!((typeof hq_b_electricalSnap110 !== "undefined" ? hq_b_electricalSnap110 : false))
                                                                                                                                                                                    enabled: true
                                                                                                                                                                                    opacity: enabled ? 1.0 : 0.55
                                                                                                                                                                                    implicitWidth: Math.ceil(__pcbHqTapLbl_12.contentWidth) + 0
                                                                                                                                                                                    width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                    implicitHeight: Math.max(1, __pcbHqTapLbl_12.implicitHeight + 0)
                                                                                                                                                                                    height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                                                    readonly property string __pcbHqBtnFg: "#ffffff"
                                                                                                                                                                                    readonly property string __pcbHqBtnBg: "#3295e6"
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      z: -1
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      radius: 2
                                                                                                                                                                                      color: parent.__pcbHqBtnBg
                                                                                                                                                                                    }
                                                                                                                                                                                    Text {
                                                                                                                                                                                      id: __pcbHqTapLbl_12
                                                                                                                                                                                      text: ($d.hqSyncRev, ("1/10"))
                                                                                                                                                                                      x: 0
                                                                                                                                                                                      y: 0
                                                                                                                                                                                      width: Math.max(0, parent.width - 0)
                                                                                                                                                                                      height: Math.max(0, parent.height - 0)
                                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                                      font.pixelSize: 11
                                                                                                                                                                                      color: parent.__pcbHqBtnFg
                                                                                                                                                                                      horizontalAlignment: Text.AlignHCenter
                                                                                                                                                                                      verticalAlignment: Text.AlignVCenter
                                                                                                                                                                                      wrapMode: Text.NoWrap
                                                                                                                                                                                      elide: Text.ElideRight
                                                                                                                                                                                    }
                                                                                                                                                                                    Connections {
                                                                                                                                                                                      target: $d
                                                                                                                                                                                      function onHqSyncRevChanged() { pcbHqBtn_31_0_0_0_1_1_1_1_2.checked = !!((typeof hq_b_electricalSnap110 !== "undefined" ? hq_b_electricalSnap110 : false)) }
                                                                                                                                                                                    }
                                                                                                                                                                                    Rectangle {
                                                                                                                                                                                      anchors.fill: parent
                                                                                                                                                                                      color: "transparent"
                                                                                                                                                                                      z: 2
                                                                                                                                                                                      TapHandler {
                                                                                                                                                                                        gesturePolicy: TapHandler.DragThreshold
                                                                                                                                                                                        onTapped: function() { pcbHqBtn_31_0_0_0_1_1_1_1_2.checked = !pcbHqBtn_31_0_0_0_1_1_1_1_2.checked; $d.postEvent("hq.patch", JSON.stringify({ path: "electricalSnap110", value: pcbHqBtn_31_0_0_0_1_1_1_1_2.checked })); $d.postEvent("hq.event", JSON.stringify({ handler: "setElectricalSnap", currentTarget: { dataset: { snap:"1/10" } } })); }
                                                                                                                                                                                      }
                                                                                                                                                                                      HoverHandler {
                                                                                                                                                                                        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchScreen | PointerDevice.TouchPad
                                                                                                                                                                                        cursorShape: Qt.PointingHandCursor
                                                                                                                                                                                      }
                                                                                                                                                                                    }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                                                              }
                                                                                                                                                                              Item {
                                                                                                                                                                                Layout.fillWidth: true
                                                                                                                                                                                Layout.minimumWidth: 0
                                                                                                                                                                                Layout.horizontalStretchFactor: 1
                                                                                                                                                                              }
                                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.fillWidth: true
                                                                                                                                              Layout.minimumWidth: 0
                                                                                                                                              Layout.horizontalStretchFactor: 1
                                                                                                                                            }
                                                                                                                              }
                                                                                                                            }
                                                                                                                          }
                                                                                                                        }
                                                                                                                      }
                                                                                                                    }
                                                                                              }
                                                                                            }
                                                                                          }
                                                                                        }
                                                                                      }
                                                                                    }
                                                                    }
                                                                  }
                                                                }
                                                  Loader {
                                                    width: (parent ? parent.width : implicitWidth)
                                                    active: (typeof hq_b_hasSelection !== "undefined" ? hq_b_hasSelection : false)
                                                    height: active && item ? item.implicitHeight : 0
                                                    sourceComponent: Component {
                                                      Column {
                                                                    readonly property string __hqmlNodeId: "0/0/0/2"
                                                                    readonly property string __hqmlTagName: "div"
                                                        spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                            Item {
                                                                              width: (parent ? parent.width * 1 : implicitWidth)
                                                                              implicitWidth: __pcbMmSz_33.implicitWidth
                                                                              implicitHeight: __pcbMmSz_33.implicitHeight
                                                                              Item {
                                                                                id: __pcbMmSz_33
                                                                                property bool __pcbExplicitWidthHost: true
                                                                                property bool __pcbExplicitHeightHost: false
                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                Column {
                                                                      readonly property string __hqmlNodeId: "0/0/0/2/0"
                                                                      readonly property string __hqmlTagName: "div"
                                                                                  spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                  width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                              Item {
                                                                                                                id: __pcbHqPtrWrap_34
                                                                                                                enabled: true
                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                implicitWidth: __pcbHqPtrInner_34.implicitWidth
                                                                                                                implicitHeight: __pcbHqPtrInner_34.implicitHeight
                                                                                                                height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : Math.max(implicitHeight, __pcbHqPtrInner_34.height)
                                                                                                                MouseArea {
                                                                                                                  id: __pcbHqPtrMouse_34
                                                                                                                  anchors.fill: parent
                                                                                                                  z: -1
                                                                                                                  hoverEnabled: true
                                                                                                                  acceptedButtons: Qt.LeftButton
                                                                                                                  cursorShape: Qt.ArrowCursor
                                                                                                                  onClicked: function(mouse) {
                                                                                                                    if (mouse.button === Qt.RightButton) return
                                                                                                                    if (mouse.button === Qt.MiddleButton) return
                                                                                                                    if (mouse.button === Qt.LeftButton) { $d.postEvent("hq.event", JSON.stringify({ handler: "toggleSection", currentTarget: { dataset: { section:"general" } } })); return }
                                                                                                                  }
                                                                                                                }
                                                                                                                Item {
                                                                                                                  id: __pcbHqPtrInner_34
                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                  height: 28
                                                                                                                  implicitHeight: 28
                                                                                                                  Item {
                                                                                                                    id: __pcbMmSz_34
                                                                                                                    property bool __pcbExplicitWidthHost: false
                                                                                                                    property bool __pcbExplicitHeightHost: true
                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                    height: (parent ? parent.height : implicitHeight)
                                                                                                                    implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                    implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                    Item {
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                      implicitHeight: 0 + 0 + __pcbBoxPad_34.implicitHeight
                                                                                                                      Item {
                                                                                                                        id: __pcbBoxPad_34
                                                                                                                        anchors.left: parent.left
                                                                                                                        anchors.right: parent.right
                                                                                                                        anchors.top: parent.top
                                                                                                                        anchors.leftMargin: 0
                                                                                                                        anchors.rightMargin: 0
                                                                                                                        anchors.topMargin: 0
                                                                                                                        anchors.bottomMargin: 0
                                                                                                                        implicitHeight: 0 + 0 + __pcbBoxIn_34.implicitHeight
                                                                                                                        Item {
                                                                                                                          id: __pcbBoxIn_34
                                                                                                                          anchors.fill: parent
                                                                                                                          anchors.leftMargin: 8
                                                                                                                          anchors.rightMargin: 8
                                                                                                                          anchors.topMargin: 0
                                                                                                                          anchors.bottomMargin: 0
                                                                                                                          implicitHeight: childrenRect.height
                                                                                                                          RowLayout {
                                                                                                            readonly property string __hqmlNodeId: "0/0/0/2/0/0"
                                                                                                            readonly property string __hqmlTagName: "div"
                                                                                                                            spacing: 6
                                                                                                                            width: (parent ? parent.width : implicitWidth)
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: 12
                                                                                                                                              implicitHeight: 28
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/2/0/0/0"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 10
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              text: ($d.hqSyncRev, ((((((typeof hq_b_generalExpanded !== "undefined") ? String(!!hq_b_generalExpanded) : ((typeof hq_s_generalExpanded !== "undefined") ? String(hq_s_generalExpanded) : ""))) !== "" && (((typeof hq_b_generalExpanded !== "undefined") ? String(!!hq_b_generalExpanded) : ((typeof hq_s_generalExpanded !== "undefined") ? String(hq_s_generalExpanded) : ""))) !== "false" && (((typeof hq_b_generalExpanded !== "undefined") ? String(!!hq_b_generalExpanded) : ((typeof hq_s_generalExpanded !== "undefined") ? String(hq_s_generalExpanded) : ""))) !== "0") ? "▼" : "▶")))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                              implicitHeight: 28
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/2/0/0/1"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 12
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              font.bold: true
                                                                                                                                              text: ($d.hqSyncRev, (((typeof hq_b_sectionGeneral !== "undefined") ? String(!!hq_b_sectionGeneral) : ((typeof hq_s_sectionGeneral !== "undefined") ? String(hq_s_sectionGeneral) : ""))))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.fillWidth: true
                                                                                                                                              Layout.minimumWidth: 0
                                                                                                                                              Layout.horizontalStretchFactor: 1
                                                                                                                                            }
                                                                                                                          }
                                                                                                                        }
                                                                                                                      }
                                                                                                                    }
                                                                                                                  }
                                                                                                                }
                                                                                                              }
                                                                                              Loader {
                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                active: (typeof hq_b_generalExpanded !== "undefined" ? hq_b_generalExpanded : false)
                                                                                                height: active && item ? item.implicitHeight : 0
                                                                                                sourceComponent: Component {
                                                                                                  Item {
                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                    implicitHeight: 0 + 0 + __pcbBoxPad_37.implicitHeight
                                                                                                    Item {
                                                                                                      id: __pcbBoxPad_37
                                                                                                      anchors.left: parent.left
                                                                                                      anchors.right: parent.right
                                                                                                      anchors.top: parent.top
                                                                                                      anchors.leftMargin: 0
                                                                                                      anchors.rightMargin: 0
                                                                                                      anchors.topMargin: 0
                                                                                                      anchors.bottomMargin: 0
                                                                                                      implicitHeight: 6 + 10 + __pcbBoxIn_37.implicitHeight
                                                                                                      Item {
                                                                                                        id: __pcbBoxIn_37
                                                                                                        anchors.fill: parent
                                                                                                        anchors.leftMargin: 8
                                                                                                        anchors.rightMargin: 8
                                                                                                        anchors.topMargin: 6
                                                                                                        anchors.bottomMargin: 10
                                                                                                        implicitHeight: childrenRect.height
                                                                                                        Column {
                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/2/0/1"
                                                                                                                        readonly property string __hqmlTagName: "div"
                                                                                                          spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                                          width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                  Item {
                                                                                                                    width: (parent ? parent.width * 1 : implicitWidth)
                                                                                                                    implicitWidth: __pcbMmSz_38.implicitWidth
                                                                                                                    implicitHeight: __pcbMmSz_38.implicitHeight
                                                                                                                    Item {
                                                                                                                      id: __pcbMmSz_38
                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                      property bool __pcbExplicitHeightHost: false
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                      ListView {
                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/2/0/1/0"
                                                                                                                        readonly property string __hqmlTagName: "virtual-list"
                                                                                                                        id: __pcbVirtList_38
                                                                                                                        objectName: ""
                                                                                                                        clip: true
                                                                                                                        readonly property string __pcbVirtualListItemsPath: "compPropRows"
                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                        height: ((parent && parent.height > 0) ? parent.height : 360)
                                                                                                                        model: ($d.hqSyncRev, ((typeof hq_l_compPropRows !== "undefined" && hq_l_compPropRows !== null ? hq_l_compPropRows : [])))
                                                                                                                        cacheBuffer: 176
                                                                                                                        boundsBehavior: Flickable.StopAtBounds
                                                                                                                        // AsNeeded：内容未溢出时不占右侧，避免末列数字被 AlwaysOn 滚动条遮挡。
                                                                                                                        ScrollBar.vertical: ScrollBar {
                                                                                                                          policy: ScrollBar.AsNeeded
                                                                                                                          interactive: true
                                                                                                                        }
                                                                                                                        property int pcbObservedScrollRev: (typeof __pcb_hq_scroll_rev !== "undefined") ? Number(__pcb_hq_scroll_rev) : 0
                                                                                                                        onPcbObservedScrollRevChanged: __pcbApplyScrollTo()
                                                                                                                        function __pcbRefreshModel() {
                                                                                                                          var keepY = contentY
                                                                                                                          model = ($d.hqSyncRev, ((typeof hq_l_compPropRows !== "undefined" && hq_l_compPropRows !== null ? hq_l_compPropRows : [])))
                                                                                                                          Qt.callLater(function() {
                                                                                                                            var maxY = Math.max(0, contentHeight - height)
                                                                                                                            contentY = Math.max(0, Math.min(keepY, maxY))
                                                                                                                          })
                                                                                                                        }
                                                                                                                        function __pcbApplyScrollTo() {
                                                                                                                          var target = (typeof __pcb_hq_scroll_target_id !== "undefined") ? String(__pcb_hq_scroll_target_id) : ""
                                                                                                                          if (!objectName || target !== objectName) return
                                                                                                                          var ix = (typeof __pcb_hq_scroll_target_index !== "undefined") ? Math.floor(Number(__pcb_hq_scroll_target_index)) : -1
                                                                                                                          if (ix < 0 || ix >= count) return
                                                                                                                          positionViewAtIndex(ix, ListView.Beginning)
                                                                                                                        }
                                                                                                                        Connections {
                                                                                                                          target: $d
                                                                                                                          function onHqSyncRevChanged() {
                                                                                                                            __pcbVirtList_38.__pcbRefreshModel()
                                                                                                                            __pcbVirtList_38.__pcbApplyScrollTo()
                                                                                                                          }
                                                                                                                        }
                                                                                                                        Component.onCompleted: { __pcbRefreshModel(); __pcbApplyScrollTo(); }
                                                                                                                        delegate: Item {
                                                                                                                          width: (ListView.view && ListView.view.width > 0) ? ListView.view.width : implicitWidth
                                                                                                                          height: 22
                                                                                                                          readonly property var item: modelData
                                                                                                                          readonly property int idx: index
                                                                                                                                        Column {
                                                                                                                                          spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                                                                          width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                              Item {
                                                                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                height: Math.max(22, Math.min(22, 22))
                                                                                                                                                                                implicitHeight: Math.max(22, Math.min(22, 22))
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbMmSz_39
                                                                                                                                                                                  property bool __pcbExplicitWidthHost: false
                                                                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                  RowLayout {
                                                                                                                                                                readonly property string __hqmlNodeId: "0/0/0/2/0/1/0/0"
                                                                                                                                                                readonly property string __hqmlTagName: "div"
                                                                                                                                                                                    spacing: 8
                                                                                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                                        Item {
                                                                                                                                                                                                          Layout.alignment: Qt.AlignVCenter
                                                                                                                                                                                                          Layout.fillWidth: false
                                                                                                                                                                                                          implicitWidth: 110
                                                                                                                                                                                                          Layout.minimumHeight: 22
                                                                                                                                                                                                          Layout.maximumHeight: 22
                                                                                                                                                                                                          implicitHeight: 22
                                                                                                                                                                                                        Qq.Text {
                                                                                                                                                                                                          readonly property string __hqmlNodeId: "0/0/0/2/0/1/0/0/0"
                                                                                                                                                                                                          readonly property string __hqmlTagName: "p"
                                                                                                                                                                                                          width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                                          wrapMode: Qq.Text.WordWrap
                                                                                                                                                                                                          textFormat: Qq.Text.PlainText
                                                                                                                                                                                                          color: "#202020"
                                                                                                                                                                                                          font.pixelSize: 12
                                                                                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                                                                                          lineHeight: 20
                                                                                                                                                                                                          lineHeightMode: Text.FixedHeight
                                                                                                                                                                                                          text: ($d.hqSyncRev, (String((typeof item !== "undefined" && item !== null && item["key"] !== undefined && item["key"] !== null ? item["key"] : ""))))
                                                                                                                                                                                                        }
                                                                                                                                                                                                        }
                                                                                                                                                                                                        Item {
                                                                                                                                                                                                          Layout.alignment: Qt.AlignVCenter
                                                                                                                                                                                                          Layout.fillWidth: true
                                                                                                                                                                                                          Layout.minimumWidth: 0
                                                                                                                                                                                                          Layout.horizontalStretchFactor: 1
                                                                                                                                                                                                          Layout.minimumHeight: 22
                                                                                                                                                                                                          Layout.maximumHeight: 22
                                                                                                                                                                                                          implicitHeight: 20
                                                                                                                                                                                                        Qq.Text {
                                                                                                                                                                                                          readonly property string __hqmlNodeId: "0/0/0/2/0/1/0/0/1"
                                                                                                                                                                                                          readonly property string __hqmlTagName: "p"
                                                                                                                                                                                                          width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                                          wrapMode: Qq.Text.WordWrap
                                                                                                                                                                                                          textFormat: Qq.Text.PlainText
                                                                                                                                                                                                          color: "#202020"
                                                                                                                                                                                                          font.pixelSize: 12
                                                                                                                                                                                                          font.family: $e ? $e.font : font.family
                                                                                                                                                                                                          lineHeight: 20
                                                                                                                                                                                                          lineHeightMode: Text.FixedHeight
                                                                                                                                                                                                          text: ($d.hqSyncRev, (String((typeof item !== "undefined" && item !== null && item["value"] !== undefined && item["value"] !== null ? item["value"] : ""))))
                                                                                                                                                                                                        }
                                                                                                                                                                                                        }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                        }
                                                                                                                        }
                                                                                                                      }
                                                                                                                    }
                                                                                                                  }
                                                                                                        }
                                                                                                      }
                                                                                                    }
                                                                                                  }
                                                                                                }
                                                                                              }
                                                                                }
                                                                              }
                                                                            }
                                                                            Item {
                                                                              width: (parent ? parent.width * 1 : implicitWidth)
                                                                              implicitWidth: __pcbMmSz_42.implicitWidth
                                                                              implicitHeight: __pcbMmSz_42.implicitHeight
                                                                              Item {
                                                                                id: __pcbMmSz_42
                                                                                property bool __pcbExplicitWidthHost: true
                                                                                property bool __pcbExplicitHeightHost: false
                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                Column {
                                                                      readonly property string __hqmlNodeId: "0/0/0/2/1"
                                                                      readonly property string __hqmlTagName: "div"
                                                                                  spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                  width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                              Item {
                                                                                                                id: __pcbHqPtrWrap_43
                                                                                                                enabled: true
                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                implicitWidth: __pcbHqPtrInner_43.implicitWidth
                                                                                                                implicitHeight: __pcbHqPtrInner_43.implicitHeight
                                                                                                                height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : Math.max(implicitHeight, __pcbHqPtrInner_43.height)
                                                                                                                MouseArea {
                                                                                                                  id: __pcbHqPtrMouse_43
                                                                                                                  anchors.fill: parent
                                                                                                                  z: -1
                                                                                                                  hoverEnabled: true
                                                                                                                  acceptedButtons: Qt.LeftButton
                                                                                                                  cursorShape: Qt.ArrowCursor
                                                                                                                  onClicked: function(mouse) {
                                                                                                                    if (mouse.button === Qt.RightButton) return
                                                                                                                    if (mouse.button === Qt.MiddleButton) return
                                                                                                                    if (mouse.button === Qt.LeftButton) { $d.postEvent("hq.event", JSON.stringify({ handler: "toggleSection", currentTarget: { dataset: { section:"pins" } } })); return }
                                                                                                                  }
                                                                                                                }
                                                                                                                Item {
                                                                                                                  id: __pcbHqPtrInner_43
                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                  height: 28
                                                                                                                  implicitHeight: 28
                                                                                                                  Item {
                                                                                                                    id: __pcbMmSz_43
                                                                                                                    property bool __pcbExplicitWidthHost: false
                                                                                                                    property bool __pcbExplicitHeightHost: true
                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                    height: (parent ? parent.height : implicitHeight)
                                                                                                                    implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                    implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                    Item {
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                      implicitHeight: 0 + 0 + __pcbBoxPad_43.implicitHeight
                                                                                                                      Item {
                                                                                                                        id: __pcbBoxPad_43
                                                                                                                        anchors.left: parent.left
                                                                                                                        anchors.right: parent.right
                                                                                                                        anchors.top: parent.top
                                                                                                                        anchors.leftMargin: 0
                                                                                                                        anchors.rightMargin: 0
                                                                                                                        anchors.topMargin: 0
                                                                                                                        anchors.bottomMargin: 0
                                                                                                                        implicitHeight: 0 + 0 + __pcbBoxIn_43.implicitHeight
                                                                                                                        Item {
                                                                                                                          id: __pcbBoxIn_43
                                                                                                                          anchors.fill: parent
                                                                                                                          anchors.leftMargin: 8
                                                                                                                          anchors.rightMargin: 8
                                                                                                                          anchors.topMargin: 0
                                                                                                                          anchors.bottomMargin: 0
                                                                                                                          implicitHeight: childrenRect.height
                                                                                                                          RowLayout {
                                                                                                            readonly property string __hqmlNodeId: "0/0/0/2/1/0"
                                                                                                            readonly property string __hqmlTagName: "div"
                                                                                                                            spacing: 6
                                                                                                                            width: (parent ? parent.width : implicitWidth)
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: 12
                                                                                                                                              implicitHeight: 28
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/2/1/0/0"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 10
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              text: ($d.hqSyncRev, ((((((typeof hq_b_pinsExpanded !== "undefined") ? String(!!hq_b_pinsExpanded) : ((typeof hq_s_pinsExpanded !== "undefined") ? String(hq_s_pinsExpanded) : ""))) !== "" && (((typeof hq_b_pinsExpanded !== "undefined") ? String(!!hq_b_pinsExpanded) : ((typeof hq_s_pinsExpanded !== "undefined") ? String(hq_s_pinsExpanded) : ""))) !== "false" && (((typeof hq_b_pinsExpanded !== "undefined") ? String(!!hq_b_pinsExpanded) : ((typeof hq_s_pinsExpanded !== "undefined") ? String(hq_s_pinsExpanded) : ""))) !== "0") ? "▼" : "▶")))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                              implicitHeight: 28
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/2/1/0/1"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 12
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              font.bold: true
                                                                                                                                              text: ($d.hqSyncRev, (((typeof hq_b_sectionPins !== "undefined") ? String(!!hq_b_sectionPins) : ((typeof hq_s_sectionPins !== "undefined") ? String(hq_s_sectionPins) : ""))))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.fillWidth: true
                                                                                                                                              Layout.minimumWidth: 0
                                                                                                                                              Layout.horizontalStretchFactor: 1
                                                                                                                                            }
                                                                                                                          }
                                                                                                                        }
                                                                                                                      }
                                                                                                                    }
                                                                                                                  }
                                                                                                                }
                                                                                                              }
                                                                                              Loader {
                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                active: (typeof hq_b_pinsExpanded !== "undefined" ? hq_b_pinsExpanded : false)
                                                                                                height: active && item ? item.implicitHeight : 0
                                                                                                sourceComponent: Component {
                                                                                                  Item {
                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                    implicitHeight: 0 + 0 + __pcbBoxPad_46.implicitHeight
                                                                                                    Item {
                                                                                                      id: __pcbBoxPad_46
                                                                                                      anchors.left: parent.left
                                                                                                      anchors.right: parent.right
                                                                                                      anchors.top: parent.top
                                                                                                      anchors.leftMargin: 0
                                                                                                      anchors.rightMargin: 0
                                                                                                      anchors.topMargin: 0
                                                                                                      anchors.bottomMargin: 0
                                                                                                      implicitHeight: 6 + 10 + __pcbBoxIn_46.implicitHeight
                                                                                                      Item {
                                                                                                        id: __pcbBoxIn_46
                                                                                                        anchors.fill: parent
                                                                                                        anchors.leftMargin: 8
                                                                                                        anchors.rightMargin: 8
                                                                                                        anchors.topMargin: 6
                                                                                                        anchors.bottomMargin: 10
                                                                                                        implicitHeight: childrenRect.height
                                                                                                        Column {
                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/2/1/1"
                                                                                                                        readonly property string __hqmlTagName: "div"
                                                                                                          spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                                          width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                              Item {
                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                height: Math.max(22, Math.min(22, 22))
                                                                                                                                implicitHeight: Math.max(22, Math.min(22, 22))
                                                                                                                                Item {
                                                                                                                                  id: __pcbMmSz_47
                                                                                                                                  property bool __pcbExplicitWidthHost: false
                                                                                                                                  property bool __pcbExplicitHeightHost: true
                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                  height: (parent ? parent.height : implicitHeight)
                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                  RowLayout {
                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/2/1/1/0"
                                                                                                                        readonly property string __hqmlTagName: "div"
                                                                                                                                    spacing: 4
                                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                                Item {
                                                                                                                                                  Layout.fillHeight: true
                                                                                                                                                  Layout.fillWidth: false
                                                                                                                                                  implicitWidth: 56
                                                                                                                                                  Layout.minimumHeight: 22
                                                                                                                                                  Layout.maximumHeight: 22
                                                                                                                                                  implicitHeight: 22
                                                                                                                                                Qq.Text {
                                                                                                                                                  readonly property string __hqmlNodeId: "0/0/0/2/1/1/0/0"
                                                                                                                                                  readonly property string __hqmlTagName: "p"
                                                                                                                                                  width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                  wrapMode: Qq.Text.WordWrap
                                                                                                                                                  textFormat: Qq.Text.PlainText
                                                                                                                                                  color: "#202020"
                                                                                                                                                  font.pixelSize: 12
                                                                                                                                                  font.family: $e ? $e.font : font.family
                                                                                                                                                  font.bold: true
                                                                                                                                                  lineHeight: 20
                                                                                                                                                  lineHeightMode: Text.FixedHeight
                                                                                                                                                  text: ($d.hqSyncRev, (((typeof hq_b_pinColNumber !== "undefined") ? String(!!hq_b_pinColNumber) : ((typeof hq_s_pinColNumber !== "undefined") ? String(hq_s_pinColNumber) : ""))))
                                                                                                                                                }
                                                                                                                                                }
                                                                                                                                                Item {
                                                                                                                                                  Layout.fillHeight: true
                                                                                                                                                  Layout.fillWidth: true
                                                                                                                                                  Layout.minimumWidth: 0
                                                                                                                                                  Layout.horizontalStretchFactor: 1
                                                                                                                                                  Layout.minimumHeight: 22
                                                                                                                                                  Layout.maximumHeight: 22
                                                                                                                                                  implicitHeight: 22
                                                                                                                                                Qq.Text {
                                                                                                                                                  readonly property string __hqmlNodeId: "0/0/0/2/1/1/0/1"
                                                                                                                                                  readonly property string __hqmlTagName: "p"
                                                                                                                                                  width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                  wrapMode: Qq.Text.WordWrap
                                                                                                                                                  textFormat: Qq.Text.PlainText
                                                                                                                                                  color: "#202020"
                                                                                                                                                  font.pixelSize: 12
                                                                                                                                                  font.family: $e ? $e.font : font.family
                                                                                                                                                  font.bold: true
                                                                                                                                                  lineHeight: 20
                                                                                                                                                  lineHeightMode: Text.FixedHeight
                                                                                                                                                  text: ($d.hqSyncRev, (((typeof hq_b_pinColName !== "undefined") ? String(!!hq_b_pinColName) : ((typeof hq_s_pinColName !== "undefined") ? String(hq_s_pinColName) : ""))))
                                                                                                                                                }
                                                                                                                                                }
                                                                                                                                                Item {
                                                                                                                                                  Layout.fillHeight: true
                                                                                                                                                  Layout.fillWidth: false
                                                                                                                                                  implicitWidth: 96
                                                                                                                                                  Layout.minimumHeight: 22
                                                                                                                                                  Layout.maximumHeight: 22
                                                                                                                                                  implicitHeight: 22
                                                                                                                                                Qq.Text {
                                                                                                                                                  readonly property string __hqmlNodeId: "0/0/0/2/1/1/0/2"
                                                                                                                                                  readonly property string __hqmlTagName: "p"
                                                                                                                                                  width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                  wrapMode: Qq.Text.WordWrap
                                                                                                                                                  textFormat: Qq.Text.PlainText
                                                                                                                                                  color: "#202020"
                                                                                                                                                  font.pixelSize: 12
                                                                                                                                                  font.family: $e ? $e.font : font.family
                                                                                                                                                  font.bold: true
                                                                                                                                                  lineHeight: 20
                                                                                                                                                  lineHeightMode: Text.FixedHeight
                                                                                                                                                  text: ($d.hqSyncRev, (((typeof hq_b_pinColType !== "undefined") ? String(!!hq_b_pinColType) : ((typeof hq_s_pinColType !== "undefined") ? String(hq_s_pinColType) : ""))))
                                                                                                                                                }
                                                                                                                                                }
                                                                                                                                  }
                                                                                                                                }
                                                                                                                              }
                                                                                                                  Item {
                                                                                                                    width: (parent ? parent.width * 1 : implicitWidth)
                                                                                                                    implicitWidth: __pcbMmSz_51.implicitWidth
                                                                                                                    implicitHeight: __pcbMmSz_51.implicitHeight
                                                                                                                    Item {
                                                                                                                      id: __pcbMmSz_51
                                                                                                                      property bool __pcbExplicitWidthHost: true
                                                                                                                      property bool __pcbExplicitHeightHost: false
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                      implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                      implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                      ListView {
                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/2/1/1/1"
                                                                                                                        readonly property string __hqmlTagName: "virtual-list"
                                                                                                                        id: __pcbVirtList_51
                                                                                                                        objectName: ""
                                                                                                                        clip: true
                                                                                                                        readonly property string __pcbVirtualListItemsPath: "compPinRows"
                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                        height: ((parent && parent.height > 0) ? parent.height : 360)
                                                                                                                        model: ($d.hqSyncRev, ((typeof hq_l_compPinRows !== "undefined" && hq_l_compPinRows !== null ? hq_l_compPinRows : [])))
                                                                                                                        cacheBuffer: 176
                                                                                                                        boundsBehavior: Flickable.StopAtBounds
                                                                                                                        // AsNeeded：内容未溢出时不占右侧，避免末列数字被 AlwaysOn 滚动条遮挡。
                                                                                                                        ScrollBar.vertical: ScrollBar {
                                                                                                                          policy: ScrollBar.AsNeeded
                                                                                                                          interactive: true
                                                                                                                        }
                                                                                                                        property int pcbObservedScrollRev: (typeof __pcb_hq_scroll_rev !== "undefined") ? Number(__pcb_hq_scroll_rev) : 0
                                                                                                                        onPcbObservedScrollRevChanged: __pcbApplyScrollTo()
                                                                                                                        function __pcbRefreshModel() {
                                                                                                                          var keepY = contentY
                                                                                                                          model = ($d.hqSyncRev, ((typeof hq_l_compPinRows !== "undefined" && hq_l_compPinRows !== null ? hq_l_compPinRows : [])))
                                                                                                                          Qt.callLater(function() {
                                                                                                                            var maxY = Math.max(0, contentHeight - height)
                                                                                                                            contentY = Math.max(0, Math.min(keepY, maxY))
                                                                                                                          })
                                                                                                                        }
                                                                                                                        function __pcbApplyScrollTo() {
                                                                                                                          var target = (typeof __pcb_hq_scroll_target_id !== "undefined") ? String(__pcb_hq_scroll_target_id) : ""
                                                                                                                          if (!objectName || target !== objectName) return
                                                                                                                          var ix = (typeof __pcb_hq_scroll_target_index !== "undefined") ? Math.floor(Number(__pcb_hq_scroll_target_index)) : -1
                                                                                                                          if (ix < 0 || ix >= count) return
                                                                                                                          positionViewAtIndex(ix, ListView.Beginning)
                                                                                                                        }
                                                                                                                        Connections {
                                                                                                                          target: $d
                                                                                                                          function onHqSyncRevChanged() {
                                                                                                                            __pcbVirtList_51.__pcbRefreshModel()
                                                                                                                            __pcbVirtList_51.__pcbApplyScrollTo()
                                                                                                                          }
                                                                                                                        }
                                                                                                                        Component.onCompleted: { __pcbRefreshModel(); __pcbApplyScrollTo(); }
                                                                                                                        delegate: Item {
                                                                                                                          width: (ListView.view && ListView.view.width > 0) ? ListView.view.width : implicitWidth
                                                                                                                          height: 22
                                                                                                                          readonly property var item: modelData
                                                                                                                          readonly property int idx: index
                                                                                                                                        Column {
                                                                                                                                          spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                                                                          width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                              Item {
                                                                                                                                                                                id: __pcbHqPtrWrap_52
                                                                                                                                                                                enabled: true
                                                                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                implicitWidth: __pcbHqPtrInner_52.implicitWidth
                                                                                                                                                                                implicitHeight: __pcbHqPtrInner_52.implicitHeight
                                                                                                                                                                                height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : Math.max(implicitHeight, __pcbHqPtrInner_52.height)
                                                                                                                                                                                MouseArea {
                                                                                                                                                                                  id: __pcbHqPtrMouse_52
                                                                                                                                                                                  anchors.fill: parent
                                                                                                                                                                                  z: -1
                                                                                                                                                                                  hoverEnabled: true
                                                                                                                                                                                  acceptedButtons: Qt.LeftButton
                                                                                                                                                                                  cursorShape: Qt.ArrowCursor
                                                                                                                                                                                  onClicked: function(mouse) {
                                                                                                                                                                                    if (mouse.button === Qt.RightButton) return
                                                                                                                                                                                    if (mouse.button === Qt.MiddleButton) return
                                                                                                                                                                                    if (mouse.button === Qt.LeftButton) { $d.postEvent("hq.event", JSON.stringify({ handler: "onSelectPin", currentTarget: { dataset: { index: String(($d.hqSyncRev, (String((typeof item !== "undefined" && item !== null && item["index"] !== undefined && item["index"] !== null ? item["index"] : ""))))) } } })); return }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                                Item {
                                                                                                                                                                                  id: __pcbHqPtrInner_52
                                                                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                  height: Math.max(22, Math.min(22, 22))
                                                                                                                                                                                  implicitHeight: Math.max(22, Math.min(22, 22))
                                                                                                                                                                                  Item {
                                                                                                                                                                                    id: __pcbMmSz_52
                                                                                                                                                                                    property bool __pcbExplicitWidthHost: false
                                                                                                                                                                                    property bool __pcbExplicitHeightHost: true
                                                                                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                    height: (parent ? parent.height : implicitHeight)
                                                                                                                                                                                    implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                                                    implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                                                    RowLayout {
                                                                                                                                                                  readonly property string __hqmlNodeId: "0/0/0/2/1/1/1/0"
                                                                                                                                                                  readonly property string __hqmlTagName: "div"
                                                                                                                                                                                      spacing: 4
                                                                                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                                                          Item {
                                                                                                                                                                                                            Layout.alignment: Qt.AlignVCenter
                                                                                                                                                                                                            Layout.fillWidth: false
                                                                                                                                                                                                            implicitWidth: 56
                                                                                                                                                                                                            Layout.minimumHeight: 22
                                                                                                                                                                                                            Layout.maximumHeight: 22
                                                                                                                                                                                                            implicitHeight: 22
                                                                                                                                                                                                          Qq.Text {
                                                                                                                                                                                                            readonly property string __hqmlNodeId: "0/0/0/2/1/1/1/0/0"
                                                                                                                                                                                                            readonly property string __hqmlTagName: "p"
                                                                                                                                                                                                            width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                                            wrapMode: Qq.Text.WordWrap
                                                                                                                                                                                                            textFormat: Qq.Text.PlainText
                                                                                                                                                                                                            color: "#202020"
                                                                                                                                                                                                            font.pixelSize: 12
                                                                                                                                                                                                            font.family: $e ? $e.font : font.family
                                                                                                                                                                                                            lineHeight: 20
                                                                                                                                                                                                            lineHeightMode: Text.FixedHeight
                                                                                                                                                                                                            text: ($d.hqSyncRev, (String((typeof item !== "undefined" && item !== null && item["number"] !== undefined && item["number"] !== null ? item["number"] : ""))))
                                                                                                                                                                                                          }
                                                                                                                                                                                                          }
                                                                                                                                                                                                          Item {
                                                                                                                                                                                                            Layout.alignment: Qt.AlignVCenter
                                                                                                                                                                                                            Layout.fillWidth: true
                                                                                                                                                                                                            Layout.minimumWidth: 0
                                                                                                                                                                                                            Layout.horizontalStretchFactor: 1
                                                                                                                                                                                                            Layout.minimumHeight: 22
                                                                                                                                                                                                            Layout.maximumHeight: 22
                                                                                                                                                                                                            implicitHeight: 22
                                                                                                                                                                                                          Qq.Text {
                                                                                                                                                                                                            readonly property string __hqmlNodeId: "0/0/0/2/1/1/1/0/1"
                                                                                                                                                                                                            readonly property string __hqmlTagName: "p"
                                                                                                                                                                                                            width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                                            wrapMode: Qq.Text.WordWrap
                                                                                                                                                                                                            textFormat: Qq.Text.PlainText
                                                                                                                                                                                                            color: "#202020"
                                                                                                                                                                                                            font.pixelSize: 12
                                                                                                                                                                                                            font.family: $e ? $e.font : font.family
                                                                                                                                                                                                            lineHeight: 20
                                                                                                                                                                                                            lineHeightMode: Text.FixedHeight
                                                                                                                                                                                                            text: ($d.hqSyncRev, (String((typeof item !== "undefined" && item !== null && item["name"] !== undefined && item["name"] !== null ? item["name"] : ""))))
                                                                                                                                                                                                          }
                                                                                                                                                                                                          }
                                                                                                                                                                                                          Item {
                                                                                                                                                                                                            Layout.alignment: Qt.AlignVCenter
                                                                                                                                                                                                            Layout.fillWidth: false
                                                                                                                                                                                                            implicitWidth: 96
                                                                                                                                                                                                            Layout.minimumHeight: 22
                                                                                                                                                                                                            Layout.maximumHeight: 22
                                                                                                                                                                                                            implicitHeight: 22
                                                                                                                                                                                                          Qq.Text {
                                                                                                                                                                                                            readonly property string __hqmlNodeId: "0/0/0/2/1/1/1/0/2"
                                                                                                                                                                                                            readonly property string __hqmlTagName: "p"
                                                                                                                                                                                                            width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                                                            wrapMode: Qq.Text.WordWrap
                                                                                                                                                                                                            textFormat: Qq.Text.PlainText
                                                                                                                                                                                                            color: "#202020"
                                                                                                                                                                                                            font.pixelSize: 12
                                                                                                                                                                                                            font.family: $e ? $e.font : font.family
                                                                                                                                                                                                            lineHeight: 20
                                                                                                                                                                                                            lineHeightMode: Text.FixedHeight
                                                                                                                                                                                                            text: ($d.hqSyncRev, (String((typeof item !== "undefined" && item !== null && item["type"] !== undefined && item["type"] !== null ? item["type"] : ""))))
                                                                                                                                                                                                          }
                                                                                                                                                                                                          }
                                                                                                                                                                                    }
                                                                                                                                                                                  }
                                                                                                                                                                                }
                                                                                                                                                                              }
                                                                                                                                        }
                                                                                                                        }
                                                                                                                      }
                                                                                                                    }
                                                                                                                  }
                                                                                                        }
                                                                                                      }
                                                                                                    }
                                                                                                  }
                                                                                                }
                                                                                              }
                                                                                }
                                                                              }
                                                                            }
                                                      }
                                                    }
                                                  }
                                                  Loader {
                                                    width: (parent ? parent.width : implicitWidth)
                                                    active: (typeof hq_b_noSelection !== "undefined" ? hq_b_noSelection : false)
                                                    height: active && item ? item.implicitHeight : 0
                                                    sourceComponent: Component {
                                                      Column {
                                                                    readonly property string __hqmlNodeId: "0/0/0/3"
                                                                    readonly property string __hqmlTagName: "div"
                                                        spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                            Item {
                                                                              width: (parent ? parent.width * 1 : implicitWidth)
                                                                              implicitWidth: __pcbMmSz_57.implicitWidth
                                                                              implicitHeight: __pcbMmSz_57.implicitHeight
                                                                              Item {
                                                                                id: __pcbMmSz_57
                                                                                property bool __pcbExplicitWidthHost: true
                                                                                property bool __pcbExplicitHeightHost: false
                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                Column {
                                                                      readonly property string __hqmlNodeId: "0/0/0/3/0"
                                                                      readonly property string __hqmlTagName: "div"
                                                                                  spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                  width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                              Item {
                                                                                                                id: __pcbHqPtrWrap_58
                                                                                                                enabled: true
                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                implicitWidth: __pcbHqPtrInner_58.implicitWidth
                                                                                                                implicitHeight: __pcbHqPtrInner_58.implicitHeight
                                                                                                                height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : Math.max(implicitHeight, __pcbHqPtrInner_58.height)
                                                                                                                MouseArea {
                                                                                                                  id: __pcbHqPtrMouse_58
                                                                                                                  anchors.fill: parent
                                                                                                                  z: -1
                                                                                                                  hoverEnabled: true
                                                                                                                  acceptedButtons: Qt.LeftButton
                                                                                                                  cursorShape: Qt.ArrowCursor
                                                                                                                  onClicked: function(mouse) {
                                                                                                                    if (mouse.button === Qt.RightButton) return
                                                                                                                    if (mouse.button === Qt.MiddleButton) return
                                                                                                                    if (mouse.button === Qt.LeftButton) { $d.postEvent("hq.event", JSON.stringify({ handler: "toggleSection", currentTarget: { dataset: { section:"page" } } })); return }
                                                                                                                  }
                                                                                                                }
                                                                                                                Item {
                                                                                                                  id: __pcbHqPtrInner_58
                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                  height: 28
                                                                                                                  implicitHeight: 28
                                                                                                                  Item {
                                                                                                                    id: __pcbMmSz_58
                                                                                                                    property bool __pcbExplicitWidthHost: false
                                                                                                                    property bool __pcbExplicitHeightHost: true
                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                    height: (parent ? parent.height : implicitHeight)
                                                                                                                    implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                    implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                    Item {
                                                                                                                      width: (parent ? parent.width : implicitWidth)
                                                                                                                      implicitHeight: 0 + 0 + __pcbBoxPad_58.implicitHeight
                                                                                                                      Item {
                                                                                                                        id: __pcbBoxPad_58
                                                                                                                        anchors.left: parent.left
                                                                                                                        anchors.right: parent.right
                                                                                                                        anchors.top: parent.top
                                                                                                                        anchors.leftMargin: 0
                                                                                                                        anchors.rightMargin: 0
                                                                                                                        anchors.topMargin: 0
                                                                                                                        anchors.bottomMargin: 0
                                                                                                                        implicitHeight: 0 + 0 + __pcbBoxIn_58.implicitHeight
                                                                                                                        Item {
                                                                                                                          id: __pcbBoxIn_58
                                                                                                                          anchors.fill: parent
                                                                                                                          anchors.leftMargin: 8
                                                                                                                          anchors.rightMargin: 8
                                                                                                                          anchors.topMargin: 0
                                                                                                                          anchors.bottomMargin: 0
                                                                                                                          implicitHeight: childrenRect.height
                                                                                                                          RowLayout {
                                                                                                            readonly property string __hqmlNodeId: "0/0/0/3/0/0"
                                                                                                            readonly property string __hqmlTagName: "div"
                                                                                                                            spacing: 6
                                                                                                                            width: (parent ? parent.width : implicitWidth)
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: 12
                                                                                                                                              implicitHeight: 28
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/3/0/0/0"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 10
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              text: ($d.hqSyncRev, ((((((typeof hq_b_pageExpanded !== "undefined") ? String(!!hq_b_pageExpanded) : ((typeof hq_s_pageExpanded !== "undefined") ? String(hq_s_pageExpanded) : ""))) !== "" && (((typeof hq_b_pageExpanded !== "undefined") ? String(!!hq_b_pageExpanded) : ((typeof hq_s_pageExpanded !== "undefined") ? String(hq_s_pageExpanded) : ""))) !== "false" && (((typeof hq_b_pageExpanded !== "undefined") ? String(!!hq_b_pageExpanded) : ((typeof hq_s_pageExpanded !== "undefined") ? String(hq_s_pageExpanded) : ""))) !== "0") ? "▼" : "▶")))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.alignment: Qt.AlignVCenter
                                                                                                                                              Layout.fillWidth: false
                                                                                                                                              implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                              implicitHeight: 28
                                                                                                                                            Qq.Text {
                                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/3/0/0/1"
                                                                                                                                              readonly property string __hqmlTagName: "span"
                                                                                                                                              width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                              wrapMode: Qq.Text.WordWrap
                                                                                                                                              textFormat: Qq.Text.PlainText
                                                                                                                                              color: "#202020"
                                                                                                                                              font.pixelSize: 12
                                                                                                                                              font.family: $e ? $e.font : font.family
                                                                                                                                              font.bold: true
                                                                                                                                              text: ($d.hqSyncRev, (((typeof hq_b_sectionPage !== "undefined") ? String(!!hq_b_sectionPage) : ((typeof hq_s_sectionPage !== "undefined") ? String(hq_s_sectionPage) : ""))))
                                                                                                                                            }
                                                                                                                                            }
                                                                                                                                            Item {
                                                                                                                                              Layout.fillWidth: true
                                                                                                                                              Layout.minimumWidth: 0
                                                                                                                                              Layout.horizontalStretchFactor: 1
                                                                                                                                            }
                                                                                                                          }
                                                                                                                        }
                                                                                                                      }
                                                                                                                    }
                                                                                                                  }
                                                                                                                }
                                                                                                              }
                                                                                              Loader {
                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                active: (typeof hq_b_pageExpanded !== "undefined" ? hq_b_pageExpanded : false)
                                                                                                height: active && item ? item.implicitHeight : 0
                                                                                                sourceComponent: Component {
                                                                                                  Item {
                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                    implicitHeight: 0 + 0 + __pcbBoxPad_61.implicitHeight
                                                                                                    Item {
                                                                                                      id: __pcbBoxPad_61
                                                                                                      anchors.left: parent.left
                                                                                                      anchors.right: parent.right
                                                                                                      anchors.top: parent.top
                                                                                                      anchors.leftMargin: 0
                                                                                                      anchors.rightMargin: 0
                                                                                                      anchors.topMargin: 0
                                                                                                      anchors.bottomMargin: 0
                                                                                                      implicitHeight: 6 + 10 + __pcbBoxIn_61.implicitHeight
                                                                                                      Item {
                                                                                                        id: __pcbBoxIn_61
                                                                                                        anchors.fill: parent
                                                                                                        anchors.leftMargin: 8
                                                                                                        anchors.rightMargin: 8
                                                                                                        anchors.topMargin: 6
                                                                                                        anchors.bottomMargin: 10
                                                                                                        implicitHeight: childrenRect.height
                                                                                                        Column {
                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/3/0/1"
                                                                                                                        readonly property string __hqmlTagName: "div"
                                                                                                          spacing: (isNaN(parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")) ? 8 : Math.max(0, parseFloat((typeof hq_s_hqss__vars__hqml_uspacing !== "undefined" ? hq_s_hqss__vars__hqml_uspacing : "") || "")))
                                                                                                          width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                              Item {
                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                implicitHeight: Math.max(26, __pcbMmSz_62.implicitHeight)
                                                                                                                                Item {
                                                                                                                                  id: __pcbMmSz_62
                                                                                                                                  property bool __pcbExplicitWidthHost: false
                                                                                                                                  property bool __pcbExplicitHeightHost: false
                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                  Item {
                                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                    implicitHeight: 0 + 4 + __pcbBoxPad_62.implicitHeight
                                                                                                                                    Item {
                                                                                                                                      id: __pcbBoxPad_62
                                                                                                                                      anchors.left: parent.left
                                                                                                                                      anchors.right: parent.right
                                                                                                                                      anchors.top: parent.top
                                                                                                                                      anchors.leftMargin: 0
                                                                                                                                      anchors.rightMargin: 0
                                                                                                                                      anchors.topMargin: 0
                                                                                                                                      anchors.bottomMargin: 4
                                                                                                                                      implicitHeight: 0 + 0 + __pcbBoxIn_62.implicitHeight
                                                                                                                                      Item {
                                                                                                                                        id: __pcbBoxIn_62
                                                                                                                                        anchors.fill: parent
                                                                                                                                        anchors.leftMargin: 0
                                                                                                                                        anchors.rightMargin: 0
                                                                                                                                        anchors.topMargin: 0
                                                                                                                                        anchors.bottomMargin: 0
                                                                                                                                        implicitHeight: childrenRect.height
                                                                                                                                        RowLayout {
                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/3/0/1/0"
                                                                                                                              readonly property string __hqmlTagName: "div"
                                                                                                                                          spacing: 8
                                                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                                                                      Item {
                                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                                        Layout.fillWidth: false
                                                                                                                                                        implicitWidth: 48
                                                                                                                                                        Layout.minimumHeight: 26
                                                                                                                                                        implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                      Qq.Text {
                                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/3/0/1/0/0"
                                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                                        color: "#202020"
                                                                                                                                                        font.pixelSize: 12
                                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                                        text: ($d.hqSyncRev, (((typeof hq_b_nameLabel !== "undefined") ? String(!!hq_b_nameLabel) : ((typeof hq_s_nameLabel !== "undefined") ? String(hq_s_nameLabel) : ""))))
                                                                                                                                                      }
                                                                                                                                                      }
                                                                                                                                                      Item {
                                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                                        Layout.fillWidth: true
                                                                                                                                                        Layout.minimumWidth: 60
                                                                                                                                                        Layout.horizontalStretchFactor: 1
                                                                                                                                                        Layout.minimumHeight: 26
                                                                                                                                                        implicitHeight: 22
                                                                                                                                                      Item {
                                                                                                                                                        width: Math.max(60, (parent ? parent.width : implicitWidth))
                                                                                                                                                        implicitWidth: Math.max(60, __pcbMmSz_64.implicitWidth)
                                                                                                                                                        height: 22
                                                                                                                                                        implicitHeight: 22
                                                                                                                                                        Item {
                                                                                                                                                          id: __pcbMmSz_64
                                                                                                                                                          property bool __pcbExplicitWidthHost: false
                                                                                                                                                          property bool __pcbExplicitHeightHost: true
                                                                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                                                                          height: (parent ? parent.height : implicitHeight)
                                                                                                                                                          implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                          implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                          Rectangle {
                                                                                                                                                            radius: 2
                                                                                                                                                            border.width: 1
                                                                                                                                                            color: "transparent"
                                                                                                                                                            width: (parent ? parent.width : implicitWidth)
                                                                                                                                                            height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                            implicitHeight: __pcbBdrIn_64.implicitHeight + 2
                                                                                                                                                            Item {
                                                                                                                                                              id: __pcbBdrIn_64
                                                                                                                                                              anchors.fill: parent
                                                                                                                                                              anchors.margins: 1
                                                                                                                                                              implicitHeight: childrenRect.height
                                                                                                                                                              Item {
                                                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                implicitHeight: 0 + 0 + __pcbBoxPad_64.implicitHeight
                                                                                                                                                                Item {
                                                                                                                                                                  id: __pcbBoxPad_64
                                                                                                                                                                  anchors.left: parent.left
                                                                                                                                                                  anchors.right: parent.right
                                                                                                                                                                  anchors.top: parent.top
                                                                                                                                                                  anchors.leftMargin: 0
                                                                                                                                                                  anchors.rightMargin: 0
                                                                                                                                                                  anchors.topMargin: 0
                                                                                                                                                                  anchors.bottomMargin: 0
                                                                                                                                                                  implicitHeight: 0 + 0 + __pcbBoxIn_64.implicitHeight
                                                                                                                                                                  Item {
                                                                                                                                                                    id: __pcbBoxIn_64
                                                                                                                                                                    anchors.fill: parent
                                                                                                                                                                    anchors.leftMargin: 6
                                                                                                                                                                    anchors.rightMargin: 6
                                                                                                                                                                    anchors.topMargin: 0
                                                                                                                                                                    anchors.bottomMargin: 0
                                                                                                                                                                    implicitHeight: childrenRect.height
                                                                                                                                                                    TextField {
                                                                                                                                                                      readonly property string __hqmlNodeId: "0/0/0/3/0/1/0/1"
                                                                                                                                                                      readonly property string __hqmlTagName: "input"
                                                                                                                                                                      id: vf1
                                                                                                                                                                      enabled: true
                                                                                                                                                                      width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                      placeholderText: ""
                                                                                                                                                                      color: palette.text
                                                                                                                                                                      placeholderTextColor: palette.placeholderText
                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                      font.pixelSize: $e ? $e.fontsize : font.pixelSize
                                                                                                                                                                      topPadding: 0
                                                                                                                                                                      rightPadding: 6
                                                                                                                                                                      bottomPadding: 0
                                                                                                                                                                      leftPadding: 6
                                                                                                                                                                      background: Rectangle {
                                                                                                                                                                        color: "transparent"
                                                                                                                                                                        border.width: 0
                                                                                                                                                                      }
                                                                                                                                                                      Component.onCompleted: vf1.text = (typeof hq_s_pageName !== "undefined" ? hq_s_pageName : "")
                                                                                                                                                                      Connections {
                                                                                                                                                                        target: $d
                                                                                                                                                                        function onHqSyncRevChanged() {
                                                                                                                                                                          if (!vf1.activeFocus)
                                                                                                                                                                          vf1.text = (typeof hq_s_pageName !== "undefined" ? hq_s_pageName : "")
                                                                                                                                                                        }
                                                                                                                                                                      }
                                                                                                                                                                      onTextChanged: function () { $d.postEvent("hq.patch", JSON.stringify({ path: "pageName", value: text })); }
                                                                                                                                                                    }
                                                                                                                                                                  }
                                                                                                                                                                }
                                                                                                                                                              }
                                                                                                                                                            }
                                                                                                                                                          }
                                                                                                                                                        }
                                                                                                                                                      }
                                                                                                                                                      }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                }
                                                                                                                              }
                                                                                                                              Item {
                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                implicitHeight: Math.max(26, __pcbMmSz_65.implicitHeight)
                                                                                                                                Item {
                                                                                                                                  id: __pcbMmSz_65
                                                                                                                                  property bool __pcbExplicitWidthHost: false
                                                                                                                                  property bool __pcbExplicitHeightHost: false
                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                  Item {
                                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                    implicitHeight: 0 + 4 + __pcbBoxPad_65.implicitHeight
                                                                                                                                    Item {
                                                                                                                                      id: __pcbBoxPad_65
                                                                                                                                      anchors.left: parent.left
                                                                                                                                      anchors.right: parent.right
                                                                                                                                      anchors.top: parent.top
                                                                                                                                      anchors.leftMargin: 0
                                                                                                                                      anchors.rightMargin: 0
                                                                                                                                      anchors.topMargin: 0
                                                                                                                                      anchors.bottomMargin: 4
                                                                                                                                      implicitHeight: 0 + 0 + __pcbBoxIn_65.implicitHeight
                                                                                                                                      Item {
                                                                                                                                        id: __pcbBoxIn_65
                                                                                                                                        anchors.fill: parent
                                                                                                                                        anchors.leftMargin: 0
                                                                                                                                        anchors.rightMargin: 0
                                                                                                                                        anchors.topMargin: 0
                                                                                                                                        anchors.bottomMargin: 0
                                                                                                                                        implicitHeight: childrenRect.height
                                                                                                                                        RowLayout {
                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/3/0/1/1"
                                                                                                                              readonly property string __hqmlTagName: "div"
                                                                                                                                          spacing: 8
                                                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                                                                      Item {
                                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                                        Layout.fillWidth: false
                                                                                                                                                        implicitWidth: 48
                                                                                                                                                        Layout.minimumHeight: 26
                                                                                                                                                        implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                      Qq.Text {
                                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/3/0/1/1/0"
                                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                                        color: "#202020"
                                                                                                                                                        font.pixelSize: 12
                                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                                        text: ($d.hqSyncRev, (((typeof hq_b_pageNoLabel !== "undefined") ? String(!!hq_b_pageNoLabel) : ((typeof hq_s_pageNoLabel !== "undefined") ? String(hq_s_pageNoLabel) : ""))))
                                                                                                                                                      }
                                                                                                                                                      }
                                                                                                                                                      Item {
                                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                                        Layout.fillWidth: false
                                                                                                                                                        implicitWidth: 72
                                                                                                                                                        Layout.minimumWidth: 60
                                                                                                                                                        Layout.minimumHeight: 26
                                                                                                                                                        implicitHeight: 22
                                                                                                                                                      Item {
                                                                                                                                                        width: Math.max(60, 72)
                                                                                                                                                        implicitWidth: Math.max(60, 72)
                                                                                                                                                        height: 22
                                                                                                                                                        implicitHeight: 22
                                                                                                                                                        Item {
                                                                                                                                                          id: __pcbMmSz_67
                                                                                                                                                          property bool __pcbExplicitWidthHost: true
                                                                                                                                                          property bool __pcbExplicitHeightHost: true
                                                                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                                                                          height: (parent ? parent.height : implicitHeight)
                                                                                                                                                          implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                          implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                          Rectangle {
                                                                                                                                                            radius: 2
                                                                                                                                                            border.width: 1
                                                                                                                                                            color: "transparent"
                                                                                                                                                            width: (parent ? parent.width : implicitWidth)
                                                                                                                                                            height: (parent && parent.__pcbExplicitHeightHost === true) ? parent.height : implicitHeight
                                                                                                                                                            implicitHeight: __pcbBdrIn_67.implicitHeight + 2
                                                                                                                                                            Item {
                                                                                                                                                              id: __pcbBdrIn_67
                                                                                                                                                              anchors.fill: parent
                                                                                                                                                              anchors.margins: 1
                                                                                                                                                              implicitHeight: childrenRect.height
                                                                                                                                                              Item {
                                                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                                                implicitHeight: 0 + 0 + __pcbBoxPad_67.implicitHeight
                                                                                                                                                                Item {
                                                                                                                                                                  id: __pcbBoxPad_67
                                                                                                                                                                  anchors.left: parent.left
                                                                                                                                                                  anchors.right: parent.right
                                                                                                                                                                  anchors.top: parent.top
                                                                                                                                                                  anchors.leftMargin: 0
                                                                                                                                                                  anchors.rightMargin: 0
                                                                                                                                                                  anchors.topMargin: 0
                                                                                                                                                                  anchors.bottomMargin: 0
                                                                                                                                                                  implicitHeight: 0 + 0 + __pcbBoxIn_67.implicitHeight
                                                                                                                                                                  Item {
                                                                                                                                                                    id: __pcbBoxIn_67
                                                                                                                                                                    anchors.fill: parent
                                                                                                                                                                    anchors.leftMargin: 6
                                                                                                                                                                    anchors.rightMargin: 6
                                                                                                                                                                    anchors.topMargin: 0
                                                                                                                                                                    anchors.bottomMargin: 0
                                                                                                                                                                    implicitHeight: childrenRect.height
                                                                                                                                                                    TextField {
                                                                                                                                                                      readonly property string __hqmlNodeId: "0/0/0/3/0/1/1/1"
                                                                                                                                                                      readonly property string __hqmlTagName: "input"
                                                                                                                                                                      id: vf2
                                                                                                                                                                      enabled: true
                                                                                                                                                                      inputMethodHints: Qt.ImhFormattedNumbersOnly
                                                                                                                                                                      validator: DoubleValidator {
                                                                                                                                                                        bottom: -1e15
                                                                                                                                                                        top: 1e15
                                                                                                                                                                        decimals: 12
                                                                                                                                                                        notation: DoubleValidator.StandardNotation
                                                                                                                                                                      }
                                                                                                                                                                      width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                                      placeholderText: ""
                                                                                                                                                                      color: palette.text
                                                                                                                                                                      placeholderTextColor: palette.placeholderText
                                                                                                                                                                      font.family: $e ? $e.font : font.family
                                                                                                                                                                      font.pixelSize: $e ? $e.fontsize : font.pixelSize
                                                                                                                                                                      topPadding: 0
                                                                                                                                                                      rightPadding: 6
                                                                                                                                                                      bottomPadding: 0
                                                                                                                                                                      leftPadding: 6
                                                                                                                                                                      background: Rectangle {
                                                                                                                                                                        color: "transparent"
                                                                                                                                                                        border.width: 0
                                                                                                                                                                      }
                                                                                                                                                                      Component.onCompleted: vf2.text = (typeof hq_s_pageNo !== "undefined" ? hq_s_pageNo : "")
                                                                                                                                                                      Connections {
                                                                                                                                                                        target: $d
                                                                                                                                                                        function onHqSyncRevChanged() {
                                                                                                                                                                          if (!vf2.activeFocus)
                                                                                                                                                                          vf2.text = (typeof hq_s_pageNo !== "undefined" ? hq_s_pageNo : "")
                                                                                                                                                                        }
                                                                                                                                                                      }
                                                                                                                                                                      onTextChanged: function () { $d.postEvent("hq.patch", JSON.stringify({ path: "pageNo", value: text })); }
                                                                                                                                                                    }
                                                                                                                                                                  }
                                                                                                                                                                }
                                                                                                                                                              }
                                                                                                                                                            }
                                                                                                                                                          }
                                                                                                                                                        }
                                                                                                                                                      }
                                                                                                                                                      }
                                                                                                                                                      Item {
                                                                                                                                                        Layout.fillWidth: true
                                                                                                                                                        Layout.minimumWidth: 0
                                                                                                                                                        Layout.horizontalStretchFactor: 1
                                                                                                                                                      }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                }
                                                                                                                              }
                                                                                                                              Item {
                                                                                                                                width: (parent ? parent.width : implicitWidth)
                                                                                                                                implicitHeight: Math.max(26, __pcbMmSz_68.implicitHeight)
                                                                                                                                Item {
                                                                                                                                  id: __pcbMmSz_68
                                                                                                                                  property bool __pcbExplicitWidthHost: false
                                                                                                                                  property bool __pcbExplicitHeightHost: false
                                                                                                                                  width: (parent ? parent.width : implicitWidth)
                                                                                                                                  implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                  implicitHeight: (children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                  Item {
                                                                                                                                    width: (parent ? parent.width : implicitWidth)
                                                                                                                                    implicitHeight: 0 + 4 + __pcbBoxPad_68.implicitHeight
                                                                                                                                    Item {
                                                                                                                                      id: __pcbBoxPad_68
                                                                                                                                      anchors.left: parent.left
                                                                                                                                      anchors.right: parent.right
                                                                                                                                      anchors.top: parent.top
                                                                                                                                      anchors.leftMargin: 0
                                                                                                                                      anchors.rightMargin: 0
                                                                                                                                      anchors.topMargin: 0
                                                                                                                                      anchors.bottomMargin: 4
                                                                                                                                      implicitHeight: 0 + 0 + __pcbBoxIn_68.implicitHeight
                                                                                                                                      Item {
                                                                                                                                        id: __pcbBoxIn_68
                                                                                                                                        anchors.fill: parent
                                                                                                                                        anchors.leftMargin: 0
                                                                                                                                        anchors.rightMargin: 0
                                                                                                                                        anchors.topMargin: 0
                                                                                                                                        anchors.bottomMargin: 0
                                                                                                                                        implicitHeight: childrenRect.height
                                                                                                                                        RowLayout {
                                                                                                                              readonly property string __hqmlNodeId: "0/0/0/3/0/1/2"
                                                                                                                              readonly property string __hqmlTagName: "div"
                                                                                                                                          spacing: 8
                                                                                                                                          width: (parent ? parent.width : implicitWidth)
                                                                                                                                                      Item {
                                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                                        Layout.fillWidth: false
                                                                                                                                                        implicitWidth: 48
                                                                                                                                                        Layout.minimumHeight: 26
                                                                                                                                                        implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                      Qq.Text {
                                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/3/0/1/2/0"
                                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                                        color: "#202020"
                                                                                                                                                        font.pixelSize: 12
                                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                                        text: ($d.hqSyncRev, (((typeof hq_b_pageCountLabel !== "undefined") ? String(!!hq_b_pageCountLabel) : ((typeof hq_s_pageCountLabel !== "undefined") ? String(hq_s_pageCountLabel) : ""))))
                                                                                                                                                      }
                                                                                                                                                      }
                                                                                                                                                      Item {
                                                                                                                                                        Layout.alignment: Qt.AlignVCenter
                                                                                                                                                        Layout.fillWidth: false
                                                                                                                                                        implicitWidth: (children.length > 0 ? children[0].implicitWidth : 0)
                                                                                                                                                        Layout.minimumHeight: 26
                                                                                                                                                        implicitHeight: Math.max(childrenRect.height, children.length > 0 ? children[0].implicitHeight : 0)
                                                                                                                                                      Qq.Text {
                                                                                                                                                        readonly property string __hqmlNodeId: "0/0/0/3/0/1/2/1"
                                                                                                                                                        readonly property string __hqmlTagName: "span"
                                                                                                                                                        width: (parent && parent.width > 0) ? parent.width : implicitWidth
                                                                                                                                                        wrapMode: Qq.Text.WordWrap
                                                                                                                                                        textFormat: Qq.Text.PlainText
                                                                                                                                                        color: "#202020"
                                                                                                                                                        font.pixelSize: 12
                                                                                                                                                        font.family: $e ? $e.font : font.family
                                                                                                                                                        text: ($d.hqSyncRev, (((typeof hq_b_pageCount !== "undefined") ? String(!!hq_b_pageCount) : ((typeof hq_s_pageCount !== "undefined") ? String(hq_s_pageCount) : ""))))
                                                                                                                                                      }
                                                                                                                                                      }
                                                                                                                                                      Item {
                                                                                                                                                        Layout.fillWidth: true
                                                                                                                                                        Layout.minimumWidth: 0
                                                                                                                                                        Layout.horizontalStretchFactor: 1
                                                                                                                                                      }
                                                                                                                                        }
                                                                                                                                      }
                                                                                                                                    }
                                                                                                                                  }
                                                                                                                                }
                                                                                                                              }
                                                                                                        }
                                                                                                      }
                                                                                                    }
                                                                                                  }
                                                                                                }
                                                                                              }
                                                                                }
                                                                              }
                                                                            }
                                                      }
                                                    }
                                                  }
                                      }
                                    }
                                  }
                                }
              }
            }
          }

    }
  }
}
    }

    Item {
        id: mpBlockerHost
        anchors.fill: contentHost
        z: 2000
        clip: true
        visible: hq_mp_modal_visible || hq_mp_sheet_visible || (hq_mp_loading_visible && hq_mp_loading_mask) || (hq_mp_toast_visible && hq_mp_toast_mask)
        enabled: visible
        Rectangle {
            anchors.fill: parent
            visible: hq_mp_toast_mask && hq_mp_toast_visible
            color: "#80000000"
        }
        Rectangle {
            anchors.fill: parent
            visible: hq_mp_loading_visible && hq_mp_loading_mask
            color: "#66000000"
        }
        ColumnLayout {
            anchors.centerIn: parent
            visible: hq_mp_loading_visible && hq_mp_loading_mask
            spacing: 10
            BusyIndicator {
                running: hq_mp_loading_visible && hq_mp_loading_mask
                Layout.alignment: Qt.AlignHCenter
                Layout.preferredWidth: 48
                Layout.preferredHeight: 48
            }
            Qq.Text {
                text: hq_mp_loading_title
                color: "#ffffff"
                font.pixelSize: 14
                horizontalAlignment: Text.AlignHCenter
                Layout.alignment: Qt.AlignHCenter
            }
        }
        Item {
            anchors.fill: parent
            visible: hq_mp_modal_visible
            Rectangle {
                anchors.fill: parent
                color: "#99000000"
            }
            Rectangle {
                anchors.centerIn: parent
                width: Math.min(420, parent.width - 32)
                implicitHeight: modalBody.implicitHeight + 32
                color: "#f5f5f5"
                radius: 8
                ColumnLayout {
                    id: modalBody
                    anchors.fill: parent
                    anchors.margins: 16
                    spacing: 10
                    Qq.Text {
                        text: hq_mp_modal_title
                        font.pixelSize: 16
                        font.bold: true
                        wrapMode: Text.Wrap
                        Layout.fillWidth: true
                    }
                    Qq.Text {
                        text: hq_mp_modal_content
                        font.pixelSize: 14
                        wrapMode: Text.Wrap
                        color: "#333333"
                        Layout.fillWidth: true
                    }
                    RowLayout {
                        Layout.alignment: Qt.AlignRight
                        spacing: 8
                        Button {
                            visible: hq_mp_modal_show_cancel
                            text: hq_mp_modal_cancel_text
                            onClicked: function() {
                                $d.postEvent("hq.mp.interaction", JSON.stringify({kind:"modal", action:"cancel", sid: hq_mp_modal_session_id}));
                            }
                        }
                        Button {
                            text: hq_mp_modal_confirm_text
                            onClicked: function() {
                                $d.postEvent("hq.mp.interaction", JSON.stringify({kind:"modal", action:"confirm", sid: hq_mp_modal_session_id}));
                            }
                        }
                    }
                }
            }
        }
        Item {
            anchors.fill: parent
            visible: hq_mp_sheet_visible
            Rectangle {
                anchors.fill: parent
                color: "#99000000"
                MouseArea {
                    anchors.fill: parent
                    onClicked: function() {
                        $d.postEvent("hq.mp.interaction", JSON.stringify({kind:"sheet", cancel:true, sid: hq_mp_sheet_session_id}));
                    }
                }
            }
            Column {
                id: sheetCol
                anchors.bottom: parent.bottom
                anchors.left: parent.left
                anchors.right: parent.right
                width: parent.width
                spacing: 0
                z: 1
                Repeater {
                    model: JSON.parse(hq_mp_sheet_items_json || "[]")
                    delegate: Rectangle {
                        width: sheetCol.width
                        height: 48
                        color: sheetMouse.pressed ? "#e0e0e0" : "#fafafa"
                        border.width: 1
                        border.color: "#dddddd"
                        Qq.Text {
                            anchors.centerIn: parent
                            text: modelData
                            font.pixelSize: 15
                        }
                        MouseArea {
                            id: sheetMouse
                            anchors.fill: parent
                            onClicked: function() {
                                $d.postEvent("hq.mp.interaction", JSON.stringify({kind:"sheet", tapIndex: index, sid: hq_mp_sheet_session_id}));
                            }
                        }
                    }
                }
                Rectangle {
                    width: sheetCol.width
                    height: 48
                    color: cancelMouse.pressed ? "#e8e8e8" : "#f0f0f0"
                    border.width: 1
                    border.color: "#dddddd"
                    Qq.Text {
                        anchors.centerIn: parent
                        text: hq_mp_sheet_cancel_text
                        font.pixelSize: 15
                    }
                    MouseArea {
                        id: cancelMouse
                        anchors.fill: parent
                        onClicked: function() {
                            $d.postEvent("hq.mp.interaction", JSON.stringify({kind:"sheet", cancel:true, sid: hq_mp_sheet_session_id}));
                        }
                    }
                }
            }
        }
    }
    ColumnLayout {
        anchors.centerIn: contentHost
        visible: hq_mp_loading_visible && !hq_mp_loading_mask
        enabled: false
        z: 2000
        spacing: 10
        BusyIndicator {
            running: hq_mp_loading_visible && !hq_mp_loading_mask
            Layout.alignment: Qt.AlignHCenter
            Layout.preferredWidth: 48
            Layout.preferredHeight: 48
        }
        Qq.Text {
            text: hq_mp_loading_title
            color: "#ffffff"
            font.pixelSize: 14
            horizontalAlignment: Text.AlignHCenter
            Layout.alignment: Qt.AlignHCenter
        }
    }
    Rectangle {
        visible: hq_mp_toast_visible
        enabled: false
        z: 2001
        color: "#cc333333"
        radius: 8
        anchors.horizontalCenter: contentHost.horizontalCenter
        anchors.bottom: contentHost.bottom
        anchors.bottomMargin: 48
        width: Math.min(contentHost.width - 32, 420)
        height: mpToastRow.implicitHeight + 16
        RowLayout {
            id: mpToastRow
            anchors.centerIn: parent
            spacing: 8
            BusyIndicator {
                visible: hq_mp_toast_icon === "loading"
                running: visible
                Layout.preferredWidth: visible ? 22 : 0
                Layout.preferredHeight: 22
            }
            Qq.Text {
                visible: hq_mp_toast_icon !== "loading" && hq_mp_toast_icon !== "none" && hq_mp_toast_icon !== ""
                text: hq_mp_toast_icon === "success" ? "\u2713" : (hq_mp_toast_icon === "error" ? "\u2717" : "")
                color: "#e8e8e8"
                font.pixelSize: 16
            }
            Qq.Text {
                id: mpToastText
                text: hq_mp_toast_title
                color: "#ffffff"
                font.pixelSize: 14
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
        }
    }

    Rectangle {
        id: chromeBtn
        width: 28
        height: 22
        radius: 4
        anchors.top: parent.top
        anchors.right: closeBtn.left
        anchors.margins: 10
        anchors.rightMargin: 8
        color: "#000000"
        opacity: 0.25
        border.width: 1
        border.color: "#ffffff"
        visible: !chromeRoot.miniProgramChrome

        Qq.Text {
            anchors.centerIn: parent
            text: "▢"
            color: "#ffffff"
            font.pixelSize: 14
        }

        MouseArea {
            anchors.fill: parent
            hoverEnabled: true
            onEntered: chromeBtn.opacity = 0.45
            onExited: chromeBtn.opacity = 0.25
            onClicked: function() { $d.toggleChromeWindow(); }
        }
    }

    Rectangle {
        id: closeBtn
        width: 28
        height: 22
        radius: 4
        anchors.top: parent.top
        anchors.right: parent.right
        anchors.margins: 10
        color: "#000000"
        opacity: 0.25
        border.width: 1
        border.color: "#ffffff"
        visible: !chromeRoot.miniProgramChrome

        Qq.Text {
            anchors.centerIn: parent
            text: "✕"
            color: "#ffffff"
            font.pixelSize: 14
        }

        MouseArea {
            anchors.fill: parent
            hoverEnabled: true
            onEntered: closeBtn.opacity = 0.45
            onExited: closeBtn.opacity = 0.25
            onClicked: function() { $d.dismissChrome(); }
        }
    }
}
