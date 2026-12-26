pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

Item {
    id: pane
    required property var remoteClient
    property var statusSnapshot: ({})
    property string askSubmittingKey: ""
    readonly property int pageWidth: Math.min(1660, width < 760 ? width - 44 : Math.round(width * 0.88))
    readonly property var session: remoteClient.selectedSession || ({})
    readonly property string modelLabel: {
        const model = session.status && session.status.model
        if (typeof model === "string" && model.length > 0) return model.split("/").pop()
        if (model && model.name) return model.name
        return "远程会话"
    }
    clip: true

    function send() {
        const text = composer.text.trim()
        if (composer.inputMethodComposing) return
        if (!remoteClient.canControl) {
            remoteClient.requestControl(remoteClient.selectedSessionId, { kind: "send" })
            return
        }
        if (text.length === 0) return
        transcript.follow = true
        remoteClient.sendAction({ kind: "send", text: text })
        composer.text = ""
        remoteClient.draft = ""
        composer.forceActiveFocus()
    }
    function statusText() {
        if (remoteClient.status === "working") return "运行中"
        if (remoteClient.status === "waiting") return "等待回答"
        if (remoteClient.status === "idle") return "空闲"
        return "连接中"
    }
    function askKey() {
        if (!session.ask || !session.ask.askId) return ""
        return [remoteClient.selectedComputerId, remoteClient.selectedInstanceId,
            remoteClient.selectedSessionId, session.ask.askId].join("\u001f")
    }
    function submitAsk(answers) {
        if (!remoteClient.sessionReady || !session.ask || !answers) return
        if (!remoteClient.canControl) {
            remoteClient.requestControl(remoteClient.selectedSessionId, { kind: "send" })
            return
        }
        askSubmittingKey = askKey()
        remoteClient.sendAction({ kind: "ask", askId: session.ask.askId, answers: answers })
    }
    Component.onCompleted: composer.forceActiveFocus()
    Connections {
        target: pane.remoteClient
        function onSessionChanged() {
            if (pane.askSubmittingKey.length > 0 && pane.askSubmittingKey !== pane.askKey())
                pane.askSubmittingKey = ""
        }
        function onErrorOccurred(code, message) {
            if (pane.askSubmittingKey.length > 0) pane.askSubmittingKey = ""
        }
    }

    Item {
        id: history
        anchors { left: parent.left; right: parent.right; top: parent.top; bottom: pet.top }
        Column {
            id: accessRequests
            anchors { top: parent.top; horizontalCenter: parent.horizontalCenter; topMargin: 10 }
            width: pane.pageWidth
            spacing: 7
            visible: !!pane.session.before || (pane.remoteClient.controlMode === "owner"
                && !!pane.session.controlRequests && pane.session.controlRequests.length > 0)
            DeskButton {
                visible: !!pane.session.before
                text: "加载更早记录"
                fill: "#171b25"
                outline: "#303747"
                onClicked: pane.remoteClient.loadHistory(String(pane.session.before), 100)
            }
            Repeater {
                model: pane.remoteClient.controlMode === "owner" ? pane.session.controlRequests || [] : []
                delegate: Rectangle {
                    id: requestCard
                    required property var modelData
                    width: accessRequests.width
                    height: 62
                    radius: 9
                    color: "#242031"
                    border.color: "#594865"
                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 12
                        anchors.rightMargin: 8
                        spacing: 7
                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 2
                            Text {
                                Layout.fillWidth: true
                                text: "控制请求 · " + (requestCard.modelData.deviceLabel || requestCard.modelData.deviceName || "已授权设备")
                                color: "#e7d5f1"
                                font.pixelSize: 10
                                elide: Text.ElideRight
                            }
                            Text {
                                Layout.fillWidth: true
                                text: requestCard.modelData.action && requestCard.modelData.action.text
                                    ? String(requestCard.modelData.action.text) : "请求控制此会话"
                                color: "#a995b4"
                                font.pixelSize: 9
                                elide: Text.ElideRight
                            }
                        }
                        DeskButton {
                            text: "10 分钟"
                            fill: "#1e302b"
                            outline: "#315744"
                            ink: "#a6e3a1"
                            onClicked: pane.remoteClient.decideControl(pane.remoteClient.selectedSessionId,
                                requestCard.modelData.requestId || requestCard.modelData.id || "", "allow_10m")
                        }
                        DeskButton {
                            text: "本会话"
                            fill: "#1e302b"
                            outline: "#315744"
                            ink: "#a6e3a1"
                            onClicked: pane.remoteClient.decideControl(pane.remoteClient.selectedSessionId,
                                requestCard.modelData.requestId || requestCard.modelData.id || "", "allow_session")
                        }
                        DeskButton {
                            text: "拒绝"
                            fill: "#2b1c28"
                            outline: "#58333d"
                            ink: "#f2b8c6"
                            onClicked: pane.remoteClient.decideControl(pane.remoteClient.selectedSessionId,
                                requestCard.modelData.requestId || requestCard.modelData.id || "", "deny")
                        }
                    }
                }
            }
        }
        ListView {
            id: transcript
            anchors { left: parent.left; right: parent.right; bottom: parent.bottom; top: accessRequests.visible ? accessRequests.bottom : parent.top }
            topMargin: 14
            clip: true
            model: pane.remoteClient.messages
            boundsBehavior: Flickable.StopAtBounds
            delegate: MessageRow {
                width: pane.pageWidth
                anchors.horizontalCenter: parent ? parent.horizontalCenter : undefined
            }
            property bool wheelScrolling: false
            property bool follow: true
            function alignEnd() {
                if (follow && !moving && !bar.pressed) positionViewAtEnd()
            }
            function jumpToEnd() {
                follow = true
                Qt.callLater(alignEnd)
            }
            onContentYChanged: if (moving || bar.pressed || wheelScrolling) follow = atYEnd
            onMovementEnded: follow = atYEnd
            onContentHeightChanged: Qt.callLater(alignEnd)
            onHeightChanged: Qt.callLater(alignEnd)
            ScrollBar.vertical: ScrollBar {
                id: bar
                onPressedChanged: if (!pressed) transcript.follow = transcript.atYEnd
            }
        }
        DeskButton {
            anchors { bottom: parent.bottom; right: parent.right; rightMargin: 10; bottomMargin: 6 }
            visible: !transcript.follow && !transcript.atYEnd
            fill: "#222b3b"
            outline: "#3e506d"
            symbol: "down"
            hint: "回到底部"
            onClicked: transcript.jumpToEnd()
        }
        Column {
            visible: transcript.count === 0 && history.height > 200
            anchors.centerIn: parent
            spacing: 11
            NerdIcon { anchors.horizontalCenter: parent.horizontalCenter; codepoint: 0xf075; pixelSize: 40 }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: pane.session.title || "远程会话"
                color: "#edf2ff"
                font.pixelSize: 17
                font.weight: Font.DemiBold
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: pane.session.project || "正在同步会话记录…"
                color: "#939fb9"
                font.pixelSize: 10
                elide: Text.ElideMiddle
            }
        }
    }

    Dragon {
        id: pet
        anchors { left: dock.left; bottom: dock.top }
        width: dock.width * 0.42
        height: 60
        busy: pane.remoteClient.busy
        waiting: pane.remoteClient.status === "waiting" || !!pane.session.ask
    }
    Rectangle {
        id: dock
        anchors { bottom: parent.bottom; horizontalCenter: parent.horizontalCenter; bottomMargin: 21 }
        width: pane.pageWidth
        height: askForm.visible
            ? Math.min(Math.max(190, (pane.session.ask.questions || []).length * 54 + 94), pane.height * 0.56)
            : editor.height + 74
        color: "#16171d"
        radius: 16
        clip: false
        ComposerScene {
            anchors.fill: parent
            busy: pane.remoteClient.busy
            focused: composer.activeFocus || askForm.activeFocus
        }
        RemoteAskForm {
            id: askForm
            visible: pane.remoteClient.sessionReady && !!pane.session.ask
            anchors { left: parent.left; right: parent.right; top: parent.top; bottom: actions.top }
            anchors.leftMargin: 15
            anchors.rightMargin: 15
            anchors.topMargin: 12
            anchors.bottomMargin: 6
            ask: pane.session.ask || ({})
            canControl: pane.remoteClient.canControl
            submitting: pane.askSubmittingKey.length > 0 && pane.askSubmittingKey === pane.askKey()
            onSubmitted: function(answers) { pane.submitAsk(answers) }
            onRequestControl: pane.remoteClient.requestControl(pane.remoteClient.selectedSessionId, { kind: "send" })
        }
        ScrollView {
            id: editor
            visible: !askForm.visible
            x: 18
            y: 14
            width: parent.width - 36
            height: Math.min(Math.max(composer.implicitHeight, 38), pane.height * 0.28)
            clip: true
            ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
            TextArea {
                id: composer
                padding: 0
                rightPadding: 10
                background: null
                enabled: pane.remoteClient.sessionReady
                placeholderText: !pane.remoteClient.sessionReady ? "正在同步远程会话…"
                    : pane.remoteClient.canControl ? "输入消息…"
                    : pane.remoteClient.sessionOpen ? "输入消息后即可接管此开放会话…"
                    : "输入消息后申请控制…"
                placeholderTextColor: "#838da4"
                color: "#f0f3fb"
                textFormat: TextEdit.PlainText
                wrapMode: TextEdit.Wrap
                text: pane.remoteClient.draft
                onTextEdited: pet.wake()
                onTextChanged: if (pane.remoteClient.draft !== text) pane.remoteClient.draft = text
                Keys.onPressed: event => {
                    pet.wake()
                    if (inputMethodComposing || (event.modifiers & Qt.ShiftModifier)) return
                    if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                        event.accepted = true
                        if (!event.isAutoRepeat) pane.send()
                    }
                }
            }
        }
        RowLayout {
            id: actions
            anchors { left: parent.left; leftMargin: 16; right: parent.right; rightMargin: 13; bottom: parent.bottom; bottomMargin: 12 }
            spacing: 8
            Rectangle {
                Layout.preferredWidth: Math.min(184, Math.max(116, modelText.implicitWidth + 42))
                Layout.minimumWidth: 102
                Layout.preferredHeight: 28
                radius: 9
                color: "#202635"
                border.color: "#2d3549"
                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 9
                    anchors.rightMargin: 8
                    spacing: 6
                    NerdIcon { codepoint: 0xf120; pixelSize: 14; ink: "#bdcbea" }
                    Text {
                        id: modelText
                        Layout.fillWidth: true
                        text: pane.modelLabel
                        color: "#bdcbea"
                        font.pixelSize: 12
                        elide: Text.ElideMiddle
                    }
                }
            }
            StatusBar {
                Layout.fillWidth: true
                Layout.minimumWidth: 30
                Layout.preferredHeight: 30
                Layout.minimumHeight: 30
                Layout.maximumHeight: 30
                snapshot: pane.statusSnapshot
                sessionState: pane.remoteClient.status
            }
            DeskButton {
                id: submit
                visible: !askForm.visible
                circular: true
                Layout.preferredWidth: 30
                Layout.minimumWidth: 30
                Layout.maximumWidth: 30
                Layout.preferredHeight: 30
                Layout.minimumHeight: 30
                Layout.maximumHeight: 30
                text: ""
                enabled: pane.remoteClient.sessionReady && (pane.remoteClient.canControl && pane.remoteClient.busy
                    || !pane.remoteClient.canControl || composer.text.trim().length > 0
                )
                iconCodepoint: pane.remoteClient.busy && pane.remoteClient.canControl ? 0xf04d
                    : pane.remoteClient.canControl ? 0xf062 : 0xf0c0
                hint: pane.remoteClient.busy && pane.remoteClient.canControl ? "停止"
                    : pane.remoteClient.canControl ? "发送"
                    : pane.remoteClient.sessionOpen ? "接管控制" : "申请控制"
                symbolSize: 13
                fill: "#1b1d25"
                outline: pane.remoteClient.busy && pane.remoteClient.canControl ? "#a59cff" : "#8db8ff"
                ink: "#eef1ff"
                onClicked: {
                    if (pane.remoteClient.busy && pane.remoteClient.canControl)
                        pane.remoteClient.sendAction({ kind: "interrupt" })
                    else
                        pane.send()
                }
            }
        }
    }
}
