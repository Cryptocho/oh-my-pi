pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

Item {
    id: root
    required property var remoteClient
    property bool trayAvailable: false
    property string actionError: ""
    readonly property string savedHostLabel: remoteClient.hostSettings.label
        || remoteClient.hostSettings.computer && remoteClient.hostSettings.computer.label
        || remoteClient.hostSettings.identityName || "本机 OMP host"
    signal quitRequested()

    Connections {
        target: root.remoteClient
        function onErrorOccurred(code, message) {
            root.actionError = message
        }
        function onStateChanged() {
            if (root.remoteClient.configured) root.actionError = ""
        }
        function onHostSettingsChanged() {
            if (root.remoteClient.hostSettings.configured) root.actionError = ""
        }
    }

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
                    Text { text: "设置"; color: "#e0e6f5"; font.pixelSize: 23; font.weight: Font.DemiBold }
                    Text { text: "管理本机远程连接与设备授权"; color: "#8a95ad"; font.pixelSize: 11 }
                }
                DeskButton {
                    text: "退出应用"
                    iconCodepoint: 0xf011
                    fill: "#2b1c28"
                    outline: "#58333d"
                    ink: "#f2b8c6"
                    onClicked: root.quitRequested()
                }
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: 90
                radius: 11
                color: "#151923"
                border.color: "#293040"
                ColumnLayout {
                    anchors.fill: parent
                    anchors.margins: 15
                    spacing: 7
                    Text { text: "应用窗口"; color: "#dce4f5"; font.pixelSize: 13; font.weight: Font.DemiBold }
                    Text {
                        Layout.fillWidth: true
                        text: root.trayAvailable
                            ? "关闭窗口会隐藏到系统托盘；在托盘菜单选择“退出”或使用上方按钮才会结束应用。"
                            : "当前环境没有系统托盘。关闭窗口会最小化到任务栏；使用上方按钮可完全退出应用。"
                        color: "#9ba7bd"
                        font.pixelSize: 11
                        wrapMode: Text.Wrap
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: setupColumn.implicitHeight + 32
                radius: 11
                color: "#151923"
                border.color: "#293040"
                ColumnLayout {
                    id: setupColumn
                    anchors { left: parent.left; right: parent.right; top: parent.top; margins: 16 }
                    spacing: 11
                    RowLayout {
                        Layout.fillWidth: true
                        Text {
                            Layout.fillWidth: true
                            text: "查看其他电脑 · Viewer"
                            color: "#dce4f5"
                            font.pixelSize: 14
                            font.weight: Font.DemiBold
                        }
                        Rectangle {
                            Layout.preferredWidth: 8
                            Layout.preferredHeight: 8
                            radius: 4
                            color: root.remoteClient.connected ? "#a6e3a1" : "#f9e2af"
                        }
                        Text {
                            text: !root.remoteClient.ready ? "助手未就绪"
                                : root.remoteClient.connected ? "已连接" : root.remoteClient.configured ? "等待连接" : "未配置"
                            color: root.remoteClient.connected ? "#a6e3a1" : "#f9e2af"
                            font.pixelSize: 10
                        }
                        DeskButton {
                            visible: !root.remoteClient.ready
                            text: "重试连接"
                            iconCodepoint: 0xf021
                            fill: "#263652"
                            outline: "#3b5379"
                            onClicked: root.remoteClient.start()
                        }
                    }
                    Text {
                        visible: root.remoteClient.configured
                        text: "身份：" + (root.remoteClient.identityName || "未命名")
                            + (root.remoteClient.deviceId ? " · 本机设备 " + root.remoteClient.deviceId : "")
                        color: "#8a95ad"
                        font.pixelSize: 10
                        wrapMode: Text.Wrap
                    }
                    ColumnLayout {
                        visible: !root.remoteClient.configured
                        Layout.fillWidth: true
                        spacing: 8
                        Text {
                            Layout.fillWidth: true
                            text: "配置本机 Viewer 身份，用它查看或控制其他电脑。"
                            color: "#9ba7bd"
                            font.pixelSize: 11
                            wrapMode: Text.Wrap
                        }
                        TextField {
                            id: address
                            Layout.fillWidth: true
                            placeholderText: "中继地址或 IP"
                            color: "#e0e6f5"
                            background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                        }
                        TextField {
                            id: activationCode
                            Layout.fillWidth: true
                            placeholderText: "一次性激活码"
                            echoMode: TextInput.Password
                            color: "#e0e6f5"
                            background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                        }
                        GridLayout {
                            Layout.fillWidth: true
                            columns: width > 580 ? 2 : 1
                            columnSpacing: 10
                            TextField {
                                id: computerName
                                Layout.fillWidth: true
                                placeholderText: "电脑名称（可选）"
                                color: "#e0e6f5"
                                background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                            }
                            TextField {
                                id: deviceLabel
                                Layout.fillWidth: true
                                placeholderText: "设备名称"
                                text: "OMP Desktop"
                                color: "#e0e6f5"
                                background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                            }
                        }
                        CheckBox {
                            id: allowFileFallback
                            text: "允许受控文件传输回退"
                            checked: false
                            contentItem: Text { leftPadding: 25; text: allowFileFallback.text; color: "#9ba7bd"; font.pixelSize: 10; verticalAlignment: Text.AlignVCenter }
                        }
                        DeskButton {
                            text: root.remoteClient.ready ? "连接设备" : "等待远程助手启动"
                            iconCodepoint: 0xf0c1
                            fill: "#263652"
                            outline: "#3b5379"
                            enabled: root.remoteClient.ready && address.text.trim().length > 0 && activationCode.text.trim().length > 0
                            onClicked: {
                                root.remoteClient.setup(address.text.trim(), activationCode.text.trim(),
                                    computerName.text.trim(), deviceLabel.text.trim(), allowFileFallback.checked)
                                activationCode.text = ""
                            }
                        }
                    }
                    ColumnLayout {
                        visible: root.remoteClient.configured
                        Layout.fillWidth: true
                        spacing: 10
                        Text {
                            Layout.fillWidth: true
                            text: "此身份用于查看其他设备；本机 OMP host 需在下方单独配置。"
                            color: "#8a95ad"
                            font.pixelSize: 10
                            wrapMode: Text.Wrap
                        }
                        RowLayout {
                            Layout.fillWidth: true
                            Text {
                                Layout.fillWidth: true
                                text: "为此 Viewer 身份添加已授权设备"
                                color: "#b7c1d6"
                                font.pixelSize: 11
                            }
                            TextField {
                                id: pairingLabel
                                Layout.preferredWidth: 190
                                placeholderText: "设备名称"
                                text: "新设备"
                                color: "#e0e6f5"
                                background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                            }
                            DeskButton {
                                text: root.remoteClient.pairingCode.length > 0 ? "重新生成" : "生成配对码"
                                iconCodepoint: root.remoteClient.pairingCode.length > 0 ? 0xf021 : 0xf0c1
                                fill: "#263652"
                                outline: "#3b5379"
                                enabled: root.remoteClient.ready
                                onClicked: root.remoteClient.beginPairing(pairingLabel.text.trim())
                            }
                            DeskButton {
                                visible: root.remoteClient.pairingCode.length > 0
                                text: "取消"
                                iconCodepoint: 0xf00d
                                fill: "#171b25"
                                outline: "#303747"
                                onClicked: root.remoteClient.cancelPairing()
                            }
                        }
                        Rectangle {
                            visible: root.remoteClient.pairingCode.length > 0
                            Layout.fillWidth: true
                            implicitHeight: 74
                            radius: 8
                            color: "#101923"
                            border.color: "#344b68"
                            RowLayout {
                                anchors.fill: parent
                                anchors.margins: 12
                                Text {
                                    Layout.fillWidth: true
                                    text: "在手机 OMP Remote 中输入此配对码。"
                                    color: "#9ba7bd"
                                    font.pixelSize: 10
                                    wrapMode: Text.Wrap
                                }
                                Text {
                                    text: root.remoteClient.pairingCode
                                    color: "#cfe3ff"
                                    font.family: "monospace"
                                    font.pixelSize: 20
                                    font.weight: Font.DemiBold
                                }
                            }
                        }
                        Text {
                            visible: root.remoteClient.pairingExpiresAt.length > 0
                            text: "有效期至 " + root.remoteClient.pairingExpiresAt
                            color: "#8a95ad"
                            font.pixelSize: 9
                        }
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: hostColumn.implicitHeight + 32
                radius: 11
                color: "#151923"
                border.color: "#34445a"
                ColumnLayout {
                    id: hostColumn
                    anchors { left: parent.left; right: parent.right; top: parent.top; margins: 16 }
                    spacing: 11
                    RowLayout {
                        Layout.fillWidth: true
                        Text {
                            Layout.fillWidth: true
                            text: "本机 OMP host"
                            color: "#dce4f5"
                            font.pixelSize: 14
                            font.weight: Font.DemiBold
                        }
                        Rectangle {
                            Layout.preferredWidth: 8
                            Layout.preferredHeight: 8
                            radius: 4
                            color: root.remoteClient.hostSettings.enabled ? "#a6e3a1" : "#f9e2af"
                        }
                        Text {
                            text: !root.remoteClient.hostSettings.configured ? "未配置"
                                : root.remoteClient.hostSettings.enabled ? "已启用" : "已停用"
                            color: root.remoteClient.hostSettings.enabled ? "#a6e3a1" : "#f9e2af"
                            font.pixelSize: 10
                        }
                        DeskButton {
                            text: "刷新"
                            iconCodepoint: 0xf021
                            fill: "#171b25"
                            outline: "#303747"
                            enabled: root.remoteClient.ready
                            onClicked: root.remoteClient.hostRefresh()
                        }
                    }
                    Text {
                        Layout.fillWidth: true
                        text: "这是本机运行会话的 Host 身份，与上方 Viewer 身份分别保存。只用于把本机 OMP 会话提供给已授权设备。"
                        color: "#9ba7bd"
                        font.pixelSize: 10
                        wrapMode: Text.Wrap
                    }
                    ColumnLayout {
                        visible: !root.remoteClient.hostSettings.configured
                        Layout.fillWidth: true
                        spacing: 8
                        TextField {
                            id: hostAddress
                            Layout.fillWidth: true
                            placeholderText: "中继地址或 IP"
                            color: "#e0e6f5"
                            background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                        }
                        TextField {
                            id: hostActivationCode
                            Layout.fillWidth: true
                            placeholderText: "Host 一次性激活码"
                            echoMode: TextInput.Password
                            color: "#e0e6f5"
                            background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                        }
                        GridLayout {
                            Layout.fillWidth: true
                            columns: width > 580 ? 2 : 1
                            columnSpacing: 10
                            TextField {
                                id: hostName
                                Layout.fillWidth: true
                                placeholderText: "电脑名称（可选）"
                                color: "#e0e6f5"
                                background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                            }
                            TextField {
                                id: hostLabel
                                Layout.fillWidth: true
                                placeholderText: "设备名称"
                                text: "OMP Desktop Host"
                                color: "#e0e6f5"
                                background: Rectangle { radius: 7; color: "#10121a"; border.color: "#303747" }
                            }
                        }
                        CheckBox {
                            id: hostFileFallback
                            text: "允许受控文件传输回退"
                            checked: false
                            contentItem: Text { leftPadding: 25; text: hostFileFallback.text; color: "#9ba7bd"; font.pixelSize: 10; verticalAlignment: Text.AlignVCenter }
                        }
                        DeskButton {
                            text: root.remoteClient.ready ? "配置本机 Host" : "等待远程助手启动"
                            iconCodepoint: 0xf0c1
                            fill: "#263652"
                            outline: "#3b5379"
                            enabled: root.remoteClient.ready && hostAddress.text.trim().length > 0
                                && hostActivationCode.text.trim().length > 0
                            onClicked: {
                                root.remoteClient.hostSetup(hostAddress.text.trim(), hostActivationCode.text.trim(),
                                    hostName.text.trim(), hostLabel.text.trim(), hostFileFallback.checked)
                                hostActivationCode.text = ""
                            }
                        }
                    }
                    ColumnLayout {
                        visible: root.remoteClient.hostSettings.configured
                        Layout.fillWidth: true
                        spacing: 9
                        Text {
                            Layout.fillWidth: true
                            text: "身份：" + (root.remoteClient.hostSettings.identityName || "本机 Host")
                                + (root.remoteClient.hostSettings.deviceId
                                    ? " · 设备 " + root.remoteClient.hostSettings.deviceId : "")
                                + (root.remoteClient.hostSettings.computer
                                    ? " · 电脑 " + (root.remoteClient.hostSettings.computer.label || root.remoteClient.hostSettings.label || "")
                                    : "")
                            color: "#8a95ad"
                            font.pixelSize: 10
                            wrapMode: Text.Wrap
                        }
                        RowLayout {
                            visible: !!root.remoteClient.hostSettings.paired
                            Layout.fillWidth: true
                            Text {
                                Layout.fillWidth: true
                                text: "允许已授权设备查看和控制本机 OMP 会话"
                                color: "#b7c1d6"
                                font.pixelSize: 11
                            }
                            Switch {
                                checked: root.remoteClient.hostSettings.enabled
                                onToggled: root.remoteClient.hostSetEnabled(checked)
                            }
                        }
                        Text {
                            visible: !root.remoteClient.hostSettings.paired
                            Layout.fillWidth: true
                            text: "Host 身份已配置，等待完成手机配对后即可启用本机会话。"
                            color: "#f9e2af"
                            font.pixelSize: 10
                            wrapMode: Text.Wrap
                        }
                        RowLayout {
                            Layout.fillWidth: true
                            Text {
                                Layout.fillWidth: true
                                text: "为手机生成 Host 配对码 · " + root.savedHostLabel
                                color: "#b7c1d6"
                                font.pixelSize: 11
                                elide: Text.ElideRight
                            }
                            DeskButton {
                                text: root.remoteClient.hostPairingCode.length > 0 ? "重新生成" : "生成配对码"
                                iconCodepoint: root.remoteClient.hostPairingCode.length > 0 ? 0xf021 : 0xf0c1
                                fill: "#263652"
                                outline: "#3b5379"
                                enabled: root.remoteClient.ready && root.remoteClient.hostSettings.configured
                                onClicked: root.remoteClient.hostBeginPairing(root.savedHostLabel)
                            }
                            DeskButton {
                                visible: root.remoteClient.hostPairingCode.length > 0
                                text: "取消"
                                iconCodepoint: 0xf00d
                                fill: "#171b25"
                                outline: "#303747"
                                onClicked: root.remoteClient.hostCancelPairing()
                            }
                        }
                        Rectangle {
                            visible: root.remoteClient.hostPairingCode.length > 0
                            Layout.fillWidth: true
                            implicitHeight: 72
                            radius: 8
                            color: "#101923"
                            border.color: "#344b68"
                            RowLayout {
                                anchors.fill: parent
                                anchors.margins: 12
                                Text {
                                    Layout.fillWidth: true
                                    text: "在手机 OMP Remote 中输入此 Host 配对码。"
                                    color: "#9ba7bd"
                                    font.pixelSize: 10
                                    wrapMode: Text.Wrap
                                }
                                Text {
                                    text: root.remoteClient.hostPairingCode
                                    color: "#cfe3ff"
                                    font.family: "monospace"
                                    font.pixelSize: 20
                                    font.weight: Font.DemiBold
                                }
                            }
                        }
                        Text {
                            visible: root.remoteClient.hostPairingExpiresAt > 0
                            text: "Host 配对码有效期至 "
                                + new Date(root.remoteClient.hostPairingExpiresAt).toLocaleString(Qt.locale(), Locale.ShortFormat)
                            color: "#8a95ad"
                            font.pixelSize: 9
                        }
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: devicesColumn.implicitHeight + 32
                radius: 11
                color: "#151923"
                border.color: "#293040"
                ColumnLayout {
                    id: devicesColumn
                    anchors { left: parent.left; right: parent.right; top: parent.top; margins: 16 }
                    spacing: 10
                    RowLayout {
                        Layout.fillWidth: true
                        Text { Layout.fillWidth: true; text: "已授权设备"; color: "#dce4f5"; font.pixelSize: 13; font.weight: Font.DemiBold }
                        DeskButton {
                            text: "刷新"
                            iconCodepoint: 0xf021
                            fill: "#171b25"
                            outline: "#303747"
                            enabled: root.remoteClient.ready && root.remoteClient.configured
                            onClicked: root.remoteClient.refreshDevices()
                        }
                    }
                    Text {
                        visible: root.remoteClient.configured && root.remoteClient.devices.length === 0
                        text: "暂无设备信息。"
                        color: "#8a95ad"
                        font.pixelSize: 11
                    }
                    Repeater {
                        model: root.remoteClient.devices
                        delegate: Rectangle {
                            id: deviceRow
                            required property var modelData
                            Layout.fillWidth: true
                            implicitHeight: 52
                            radius: 7
                            color: "#111620"
                            RowLayout {
                                anchors.fill: parent
                                anchors.leftMargin: 12
                                anchors.rightMargin: 8
                                Text {
                                    Layout.fillWidth: true
                                    text: deviceRow.modelData.label || deviceRow.modelData.name || deviceRow.modelData.deviceId || "已授权设备"
                                    color: "#cdd6f4"
                                    font.pixelSize: 11
                                    elide: Text.ElideRight
                                }
                                Text {
                                    text: deviceRow.modelData.online ? "在线" : ""
                                    color: "#a6e3a1"
                                    font.pixelSize: 9
                                }
                                DeskButton {
                                    text: "撤销"
                                    iconCodepoint: 0xf05e
                                    ink: "#f2b8c6"
                                    fill: "#2b1c28"
                                    outline: "#58333d"
                                    onClicked: root.remoteClient.revokeDevice(deviceRow.modelData.deviceId || deviceRow.modelData.id || "")
                                }
                            }
                        }
                    }
                }
            }
            Text {
                visible: root.actionError.length > 0
                Layout.fillWidth: true
                text: root.actionError
                color: "#f2b8c6"
                font.pixelSize: 11
                wrapMode: Text.Wrap
            }
            Item { Layout.fillHeight: true; implicitHeight: 14 }
        }
    }
}
