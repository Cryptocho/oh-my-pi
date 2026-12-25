pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

Item {
    id: root
    property var sources: []
    property string sourceId: ""
    property bool loading: false
    property string error: ""
    property var report: ({})
    property var providerSelections: null

    signal sourceSelected(string id)
    signal refreshRequested(bool refreshSnapshot)

    function hasReport() {
        return report && Object.keys(report).length > 0
    }
    function sourceIndex() {
        if (!sources) return -1
        for (let i = 0; i < sources.length; i++) {
            if (String(sources[i].id || "") === sourceId) return i
        }
        return -1
    }
    function formatCount(value) {
        return Math.round(Number(value) || 0).toLocaleString(Qt.locale(), "f", 0)
    }
    function formatTokens(value) {
        let amount = Math.max(0, Number(value) || 0)
        const units = ["", "K", "M", "B"]
        let unit = 0
        while (amount >= 1000 && unit < units.length - 1) {
            amount /= 1000
            unit++
        }
        let text = unit === 0 ? Math.round(amount).toString() : amount.toFixed(2).replace(/\.?0+$/, "")
        return text + units[unit]
    }
    function formatCost(value) {
        return "$" + (Number(value) || 0).toFixed(2)
    }
    function dateTime(timestamp) {
        const value = Number(timestamp)
        if (!Number.isFinite(value) || value <= 0) return "时间未知"
        return new Date(value).toLocaleString(Qt.locale(), Locale.ShortFormat)
    }
    function statusLabel(status) {
        if (status === "ok" || status === "available") return "正常"
        if (status === "warning") return "接近上限"
        if (status === "exhausted") return "已用完"
        if (status === "unavailable") return "不可用"
        return "状态未知"
    }
    function statusColor(status) {
        if (status === "warning") return "#f9e2af"
        if (status === "exhausted" || status === "unavailable") return "#f38ba8"
        if (status === "unknown") return "#8a95ad"
        return "#a6e3a1"
    }
    function fraction(window) {
        if (window && typeof window.fraction === "number") return window.fraction
        const amount = window ? window.amount : null
        if (amount && typeof amount.used === "number" && typeof amount.limit === "number" && amount.limit > 0)
            return amount.used / amount.limit
        return -1
    }
    function compact(value) {
        let amount = Math.max(0, Number(value) || 0)
        const units = ["", "K", "M", "B"]
        let unit = 0
        while (amount >= 1000 && unit < units.length - 1) {
            amount /= 1000
            unit++
        }
        return (unit === 0 ? Math.round(amount).toString() : amount.toFixed(2).replace(/\.?0+$/, "")) + units[unit]
    }
    function quotaNumber(value, unit) {
        if (unit === "percent") return Math.round(value) + "%"
        if (unit === "tokens") return compact(value) + " tokens"
        if (unit === "requests") return formatCount(value) + " 次"
        if (unit === "usd") return formatCost(value)
        if (unit === "credits") return Number(value).toFixed(value % 1 === 0 ? 0 : 1) + " credits"
        if (unit === "kwh") return Number(value).toFixed(1) + " kWh"
        if (unit === "minutes") return Number(value).toFixed(value % 1 === 0 ? 0 : 1) + " 分钟"
        if (unit === "bytes") {
            const units = ["B", "KiB", "MiB", "GiB", "TiB"]
            let amount = Math.max(0, Number(value) || 0)
            let index = 0
            while (amount >= 1024 && index < units.length - 1) { amount /= 1024; index++ }
            return amount.toFixed(index === 0 ? 0 : 1) + " " + units[index]
        }
        return formatCount(value)
    }
    function amountText(amount) {
        if (!amount) return "额度详情不可用"
        const unit = amount.unit || "unknown"
        const hasUsed = typeof amount.used === "number"
        const hasLimit = typeof amount.limit === "number"
        const hasRemaining = typeof amount.remaining === "number"
        if (hasUsed && hasLimit)
            return "已用 " + quotaNumber(amount.used, unit) + " / " + quotaNumber(amount.limit, unit) + (hasRemaining ? " · 剩余 " + quotaNumber(amount.remaining, unit) : "")
        if (hasRemaining) return "剩余 " + quotaNumber(amount.remaining, unit)
        if (hasUsed) return "已用 " + quotaNumber(amount.used, unit)
        if (hasLimit) return "额度 " + quotaNumber(amount.limit, unit)
        return "额度详情不可用"
    }
    function windowValue(window) {
        const used = fraction(window)
        if (used < 0) return amountText(window ? window.amount : null)
        const remaining = typeof window.remainingFraction === "number" ? window.remainingFraction : Math.max(0, 1 - used)
        const amount = window.amount
        return "已用 " + Math.round(Math.max(0, used) * 100) + "% · 剩余 " + Math.round(Math.max(0, remaining) * 100) + "%"
            + (amount && amount.unit !== "percent" && typeof amount.remaining === "number" ? " · " + quotaNumber(amount.remaining, amount.unit) + " 剩余" : "")
    }
    function resetText(window) {
        if (window && typeof window.resetLabel === "string" && window.resetLabel.trim().length > 0) return window.resetLabel
        return window && typeof window.resetsAt === "number" ? dateTime(window.resetsAt) : "时间未知"
    }
    function providerSelected(id) {
        if (providerSelections !== null && providerSelections[id] !== undefined) return providerSelections[id] === true
        const list = report && report.providers ? report.providers : []
        let hasCodex = false
        for (let i = 0; i < list.length; i++) if (list[i].provider === "openai-codex") hasCodex = true
        return !hasCodex || id === "openai-codex"
    }
    function toggleProvider(id) {
        const next = ({})
        const list = report && report.providers ? report.providers : []
        for (let i = 0; i < list.length; i++) next[list[i].provider] = providerSelected(list[i].provider)
        next[id] = !next[id]
        providerSelections = next
    }
    function visibleProviders() {
        const list = report && report.providers ? report.providers : []
        const result = []
        for (let i = 0; i < list.length; i++) if (providerSelected(list[i].provider)) result.push(list[i])
        return result
    }
    function recentRequests(daily, through) {
        if (!daily || !through) return 0
        const end = Date.parse(through + "T00:00:00Z")
        if (!Number.isFinite(end)) return 0
        const start = end - 29 * 86400000
        let total = 0
        for (let i = 0; i < daily.length; i++) {
            const date = Date.parse(daily[i].day + "T00:00:00Z")
            if (date >= start && date <= end) total += Number(daily[i].requests) || 0
        }
        return total
    }
    function busiestDay(daily, costAvailable) {
        if (!daily || daily.length === 0) return null
        let best = daily[0]
        for (let i = 1; i < daily.length; i++) {
            const a = costAvailable ? Number(best.cost) || 0 : Number(best.requests) || 0
            const b = costAvailable ? Number(daily[i].cost) || 0 : Number(daily[i].requests) || 0
            if (b > a) best = daily[i]
        }
        return best
    }

    ScrollView {
        id: scroller
        anchors.fill: parent
        clip: true
        ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
        ColumnLayout {
            x: 18
            width: Math.max(0, scroller.availableWidth - 36)
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                Layout.topMargin: 18
                spacing: 12
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2
                    Text { text: "用量"; color: "#e0e6f5"; font.pixelSize: 22; font.weight: Font.DemiBold }
                    Text { text: "查看来源电脑的额度快照与近一年活动"; color: "#8a95ad"; font.pixelSize: 11 }
                }
                Button {
                    id: providerFilter
                    text: "筛选提供商"
                    enabled: root.hasReport() && (root.report.providers || []).length > 0
                    onClicked: providerMenu.open()
                    background: Rectangle { radius: 8; color: providerFilter.down ? "#27324a" : "#171b25"; border.color: "#303747" }
                    contentItem: Text { text: providerFilter.text; color: "#cdd6f4"; font.pixelSize: 11; horizontalAlignment: Text.AlignHCenter; verticalAlignment: Text.AlignVCenter; leftPadding: 11; rightPadding: 11 }
                }
                Button {
                    id: refresh
                    text: root.loading ? "读取中…" : "刷新额度"
                    enabled: !root.loading && root.sourceId.length > 0
                    onClicked: root.refreshRequested(true)
                    background: Rectangle { radius: 8; color: refresh.enabled ? "#263652" : "#171b25"; border.color: "#3b5379" }
                    contentItem: Text { text: refresh.text; color: "#dce8ff"; font.pixelSize: 11; horizontalAlignment: Text.AlignHCenter; verticalAlignment: Text.AlignVCenter; leftPadding: 11; rightPadding: 11 }
                }
                Menu {
                    id: providerMenu
                    Repeater {
                        model: root.hasReport() ? root.report.providers || [] : []
                        delegate: MenuItem {
                            required property var modelData
                            text: modelData.name || modelData.provider
                            checkable: true
                            checked: root.providerSelected(modelData.provider)
                            onTriggered: root.toggleProvider(modelData.provider)
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Text { text: "报表来源"; color: "#a9b3c8"; font.pixelSize: 11 }
                ComboBox {
                    id: sourceSelector
                    Layout.fillWidth: true
                    Layout.maximumWidth: 440
                    model: root.sources || []
                    textRole: "label"
                    currentIndex: root.sourceIndex()
                    enabled: (root.sources || []).length > 0
                    onActivated: function(index) {
                        const source = root.sources[index]
                        if (source && source.online !== false) root.sourceSelected(String(source.id || ""))
                    }
                    contentItem: Text {
                        leftPadding: 10
                        rightPadding: 28
                        text: sourceSelector.currentIndex < 0 ? "选择一台在线的来源电脑…" : sourceSelector.displayText
                        color: "#e0e6f5"
                        font.pixelSize: 12
                        verticalAlignment: Text.AlignVCenter
                        elide: Text.ElideRight
                    }
                    background: Rectangle { radius: 8; color: "#10121a"; border.color: "#303747" }
                }
                Item { Layout.fillWidth: true }
                Text {
                    visible: root.loading && root.hasReport()
                    text: "正在更新…"
                    color: "#89b4fa"
                    font.pixelSize: 11
                }
            }

            ReportSection {
                Layout.fillWidth: true
                visible: root.error.length > 0
                title: "读取失败"
                subtitle: root.error
            }
            ReportSection {
                Layout.fillWidth: true
                visible: root.error.length === 0 && !root.hasReport()
                title: root.loading ? "正在读取用量…" : "尚未载入用量"
                subtitle: root.sources && root.sources.length === 0
                    ? "没有在线的可用来源电脑。"
                    : "选择来源电脑后读取其用量报表。"
            }

            ColumnLayout {
                id: reportBody
                Layout.fillWidth: true
                visible: root.hasReport() && root.error.length === 0
                spacing: 14

                Text {
                    Layout.fillWidth: true
                    text: (root.report.snapshotAt > 0
                        ? (root.report.snapshotSource === "session" ? "当前会话额度" : "历史额度快照") + " · " + root.dateTime(root.report.snapshotAt)
                        : "本机尚无已保存额度快照")
                        + (root.report.checkedAt ? " · 最近检查 " + root.dateTime(root.report.checkedAt) : "")
                        + (root.report.truncated ? " · 部分条目已按安全上限省略" : "")
                    color: root.report.truncated ? "#f9e2af" : "#8a95ad"
                    font.pixelSize: 11
                    wrapMode: Text.Wrap
                }

                ReportSection {
                    Layout.fillWidth: true
                    title: "过去一年活动"
                    subtitle: root.report.activity && root.report.activity.costAvailable
                        ? root.report.activity.from + " 至 " + root.report.activity.through + " · API 等价成本"
                        : (root.report.activity ? root.report.activity.from + " 至 " + root.report.activity.through + " · 无已定价成本，按请求数显示" : "")
                    GridLayout {
                        Layout.fillWidth: true
                        columns: width > 980 ? 4 : width > 620 ? 2 : 1
                        columnSpacing: 10
                        rowSpacing: 10
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "过去一年请求"
                            value: root.formatCount(root.report.activity ? root.report.activity.totalRequests : 0)
                            accent: "#89b4fa"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "活跃天数"
                            value: {
                                let days = 0
                                const list = root.report.activity ? root.report.activity.daily || [] : []
                                for (let i = 0; i < list.length; i++) if ((Number(list[i].requests) || 0) > 0) days++
                                return days + " 天"
                            }
                            detail: "最近 30 天 " + root.formatCount(root.recentRequests(root.report.activity ? root.report.activity.daily || [] : [], root.report.activity ? root.report.activity.through : "")) + " 次请求"
                            accent: "#a6e3a1"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: root.report.activity && root.report.activity.costAvailable ? "API 等价成本" : "过去一年 tokens"
                            value: root.report.activity && root.report.activity.costAvailable
                                ? root.formatCost(root.report.activity.totalCost)
                                : root.formatTokens(root.report.activity ? root.report.activity.totalTokens : 0)
                            detail: root.report.activity && root.report.activity.costAvailable
                                ? root.formatTokens(root.report.activity.totalTokens) + " tokens"
                                : ""
                            accent: "#fab387"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: root.report.activity && root.report.activity.costAvailable ? "最高成本日" : "请求最多日"
                            value: {
                                const day = root.busiestDay(root.report.activity ? root.report.activity.daily || [] : [], root.report.activity ? root.report.activity.costAvailable : false)
                                if (!day) return "暂无数据"
                                return root.report.activity.costAvailable ? root.formatCost(day.cost) : root.formatCount(day.requests) + " 次"
                            }
                            detail: {
                                const day = root.busiestDay(root.report.activity ? root.report.activity.daily || [] : [], root.report.activity ? root.report.activity.costAvailable : false)
                                return day ? day.day : ""
                            }
                            accent: "#94e2d5"
                        }
                    }
                    ReportTrendChart {
                        points: root.report.activity ? root.report.activity.daily || [] : []
                        valueField: root.report.activity && root.report.activity.costAvailable ? "cost" : "requests"
                        kind: root.report.activity && root.report.activity.costAvailable ? "cost" : "requests"
                        accent: root.report.activity && root.report.activity.costAvailable ? "#fab387" : "#a6e3a1"
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    Text { text: "提供商配额"; color: "#e0e6f5"; font.pixelSize: 16; font.weight: Font.DemiBold }
                    Text { text: root.visibleProviders().length + " / " + (root.report.providers || []).length; color: "#8a95ad"; font.pixelSize: 11 }
                    Item { Layout.fillWidth: true }
                    Text {
                        visible: root.visibleProviders().length === 0
                        text: "未选择提供商；使用上方筛选按钮重新选择。"
                        color: "#8a95ad"
                        font.pixelSize: 11
                    }
                }

                Repeater {
                    model: root.visibleProviders()
                    delegate: ReportSection {
                        id: providerDelegate
                        required property var modelData
                        Layout.fillWidth: true
                        title: modelData.name || modelData.provider
                        subtitle: root.statusLabel(modelData.status)
                            + (modelData.accountCount > 0 ? " · " + modelData.accountCount + " 个账户" : "")
                            + (modelData.unavailableCount > 0 ? " · " + modelData.unavailableCount + " 个不可用" : "")
                            + (modelData.unlimited === true ? " · 无限额" : "")
                            + (modelData.idle === true ? " · 最近无调用" : "")

                        Text {
                            visible: (providerDelegate.modelData.windows || []).length === 0
                            text: "当前没有配额窗口。"
                            color: "#8a95ad"
                            font.pixelSize: 11
                        }
                        Repeater {
                            model: providerDelegate.modelData.windows || []
                            delegate: ColumnLayout {
                                id: quotaDelegate
                                required property var modelData
                                Layout.fillWidth: true
                                spacing: 5
                                RowLayout {
                                    Layout.fillWidth: true
                                    Text { Layout.fillWidth: true; text: quotaDelegate.modelData.label; color: "#e0e6f5"; font.pixelSize: 12; elide: Text.ElideRight }
                                    Text { text: root.statusLabel(quotaDelegate.modelData.status); color: quotaDelegate.modelData.expired ? "#f9e2af" : root.statusColor(quotaDelegate.modelData.status); font.pixelSize: 10 }
                                }
                                ProgressBar {
                                    Layout.fillWidth: true
                                    visible: !quotaDelegate.modelData.expired && root.fraction(quotaDelegate.modelData) >= 0
                                    from: 0
                                    to: 1
                                    value: Math.max(0, Math.min(1, root.fraction(quotaDelegate.modelData)))
                                    background: Rectangle { implicitHeight: 6; radius: 3; color: "#303747" }
                                    contentItem: Item {
                                        Rectangle {
                                            width: parent.width * Math.max(0, Math.min(1, root.fraction(quotaDelegate.modelData)))
                                            height: parent.height
                                            radius: 3
                                            color: quotaDelegate.modelData.status === "exhausted" ? "#f38ba8" : quotaDelegate.modelData.status === "warning" ? "#f9e2af" : "#a6e3a1"
                                        }
                                    }
                                }
                                RowLayout {
                                    Layout.fillWidth: true
                                    Text {
                                        Layout.fillWidth: true
                                        text: quotaDelegate.modelData.expired
                                            ? "快照额度可能已变化 · 已过重置时间"
                                            : root.windowValue(quotaDelegate.modelData)
                                        color: quotaDelegate.modelData.expired ? "#f9e2af" : "#8a95ad"
                                        font.pixelSize: 10
                                        wrapMode: Text.Wrap
                                    }
                                    Text {
                                        visible: quotaDelegate.modelData.resetsAt !== undefined || (quotaDelegate.modelData.resetLabel || "").length > 0
                                        text: "重置 " + root.resetText(quotaDelegate.modelData)
                                        color: "#8a95ad"
                                        font.pixelSize: 9
                                    }
                                }
                            }
                        }
                        Text {
                            visible: providerDelegate.modelData.resetCredits !== undefined
                            text: providerDelegate.modelData.resetCredits
                                ? "重置额度 · 已累积 " + providerDelegate.modelData.resetCredits.bankedCount + " · 可兑换 " + providerDelegate.modelData.resetCredits.redeemableCount
                                    + (providerDelegate.modelData.resetCredits.soonestExpiryAt ? " · 最早到期 " + root.dateTime(providerDelegate.modelData.resetCredits.soonestExpiryAt) : "")
                                : ""
                            color: "#cba6f7"
                            font.pixelSize: 10
                            wrapMode: Text.Wrap
                        }
                        Repeater {
                            model: providerDelegate.modelData.accounts || []
                            delegate: ColumnLayout {
                                id: accountDelegate
                                required property var modelData
                                required property int index
                                Layout.fillWidth: true
                                spacing: 5
                                Rectangle { Layout.fillWidth: true; implicitHeight: 1; color: "#303747" }
                                Text {
                                    text: "账户 " + (accountDelegate.index + 1) + " · " + root.statusLabel(accountDelegate.modelData.status)
                                    color: accountDelegate.modelData.status === "available" ? "#cdd6f4" : "#8a95ad"
                                    font.pixelSize: 11
                                }
                                Repeater {
                                    model: accountDelegate.modelData.windows || []
                                    delegate: RowLayout {
                                        id: accountQuota
                                        required property var modelData
                                        Layout.fillWidth: true
                                        Text { Layout.fillWidth: true; text: accountQuota.modelData.label; color: "#8a95ad"; font.pixelSize: 10; elide: Text.ElideRight }
                                        Text {
                                            Layout.maximumWidth: parent.width * 0.62
                                            text: accountQuota.modelData.expired ? "已过重置时间 · " + root.resetText(accountQuota.modelData) : root.windowValue(accountQuota.modelData)
                                            color: accountQuota.modelData.expired ? "#f9e2af" : "#cdd6f4"
                                            font.pixelSize: 10
                                            wrapMode: Text.Wrap
                                            horizontalAlignment: Text.AlignRight
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                Text {
                    visible: root.visibleProviders().length === 0 && (root.report.providers || []).length === 0
                    text: "此电脑没有可显示的配额快照。"
                    color: "#8a95ad"
                    font.pixelSize: 12
                }
            }
            Item { Layout.fillWidth: true; Layout.preferredHeight: 18 }
        }
    }
}
