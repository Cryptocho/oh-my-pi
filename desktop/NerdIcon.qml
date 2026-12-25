import QtQuick

Item {
    id: root
    property int codepoint: 0
    property color ink: "#d2d9e9"
    property int pixelSize: 17
    implicitWidth: pixelSize
    implicitHeight: pixelSize

    FontLoader {
        id: iconFont
        source: root.codepoint > 0 ? "qrc:/qt/qml/OmpDesktop/OmpTitle.ttf" : ""
    }

    Text {
        anchors.fill: parent
        text: root.codepoint > 0 ? String.fromCodePoint(root.codepoint) : ""
        color: root.ink
        font.family: iconFont.name
        font.pixelSize: root.pixelSize
        horizontalAlignment: Text.AlignHCenter
        verticalAlignment: Text.AlignVCenter
        textFormat: Text.PlainText
    }
}
