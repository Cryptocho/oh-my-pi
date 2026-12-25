pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

ColumnLayout {
    id: root
    property var points: []
    property string valueField: "value"
    property string kind: "count"
    property color accent: "#89b4fa"
    property int maximumBars: 42

    spacing: 5
    Layout.fillWidth: true

    function pointAt(index) {
        if (!points || points.length === 0) return ({})
        if (points.length <= maximumBars) return points[index] || ({})
        const sampleCount = Math.min(maximumBars, points.length)
        const sourceIndex = Math.round(index * (points.length - 1) / (sampleCount - 1))
        return points[sourceIndex] || ({})
    }
    function valueOf(point) {
        const value = point ? Number(point[valueField]) : 0
        return Number.isFinite(value) ? Math.max(0, value) : 0
    }
    function maximumValue() {
        let maximum = 0
        const count = points ? points.length : 0
        for (let i = 0; i < count; i++) maximum = Math.max(maximum, valueOf(points[i]))
        return maximum
    }
    function barHeight(value) {
        const maximum = maximumValue()
        if (maximum <= 0 || value <= 0) return 0
        return Math.max(2, 78 * value / maximum)
    }
    function compact(value) {
        const units = ["", "K", "M", "B"]
        let amount = Number(value) || 0
        let unit = 0
        while (amount >= 1000 && unit < units.length - 1) {
            amount /= 1000
            unit++
        }
        const text = unit === 0 ? Math.round(amount).toString() : amount.toFixed(2).replace(/\\.?0+$/, "")
        return text + units[unit]
    }
    function formatValue(value) {
        if (kind === "cost") return "$" + Number(value).toFixed(2)
        if (kind === "tokens") return compact(value) + " tokens"
        if (kind === "requests") return compact(value) + " 次"
        return compact(value)
    }
    function pointLabel(point) {
        if (point && typeof point.day === "string") return point.day
        const stamp = point ? Number(point.timestamp) : NaN
        if (!Number.isFinite(stamp) || stamp <= 0) return "时间未知"
        return new Date(stamp).toLocaleString(Qt.locale(), Locale.ShortFormat)
    }

    Item {
        id: plot
        Layout.fillWidth: true
        Layout.preferredHeight: 86
        visible: root.points && root.points.length > 0

        Rectangle {
            anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
            height: 1
            color: "#303747"
        }
        Repeater {
            model: Math.min(root.maximumBars, root.points ? root.points.length : 0)
            delegate: Item {
                required property int index
                width: plot.width / Math.max(1, Math.min(root.maximumBars, root.points.length))
                x: index * width
                height: plot.height
                property var point: root.pointAt(index)
                Rectangle {
                    id: bar
                    anchors.horizontalCenter: parent.horizontalCenter
                    anchors.bottom: parent.bottom
                    width: Math.max(3, parent.width * 0.66)
                    height: root.barHeight(root.valueOf(parent.point))
                    radius: 3
                    color: root.accent
                    opacity: 0.78
                    HoverHandler { id: hover }
                    ToolTip.visible: hover.hovered
                    ToolTip.delay: 350
                    ToolTip.text: root.pointLabel(parent.point) + "\n" + root.formatValue(root.valueOf(parent.point))
                }
            }
        }
    }
    Text {
        visible: !root.points || root.points.length === 0
        Layout.fillWidth: true
        text: "此时间范围暂无活动。"
        color: "#8a95ad"
        font.pixelSize: 12
    }
    RowLayout {
        Layout.fillWidth: true
        visible: root.points && root.points.length > 1
        Text {
            Layout.fillWidth: true
            text: root.pointLabel(root.pointAt(0))
            color: "#8a95ad"
            font.pixelSize: 9
            elide: Text.ElideLeft
        }
        Text {
            Layout.fillWidth: true
            text: root.pointLabel(root.pointAt(Math.min(root.maximumBars, root.points.length) - 1))
            color: "#8a95ad"
            font.pixelSize: 9
            horizontalAlignment: Text.AlignRight
            elide: Text.ElideRight
        }
    }
}
