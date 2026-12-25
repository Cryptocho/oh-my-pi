pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

Item {
    id: row
    required property string kind
    required property string label
    required property string body
    readonly property bool user: kind === "user"
    readonly property bool tool: kind === "tool"
    readonly property bool system: kind === "system"
    readonly property bool assistant: kind === "assistant"
    property bool expanded: false
    implicitHeight: (assistant ? answer.height : bubble.height) + (tool ? 7 : 20)

    component Selectable: TextEdit {
        readOnly: true
        selectByMouse: true
        persistentSelection: true
        wrapMode: TextEdit.Wrap
        textFormat: TextEdit.PlainText
        color: "#e5e9f3"
        selectionColor: "#385480"
        selectedTextColor: "white"
    }

    Column {
        id: answer
        width: parent.width
        spacing: 13
        // Keep completed blocks in place while the final block streams in.
        readonly property var parts: row.assistant ? row.body.split(/^```/m) : []
        Repeater {
            model: answer.parts.length
            delegate: Rectangle {
                id: block
                required property int index
                readonly property bool code: index % 2 === 1
                readonly property string source: answer.parts[index] || ""
                readonly property int lineBreak: source.indexOf("\n")
                width: answer.width
                height: content.height + (code ? 54 : 0)
                visible: code || content.length > 0
                color: code ? "#10131c" : "transparent"
                border.color: code ? "#2b3345" : "transparent"
                radius: 10
                Rectangle {
                    visible: block.code
                    x: 1; y: 1; width: parent.width - 2; height: 30
                    topLeftRadius: 9
                    topRightRadius: 9
                    color: "#1a202d"
                    Text {
                        anchors { fill: parent; leftMargin: 14; rightMargin: 14 }
                        verticalAlignment: Text.AlignVCenter
                        text: block.source.split("\n", 1)[0].trim() || "代码"
                        textFormat: Text.PlainText
                        font.pointSize: 9
                        color: "#aec6eb"
                        elide: Text.ElideRight
                    }
                }
                Selectable {
                    id: content
                    x: block.code ? 14 : 0
                    y: block.code ? 41 : 0
                    width: parent.width - 2 * x
                    text: !block.code ? block.source.trim() : block.lineBreak < 0 ? ""
                          : block.source.slice(block.lineBreak + 1).replace(/\r?\n$/, "")
                    // Never resolve Markdown images or embedded HTML from model output.
                    textFormat: block.code || /!\[|<[a-z]/i.test(block.source) ? TextEdit.PlainText : TextEdit.MarkdownText
                    color: block.code ? "#c9d8ee" : "#e5e9f3"
                }
            }
        }
    }

    Rectangle {
        id: bubble
        visible: !row.assistant
        anchors.right: parent.right
        width: row.user ? Math.min(parent.width * 0.86, message.implicitWidth + 32) : parent.width
        height: row.tool ? 40 + (row.expanded ? message.height + 16 : 0)
                         : message.height + (row.user ? 22 : 0)
        color: row.user ? "#24293a" : row.tool ? "#15171d" : "transparent"
        radius: row.tool ? 6 : 13
        bottomRightRadius: row.user ? 4 : radius
        border.color: row.user ? "#363e56" : row.tool ? "#242630" : "transparent"

        AbstractButton {
            id: toggle
            visible: row.tool
            width: parent.width
            height: 40
            hoverEnabled: true
            Accessible.name: (row.expanded ? "收起" : "展开") + row.label
            onClicked: row.expanded = !row.expanded
            Keys.onReturnPressed: click()
            HoverHandler { cursorShape: Qt.PointingHandCursor }
            background: Rectangle {
                radius: 9
                color: toggle.hovered ? "#0cffffff" : "transparent"
                border.color: toggle.visualFocus ? "#95c1ff" : "transparent"
            }
            contentItem: RowLayout {
                spacing: 10
                anchors { fill: parent; leftMargin: 14; rightMargin: 12 }
                NerdIcon { codepoint: 0xf120; ink: "#92a9ca"; pixelSize: 15; Layout.preferredWidth: 16 }
                Text {
                    text: row.label || "工具"
                    textFormat: Text.PlainText
                    elide: Text.ElideRight
                    Layout.maximumWidth: row.width * 0.48
                    color: "#a9b8d0"
                }
                Text {
                    Layout.fillWidth: true
                    text: row.expanded ? "" : row.body.slice(0, 240).split("\n")[0]
                    textFormat: Text.PlainText
                    elide: Text.ElideRight
                    color: "#959fb5"
                }
                NerdIcon {
                    codepoint: 0xf105
                    pixelSize: 15
                    ink: "#7f8ba0"
                    Layout.preferredWidth: 15
                    rotation: row.expanded ? 90 : 0
                    Behavior on rotation { NumberAnimation { duration: 110 } }
                }
            }
        }
        Selectable {
            id: message
            visible: !row.tool || row.expanded
            x: row.user || row.tool ? 16 : 0
            y: row.user ? 11 : row.tool ? 42 : 0
            width: parent.width - 2 * x
            text: !row.assistant && (!row.tool || row.expanded) ? row.body : ""
            color: row.tool ? "#bcc7dc" : row.system ? "#f0bf90" : "#e5e9f3"
        }
    }
}
