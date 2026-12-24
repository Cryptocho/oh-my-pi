import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

AbstractButton {
    id: button
    property string symbol
    property string hint
    property color ink: "#d2d9e9"
    property color fill: "transparent"
    property color outline: "transparent"
    property int symbolSize: 17
    implicitWidth: Math.max(implicitHeight, implicitContentWidth + leftPadding + rightPadding)
    implicitHeight: 34
    leftPadding: text ? 12 : 0
    rightPadding: leftPadding
    hoverEnabled: true
    opacity: enabled ? 1 : 0.48
    Accessible.name: text || hint
    ToolTip.text: hint
    ToolTip.visible: hovered && hint.length > 0
    ToolTip.delay: 550
    Keys.onReturnPressed: click()
    Keys.onEnterPressed: click()
    HoverHandler { cursorShape: Qt.PointingHandCursor }

    background: Rectangle {
        radius: 8
        color: button.fill
        border.color: button.visualFocus ? "#93c3ff" : button.outline
        Rectangle {
            anchors.fill: parent
            radius: parent.radius
            color: button.down ? "#24ffffff" : button.hovered ? "#12ffffff" : "transparent"
            Behavior on color { ColorAnimation { duration: 110 } }
        }
    }
    contentItem: Item {
        implicitWidth: line.implicitWidth
        implicitHeight: line.implicitHeight
        RowLayout {
            id: line
            anchors.centerIn: parent
            width: Math.min(implicitWidth, parent.width)
            spacing: 7
            Glyph {
                visible: button.symbol.length > 0
                symbol: button.symbol
                ink: button.ink
                implicitWidth: button.symbolSize
            }
            Text {
                visible: button.text.length > 0
                text: button.text
                textFormat: Text.PlainText
                color: button.ink
                font: button.font
                elide: Text.ElideRight
                Layout.fillWidth: true
            }
        }
    }
}
