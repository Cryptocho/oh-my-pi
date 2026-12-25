import QtQuick
import QtQuick.Layouts

Rectangle {
    id: root
    property string label: ""
    property string value: "—"
    property string detail: ""
    property color accent: "#89b4fa"

    implicitWidth: 178
    implicitHeight: 94
    radius: 10
    color: "#171b25"
    border.color: "#232733"

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: 13
        spacing: 5
        Text {
            Layout.fillWidth: true
            text: root.label
            color: "#8a95ad"
            font.pixelSize: 11
            elide: Text.ElideRight
        }
        Text {
            Layout.fillWidth: true
            text: root.value
            color: root.accent
            font.pixelSize: 20
            font.weight: Font.DemiBold
            elide: Text.ElideRight
        }
        Text {
            Layout.fillWidth: true
            visible: root.detail.length > 0
            text: root.detail
            color: "#a9b3c8"
            font.pixelSize: 10
            elide: Text.ElideRight
        }
    }
}
