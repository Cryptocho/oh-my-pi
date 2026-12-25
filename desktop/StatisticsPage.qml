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
    property string range: "24h"
    property var report: ({})

    signal sourceSelected(string id)
    signal refreshRequested(bool refreshSnapshot)
    signal rangeSelected(string range)

    readonly property var ranges: [
        { id: "1h", label: "1 小时" }, { id: "24h", label: "24 小时" },
        { id: "2d", label: "2 天" }, { id: "3d", label: "3 天" },
        { id: "7d", label: "7 天" }, { id: "30d", label: "30 天" },
        { id: "90d", label: "90 天" }, { id: "all", label: "全部" }
    ]

    function hasReport() {
        return report && Object.keys(report).length > 0
    }
    function sourceIndex() {
        if (!sources) return -1
        for (let i = 0; i < sources.length; i++) if (String(sources[i].id || "") === sourceId) return i
        return -1
    }
    function formatCount(value) {
        return Math.round(Number(value) || 0).toLocaleString(Qt.locale(), "f", 0)
    }
    function compact(value) {
        let amount = Math.max(0, Number(value) || 0)
        const units = ["", "K", "M", "B"]
        let unit = 0
        while (amount >= 1000 && unit < units.length - 1) { amount /= 1000; unit++ }
        return (unit === 0 ? Math.round(amount).toString() : amount.toFixed(2).replace(/\.?0+$/, "")) + units[unit]
    }
    function formatCost(value) { return "$" + (Number(value) || 0).toFixed(2) }
    function formatPercent(fraction) { return Math.round(Math.max(0, Math.min(1, Number(fraction) || 0)) * 100) + "%" }
    function formatDuration(milliseconds) {
        const value = Math.max(0, Number(milliseconds) || 0)
        if (value < 1000) return Math.round(value) + " ms"
        const seconds = value / 1000
        return seconds < 60 ? seconds.toFixed(1) + " 秒" : (seconds / 60).toFixed(1) + " 分钟"
    }
    function formatTotalDuration(milliseconds) { return ((Number(milliseconds) || 0) / 3600000).toFixed(2) + " 小时" }
    function cacheSavingsText(value) {
        const percent = Math.round(Math.abs(Number(value) || 0) * 100)
        if (value > 0) return "成本约节省 " + percent + "%"
        if (value < 0) return "成本约增加 " + percent + "%"
        return "成本无变化"
    }
    function totalTokens(summary) {
        return (Number(summary.inputTokens) || 0) + (Number(summary.outputTokens) || 0)
            + (Number(summary.cacheReadTokens) || 0) + (Number(summary.cacheWriteTokens) || 0)
    }
    function costPoints() {
        const list = report && report.costSeries ? report.costSeries : []
        const result = []
        for (let i = 0; i < list.length; i++) {
            const point = list[i]
            result.push({ timestamp: point.timestamp, cost: (Number(point.input) || 0) + (Number(point.output) || 0) + (Number(point.cacheRead) || 0) + (Number(point.cacheWrite) || 0) })
        }
        return result
    }
    function rangeLabel(value) {
        for (let i = 0; i < ranges.length; i++) if (ranges[i].id === value) return ranges[i].label
        return value
    }
    function attributionLabel(kind) {
        if (kind === "main") return "主会话"
        if (kind === "subagent") return "子 Agent"
        if (kind === "advisor") return "顾问"
        if (kind === "side-channel") return "旁路调用"
        return kind || "未知来源"
    }
    function breakdownTokens(totals) {
        return (Number(totals.inputTokens) || 0) + (Number(totals.outputTokens) || 0)
            + (Number(totals.cacheReadTokens) || 0) + (Number(totals.cacheWriteTokens) || 0)
    }
    function breakdownText(totals) {
        if (!totals) return ""
        let text = formatCount(totals.requests) + " 次请求 · " + compact(breakdownTokens(totals)) + " tokens"
        if (report && report.summary && report.summary.costAvailable) text += " · " + formatCost(totals.apiEquivalentCost)
        if (Number(totals.unpricedRequests) > 0) text += " · " + formatCount(totals.unpricedRequests) + " 次未定价"
        return text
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
                    Text { text: "统计"; color: "#e0e6f5"; font.pixelSize: 22; font.weight: Font.DemiBold }
                    Text { text: "请求、Token、成本与性能的时间范围汇总"; color: "#8a95ad"; font.pixelSize: 11 }
                }
                Button {
                    id: refresh
                    text: root.loading ? "读取中…" : "刷新"
                    enabled: !root.loading && root.sourceId.length > 0
                    onClicked: root.refreshRequested(false)
                    background: Rectangle { radius: 8; color: refresh.enabled ? "#263652" : "#171b25"; border.color: "#3b5379" }
                    contentItem: Text { text: refresh.text; color: "#dce8ff"; font.pixelSize: 11; horizontalAlignment: Text.AlignHCenter; verticalAlignment: Text.AlignVCenter; leftPadding: 11; rightPadding: 11 }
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
                Text { visible: root.loading && root.hasReport(); text: "正在更新…"; color: "#89b4fa"; font.pixelSize: 11 }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 6
                Repeater {
                    model: root.ranges
                    delegate: Button {
                        id: rangeButton
                        required property var modelData
                        text: modelData.label
                        checkable: true
                        checked: root.range === modelData.id
                        onClicked: if (root.range !== modelData.id) root.rangeSelected(modelData.id)
                        background: Rectangle {
                            radius: 7
                            color: rangeButton.checked ? "#263652" : "#171b25"
                            border.color: rangeButton.checked ? "#4d6b9b" : "#303747"
                        }
                        contentItem: Text {
                            text: rangeButton.text
                            color: rangeButton.checked ? "#dce8ff" : "#a9b3c8"
                            font.pixelSize: 10
                            horizontalAlignment: Text.AlignHCenter
                            verticalAlignment: Text.AlignVCenter
                            leftPadding: 8
                            rightPadding: 8
                        }
                    }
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
                title: root.loading ? "正在读取统计…" : "尚未载入统计"
                subtitle: root.sources && root.sources.length === 0
                    ? "没有在线的可用来源电脑。"
                    : "选择来源电脑和时间范围后读取其统计报表。"
            }

            ColumnLayout {
                Layout.fillWidth: true
                visible: root.hasReport() && root.error.length === 0
                spacing: 14

                Text {
                    Layout.fillWidth: true
                    text: root.rangeLabel(root.report.range || root.range) + " · "
                        + (root.report.period && root.report.period.currentDay ? "截至 " + root.report.period.currentDay + " · 来源电脑本地日期" : "按本机统计记录汇总")
                        + (root.report.truncated ? " · 部分记录已按安全上限省略" : "")
                    color: root.report.truncated ? "#f9e2af" : "#8a95ad"
                    font.pixelSize: 11
                    wrapMode: Text.Wrap
                }

                ReportSection {
                    Layout.fillWidth: true
                    title: "概览"
                    subtitle: "当前时间范围的请求、Token、成本与性能"
                    GridLayout {
                        Layout.fillWidth: true
                        columns: width > 1060 ? 4 : width > 650 ? 2 : 1
                        columnSpacing: 10
                        rowSpacing: 10
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "请求"
                            value: root.formatCount(root.report.summary ? root.report.summary.requests : 0)
                            detail: root.report.summary ? root.formatCount(root.report.summary.successfulRequests) + " 成功 · " + root.formatCount(root.report.summary.failedRequests) + " 失败" : ""
                            accent: "#89b4fa"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "Tokens"
                            value: root.compact(root.totalTokens(root.report.summary || ({})))
                            detail: root.report.summary ? "输入 " + root.compact(root.report.summary.inputTokens) + " · 输出 " + root.compact(root.report.summary.outputTokens) : ""
                            accent: "#cba6f7"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "错误率"
                            value: root.formatPercent(root.report.summary ? root.report.summary.errorRate : 0)
                            detail: root.report.summary ? root.formatCount(root.report.summary.failedRequests) + " 次失败请求" : ""
                            accent: root.report.summary && root.report.summary.errorRate > 0 ? "#f38ba8" : "#a6e3a1"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "API 等价成本"
                            value: root.report.summary && root.report.summary.costAvailable
                                ? root.formatCost(root.report.summary.apiEquivalentCost)
                                : (root.report.summary && root.report.summary.requests > 0 ? "无定价" : "暂无数据")
                            detail: root.report.summary && root.report.summary.unpricedRequests > 0
                                ? root.formatCount(root.report.summary.unpricedRequests) + " 次未定价"
                                : ""
                            accent: "#fab387"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "Cache 命中率"
                            value: root.formatPercent(root.report.summary ? root.report.summary.cacheRate : 0)
                            detail: root.report.summary && root.report.summary.costAvailable
                                ? root.cacheSavingsText(root.report.summary.cacheSavings)
                                : "暂无已定价成本估算"
                            accent: "#94e2d5"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "模型请求耗时"
                            value: root.formatTotalDuration(root.report.summary ? root.report.summary.activeTimeMs : 0)
                            detail: root.report.summary && root.report.summary.avgDurationMs !== null
                                ? "平均请求 " + root.formatDuration(root.report.summary.avgDurationMs)
                                : "平均请求耗时暂无数据"
                            accent: "#f9e2af"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "首字时间 TTFT"
                            value: root.report.summary && root.report.summary.avgTtftMs !== null
                                ? root.formatDuration(root.report.summary.avgTtftMs) : "暂无数据"
                            accent: "#a6e3a1"
                        }
                        ReportMetricCard {
                            Layout.fillWidth: true
                            label: "生成速度"
                            value: root.report.summary && root.report.summary.avgTokensPerSecond !== null
                                ? Number(root.report.summary.avgTokensPerSecond).toFixed(1) + " tok/s" : "暂无数据"
                            accent: "#89b4fa"
                        }
                    }
                }

                GridLayout {
                    Layout.fillWidth: true
                    columns: width > 1000 ? 2 : 1
                    columnSpacing: 14
                    rowSpacing: 14
                    ReportSection {
                        Layout.fillWidth: true
                        title: "请求活动"
                        subtitle: "按统计时间汇总请求数"
                        ReportTrendChart {
                            points: root.report.series || []
                            valueField: "requests"
                            kind: "requests"
                            accent: "#89b4fa"
                        }
                    }
                    ReportSection {
                        Layout.fillWidth: true
                        title: "Token 活动"
                        subtitle: "输入、输出及缓存读写 Token 合计"
                        ReportTrendChart {
                            points: root.report.series || []
                            valueField: "tokens"
                            kind: "tokens"
                            accent: "#cba6f7"
                        }
                    }
                    ReportSection {
                        Layout.fillWidth: true
                        title: "API 等价成本"
                        subtitle: root.report.summary && root.report.summary.costAvailable ? "按各模型公开定价估算" : "此范围暂无已定价成本"
                        ReportTrendChart {
                            points: root.report.summary && root.report.summary.costAvailable ? root.costPoints() : []
                            valueField: "cost"
                            kind: "cost"
                            accent: "#fab387"
                        }
                        Text {
                            visible: root.report.summary ? Number(root.report.summary.unpricedRequests) > 0 : false
                            text: root.formatCount(root.report.summary ? root.report.summary.unpricedRequests : 0) + " 次调用没有公开价格，成本合计不包含这些调用。"
                            color: "#f9e2af"
                            font.pixelSize: 10
                            wrapMode: Text.Wrap
                        }
                    }
                    ReportSection {
                        Layout.fillWidth: true
                        title: "Token 组成"
                        subtitle: "输入、输出与缓存读写"
                        Item {
                            id: tokenMix
                            Layout.fillWidth: true
                            Layout.preferredHeight: 14
                            readonly property real input: Number(root.report.summary ? root.report.summary.inputTokens : 0) || 0
                            readonly property real output: Number(root.report.summary ? root.report.summary.outputTokens : 0) || 0
                            readonly property real cacheRead: Number(root.report.summary ? root.report.summary.cacheReadTokens : 0) || 0
                            readonly property real cacheWrite: Number(root.report.summary ? root.report.summary.cacheWriteTokens : 0) || 0
                            readonly property real total: input + output + cacheRead + cacheWrite
                            Row {
                                id: mixRow
                                anchors.fill: parent
                                spacing: 0
                                Rectangle { width: tokenMix.total > 0 ? mixRow.width * tokenMix.input / tokenMix.total : 0; height: mixRow.height; color: "#89b4fa" }
                                Rectangle { width: tokenMix.total > 0 ? mixRow.width * tokenMix.output / tokenMix.total : 0; height: mixRow.height; color: "#cba6f7" }
                                Rectangle { width: tokenMix.total > 0 ? mixRow.width * tokenMix.cacheRead / tokenMix.total : 0; height: mixRow.height; color: "#a6e3a1" }
                                Rectangle { width: tokenMix.total > 0 ? mixRow.width * tokenMix.cacheWrite / tokenMix.total : 0; height: mixRow.height; color: "#fab387" }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 12
                            ColumnLayout {
                                Layout.fillWidth: true
                                Text { text: "输入"; color: "#8a95ad"; font.pixelSize: 10 }
                                Text { text: root.compact(root.report.summary ? root.report.summary.inputTokens : 0); color: "#e0e6f5"; font.pixelSize: 12 }
                            }
                            ColumnLayout {
                                Layout.fillWidth: true
                                Text { text: "输出"; color: "#8a95ad"; font.pixelSize: 10 }
                                Text { text: root.compact(root.report.summary ? root.report.summary.outputTokens : 0); color: "#e0e6f5"; font.pixelSize: 12 }
                            }
                            ColumnLayout {
                                Layout.fillWidth: true
                                Text { text: "缓存读取"; color: "#8a95ad"; font.pixelSize: 10 }
                                Text { text: root.compact(root.report.summary ? root.report.summary.cacheReadTokens : 0); color: "#e0e6f5"; font.pixelSize: 12 }
                            }
                            ColumnLayout {
                                Layout.fillWidth: true
                                Text { text: "缓存写入"; color: "#8a95ad"; font.pixelSize: 10 }
                                Text { text: root.compact(root.report.summary ? root.report.summary.cacheWriteTokens : 0); color: "#e0e6f5"; font.pixelSize: 12 }
                            }
                        }
                    }
                }

                ReportSection {
                    Layout.fillWidth: true
                    title: "模型"
                    subtitle: root.report.models && root.report.models.length > 0 ? root.report.models.length + " 项" : "此时间范围没有模型调用统计。"
                    Repeater {
                        model: root.report.models || []
                        delegate: ColumnLayout {
                            id: modelDelegate
                            required property var modelData
                            required property int index
                            Layout.fillWidth: true
                            spacing: 7
                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 12
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2
                                    Text { Layout.fillWidth: true; text: modelDelegate.modelData.model || "未知模型"; color: "#e0e6f5"; font.pixelSize: 12; elide: Text.ElideRight }
                                    Text { Layout.fillWidth: true; text: modelDelegate.modelData.provider || ""; color: "#8a95ad"; font.pixelSize: 10; elide: Text.ElideRight }
                                }
                                Text {
                                    text: root.breakdownText(modelDelegate.modelData.totals || ({}))
                                        + (modelDelegate.modelData.totals && modelDelegate.modelData.totals.avgDurationMs !== null ? " · 平均 " + root.formatDuration(modelDelegate.modelData.totals.avgDurationMs) : "")
                                    color: "#a9b3c8"
                                    font.pixelSize: 10
                                    wrapMode: Text.Wrap
                                    horizontalAlignment: Text.AlignRight
                                }
                            }
                            Rectangle { Layout.fillWidth: true; visible: modelDelegate.index < (root.report.models || []).length - 1; implicitHeight: 1; color: "#303747" }
                        }
                    }
                }

                GridLayout {
                    Layout.fillWidth: true
                    columns: width > 980 ? 2 : 1
                    columnSpacing: 14
                    rowSpacing: 14
                    ReportSection {
                        Layout.fillWidth: true
                        title: "提供商"
                        subtitle: root.report.providers && root.report.providers.length > 0 ? root.report.providers.length + " 项" : "此时间范围没有提供商统计。"
                        Repeater {
                            model: root.report.providers || []
                            delegate: RowLayout {
                                id: providerDelegate
                                required property var modelData
                                Layout.fillWidth: true
                                Text { Layout.fillWidth: true; text: providerDelegate.modelData.provider || "未知提供商"; color: "#e0e6f5"; font.pixelSize: 12; elide: Text.ElideRight }
                                Text { text: root.breakdownText(providerDelegate.modelData.totals || ({})); color: "#a9b3c8"; font.pixelSize: 10; wrapMode: Text.Wrap; horizontalAlignment: Text.AlignRight }
                            }
                        }
                    }
                    ReportSection {
                        Layout.fillWidth: true
                        title: "调用来源"
                        subtitle: root.report.attribution && root.report.attribution.length > 0 ? root.report.attribution.length + " 项" : "此时间范围没有来源归因。"
                        Repeater {
                            model: root.report.attribution || []
                            delegate: RowLayout {
                                id: attributionDelegate
                                required property var modelData
                                Layout.fillWidth: true
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2
                                    Text { Layout.fillWidth: true; text: root.attributionLabel(attributionDelegate.modelData.kind); color: "#e0e6f5"; font.pixelSize: 12; elide: Text.ElideRight }
                                    Text { Layout.fillWidth: true; visible: (attributionDelegate.modelData.name || "").length > 0; text: attributionDelegate.modelData.name || ""; color: "#8a95ad"; font.pixelSize: 10; elide: Text.ElideRight }
                                }
                                Text { text: root.breakdownText(attributionDelegate.modelData.totals || ({})); color: "#a9b3c8"; font.pixelSize: 10; wrapMode: Text.Wrap; horizontalAlignment: Text.AlignRight }
                            }
                        }
                    }
                }
            }
            Item { Layout.fillWidth: true; Layout.preferredHeight: 18 }
        }
    }
}
