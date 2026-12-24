pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Dialogs
import QtQuick.Layouts
import OmpDesktop

ApplicationWindow {
    id: window
    width: Math.min(Screen.width, 1920, Math.max(1280, Math.round(Screen.width * 0.75)))
    height: Math.min(Screen.height, 1152, Math.max(800, Math.round(Screen.height * 0.8)))
    minimumWidth: 840
    minimumHeight: 560
    visible: true
    color: "#0b0d13"
    title: project + " · OMP Desktop"
    palette.highlight: "#3c5b93"
    palette.highlightedText: "#ffffff"
    palette.windowText: "#e0e6f5"
    palette.text: "#e0e6f5"
    palette.window: "#171b25"
    palette.base: "#10121b"
    palette.button: "#222837"
    palette.buttonText: "#dce5ff"
    palette.mid: "#384052"
    palette.light: "#3f4960"
    palette.dark: "#141925"

    Workspace { id: desk }

    property bool sidebar: true
    property bool files: false
    readonly property string project: desk.cwd.split("/").pop() || "/"

    function statusText(state: string): string {
        switch (state) {
        case "ready": return "就绪"
        case "working": return "运行中"
        case "error": return "连接异常"
        case "starting": return "启动中"
        default: return state
        }
    }
    function statusColor(state: string): color {
        switch (state) {
        case "working": return "#75beff"
        case "ready": return "#70dabc"
        case "error": return "#ff929d"
        default: return "#e2b677"
        }
    }
    function openChat() {
        files = false
        chat.focusInput()
    }
    function createSession(path: string) {
        desk.newSession(path)
        openChat()
    }
    function chooseFolder() {
        folders.currentFolder = "file://" + desk.cwd.split("/").map(part => encodeURIComponent(part)).join("/")
        folders.open()
    }
    FolderDialog {
        id: folders
        title: "选择新会话的工作目录"
        onAccepted: window.createSession(decodeURIComponent(selectedFolder.toString().slice("file://".length)))
    }

    // Paint small textures once, then pulse their opacity on the scene graph.
    component Aura: Canvas {
        id: aura
        required property string tint
        required property real span
        required property int period
        width: 256
        height: 256
        transform: Scale { xScale: aura.span / 256; yScale: aura.span / 320 }
        onPaint: {
            const ctx = getContext("2d")
            const light = ctx.createRadialGradient(128, 128, 0, 128, 128, 128)
            light.addColorStop(0, tint)
            light.addColorStop(1, "transparent")
            ctx.fillStyle = light
            ctx.fillRect(0, 0, width, height)
        }
        SequentialAnimation on opacity {
            running: aura.visible && aura.Window.visibility !== Window.Minimized
            loops: Animation.Infinite
            OpacityAnimator { from: 0.64; to: 1; duration: aura.period; easing.type: Easing.InOutSine }
            OpacityAnimator { from: 1; to: 0.64; duration: aura.period; easing.type: Easing.InOutSine }
        }
    }
    Aura { x: -span * 0.44; y: -span * 0.38; span: window.width * 1.13; period: 5500; tint: "#403765ba" }
    Aura { x: window.width - span * 0.65; y: -span * 0.25; span: window.width * 0.92; period: 7200; tint: "#315f409e" }
    Aura { x: (window.width - span) / 2; y: window.height - span * 0.54; span: window.width * 0.81; period: 4600; tint: "#35276c93" }

    BootScene {
        id: boot
        anchors.fill: parent
        foreground: window.visible && window.active && window.visibility !== Window.Minimized
        onShowingIntroChanged: if (!showingIntro) Qt.callLater(window.openChat)
    }
    MouseArea {
        anchors.fill: parent
        visible: boot.showingIntro
        onClicked: boot.skip()
    }
    Shortcut { sequence: "Escape"; enabled: boot.showingIntro; onActivated: boot.skip() }

    Item {
        anchors.fill: parent
        visible: !boot.showingIntro
        opacity: visible ? 1 : 0
        Behavior on opacity { NumberAnimation { duration: 230; easing.type: Easing.OutCubic } }
        Shortcut { sequence: "Ctrl+N"; enabled: !boot.showingIntro; onActivated: window.createSession("") }
        Shortcut { sequence: "Ctrl+O"; enabled: !boot.showingIntro; onActivated: window.chooseFolder() }
        Shortcut { sequence: "Ctrl+B"; enabled: !boot.showingIntro; onActivated: window.sidebar = !window.sidebar }
        Shortcut { sequence: "Ctrl+1"; enabled: !boot.showingIntro; onActivated: window.openChat() }
        Shortcut { sequence: "Ctrl+2"; enabled: !boot.showingIntro; onActivated: window.files = true }

        Rectangle {
            id: rail
            visible: window.sidebar
            width: visible ? Math.round(Math.min(276, Math.max(212, window.width * 0.18))) : 0
            height: parent.height
            color: "#0b0c11"
            Rectangle { anchors.right: parent.right; width: 1; height: parent.height; color: "#222530" }
            Row {
                x: 20
                height: 60
                spacing: 9
                Glyph { anchors.verticalCenter: parent.verticalCenter; width: 26; symbol: "prism" }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: "OMP"
                    font.pointSize: 13
                    font.weight: Font.Bold
                    font.letterSpacing: 1
                    color: "#f3f5ff"
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: "Desktop"
                    color: "#8a95ad"
                }
            }
            DeskButton {
                id: create
                x: 13
                y: 66
                height: 38
                width: parent.width - 2 * x - 1
                fill: "#191c26"
                outline: "#2a2e3c"
                text: "新建会话"
                contentItem: RowLayout {
                    spacing: 7
                    Glyph { symbol: "plus"; ink: "#d5dcf0" }
                    Text { text: create.text; color: "#e5eaff"; Layout.fillWidth: true }
                    Text { text: "Ctrl+N"; font.pointSize: 9; color: "#919bb1" }
                }
                onClicked: window.createSession("")
            }
            Text { x: 21; y: 125; text: "会话"; color: "#838da3"; font.pointSize: 9 }
            ListView {
                id: sessions
                anchors { left: parent.left; leftMargin: 12; right: parent.right; top: parent.top; topMargin: 152; bottom: directory.top; bottomMargin: 10 }
                clip: true
                model: desk.sessions
                currentIndex: desk.currentIndex
                spacing: 5
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar {}
                delegate: AbstractButton {
                    id: session
                    required property int index
                    required property string title
                    required property string folder
                    required property string status
                    readonly property bool selected: index === desk.currentIndex
                    width: sessions.width - 13
                    height: 61
                    hoverEnabled: true
                    Accessible.name: title + "，" + folder + "，" + window.statusText(status)
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    onClicked: {
                        desk.selectSession(index)
                        if (!window.files)
                            chat.focusInput()
                    }
                    Keys.onReturnPressed: click()
                    background: Rectangle {
                        radius: 9
                        color: session.selected ? "#192234" : session.hovered ? "#131620" : "transparent"
                        border.color: session.visualFocus ? "#8cbcff" : session.selected ? "#2a3955" : "transparent"
                        Rectangle {
                            visible: session.selected
                            anchors.verticalCenter: parent.verticalCenter
                            width: 3
                            height: 28
                            radius: 2
                            color: "#86baff"
                        }
                    }
                    contentItem: ColumnLayout {
                        spacing: 1
                        anchors { fill: parent; leftMargin: 13; rightMargin: 12; topMargin: 8; bottomMargin: 8 }
                        RowLayout {
                            Text {
                                Layout.fillWidth: true
                                text: session.title || "新会话"
                                textFormat: Text.PlainText
                                color: session.selected ? "#edf2ff" : "#c5ccdc"
                                elide: Text.ElideRight
                            }
                            Rectangle {
                                visible: session.status !== "ready"
                                implicitWidth: 7; implicitHeight: 7; radius: 4
                                color: window.statusColor(session.status)
                            }
                        }
                        Text {
                            Layout.fillWidth: true
                            text: session.folder
                            textFormat: Text.PlainText
                            font.pointSize: 9
                            color: session.selected ? "#9caeca" : "#818ca2"
                            elide: Text.ElideMiddle
                        }
                    }
                }
            }
            DeskButton {
                id: directory
                anchors { left: parent.left; right: parent.right; bottom: parent.bottom; margins: 13 }
                text: "在其他目录新建会话"
                hint: "选择工作目录  Ctrl+O"
                symbol: "folder"
                ink: "#a3afc6"
                onClicked: window.chooseFolder()
            }
        }

        Item {
            id: panel
            anchors { left: rail.right; right: parent.right; top: parent.top; bottom: parent.bottom }
            Rectangle {
                id: header
                width: parent.width
                height: 60
                color: "#10121a"
                Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 1; color: "#232733" }
                DeskButton {
                    id: sidebarButton
                    x: 14
                    anchors.verticalCenter: parent.verticalCenter
                    symbol: "sidebar"
                    symbolSize: 19
                    hint: (window.sidebar ? "收起" : "展开") + "会话栏  Ctrl+B"
                    ink: "#a7b3cb"
                    onClicked: window.sidebar = !window.sidebar
                }
                Text {
                    anchors { left: sidebarButton.right; leftMargin: 10; right: tabs.left; rightMargin: 12; verticalCenter: parent.verticalCenter }
                    text: window.project
                    textFormat: Text.PlainText
                    elide: Text.ElideMiddle
                    color: "#adb7ce"
                    HoverHandler { id: projectHover }
                    ToolTip {
                        visible: projectHover.hovered
                        delay: 500
                        contentItem: Text {
                            text: desk.cwd
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                            color: "#e0e6f5"
                        }
                        background: Rectangle { color: "#1b2130"; border.color: "#384052"; radius: 5 }
                    }
                }
                Rectangle {
                    id: tabs
                    anchors.centerIn: parent
                    width: 174
                    height: 36
                    radius: 10
                    color: "#0c0e15"
                    border.color: "#282c38"
                    Rectangle {
                        x: window.files ? 87 : 3
                        y: 3
                        width: 84
                        height: 30
                        color: "#222e47"
                        border.color: "#364b70"
                        radius: 8
                        Behavior on x { NumberAnimation { duration: 155; easing.type: Easing.OutCubic } }
                    }
                    DeskButton {
                        x: 3; y: 3; width: 84; height: 30
                        text: "对话"
                        hint: "对话  Ctrl+1"
                        symbol: "chat"
                        ink: window.files ? "#919bb1" : "#cfe3ff"
                        onClicked: window.openChat()
                    }
                    DeskButton {
                        x: 87; y: 3; width: 84; height: 30
                        text: "文件"
                        hint: "查看文件  Ctrl+2"
                        symbol: "files"
                        ink: window.files ? "#cfe3ff" : "#919bb1"
                        onClicked: window.files = true
                    }
                }
                Row {
                    anchors { right: parent.right; rightMargin: 24; verticalCenter: parent.verticalCenter }
                    spacing: 9
                    Rectangle {
                        anchors.verticalCenter: parent.verticalCenter
                        width: 7; height: 7; radius: 4
                        color: window.statusColor(desk.status)
                        Rectangle { anchors.centerIn: parent; width: 15; height: 15; radius: 8; color: parent.color; opacity: 0.1 }
                    }
                    Text { text: desk.question.type ? "等待回答" : window.statusText(desk.status); color: "#acb7ce" }
                }
            }
            ChatPane {
                id: chat
                anchors { left: parent.left; right: parent.right; top: header.bottom; bottom: parent.bottom }
                visible: !window.files
                workspace: desk
                onBrowse: window.files = true
                onChooseDirectory: window.chooseFolder()
            }
            Loader {
                anchors.fill: chat
                active: window.files
                sourceComponent: FilesPane { directory: desk.cwd }
            }
        }
    }
}
