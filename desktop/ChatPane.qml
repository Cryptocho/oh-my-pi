pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import OmpDesktop

Item {
    id: pane
    required property Workspace workspace
    signal browse()
    signal chooseDirectory()
    readonly property int pageWidth: Math.min(1660, width < 760 ? width - 44 : Math.round(width * 0.88))
    readonly property bool asking: questions.active
    clip: true

    function focusInput() {
        if (!visible)
            return
        if (!asking)
            composer.forceActiveFocus()
        else if (questions.item)
            (questions.item as QuestionPane).focusInput()
    }
    function send() {
        if (!submit.enabled || workspace.busy || asking || composer.inputMethodComposing)
            return
        transcript.jumpToEnd()
        workspace.send(composer.text)
        composer.forceActiveFocus()
    }
    Component.onCompleted: focusInput()
    Connections {
        target: pane.workspace
        function onQuestionChanged() {
            questions.replaceQuestion()
            Qt.callLater(pane.focusInput)
        }
        function onCurrentIndexChanged() {
            transcript.jumpToEnd()
            Qt.callLater(pane.focusInput)
        }
    }

    Item {
        id: history
        anchors { left: parent.left; right: parent.right; top: parent.top; bottom: pet.top }
        Column {
            id: controlRequests
            anchors { top: parent.top; horizontalCenter: parent.horizontalCenter; topMargin: 9 }
            width: pane.pageWidth
            spacing: 7
            visible: pane.workspace.controlRequests.length > 0 || pane.workspace.controlRequestError.length > 0
            Repeater {
                model: controlRequests.visible ? pane.workspace.controlRequests : []
                delegate: Rectangle {
                    id: requestCard
                    required property var modelData
                    width: controlRequests.width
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
                                text: "控制请求 · " + (requestCard.modelData.deviceLabel || "已授权设备")
                                color: "#e7d5f1"
                                font.pixelSize: 10
                                elide: Text.ElideRight
                            }
                            Text {
                                Layout.fillWidth: true
                                text: typeof requestCard.modelData.action === "string"
                                    ? requestCard.modelData.action : "请求控制此会话"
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
                            enabled: !pane.workspace.controlRequestsLoading
                            onClicked: pane.workspace.decideControlRequest(requestCard.modelData.requestId || "", "allow_10m")
                        }
                        DeskButton {
                            text: "本会话"
                            fill: "#1e302b"
                            outline: "#315744"
                            ink: "#a6e3a1"
                            enabled: !pane.workspace.controlRequestsLoading
                            onClicked: pane.workspace.decideControlRequest(requestCard.modelData.requestId || "", "allow_session")
                        }
                        DeskButton {
                            text: "拒绝"
                            fill: "#2b1c28"
                            outline: "#58333d"
                            ink: "#f2b8c6"
                            enabled: !pane.workspace.controlRequestsLoading
                            onClicked: pane.workspace.decideControlRequest(requestCard.modelData.requestId || "", "deny")
                        }
                    }
                }
            }
            Text {
                visible: pane.workspace.controlRequestError.length > 0
                text: pane.workspace.controlRequestError
                color: "#f2b8c6"
                font.pixelSize: 9
            }
        }
        Column {
            visible: !transcript.count && !pane.asking && history.height > 220
            anchors.centerIn: parent
            spacing: 8
            NerdIcon { anchors.horizontalCenter: parent.horizontalCenter; codepoint: 0xf075; pixelSize: 48 }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: "开始新对话"
                color: "#edf2ff"
                font.pointSize: 18
                font.weight: Font.DemiBold
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                width: Math.min(pane.pageWidth, implicitWidth)
                text: pane.workspace.cwd
                textFormat: Text.PlainText
                color: "#939fb9"
                elide: Text.ElideMiddle
            }
            Row {
                anchors.horizontalCenter: parent.horizontalCenter
                topPadding: 10
                spacing: 10
                DeskButton {
                    text: "浏览文件"
                    iconCodepoint: 0xf15b
                    fill: "#a41b202e"
                    outline: "#30394e"
                    onClicked: pane.browse()
                }
                DeskButton {
                    text: "选择其他目录"
                    iconCodepoint: 0xf07c
                    hint: "在所选目录新建会话"
                    fill: "#a41b202e"
                    outline: "#30394e"
                    onClicked: pane.chooseDirectory()
                }
            }
        }
        ListView {
            id: transcript
            anchors { left: parent.left; right: parent.right; bottom: parent.bottom; top: controlRequests.visible ? controlRequests.bottom : parent.top }
            topMargin: 16
            clip: true
            model: pane.workspace.messages
            boundsBehavior: Flickable.StopAtBounds
            delegate: MessageRow {
                width: pane.pageWidth
                anchors.horizontalCenter: parent ? parent.horizontalCenter : undefined
            }
            property bool wheelScrolling: false
            property bool follow: true
            function alignEnd() {
                if (follow && !moving && !bar.pressed)
                    positionViewAtEnd()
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
            iconCodepoint: 0xf078
            hint: "回到底部"
            onClicked: transcript.jumpToEnd()
        }
    }

    Dragon {
        id: pet
        anchors { left: dock.left; bottom: dock.top }
        width: dock.width * 0.42
        height: 60
        busy: pane.workspace.busy
        waiting: pane.asking
    }
    Rectangle {
        id: dock
        anchors { bottom: parent.bottom; horizontalCenter: parent.horizontalCenter; bottomMargin: 24 }
        width: pane.pageWidth
        height: pane.asking ? questions.implicitHeight + 34 : editor.height + 74
        color: "#16171d"
        radius: 16
        clip: false
        ComposerScene {
            anchors.fill: parent
            busy: pane.workspace.busy
            focused: composer.activeFocus || questions.activeFocus
        }
        ScrollView {
            id: editor
            visible: !pane.asking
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
                placeholderText: "输入消息，描述你想完成的任务…"
                placeholderTextColor: "#838da4"
                color: "#f0f3fb"
                textFormat: TextEdit.PlainText
                wrapMode: TextEdit.Wrap
                text: pane.workspace.draft
                onTextEdited: pet.wake()
                onTextChanged: if (pane.workspace.draft !== text) pane.workspace.draft = text
                Keys.onPressed: event => {
                    pet.wake()
                    if (inputMethodComposing || (event.modifiers & Qt.ShiftModifier))
                        return
                    if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                        event.accepted = true
                        if (!event.isAutoRepeat)
                            pane.send()
                    } else if (event.key === Qt.Key_Escape && pane.workspace.busy) {
                        event.accepted = true
                        pane.workspace.abort()
                    }
                }
            }
        }
        RowLayout {
            visible: !pane.asking
            anchors { left: parent.left; leftMargin: 16; right: parent.right; rightMargin: 13; bottom: parent.bottom; bottomMargin: 12 }
            spacing: 8
            Rectangle {
                Layout.preferredWidth: modelName.implicitWidth + 42
                Layout.maximumWidth: dock.width - 250
                implicitHeight: 28
                radius: 9
                color: "#202126"
                border.color: "#353640"
                Glyph { anchors.verticalCenter: parent.verticalCenter; x: 9; width: 15; symbol: "prism" }
                Text {
                    id: modelName
                    anchors { left: parent.left; leftMargin: 30; right: parent.right; rightMargin: 10; verticalCenter: parent.verticalCenter }
                    text: pane.workspace.modelName || "OMP"
                    textFormat: Text.PlainText
                    color: "#bdcbea"
                    font.pointSize: 9
                    elide: Text.ElideMiddle
                }
            }
            StatusBar {
                Layout.fillWidth: true
                Layout.minimumWidth: 30
                Layout.preferredHeight: 30
                Layout.minimumHeight: 30
                Layout.maximumHeight: 30
                snapshot: pane.workspace.desktopStatus
                sessionState: pane.workspace.status
            }
            DeskButton {
                id: submit
                circular: true
                Layout.preferredWidth: 30
                Layout.minimumWidth: 30
                Layout.maximumWidth: 30
                Layout.preferredHeight: 30
                Layout.minimumHeight: 30
                Layout.maximumHeight: 30
                text: ""
                enabled: pane.workspace.busy || (composer.text.trim().length > 0 && pane.workspace.status === "ready")
                iconCodepoint: pane.workspace.busy ? 0xf04d : 0xf062
                hint: pane.workspace.busy ? "停止" : "发送"
                symbolSize: 13
                fill: "#1b1d25"
                outline: pane.workspace.busy ? "#a59cff" : "#8db8ff"
                ink: "#eef1ff"
                onClicked: pane.workspace.busy ? pane.workspace.abort() : pane.send()
            }
        }
        Loader {
            id: questions
            anchors { left: parent.left; right: parent.right; top: parent.top; margins: 17 }
            active: false
            property var request
            // Queued requests can share the same title and type. Never reuse an earlier answer.
            function replaceQuestion() {
                active = false
                request = pane.workspace.question
                active = !!request.type
            }
            Component.onCompleted: replaceQuestion()
            sourceComponent: QuestionPane {
                workspace: pane.workspace
                question: questions.request
                maxBodyHeight: pane.height * 0.60
            }
        }
    }
}
