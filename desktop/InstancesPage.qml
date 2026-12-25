pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

Item {
    id: root
    required property var remoteClient
    signal openSession(string computerId, string instanceId, string sessionId)
    signal openSettings()

    function sessionStateLabel(state) {
        if (state === "working") return "运行中"
        if (state === "waiting") return "等待回答"
        if (state === "idle") return "空闲"
        return "未连接"
    }
    function refresh() {
        if (!remoteClient || !remoteClient.ready || !remoteClient.configured) return
        remoteClient.refreshComputers()
        remoteClient.refreshInstances("")
    }
    function open(instance) {
        if (!instance || !instance.sessionId) return
        remoteClient.selectRemoteSession(instance.computerId || "", instance.instanceId || "", instance.sessionId)
        openSession(instance.computerId || "", instance.instanceId || "", instance.sessionId)
    }
    function createSession(instance) {
        if (!instance || !instance.sessionId) return
        remoteClient.selectRemoteSession(instance.computerId || "", instance.instanceId || "", instance.sessionId)
        remoteClient.newSession(instance.computerId || "", instance.instanceId || "", instance.sessionId)
        openSession(instance.computerId || "", instance.instanceId || "", instance.sessionId)
    }

    Component.onCompleted: refresh()

    ScrollView {
        id: scroll
        anchors.fill: parent
        clip: true
        ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
        ColumnLayout {
            x: 20
            width: Math.max(0, scroll.availableWidth - 40)
            spacing: 16
            RowLayout {
                Layout.fillWidth: true
                Layout.topMargin: 18
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 3
                    Text { text: "实例"; color: "#e0e6f5"; font.pixelSize: 23; font.weight: Font.DemiBold }
                    Text {
                        text: root.remoteClient.connected ? "查看已授权电脑上的 OMP 会话" : "远程连接未就绪"
                        color: "#8a95ad"
                        font.pixelSize: 11
                    }
                }
                DeskButton {
                    text: "设置设备"
                    iconCodepoint: 0xf013
                    fill: "#171b25"
                    outline: "#303747"
                    onClicked: root.openSettings()
                }
                DeskButton {
                    text: "刷新"
                    iconCodepoint: 0xf021
                    fill: "#263652"
                    outline: "#3b5379"
                    enabled: root.remoteClient.ready && root.remoteClient.configured
                    onClicked: root.refresh()
                }
            }
            Rectangle {
                Layout.fillWidth: true
                implicitHeight: 56
                radius: 10
                color: "#111620"
                border.color: "#252d3c"
                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 16
                    anchors.rightMargin: 16
                    spacing: 11
                    Rectangle {
                        Layout.preferredWidth: 8
                        Layout.preferredHeight: 8
                        radius: 4
                        color: root.remoteClient.connected ? "#a6e3a1" : "#f9e2af"
                    }
                    Text {
                        Layout.fillWidth: true
                        text: root.remoteClient.ready
                            ? root.remoteClient.connected ? "中继已连接" : "本机已配置，等待连接"
                            : "正在启动远程助手…"
                        color: "#cdd6f4"
                        font.pixelSize: 12
                    }
                    Text {
                        visible: root.remoteClient.identityName.length > 0
                        text: root.remoteClient.identityName
                        color: "#8a95ad"
                        font.pixelSize: 10
                        elide: Text.ElideRight
                    }
                }
            }
            Text {
                visible: root.remoteClient.instances.length === 0
                Layout.fillWidth: true
                Layout.topMargin: 16
                text: !root.remoteClient.configured
                    ? "尚未设置远程设备。打开“设置”完成一次性配对。"
                    : root.remoteClient.connected ? "当前没有可打开的远程会话。" : "连接成功后，此处会显示在线实例。"
                color: "#8a95ad"
                font.pixelSize: 12
                horizontalAlignment: Text.AlignHCenter
                wrapMode: Text.Wrap
            }
            Flow {
                id: cards
                Layout.fillWidth: true
                spacing: 12
                Repeater {
                    model: root.remoteClient.instances
                    delegate: Rectangle {
                        id: card
                        required property var modelData
                        readonly property var status: modelData.status || ({})
                        width: Math.min(480, Math.max(280, (cards.width - cards.spacing) / 2))
                        height: 190
                        radius: 12
                        color: "#151923"
                        border.color: status.controlOpen || modelData.controlOpen ? "#455d7d" : "#293040"
                        ColumnLayout {
                            anchors.fill: parent
                            anchors.margins: 16
                            spacing: 8
                            RowLayout {
                                Layout.fillWidth: true
                                Text {
                                    Layout.fillWidth: true
                                    text: card.modelData.computerLabel || card.modelData.computerName || "远程电脑"
                                    color: "#e0e6f5"
                                    font.pixelSize: 14
                                    font.weight: Font.DemiBold
                                    elide: Text.ElideRight
                                }
                                Text {
                                    text: root.sessionStateLabel(card.status.state || card.modelData.state)
                                    color: (card.status.state || card.modelData.state) === "working" ? "#89b4fa" : "#a6adc8"
                                    font.pixelSize: 10
                                }
                            }
                            Text {
                                Layout.fillWidth: true
                                text: card.status.title || card.modelData.title || card.status.project || card.modelData.project || "新会话"
                                color: "#cdd6f4"
                                font.pixelSize: 12
                                elide: Text.ElideRight
                            }
                            Text {
                                Layout.fillWidth: true
                                text: card.status.project || card.modelData.project || "工作目录未知"
                                color: "#8a95ad"
                                font.pixelSize: 10
                                elide: Text.ElideMiddle
                            }
                            RowLayout {
                                Layout.fillWidth: true
                                Text {
                                    Layout.fillWidth: true
                                    text: typeof card.status.model === "string" ? card.status.model
                                        : card.status.model && card.status.model.name ? card.status.model.name : ""
                                    color: "#7f8da6"
                                    font.pixelSize: 9
                                    elide: Text.ElideRight
                                }
                                Text {
                                    visible: !!(card.status.controlOpen || card.modelData.controlOpen)
                                    text: "开放控制"
                                    color: "#a6e3a1"
                                    font.pixelSize: 9
                                }
                            }
                            Item { Layout.fillHeight: true }
                            RowLayout {
                                Layout.fillWidth: true
                                Item { Layout.fillWidth: true }
                                DeskButton {
                                    text: "新会话"
                                    iconCodepoint: 0xf067
                                    fill: "#171b25"
                                    outline: "#303747"
                                    enabled: root.remoteClient.connected && !!card.modelData.online && !!card.modelData.sessionId
                                    onClicked: root.createSession(card.modelData)
                                }
                                DeskButton {
                                    text: "打开会话"
                                    iconCodepoint: 0xf075
                                    fill: "#263652"
                                    outline: "#3b5379"
                                    enabled: root.remoteClient.connected && !!card.modelData.sessionId
                                    onClicked: root.open(card.modelData)
                                }
                            }
                        }
                    }
                }
            }
            Item { Layout.fillHeight: true; implicitHeight: 18 }
        }
    }
}
