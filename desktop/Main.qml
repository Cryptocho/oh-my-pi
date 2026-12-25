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
    property string page: "session"
    property string activeSource: "local"
    property string reportSourceId: "local"
    property string statisticsRange: "24h"
    property string remoteError: ""
    readonly property var remote: desk.remote
    readonly property string project: desk.cwd.split("/").pop() || "/"
    readonly property var reportSources: buildReportSources()
    readonly property var remoteStatusSnapshot: buildRemoteStatusSnapshot()
    Connections {
        target: window.remote
        function onErrorOccurred(code, message) { window.remoteError = message }
        function onOperationFinished(id, ok, result) { if (ok) window.remoteError = "" }
    }

    function statusText(state: string): string {
        switch (state) {
        case "ready": return "就绪"
        case "working": return "运行中"
        case "error": return "连接异常"
        case "starting": return "启动中"
        case "waiting": return "等待回答"
        case "idle": return "空闲"
        default: return state
        }
    }
    function statusColor(state: string): color {
        switch (state) {
        case "working": return "#75beff"
        case "ready": return "#70dabc"
        case "idle": return "#70dabc"
        case "waiting": return "#e2b677"
        case "error": return "#ff929d"
        default: return "#e2b677"
        }
    }
    function openChat() {
        page = "session"
        files = false
        if (activeSource === "local")
            chat.focusInput()
    }
    function createSession(path: string) {
        activeSource = "local"
        desk.newSession(path)
        openChat()
    }
    function pageTitle(name: string): string {
        if (name === "instances") return "实例"
        if (name === "usage") return "用量"
        if (name === "statistics") return "统计"
        if (name === "settings") return "设置"
        return "会话"
    }
    function buildReportSources(): var {
        const result = [{ id: "local", label: "本机 · " + project, online: true }]
        const instances = remote.instances || []
        for (let i = 0; i < instances.length; i++) {
            const instance = instances[i]
            const computerId = instance.computerId || ""
            const instanceId = instance.instanceId || ""
            if (!computerId || !instanceId) continue
            result.push({
                id: "remote:" + computerId + ":" + instanceId,
                label: (instance.computerLabel || "远程电脑") + " · "
                    + (instance.project || instance.status && instance.status.project || instance.title || "OMP"),
                online: instance.online !== false
            })
        }
        return result
    }
    function buildRemoteStatusSnapshot(): var {
        const remoteSession = remote.selectedSession || ({})
        const status = remoteSession.status || ({})
        const localSnapshot = desk.desktopStatus || ({})
        const settings = localSnapshot.settings || ({})
        const contextUsed = Number(status.contextUsed)
        const contextLimit = Number(status.contextLimit)
        const hasContext = status.contextUsed !== undefined && status.contextUsed !== null
        const hasContextLimit = status.contextLimit !== undefined && status.contextLimit !== null
        const sessionCost = status.sessionCost
        return {
            available: remote.sessionReady && Object.keys(settings).length > 0,
            settings,
            facts: {
                model: status.model ? {
                    name: String(status.model).split("/").pop(),
                    id: status.model,
                    provider: String(status.model).includes("/") ? String(status.model).split("/")[0] : "",
                    thinking: !!status.effort
                } : null,
                thinkingLevel: status.effort || "",
                sessionName: status.title || "",
                sessionId: status.sessionId || remote.selectedSessionId,
                subagents: status.subagentCount || 0,
                cwd: status.project || "",
                usage: {
                    input: status.inputTokens || 0,
                    output: status.outputTokens || 0,
                    cacheRead: status.cacheRead || 0,
                    cacheWrite: status.cacheWrite || 0,
                    cost: sessionCost ?? status.cost
                },
                usingSubscription: sessionCost !== undefined && sessionCost !== null,
                tokensPerSecond: status.tokenRate || 0,
                fingerprintSignalRate: status.modelDialRate,
                activeMs: status.timeSpentMs ?? status.elapsedMs ?? 0,
                git: status.gitBranch || status.gitStatus
                    ? { branch: status.gitBranch || "", status: status.gitStatus || ({}) } : null,
                context: hasContext || hasContextLimit ? {
                    tokens: hasContext ? contextUsed : undefined,
                    window: hasContextLimit ? contextLimit : undefined,
                    percent: hasContext && hasContextLimit && contextLimit > 0
                        ? contextUsed / contextLimit * 100 : undefined
                } : undefined
            }
        }
    }
    function reportTarget(sourceId: string): var {
        if (sourceId === "local") return null
        for (let i = 0; i < remote.instances.length; i++) {
            const instance = remote.instances[i]
            if (sourceId === "remote:" + instance.computerId + ":" + instance.instanceId)
                return instance
        }
        return null
    }
    function loadReport(report: string, refresh: bool) {
        const source = reportTarget(reportSourceId)
        if (!source) {
            if (reportSourceId !== "local") return
            if (report === "usage") {
                desk.loadDesktopReport("usage", "", refresh)
            } else {
                desk.loadDesktopReport("statistics", statisticsRange, false)
            }
            return
        }
        if (report === "usage") {
            remote.loadUsage(source.computerId, source.instanceId, refresh)
        } else {
            remote.loadStatistics(source.computerId, source.instanceId, statisticsRange)
        }
    }
    function selectReportSource(id: string) {
        reportSourceId = id
        loadReport(page === "usage" ? "usage" : "statistics", false)
    }
    function showPage(name: string) {
        page = name
        files = false
        if (name === "usage") {
            loadReport("usage", false)
        } else if (name === "statistics") {
            loadReport("statistics", false)
        }
    }
    function openRemoteSession() {
        activeSource = "remote"
        page = "session"
        files = false
    }
    function selectLocalSession(index: int) {
        activeSource = "local"
        page = "session"
        files = false
        desk.selectSession(index)
        chat.focusInput()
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
        Shortcut {
            sequence: "Ctrl+2"
            enabled: !boot.showingIntro
            onActivated: {
                window.activeSource = "local"
                window.page = "session"
                window.files = true
            }
        }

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
                NerdIcon { anchors.verticalCenter: parent.verticalCenter; codepoint: 0xf120; pixelSize: 24; ink: "#cfe3ff" }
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
                    NerdIcon { codepoint: 0xf067; ink: "#d5dcf0"; Layout.preferredWidth: 17; Layout.preferredHeight: 17 }
                    Text { text: create.text; color: "#e5eaff"; Layout.fillWidth: true }
                    Text { text: "Ctrl+N"; font.pointSize: 9; color: "#919bb1" }
                }
                onClicked: window.createSession("")
            }
            Text { x: 21; y: 125; text: "本机"; color: "#727b8e"; font.pointSize: 9 }
            ListView {
                id: sessions
                anchors { left: parent.left; leftMargin: 12; right: parent.right; top: parent.top; topMargin: 152; bottom: navigation.top; bottomMargin: 8 }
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
                    required property bool controlOpen
                    readonly property bool selected: index === desk.currentIndex && window.activeSource === "local"
                    width: sessions.width - 13
                    height: 61
                    hoverEnabled: true
                    Accessible.name: title + "，" + folder + "，" + window.statusText(status) + (controlOpen ? "，开放控制" : "")
                    HoverHandler { cursorShape: Qt.PointingHandCursor }
                    onClicked: {
                        window.selectLocalSession(index)
                    }
                    Keys.onReturnPressed: click()
                    background: Rectangle {
                        radius: 9
                        color: session.selected ? "#151820" : session.hovered ? "#11131a" : "transparent"
                        border.color: session.visualFocus ? "#8290aa" : "transparent"
                        Rectangle {
                            visible: session.selected
                            anchors.verticalCenter: parent.verticalCenter
                            x: 1
                            width: 2
                            height: 20
                            radius: 2
                            color: "#8396b0"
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
                            Text {
                                visible: session.controlOpen
                                text: "开放"
                                color: "#a6e3a1"
                                font.pixelSize: 9
                            }
                            Rectangle {
                                visible: session.status !== "ready"
                                implicitWidth: 6; implicitHeight: 6; radius: 3
                                color: session.status === "error" ? "#bb7b85"
                                    : session.status === "waiting" ? "#b39b70" : "#8196b0"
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
            Column {
                id: navigation
                anchors { left: parent.left; right: parent.right; bottom: directory.top; leftMargin: 13; rightMargin: 13; bottomMargin: 8 }
                spacing: 3
                Repeater {
                    model: [
                        { id: "instances", label: "实例", icon: 0xf0e8 },
                        { id: "usage", label: "用量", icon: 0xf201 },
                        { id: "statistics", label: "统计", icon: 0xf080 },
                        { id: "settings", label: "设置", icon: 0xf013 }
                    ]
                    delegate: DeskButton {
                        id: navItem
                        required property var modelData
                        width: navigation.width
                        height: 31
                        text: navItem.modelData.label
                        hint: navItem.modelData.label
                        fill: window.page === navItem.modelData.id ? "#151820" : "transparent"
                        outline: window.page === navItem.modelData.id ? "#222630" : "transparent"
                        ink: window.page === navItem.modelData.id ? "#d0d6e1" : "#929aa9"
                        contentItem: RowLayout {
                            anchors { fill: parent; leftMargin: 11; rightMargin: 10 }
                            spacing: 9
                            NerdIcon {
                                codepoint: navItem.modelData.icon
                                pixelSize: 15
                                ink: window.page === navItem.modelData.id ? "#aab7cb" : "#7f8898"
                            }
                            Text {
                                text: navItem.modelData.label
                                color: window.page === navItem.modelData.id ? "#d0d6e1" : "#929aa9"
                                font.pixelSize: 11
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                        }
                        onClicked: window.showPage(navItem.modelData.id)
                    }
                }
            }
            DeskButton {
                id: directory
                anchors { left: parent.left; right: parent.right; bottom: parent.bottom; margins: 13 }
                text: "在其他目录新建会话"
                hint: "选择工作目录  Ctrl+O"
                ink: "#a3afc6"
                contentItem: RowLayout {
                    anchors { fill: parent; leftMargin: 10; rightMargin: 10 }
                    spacing: 8
                    NerdIcon { codepoint: 0xf07c; pixelSize: 15; ink: "#8994a6" }
                    Text {
                        text: directory.text
                        color: "#929aa9"
                        font.pixelSize: 10
                        elide: Text.ElideRight
                        Layout.fillWidth: true
                    }
                }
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
                    iconCodepoint: 0xf0c9
                    symbolSize: 19
                    hint: (window.sidebar ? "收起" : "展开") + "会话栏  Ctrl+B"
                    ink: "#a7b3cb"
                    onClicked: window.sidebar = !window.sidebar
                }
                Text {
                    anchors {
                        left: sidebarButton.right
                        leftMargin: 10
                        right: tabs.visible ? tabs.left : parent.right
                        rightMargin: tabs.visible ? 12 : 250
                        verticalCenter: parent.verticalCenter
                    }
                    text: window.page === "session"
                        ? window.activeSource === "local"
                            ? window.project
                            : (window.remote.selectedSession.title || window.remote.selectedSession.project || "远程会话")
                        : window.pageTitle(window.page)
                    textFormat: Text.PlainText
                    elide: Text.ElideMiddle
                    color: "#adb7ce"
                    HoverHandler { id: projectHover; enabled: window.page === "session" && window.activeSource === "local" }
                    ToolTip {
                        visible: projectHover.hovered && window.page === "session" && window.activeSource === "local"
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
                    visible: window.page === "session" && window.activeSource === "local"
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
                        iconCodepoint: 0xf075
                        ink: window.files ? "#919bb1" : "#cfe3ff"
                        onClicked: window.openChat()
                    }
                    DeskButton {
                        x: 87; y: 3; width: 84; height: 30
                        text: "文件"
                        hint: "查看文件  Ctrl+2"
                        iconCodepoint: 0xf15b
                        ink: window.files ? "#cfe3ff" : "#919bb1"
                        onClicked: window.files = true
                    }
                }
                Row {
                    anchors { right: parent.right; rightMargin: 24; verticalCenter: parent.verticalCenter }
                    spacing: 9
                    DeskButton {
                        visible: window.page === "session" && window.activeSource === "local"
                        enabled: desk.controlOpenKnown && !desk.controlOpenChanging && desk.status !== "starting"
                        iconCodepoint: desk.controlOpen ? 0xf023 : 0xf09c
                        text: !desk.controlOpenKnown ? "读取开放状态…" : desk.controlOpen ? "关闭开放" : "开放会话"
                        fill: desk.controlOpen ? "#1b2a26" : "#171b25"
                        outline: desk.controlOpen ? "#315744" : "#303747"
                        ink: desk.controlOpen ? "#a6e3a1" : "#bdc8dc"
                        hint: desk.controlOpen
                            ? "已授权设备可自行接手；点击关闭开放并撤销后续自动接手"
                            : "允许已授权设备无需审批自行接手此会话"
                        onClicked: desk.setControlOpen(!desk.controlOpen)
                    }
                    DeskButton {
                        visible: window.page === "session" && window.activeSource === "remote"
                            && window.remote.controlMode === "owner"
                        enabled: window.remote.connected && window.remote.sessionReady && !window.remote.controlOpenChanging
                        iconCodepoint: window.remote.sessionOpen ? 0xf023 : 0xf09c
                        text: window.remote.sessionOpen ? "关闭开放" : "开放会话"
                        fill: window.remote.sessionOpen ? "#1b2a26" : "#171b25"
                        outline: window.remote.sessionOpen ? "#315744" : "#303747"
                        ink: window.remote.sessionOpen ? "#a6e3a1" : "#bdc8dc"
                        hint: window.remote.sessionOpen
                            ? "关闭开放并撤销后续自动接手"
                            : "允许所有已授权设备无需审批接手"
                        onClicked: window.remote.setSessionOpen(!window.remote.sessionOpen)
                    }
                    Rectangle {
                        anchors.verticalCenter: parent.verticalCenter
                        width: 7; height: 7; radius: 4
                        color: window.statusColor(window.activeSource === "local" ? desk.status : window.remote.status)
                        Rectangle { anchors.centerIn: parent; width: 15; height: 15; radius: 8; color: parent.color; opacity: 0.1 }
                    }
                    Text {
                        text: window.activeSource === "remote" && window.remoteError.length > 0
                            ? "远程操作失败"
                            : window.activeSource === "local"
                            ? desk.question.type ? "等待回答" : window.statusText(desk.status)
                            : window.statusText(window.remote.status)
                        color: window.remoteError.length > 0 && window.activeSource === "remote" ? "#ff929d" : "#acb7ce"
                        HoverHandler { id: remoteStatusHover }
                        ToolTip {
                            visible: remoteStatusHover.hovered && window.remoteError.length > 0
                            text: window.remoteError
                        }
                    }
                }
            }
            ChatPane {
                id: chat
                anchors { left: parent.left; right: parent.right; top: header.bottom; bottom: parent.bottom }
                visible: window.page === "session" && window.activeSource === "local" && !window.files
                workspace: desk
                onBrowse: window.files = true
                onChooseDirectory: window.chooseFolder()
            }
            RemoteChatPane {
                id: remoteChat
                anchors { left: parent.left; right: parent.right; top: header.bottom; bottom: parent.bottom }
                visible: window.page === "session" && window.activeSource === "remote"
                remoteClient: window.remote
                statusSnapshot: window.remoteStatusSnapshot
            }
            Loader {
                anchors.fill: chat
                active: window.page === "session" && window.activeSource === "local" && window.files
                sourceComponent: FilesPane { directory: desk.cwd }
            }
            Loader {
                id: pageView
                anchors { left: parent.left; right: parent.right; top: header.bottom; bottom: parent.bottom }
                active: window.page !== "session"
                sourceComponent: window.page === "instances" ? instancesPage
                    : window.page === "usage" ? usagePage
                    : window.page === "statistics" ? statisticsPage
                    : settingsPage
            }
            Component {
                id: instancesPage
                InstancesPage {
                    remoteClient: window.remote
                    onOpenSession: window.openRemoteSession()
                    onOpenSettings: window.showPage("settings")
                }
            }
            Component {
                id: usagePage
                UsagePage {
                    sources: window.reportSources
                    sourceId: window.reportSourceId
                    report: window.reportSourceId === "local" ? desk.usageReport
                        : window.remote.usageSourceId === window.reportSourceId ? window.remote.usage : ({})
                    loading: window.reportSourceId === "local"
                        ? desk.usageReportLoading
                        : window.remote.usageLoading && window.remote.usageRequestSourceId === window.reportSourceId
                    error: window.reportSourceId === "local"
                        ? desk.usageReportError
                        : window.remote.usageErrorSourceId === window.reportSourceId ? window.remote.usageError : ""
                    onSourceSelected: function(id) { window.selectReportSource(id) }
                    onRefreshRequested: function(refreshSnapshot) { window.loadReport("usage", refreshSnapshot) }
                }
            }
            Component {
                id: statisticsPage
                StatisticsPage {
                    sources: window.reportSources
                    sourceId: window.reportSourceId
                    range: window.statisticsRange
                    report: window.reportSourceId === "local"
                        ? desk.statisticsReport && desk.statisticsReport.range === window.statisticsRange
                            ? desk.statisticsReport : ({})
                        : window.remote.statisticsSourceId === window.reportSourceId
                            && window.remote.statisticsRange === window.statisticsRange
                            ? window.remote.statistics : ({})
                    loading: window.reportSourceId === "local"
                        ? desk.statisticsReportLoading
                        : window.remote.statisticsLoading
                            && window.remote.statisticsRequestSourceId === window.reportSourceId
                    error: window.reportSourceId === "local"
                        ? desk.statisticsReportError
                        : window.remote.statisticsErrorSourceId === window.reportSourceId
                            ? window.remote.statisticsError : ""
                    onSourceSelected: function(id) { window.selectReportSource(id) }
                    onRangeSelected: function(nextRange) {
                        window.statisticsRange = nextRange
                        window.loadReport("statistics", false)
                    }
                    onRefreshRequested: window.loadReport("statistics", false)
                }
            }
            Component {
                id: settingsPage
                SettingsPage {
                    remoteClient: window.remote
                    trayAvailable: desktopApp.trayAvailable
                    onQuitRequested: desktopApp.quit()
                }
            }
        }
    }
}
