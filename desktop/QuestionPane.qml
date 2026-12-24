pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import OmpDesktop

ColumnLayout {
    id: dialog
    required property Workspace workspace
    required property var question
    required property real maxBodyHeight
    readonly property string kind: question.type
    spacing: 12

    function focusInput() {
        if (kind === "input")
            entry.forceActiveFocus()
        else if (kind === "editor")
            editor.forceActiveFocus()
        else
            scroll.forceActiveFocus()
    }
    Keys.onEscapePressed: event => {
        if (!event.isAutoRepeat)
            workspace.abort()
    }

    component AnswerField: TextField {
        id: answer
        property bool secret: false
        property string hint
        Layout.fillWidth: true
        Layout.minimumWidth: 0
        echoMode: secret ? TextInput.Password : TextInput.Normal
        passwordMaskDelay: 0
        inputMethodHints: secret ? Qt.ImhHiddenText | Qt.ImhSensitiveData | Qt.ImhNoPredictiveText : Qt.ImhNone
        color: "#e3ecff"
        Text {
            anchors { left: parent.left; right: parent.right; verticalCenter: parent.verticalCenter; margins: 10 }
            visible: !answer.length && !answer.preeditText
            text: answer.hint
            textFormat: Text.PlainText
            elide: Text.ElideRight
            color: "#929eb6"
        }
        background: Rectangle {
            implicitHeight: 40
            color: "#10121a"
            radius: 6
            border.color: answer.activeFocus ? "#6995d1" : "#2a3345"
        }
    }
    component Detail: TextEdit {
        Layout.fillWidth: true
        Layout.minimumWidth: 0
        textFormat: TextEdit.PlainText
        readOnly: true
        selectByMouse: true
        wrapMode: TextEdit.Wrap
        color: "#c5cfe4"
    }

    component FormField: ColumnLayout {
        id: field
        required property var modelData
        readonly property bool multiple: modelData.type === "multiple"
        property var selection: modelData.value || (multiple ? [] : "")
        readonly property var value: modelData.type === "text" ? input.text : selection
        Layout.fillWidth: true
        Layout.minimumWidth: 0
        spacing: 6
        Detail {
            text: field.modelData.label + (field.modelData.required ? "  *" : "")
            font.weight: Font.DemiBold
        }
        AnswerField {
            id: input
            visible: field.modelData.type === "text"
            secret: !!field.modelData.secret
            text: field.modelData.type === "text" ? (field.modelData.value || "") : ""
            hint: field.modelData.placeholder || ""
        }
        Repeater {
            model: field.modelData.options || []
            delegate: DeskButton {
                id: option
                required property string modelData
                readonly property bool chosen: field.multiple ? field.selection.includes(modelData)
                                                              : field.selection === modelData
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                implicitHeight: Math.max(36, implicitContentHeight + 16)
                fill: chosen ? "#243755" : "#1f2636"
                outline: chosen ? "#587cba" : "transparent"
                text: modelData
                Accessible.role: field.multiple ? Accessible.CheckBox : Accessible.RadioButton
                Accessible.checked: chosen
                contentItem: RowLayout {
                    spacing: 10
                    Rectangle {
                        implicitWidth: 14
                        implicitHeight: 14
                        radius: field.multiple ? 3 : 7
                        border.color: option.chosen ? "#96c6ff" : "#77839e"
                        color: option.chosen ? "#96c6ff" : "transparent"
                    }
                    Text {
                        Layout.fillWidth: true
                        text: option.modelData
                        textFormat: Text.PlainText
                        wrapMode: Text.Wrap
                        color: "#deebff"
                    }
                }
                onClicked: {
                    if (field.multiple)
                        field.selection = chosen ? field.selection.filter(value => value !== modelData)
                                                 : field.selection.concat([modelData])
                    else
                        field.selection = chosen ? "" : modelData
                }
            }
        }
    }

    ScrollView {
        id: scroll
        Layout.fillWidth: true
        Layout.preferredHeight: Math.min(body.implicitHeight, dialog.maxBodyHeight)
        contentWidth: availableWidth
        clip: true
        ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
        ScrollBar.vertical.policy: contentHeight > height ? ScrollBar.AlwaysOn : ScrollBar.AsNeeded
        ColumnLayout {
            id: body
            width: scroll.availableWidth - 12
            spacing: 10
            Detail {
                text: dialog.question.title || "需要你的回答"
                font.pointSize: 12
                font.weight: Font.DemiBold
                color: "#ecf1ff"
            }
            Detail {
                visible: text.length > 0
                text: dialog.kind === "editor" || dialog.kind === "input" ? "" : dialog.question.message || ""
            }
            Repeater {
                model: dialog.kind === "select" ? dialog.question.options : []
                delegate: DeskButton {
                    id: choice
                    required property string modelData
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    implicitHeight: Math.max(36, implicitContentHeight + 16)
                    text: modelData
                    fill: "#252f44"
                    contentItem: Text {
                        text: choice.modelData
                        textFormat: Text.PlainText
                        wrapMode: Text.Wrap
                        verticalAlignment: Text.AlignVCenter
                        color: "#deebff"
                        font: choice.font
                    }
                    onClicked: dialog.workspace.answer(modelData)
                }
            }
            AnswerField {
                id: entry
                visible: dialog.kind === "input"
                secret: !!dialog.question.secret
                hint: visible ? (dialog.question.message || "") : ""
                onAccepted: if (length) dialog.workspace.answer(text)
            }
            TextArea {
                id: editor
                visible: dialog.kind === "editor"
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                Layout.minimumHeight: 100
                text: dialog.kind === "editor" ? (dialog.question.message || "") : ""
                wrapMode: TextEdit.Wrap
                textFormat: TextEdit.PlainText
                background: Rectangle { color: "#10121a"; radius: 6 }
                padding: 8
                color: "#e3ecff"
                Keys.onPressed: event => {
                    if (!inputMethodComposing && (event.key === Qt.Key_Return || event.key === Qt.Key_Enter)
                            && (event.modifiers & Qt.ControlModifier)) {
                        event.accepted = true
                        if (length)
                            dialog.workspace.answer(text)
                    }
                }
            }
            Repeater {
                id: fields
                model: dialog.question.fields || []
                delegate: FormField {}
            }
        }
    }
    RowLayout {
        Layout.fillWidth: true
        DeskButton {
            text: "停止本轮"
            symbol: "stop"
            hint: "停止本轮  Esc"
            ink: "#ffb5bf"
            onClicked: dialog.workspace.abort()
        }
        Item { Layout.fillWidth: true }
        DeskButton {
            text: "取消"
            onClicked: dialog.workspace.answer("")
        }
        DeskButton {
            visible: dialog.kind === "confirm"
            text: "否"
            fill: "#303749"
            onClicked: dialog.workspace.answer("no")
        }
        DeskButton {
            readonly property var answers: {
                const values = []
                for (let i = 0; i < fields.count; ++i) {
                    const field = fields.itemAt(i) as FormField
                    if (!field || (field.modelData.required && !field.value.length))
                        return null
                    values.push(field.value)
                }
                return values
            }
            visible: ["confirm", "input", "editor", "ask"].includes(dialog.kind)
            enabled: dialog.kind === "input" ? entry.length > 0 : dialog.kind === "editor" ? editor.length > 0
                     : dialog.kind !== "ask" || (answers !== null && answers.length > 0)
            text: dialog.kind === "confirm" ? "是" : "提交"
            fill: "#97bdff"
            ink: "#111a2a"
            onClicked: {
                if (dialog.kind === "ask")
                    dialog.workspace.answerForm(answers)
                else
                    dialog.workspace.answer(dialog.kind === "confirm" ? "yes" : dialog.kind === "input" ? entry.text : editor.text)
            }
        }
    }
}
