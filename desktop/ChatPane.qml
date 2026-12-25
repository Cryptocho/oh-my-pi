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
            visible: !transcript.count && !pane.asking && history.height > 220
            anchors.centerIn: parent
            spacing: 14
            Glyph { anchors.horizontalCenter: parent.horizontalCenter; width: 54; symbol: "prism" }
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
                    symbol: "files"
                    fill: "#a41b202e"
                    outline: "#30394e"
                    onClicked: pane.browse()
                }
                DeskButton {
                    text: "选择其他目录"
                    symbol: "folder"
                    hint: "在所选目录新建会话"
                    fill: "#a41b202e"
                    outline: "#30394e"
                    onClicked: pane.chooseDirectory()
                }
            }
        }
        ListView {
            id: transcript
            anchors.fill: parent
            topMargin: 26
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
            symbol: "down"
            hint: "回到底部"
            onClicked: transcript.jumpToEnd()
        }
    }

    Dragon {
        id: pet
        anchors { left: dock.left; right: dock.right; bottom: dock.top }
        height: 60
        busy: pane.workspace.busy
    }
    Rectangle {
        id: dock
        anchors { bottom: parent.bottom; horizontalCenter: parent.horizontalCenter; bottomMargin: 24 }
        width: pane.pageWidth
        height: pane.asking ? questions.implicitHeight + 34 : editor.height + 74
        color: "#161922"
        radius: 16
        border.color: composer.activeFocus || questions.activeFocus ? "#49648c" : "#32394a"
        Behavior on border.color { ColorAnimation { duration: 150 } }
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
                onTextChanged: if (pane.workspace.draft !== text) pane.workspace.draft = text
                Keys.onPressed: event => {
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
            spacing: 14
            Rectangle {
                Layout.preferredWidth: modelName.implicitWidth + 42
                Layout.maximumWidth: dock.width - 250
                implicitHeight: 28
                radius: 9
                color: "#202635"
                border.color: "#2d3549"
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
            Item { Layout.fillWidth: true }
            Text {
                text: pane.workspace.busy ? "Esc 停止" : "Enter 发送 · Shift+Enter 换行"
                color: "#8792ab"
                font.pointSize: 9
            }
            DeskButton {
                id: submit
                enabled: pane.workspace.busy || (composer.text.trim().length > 0 && pane.workspace.status === "ready")
                symbol: pane.workspace.busy ? "stop" : "up"
                hint: pane.workspace.busy ? "停止" : "发送"
                symbolSize: 21
                fill: pane.workspace.busy ? "#ffc1c8" : "#97bdff"
                ink: "#111a2a"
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
