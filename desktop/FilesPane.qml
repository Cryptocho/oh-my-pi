pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import OmpDesktop

Item {
    id: root
    required property string directory

    readonly property color background: "#0e1018"
    readonly property color border: "#252a38"
    readonly property font inheritedFont: ApplicationWindow.window.font
    readonly property string directoryName: {
        const clean = directory.replace(/[\\/]+$/, "")
        const parts = clean.split(/[\\/]/)
        return parts[parts.length - 1] || directory
    }

    function lineNumbers(count: int): string {
        const lines = []
        for (let line = 1; line <= count; line++)
            lines.push(line)
        return lines.join("\n")
    }

    FileBrowserModel {
        id: files
        rootPath: root.directory
    }

    Rectangle {
        anchors.fill: parent
        color: root.background
    }

    Row {
        anchors.fill: parent
        spacing: 0

        Rectangle {
            id: treePanel
            width: Math.min(248, Math.max(194, root.width * 0.22))
            height: parent.height
            color: "#161a26"

            Rectangle {
                anchors.right: parent.right
                width: 1
                height: parent.height
                color: root.border
            }

            Column {
                id: treeHeading
                anchors {
                    left: parent.left
                    right: parent.right
                    top: parent.top
                    leftMargin: 16
                    rightMargin: 14
                    topMargin: 15
                }
                spacing: 3

                Text {
                    width: parent.width
                    text: "项目文件"
                    font: root.inheritedFont
                    color: "#e2e7f4"
                }
                Text {
                    width: parent.width
                    text: root.directoryName
                    font: root.inheritedFont
                    color: "#78849c"
                    elide: Text.ElideMiddle
                }
            }

            ListView {
                id: tree
                anchors {
                    left: parent.left
                    right: parent.right
                    top: treeHeading.bottom
                    bottom: parent.bottom
                    topMargin: 13
                    bottomMargin: 8
                }
                clip: true
                model: files
                spacing: 1
                boundsBehavior: Flickable.StopAtBounds

                ScrollBar.vertical: ScrollBar {
                    id: treeScrollBar
                    width: 7
                    policy: ScrollBar.AsNeeded
                    contentItem: Rectangle {
                        radius: 3
                        color: treeScrollBar.pressed ? "#8293b2" : "#48536a"
                        opacity: treeScrollBar.active ? 0.8 : 0.35
                    }
                }

                delegate: Item {
                    id: treeRow
                    required property string name
                    required property string path
                    required property int depth
                    required property bool isDirectory
                    required property bool expanded
                    required property bool isMessage

                    width: tree.width
                    height: 28

                    readonly property bool selected: !isMessage && path === files.selectedPath

                    Rectangle {
                        anchors {
                            left: parent.left
                            right: parent.right
                            top: parent.top
                            bottom: parent.bottom
                            leftMargin: 7
                            rightMargin: 7
                        }
                        radius: 5
                        color: treeRow.selected ? "#202a3d" : rowHover.hovered && !treeRow.isMessage ? "#1b202d" : "transparent"
                    }

                    Row {
                        anchors {
                            left: parent.left
                            right: parent.right
                            verticalCenter: parent.verticalCenter
                            leftMargin: 12 + treeRow.depth * 13
                            rightMargin: 12
                        }
                        spacing: 5

                        Text {
                            width: 13
                            horizontalAlignment: Text.AlignHCenter
                            text: treeRow.isMessage ? "·" : treeRow.isDirectory ? (treeRow.expanded ? "⌄" : "›") : "•"
                            font: root.inheritedFont
                            color: treeRow.isMessage ? "#68738a" : treeRow.isDirectory ? "#8faedb" : "#707b92"
                        }
                        Text {
                            width: Math.max(20, parent.width - 18)
                            text: treeRow.name
                            textFormat: Text.PlainText
                            font: root.inheritedFont
                            color: treeRow.isMessage ? "#778299" : treeRow.isDirectory ? "#c1cee4" : "#aab4c8"
                            elide: Text.ElideRight
                            verticalAlignment: Text.AlignVCenter
                        }
                    }

                    HoverHandler {
                        id: rowHover
                        enabled: !treeRow.isMessage
                        cursorShape: Qt.PointingHandCursor
                    }
                    TapHandler {
                        enabled: !treeRow.isMessage
                        onTapped: {
                            if (treeRow.isDirectory)
                                files.toggleExpanded(treeRow.path)
                            else
                                files.openFile(treeRow.path)
                        }
                    }
                }
            }
        }

        Item {
            id: editorPanel
            width: Math.max(0, root.width - treePanel.width)
            height: parent.height

            Rectangle {
                anchors.fill: parent
                color: root.background
            }

            Rectangle {
                id: fileToolbar
                anchors {
                    left: parent.left
                    right: parent.right
                    top: parent.top
                }
                height: 45
                color: "#11141e"
                Rectangle {
                    anchors.bottom: parent.bottom
                    width: parent.width
                    height: 1
                    color: root.border
                }

                Row {
                    anchors {
                        left: parent.left
                        right: readOnlyLabel.left
                        verticalCenter: parent.verticalCenter
                        leftMargin: 17
                        rightMargin: 12
                    }
                    spacing: 9
                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        width: 15
                        symbol: "files"
                        ink: files.selectedPath.length > 0 && files.fileError.length === 0 ? "#91baff" : "#748099"
                    }
                    Text {
                        width: Math.max(80, parent.width - 25)
                        text: files.selectedRelativePath.length > 0 ? files.selectedRelativePath : "只读代码预览"
                        textFormat: Text.PlainText
                        font: root.inheritedFont
                        color: files.selectedPath.length > 0 && files.fileError.length === 0 ? "#d3dcf0" : "#8590a6"
                        elide: Text.ElideMiddle
                        verticalAlignment: Text.AlignVCenter
                    }
                }

                Text {
                    id: readOnlyLabel
                    anchors {
                        right: parent.right
                        rightMargin: 18
                        verticalCenter: parent.verticalCenter
                    }
                    text: "只读"
                    font: root.inheritedFont
                    color: "#7f8ba3"
                }
            }

            Item {
                id: editorArea
                anchors {
                    left: parent.left
                    right: parent.right
                    top: fileToolbar.bottom
                    bottom: parent.bottom
                }

                Flickable {
                    id: codeViewport
                    anchors.fill: parent
                    clip: true
                    visible: files.selectedPath.length > 0 && files.fileError.length === 0
                    contentWidth: Math.max(width, codeRow.width)
                    contentHeight: Math.max(height, codeRow.height)
                    boundsBehavior: Flickable.StopAtBounds

                    Row {
                        id: codeRow
                        spacing: 0
                        width: lineGutter.width + code.width
                        height: Math.max(codeViewport.height, code.contentHeight)

                        Rectangle {
                            id: lineGutter
                            width: Math.max(53, String(files.lineCount).length * 9 + 20)
                            height: codeRow.height
                            color: "#11141d"
                            TextEdit {
                                anchors {
                                    fill: parent
                                    topMargin: 0
                                    rightMargin: 12
                                }
                                text: root.lineNumbers(files.lineCount)
                                textFormat: TextEdit.PlainText
                                wrapMode: TextEdit.NoWrap
                                readOnly: true
                                selectByMouse: false
                                activeFocusOnPress: false
                                cursorVisible: false
                                textMargin: 0
                                padding: 0
                                color: "#606b81"
                                font: root.inheritedFont
                                horizontalAlignment: TextEdit.AlignRight
                            }
                        }

                        TextEdit {
                            id: code
                            width: Math.max(codeViewport.width - lineGutter.width, contentWidth)
                            height: Math.max(codeViewport.height, contentHeight)
                            text: files.fileContent
                            textFormat: TextEdit.PlainText
                            wrapMode: TextEdit.NoWrap
                            readOnly: true
                            selectByMouse: true
                            persistentSelection: true
                            activeFocusOnPress: true
                            cursorVisible: false
                            textMargin: 0
                            padding: 0
                            color: "#cbd3e2"
                            selectionColor: "#344a70"
                            selectedTextColor: "#f5f7ff"
                            font: root.inheritedFont
                        }
                    }

                    ScrollBar.vertical: ScrollBar {
                        id: codeVerticalScrollBar
                        width: 7
                        policy: ScrollBar.AsNeeded
                        contentItem: Rectangle {
                            radius: 3
                            color: codeVerticalScrollBar.pressed ? "#8293b2" : "#48536a"
                            opacity: codeVerticalScrollBar.active ? 0.8 : 0.35
                        }
                    }
                    ScrollBar.horizontal: ScrollBar {
                        id: codeHorizontalScrollBar
                        height: 7
                        policy: ScrollBar.AsNeeded
                        contentItem: Rectangle {
                            radius: 3
                            color: codeHorizontalScrollBar.pressed ? "#8293b2" : "#48536a"
                            opacity: codeHorizontalScrollBar.active ? 0.8 : 0.35
                        }
                    }

                    FileSyntaxHighlighter {
                        textDocument: code.textDocument
                        sourceName: files.selectedFileName
                    }
                }

                Column {
                    anchors.centerIn: parent
                    width: Math.min(parent.width - 48, 420)
                    spacing: 11
                    visible: !codeViewport.visible
                    Glyph {
                        anchors.horizontalCenter: parent.horizontalCenter
                        width: 30
                        symbol: files.fileError.length > 0 ? "files" : "folder"
                        ink: "#52617b"
                    }
                    Text {
                        width: parent.width
                        text: files.fileError.length > 0 ? files.fileError : "从左侧选择文件"
                        font: root.inheritedFont
                        color: "#a9b4c9"
                        horizontalAlignment: Text.AlignHCenter
                        wrapMode: Text.Wrap
                    }
                    Text {
                        width: parent.width
                        visible: files.fileError.length === 0
                        text: "文件仅以只读方式打开，不会修改工作区内容"
                        font: root.inheritedFont
                        color: "#69758c"
                        horizontalAlignment: Text.AlignHCenter
                    }
                }
            }
        }
    }
}
