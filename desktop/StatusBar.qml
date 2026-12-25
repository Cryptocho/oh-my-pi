pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import QtQuick.Shapes

Item {
    id: root
    property var snapshot: ({})
    property string sessionState: ""
    readonly property var settings: snapshot?.settings || ({})
    readonly property var facts: snapshot?.facts || ({})
    readonly property var ids: [...(settings.leftSegments || []), ...(settings.rightSegments || [])]
    readonly property var quota: quotaInfo()
    readonly property var context: facts.context || ({})
    readonly property bool hasVial: ids.includes("context_pct") && context.window > 0
        && Number.isFinite(context.tokens) && Number.isFinite(context.percent)
    readonly property string compression: [context.compactions && "已压缩 " + context.compactions + " 次",
        facts.autoCompact && Number.isFinite(facts.compaction?.thresholdPercent)
            && "自动压缩阈值 " + facts.compaction.thresholdPercent + "%"].filter(Boolean).join("   ")
    readonly property var groups: snapshot?.available ? statusGroups() : []
    readonly property var rows: groups.filter(g => !(g.id === "context_pct" && hasVial)
        && !(g.id === "usage" && quota.windows.length))
    readonly property var chips: fitChips()
    implicitHeight: groups.length ? 30 : 0
    implicitWidth: groups.length ? 28 : 0
    visible: implicitHeight > 0
    onVisibleChanged: if (!visible) details.close()

    property double now: Date.now()
    Timer {
        interval: 1000
        repeat: true
        running: !!root.snapshot?.available && (root.ids.includes("time") || (root.ids.includes("time_spent")
            && root.sessionState === "working" && root.facts.turnStartedAt !== undefined))
        onTriggered: root.now = Date.now()
    }

    function shortNumber(value) {
        let n = Math.max(0, Number(value) || 0)
        let unit = 0
        while (Number(n.toFixed(2)) >= 1000 && unit < 3) {
            n /= 1000
            unit++
        }
        return Number(n.toFixed(2)) + ["", "K", "M", "B"][unit]
    }

    function duration(ms) {
        const s = Math.floor(ms / 1000)
        if (s >= 3600) return Math.floor(s / 3600) + "h " + Math.floor(s / 60) % 60 + "m"
        return s >= 60 ? Math.floor(s / 60) + "m " + s % 60 + "s" : s + "s"
    }

    function percentText(percent) {
        return Math.round(percent * 10) / 10 + "%"
    }

    // Match sessionSpend/spendSinceFork: completed tasks are also in the live tree.
    function spend(usage) {
        const tasks = usage.subagentCost || 0
        const own = Math.max(0, (usage.cost || 0) - tasks - (facts.forkBaseline?.own || 0))
        const agents = Math.max(0, Math.max(tasks, facts.subagentTreeCost || 0) - (facts.forkBaseline?.subagents || 0))
        const advisor = facts.advisorCost?.cost || 0
        const total = own + agents + advisor
        const label = facts.usingSubscription || facts.advisorCost?.usingSubscription ? "等效费用" : "API 费用"
        const parts = []
        if (agents || advisor) parts.push((agents ? "主会话 $" : "会话 $") + own.toFixed(2))
        if (agents) parts.push("子代理 $" + agents.toFixed(2))
        if (advisor) parts.push("顾问 $" + advisor.toFixed(2))
        if (usage.premiumRequests) parts.push("高级请求 " + usage.premiumRequests)
        return { label, value: total ? "$" + total.toFixed(2) : facts.usingSubscription ? "订阅" : "", detail: parts.join("   ") }
    }

    function quotaInfo() {
        const data = ids.includes("usage") && facts.quota || {}
        const windows = []
        const notes = []
        function resetTime(minutes) {
            const days = Math.floor(minutes / 1440)
            const hours = Math.floor(minutes / 60) % 24
            return [days && days + "天", hours && hours + "小时", minutes % 60 && minutes % 60 + "分钟"]
                .filter(Boolean).join("") || "0分钟"
        }
        function window(label, shortLabel, entry, ink) {
            if (!Number.isFinite(entry?.percent)) return
            const reset = entry.resetMinutes ?? (Number.isFinite(entry.resetHours) ? entry.resetHours * 60 : null)
            windows.push({ label, shortLabel, ink, percent: entry.percent,
                reset: !Number.isFinite(reset) ? "" : reset <= 0 ? "即将重置" : resetTime(reset) + "后重置" })
        }
        window("5 小时额度", "5h", data.fiveHour, "#7adaca")
        window("每日额度", "1d", data.daily, "#8dc6fe")
        window("每周额度", "7d", data.sevenDay, "#bda4ff")
        window("每月额度", "月", data.monthly, "#ecae89")
        const limited = data.limitedAccounts
        if (limited) notes.push("受限 " + limited.count + "/" + limited.total
            + (limited.resetMinutes === undefined ? "" : "   " + resetTime(limited.resetMinutes) + "后恢复"))
        const resets = data.resetCredits
        if (resets && settings.segmentOptions?.usage?.showResetCredits !== false)
            notes.push("可用重置 " + resets.redeemableCount + "/" + resets.bankedCount
                + (resets.expired ? "   已过期" : resets.expiryHours !== undefined ? "   " + resets.expiryHours + "h 后到期" : ""))
        if (data.tier && (windows.length || notes.length)) notes.unshift("套餐  " + data.tier)
        const lines = windows.map(w => w.shortLabel + " " + percentText(w.percent) + (w.reset ? "   " + w.reset : ""))
        return { windows, notes: notes.join("   "), detail: [...lines, ...notes].join("\n"),
            value: windows.length ? windows[0].shortLabel + " " + Math.round(windows[0].percent) + "%" : "" }
    }

    function statusGroups() {
        const has = id => ids.includes(id)
        const opts = settings.segmentOptions || {}
        const result = []
        function add(keys, title, detail, glyph, ink, value = "", url = "") {
            const order = ids.findIndex(id => keys.includes(id))
            if (order < 0 || !detail) return
            result.push({ id: keys[0], order, title, detail, glyph, ink, value, url })
        }

        const model = has("model") && facts.model
        const routed = model && model.provider && !model.id.startsWith(model.provider + "/") ? model.provider + "/" + model.id : model?.id
        const vim = has("vim") && facts.vim
        const mode = has("mode") && (facts.plan ? "计划" : facts.goal?.paused ? "目标暂停" : facts.goal?.enabled ? "目标"
                                    : facts.loop ? "循环 " + facts.loop.state : facts.draft?.kind)
        const effort = model?.thinking && opts.model?.showThinkingLevel !== false
            ? (facts.autoThinking ? "自动" + (facts.autoResolvedLevel ? " " + facts.autoResolvedLevel : "") : facts.thinkingLevel || "off") : ""
        add(["model", "pi", "vim", "hostname", "mode"], "运行环境", [
            has("pi") && (facts.focusedAgentId || (opts.pi?.showProfile !== false && facts.profile) || "OMP"),
            has("hostname") && facts.hostname, model?.name !== model?.id && model?.name, routed,
            effort && "思考 " + effort, mode, vim && vim.display !== "none" && vim.mode, vim?.pending
        ].filter(Boolean).join("   "), 0xec19, "#9cc8ff")

        const git = has("git") && facts.git
        const pr = has("pr") && facts.git?.pr
        const changes = []
        const status = git?.status
        if (status?.unstaged && opts.git?.showUnstaged !== false) changes.push("未暂存 " + status.unstaged)
        if (status?.staged && opts.git?.showStaged !== false) changes.push("暂存 " + status.staged)
        if (status?.untracked && opts.git?.showUntracked !== false) changes.push("未跟踪 " + status.untracked)
        let path = has("path") && facts.cwd
        if (path && opts.path?.abbreviate !== false && facts.home && (path === facts.home || path.startsWith(facts.home + "/")))
            path = "~" + path.slice(facts.home.length)
        const revision = [opts.git?.showBranch !== false && git?.branch, pr && "PR #" + pr.number].filter(Boolean).join("  ")
        add(["git", "path", "pr"], "工作区", [path, revision, changes.join("   ")].filter(Boolean).join("\n"),
            revision ? 0xf126 : 0xf115, "#8fd8bc", "", pr?.url || "")
        add(["session_name", "session", "subagents"], "会话", [has("session_name") && facts.sessionName,
            has("session") && facts.sessionId, has("subagents") && facts.subagents > 0 && facts.subagents + " 个子代理"
        ].filter(Boolean).join("\n"), 0xf086, "#a6b8e8")

        const usage = facts.usage || {}
        const total = (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0)
        add(["token_total", "token_in", "token_out", "cache_read", "cache_write"], "总 Token",
            total && total.toLocaleString(Qt.locale(), "f", 0), 0xf51e, "#96bfff", shortNumber(total))
        const rate = facts.tokensPerSecond
        if (rate > 0) add(["token_rate"], "生成速度", rate.toFixed(1) + " tok/s", 0xf0e7, "#ffb43f",
            (rate >= 10 ? Math.round(rate) : Number(rate.toFixed(1))) + "/s")
        add(["usage"], "额度已用", quota.detail, 0xf1c0, "#5dd4c8", quota.value)
        const anomaly = facts.fingerprintSignalRate
        if (Number.isFinite(anomaly) && anomaly >= 0 && anomaly <= 1) {
            const health = Math.round((1 - anomaly) * 1000) / 10
            add(["dial", "usage"], "满血率", "ModelDial   " + health + "%", 0xee9c,
                health <= 64 ? "#ff9da8" : health <= 82 ? "#efc889" : "#89dcae", health + "%", "https://modeldial.com/status")
        }
        const mood = facts.frustration
        const faces = { mild: "\u{1F610}", annoyed: "\u{1F620}", angry: "\u{1F621}" }
        add(["frustration"], "消息情绪", (mood?.target !== "unknown" && (mood?.emoji || faces[mood?.level])) || "\u{1F642}", 0xf0c0, "#9cc8ff")
        const cost = spend(usage)
        add(["cost"], cost.label, [cost.value, cost.detail].filter(Boolean).join("\n"), 0xf09d, "#f4c582", cost.value)
        const percent = has("context_pct") && Number.isFinite(context.percent) ? percentText(context.percent) : ""
        const used = has("context_pct") && Number.isFinite(context.tokens) && (percent || !context.window)
        const counts = [used && shortNumber(context.tokens), context.window > 0 && shortNumber(context.window)].filter(Boolean).join(" / ")
        add(["context_pct", "context_total"], !used && context.window > 0 ? "上下文容量" : "上下文",
            [percent, counts, compression].filter(Boolean).join("   "),
            0xf1c0, context.percent >= 90 ? "#ff959b" : "#c5abf4", percent && Math.round(context.percent) + "%")
        // activeMs already includes the open turn up to the snapshot's wall clock.
        const elapsed = (facts.activeMs || 0) + (facts.turnStartedAt !== undefined && facts.now && sessionState === "working"
            ? Math.max(0, now - facts.now) : 0)
        add(["time_spent"], "活动时长", elapsed >= 1000 && duration(elapsed), 0xf017, "#f4a562", duration(elapsed).replace(" ", ""))
        add(["time"], "本地时间", Qt.formatTime(new Date(now), opts.time?.showSeconds ? "hh:mm:ss" : "hh:mm"), 0xf017, "#a6b8e8")
        add(["status"], "扩展状态", facts.hooks?.join("  "), 0xf0e8, "#a6b8e8")
        add(["stream"], "共享", [facts.stream && "观众 " + facts.stream.viewers, facts.recording && "录制中"].filter(Boolean).join("  "), 0xf0c0, "#a6b8e8")
        add(["cache"], "提示缓存", facts.promptCache && (facts.promptCache.state === "warm" ? "已预热" : "未预热"), 0xf1c0, "#a6b8e8")
        const cache = usage.agentCache || usage
        add(["cache_hit"], "缓存命中", cache.cacheRead && (100 * cache.cacheRead / (cache.input + cache.cacheRead + cache.cacheWrite)).toFixed(2) + "%", 0xf1c0, "#a6b8e8")
        const tree = facts.treePosition
        add(["tree"], "会话树", [tree?.branch && tree.branch.index + "/" + tree.branch.count, tree?.ahead && "领先 " + tree.ahead].filter(Boolean).join("  "), 0xf0e8, "#a6b8e8")
        return result.sort((a, b) => a.order - b.order)
    }

    FontMetrics { id: metrics; font.pixelSize: 12; font.weight: Font.DemiBold }
    function fitChips() {
        const result = []
        let room = width - 28
        for (const id of ["token_rate", "usage", "context_pct", "dial", "token_total", "time_spent", "cost"]) {
            const group = groups.find(g => g.id === id)
            if (!group?.value) continue
            const label = width < 250 && id === "usage" ? group.value.split(" ").pop() : group.value
            const size = 30 + Math.ceil(metrics.advanceWidth(label))
            if (size + 5 > room) continue
            result.push({ group, label, size })
            room -= size + 5
        }
        // Reserve space for the total first, but keep its usual trailing position.
        const total = result.findIndex(chip => chip.group.id === "token_total")
        if (total >= 0) result.push(result.splice(total, 1)[0])
        return result
    }

    component ContextRing: Rectangle {
        id: ring
        required property color ink
        width: 12; height: 12; radius: 6
        color: "transparent"
        border.width: 2
        border.color: Qt.alpha(ink, 0.23)
        Shape {
            anchors.fill: parent
            ShapePath {
                fillColor: "transparent"
                strokeWidth: 2
                strokeColor: ring.ink
                capStyle: ShapePath.RoundCap
                PathAngleArc {
                    centerX: 6; centerY: 6
                    radiusX: 5; radiusY: 5
                    startAngle: -90
                    sweepAngle: Math.min(360, Math.max(0, (root.facts.context?.percent || 0) * 3.6))
                    Behavior on sweepAngle { NumberAnimation { duration: 280; easing.type: Easing.OutCubic } }
                }
            }
        }
    }

    Row {
        id: strip
        anchors { right: parent.right; verticalCenter: parent.verticalCenter }
        spacing: 5
        Repeater {
            model: root.chips.length
            delegate: Rectangle {
                id: chip
                required property int index
                readonly property var group: root.chips[index]?.group || ({})
                readonly property bool gauge: group.id === "context_pct"
                width: root.chips[index]?.size || 0
                height: 24
                radius: 6
                color: hover.hovered ? "#313341" : "#22232c"
                border.color: activeFocus && gauge ? "#a5c8ff" : "transparent"
                Accessible.name: group.title + " " + group.detail
                Accessible.role: gauge ? Accessible.Button : Accessible.StaticText
                Accessible.onPressAction: if (gauge) details.toggle()
                activeFocusOnTab: gauge
                Keys.onReturnPressed: if (gauge) details.toggle()
                Keys.onSpacePressed: if (gauge) details.toggle()
                HoverHandler { id: hover; cursorShape: chip.gauge ? Qt.PointingHandCursor : Qt.ArrowCursor }
                TapHandler { enabled: chip.gauge; onTapped: details.toggle() }
                ToolTip {
                    visible: hover.hovered && !details.visible
                    delay: 380
                    contentItem: Text {
                        text: chip.group.title + "\n" + chip.group.detail
                        textFormat: Text.PlainText
                        color: "#e0e6f5"
                    }
                    background: Rectangle { color: "#1b2130"; border.color: "#384052"; radius: 7 }
                }
                Loader {
                    x: 7
                    anchors.verticalCenter: parent.verticalCenter
                    active: chip.gauge
                    sourceComponent: ContextRing { ink: chip.group.ink || "#c5abf4" }
                }
                NerdIcon {
                    id: metricIcon
                    visible: !chip.gauge
                    x: 6
                    anchors.verticalCenter: parent.verticalCenter
                    width: 14; height: 16
                    codepoint: chip.group.glyph || 0xf017
                    pixelSize: 13
                    ink: chip.group.ink || "#d2d9e9"
                    property real pulse: 0
                    scale: 1 + 0.15 * pulse
                    opacity: 1 - 0.32 * pulse
                    SequentialAnimation on pulse {
                        running: metricIcon.visible && chip.group.id === "token_rate" && root.sessionState === "working"
                        loops: Animation.Infinite
                        NumberAnimation { to: 1; duration: 720; easing.type: Easing.InOutSine }
                        NumberAnimation { to: 0; duration: 720; easing.type: Easing.InOutSine }
                        onStopped: metricIcon.pulse = 0
                    }
                }
                Text {
                    x: 23
                    anchors.verticalCenter: parent.verticalCenter
                    text: root.chips[chip.index]?.label || ""
                    textFormat: Text.PlainText
                    color: chip.group.ink || "#d2d9e9"
                    font: metrics.font
                }
            }
        }
        AbstractButton {
            id: trigger
            y: -2
            width: 28
            height: 28
            hoverEnabled: true
            Accessible.name: details.visible ? "收起状态详情" : "查看全部状态"
            HoverHandler { cursorShape: Qt.PointingHandCursor }
            Keys.onReturnPressed: click()
            Keys.onEnterPressed: click()
            background: Rectangle {
                radius: 7
                color: trigger.hovered || details.visible ? "#313341" : "transparent"
                border.color: trigger.visualFocus ? "#93c3ff" : "transparent"
            }
            contentItem: NerdIcon { codepoint: 0xf141; pixelSize: 18; ink: "#a5a9b8" }
            onClicked: details.toggle()
        }
    }

    // Glass and liquid use the same rounded clip, including at 0% and 100%.
    component ContextVial: Canvas {
        readonly property real ratio: Math.max(0, Math.min(1, (root.context.percent || 0) / 100))
        implicitWidth: 64
        onRatioChanged: requestPaint()
        onHeightChanged: requestPaint()
        onPaint: {
            if (height < 40 || !root.hasVial) return
            const ctx = getContext("2d")
            ctx.reset()
            const x = 11, y = 6, w = 38, h = height - 12
            const surface = y + h * (1 - ratio)
            const glowY = Math.min(height - 26, Math.max(26, surface))
            const glow = ctx.createRadialGradient(x + w / 2, glowY, 0, x + w / 2, glowY, 26)
            glow.addColorStop(0, "#974699ff")
            glow.addColorStop(1, "#004699ff")
            if (ratio > 0) {
                ctx.fillStyle = glow
                ctx.fillRect(0, 0, width, height)
            }
            ctx.beginPath()
            ctx.roundedRect(x, y, w, h, 12, 12)
            ctx.fillStyle = "#0a1221"
            ctx.fill()
            ctx.save()
            ctx.clip()
            if (ratio > 0) {
                const liquid = ctx.createLinearGradient(0, surface, 0, y + h)
                liquid.addColorStop(0, "#68d4ff")
                liquid.addColorStop(0.2, "#4189ff")
                liquid.addColorStop(0.68, "#244cbb")
                liquid.addColorStop(1, "#192965")
                ctx.fillStyle = liquid
                ctx.fillRect(x, surface, w, y + h - surface)
                ctx.fillStyle = "#85cef6ff"
                for (let i = 0; i < 32; i++) {
                    const py = y + h - (i * 43 % Math.floor(h))
                    if (py > surface + 4) ctx.fillRect(x + 5 + (i * i + 11 * i) % 28, py, 1.5, 1.5)
                }
                ctx.beginPath()
                ctx.ellipse(x, surface - 2.5, w, 5)
                ctx.fillStyle = "#a6edff"
                ctx.fill()
            }
            const glass = ctx.createLinearGradient(x, 0, x + w, 0)
            glass.addColorStop(0, "#5179b9ff")
            glass.addColorStop(0.1, "#62edfaff")
            glass.addColorStop(0.15, "#19edfaff")
            glass.addColorStop(0.56, "#004792ff")
            glass.addColorStop(0.92, "#4813265e")
            glass.addColorStop(1, "#525dbbff")
            ctx.fillStyle = glass
            ctx.fillRect(x, y, w, h)
            ctx.restore()
            ctx.beginPath()
            ctx.roundedRect(x, y, w, h, 12, 12)
            ctx.strokeStyle = "#956d9acb"
            ctx.lineWidth = 1.4
            ctx.stroke()
            ctx.fillStyle = "#aecfeaff"
            ctx.fillRect(x + 12, y - 0.5, 11, 1)
            ctx.fillStyle = "#9ebcde"
            for (let i = 1; i < 4; i++) ctx.fillRect(x + w + 4, Math.round(y + h * i / 4), i === 2 ? 7 : 4, 1)
        }
    }

    component Levels: ColumnLayout {
        id: level
        required property string label
        required property real percent
        required property color ink
        spacing: 7
        RowLayout {
            Layout.fillWidth: true
            spacing: 13
            Text {
                Layout.fillWidth: true
                text: level.label
                color: "#e7edf9"
                font.weight: Font.DemiBold
            }
            Text { text: "已用 " + root.percentText(level.percent); color: level.ink }
            Text { text: "剩余 " + root.percentText(Math.max(0, 100 - level.percent)); color: "#abb9d2" }
        }
    }

    Popup {
        id: details
        parent: strip
        x: strip.width - width
        y: -height - 10
        width: Math.min(504, root.Window.width - 32)
        height: Math.min(list.implicitHeight + 32, root.Window.height - 122)
        padding: 16
        focus: true
        function toggle() {
            if (visible) close()
            else open()
        }
        onAboutToShow: scroll.contentItem.contentY = 0
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutsideParent
        background: Rectangle { color: "#1b1d26"; border.color: "#393d4a"; radius: 12 }
        contentItem: ScrollView {
            id: scroll
            clip: true
            contentWidth: availableWidth
            ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
            ScrollBar.vertical.policy: contentHeight > availableHeight ? ScrollBar.AlwaysOn : ScrollBar.AlwaysOff
            ColumnLayout {
                id: list
                width: scroll.availableWidth - 12
                spacing: 12
                Rectangle {
                    visible: root.hasVial || root.quota.windows.length > 0
                    Layout.fillWidth: true
                    implicitHeight: Math.max(root.hasVial ? 116 : 0, summary.implicitHeight + 28)
                    radius: 10
                    color: "#121722"
                    border.color: "#2b3546"
                    ContextVial {
                        id: vial
                        visible: root.hasVial
                        anchors { left: parent.left; leftMargin: 5; verticalCenter: parent.verticalCenter }
                        height: Math.min(176, parent.height - 16)
                    }
                    ColumnLayout {
                        id: summary
                        anchors { verticalCenter: parent.verticalCenter; left: parent.left; right: parent.right
                            leftMargin: root.hasVial ? 76 : 15; rightMargin: 15 }
                        spacing: 13
                        Levels {
                            visible: root.hasVial
                            Layout.fillWidth: true
                            label: "上下文"
                            percent: root.context.percent || 0
                            ink: "#89caff"
                            Text {
                                Layout.fillWidth: true
                                text: root.hasVial ? root.context.tokens.toLocaleString(Qt.locale("zh_CN"), "f", 0)
                                    + " / " + root.context.window.toLocaleString(Qt.locale("zh_CN"), "f", 0) + " Token" : ""
                                font.pixelSize: 16
                                font.weight: Font.DemiBold
                                color: "#d2e7ff"
                                wrapMode: Text.Wrap
                            }
                            Text {
                                visible: text.length > 0
                                text: root.compression
                                color: "#96a6be"
                                font.pixelSize: 12
                            }
                        }
                        Rectangle {
                            visible: root.hasVial && root.quota.windows.length > 0
                            Layout.fillWidth: true
                            implicitHeight: 1
                            color: "#2b3546"
                        }
                        Repeater {
                            model: root.quota.windows
                            delegate: Levels {
                                id: line
                                required property var modelData
                                Layout.fillWidth: true
                                label: modelData.label
                                percent: modelData.percent
                                ink: modelData.ink
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 12
                                    Rectangle {
                                        Layout.fillWidth: true
                                        implicitHeight: 6; radius: 3
                                        color: "#303849"
                                        Rectangle {
                                            width: parent.width * Math.max(0, Math.min(1, line.percent / 100))
                                            height: parent.height
                                            radius: parent.radius
                                            gradient: Gradient {
                                                orientation: Gradient.Horizontal
                                                GradientStop { position: 0; color: Qt.darker(line.ink, 1.48) }
                                                GradientStop { position: 1; color: line.ink }
                                            }
                                        }
                                    }
                                    Text {
                                        visible: root.quota.windows.some(w => w.reset.length > 0)
                                        Layout.preferredWidth: Math.max(132, implicitWidth)
                                        horizontalAlignment: Text.AlignRight
                                        text: line.modelData.reset
                                        color: "#9daec8"
                                        font.pixelSize: 12
                                    }
                                }
                            }
                        }
                        Text {
                            Layout.fillWidth: true
                            visible: root.quota.windows.length > 0 && text.length > 0
                            text: root.quota.notes
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                            color: "#aebdd5"
                            font.pixelSize: 12
                        }
                    }
                }
                Repeater {
                    model: root.rows.length
                    delegate: RowLayout {
                        id: row
                        required property int index
                        readonly property var group: root.rows[index] || ({})
                        Layout.fillWidth: true
                        spacing: 9
                        NerdIcon {
                            Layout.alignment: Qt.AlignTop
                            codepoint: row.group.glyph || 0xf017
                            pixelSize: 15
                            ink: row.group.ink || "#a6b8e8"
                        }
                        Text {
                            Layout.alignment: Qt.AlignTop
                            Layout.preferredWidth: 72
                            text: row.group.title || ""
                            color: "#a6b2c7"
                        }
                        Text {
                            Layout.fillWidth: true
                            text: row.group.detail || ""
                            textFormat: Text.PlainText
                            wrapMode: Text.Wrap
                            color: "#e0e6f5"
                        }
                        DeskButton {
                            visible: !!row.group.url && row.group.url.startsWith("https://")
                            text: row.group.id === "dial" ? "ModelDial" : "PR"
                            hint: row.group.url || ""
                            ink: "#9ac6ff"
                            fill: "#24334b"
                            onClicked: Qt.openUrlExternally(row.group.url)
                        }
                    }
                }
            }
        }
    }
}
