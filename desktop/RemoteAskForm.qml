pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts

Item {
    id: root
    required property var ask
    property bool canControl: false
    property bool submitting: false
    signal submitted(var answers)
    signal requestControl()
    readonly property var questionModel: ask ? ask["questions"] || [] : []

    readonly property var answers: {
        if (!ask || ask["unsupported"] || fields.count === 0) return null
        const result = {}
        for (let index = 0; index < fields.count; index++) {
            const field = fields.itemAt(index)
            if (!field) return null
            const question = field["question"]
            const value = field["value"]
            if (question.kind === "single" && !field["hasSingleAnswer"]) {
                if (question.required) return null
                continue
            }
            const empty = Array.isArray(value) ? value.length === 0 : String(value || "").trim().length === 0
            if (question.required && question.kind !== "single" && empty) return null
            if (typeof value === "string" && question.minLength && value.length < question.minLength) return null
            if (typeof value === "string" && question.maxLength && value.length > question.maxLength) return null
            if (Array.isArray(value) && question.min !== undefined && value.length < question.min) return null
            if (Array.isArray(value) && question.max !== undefined && value.length > question.max) return null
            result[question.id] = value
        }
        return result
    }

    component AskField: ColumnLayout {
        id: field
        required property var modelData
        readonly property var question: modelData
        property var selection: question.default !== undefined ? question.default
            : question.kind === "multiple" ? [] : ""
        property bool singleSelected: question.kind === "single" && question.default !== undefined
        property string otherText: ""
        readonly property bool hasSingleAnswer: singleSelected || otherText.trim().length > 0
        readonly property var value: {
            if (question.kind === "text") return question.multiline ? multiLine.text : singleLine.text
            if (!otherText.trim()) return selection
            if (question.kind === "multiple")
                return (Array.isArray(selection) ? selection : []).concat([otherText.trim()])
            return otherText.trim()
        }
        readonly property bool multiple: question.kind === "multiple"
        Layout.fillWidth: true
        spacing: 5

        Text {
            Layout.fillWidth: true
            text: field.question.label + (field.question.required ? "  *" : "")
            color: "#dce4f5"
            font.pixelSize: 11
            font.weight: Font.DemiBold
            wrapMode: Text.Wrap
        }
        TextField {
            id: singleLine
            visible: field.question.kind === "text" && !field.question.multiline
            Layout.fillWidth: true
            placeholderText: field.question.placeholder || "输入回答"
            text: field.question.kind === "text" && !field.question.multiline
                ? String(field.question.default || "") : ""
            maximumLength: field.question.maxLength || 16384
            color: "#e3ecff"
            background: Rectangle {
                implicitHeight: 38
                color: "#10121a"
                radius: 6
                border.color: singleLine.activeFocus ? "#6995d1" : "#2a3345"
            }
        }
        TextArea {
            id: multiLine
            visible: field.question.kind === "text" && !!field.question.multiline
            Layout.fillWidth: true
            Layout.preferredHeight: 62
            placeholderText: field.question.placeholder || "输入回答"
            text: field.question.kind === "text" && field.question.multiline
                ? String(field.question.default || "") : ""
            wrapMode: TextEdit.Wrap
            color: "#e3ecff"
            background: Rectangle {
                color: "#10121a"
                radius: 6
                border.color: multiLine.activeFocus ? "#6995d1" : "#2a3345"
            }
            onTextChanged: {
                const maximum = Number(field.question.maxLength) || 16384
                if (length > maximum) text = text.slice(0, maximum)
            }
        }
        Repeater {
            model: field.question.kind === "text" ? [] : field.question.choices || []
            delegate: DeskButton {
                id: choice
                required property var modelData
                readonly property string optionValue: String(modelData.value)
                readonly property bool chosen: field.multiple
                    ? Array.isArray(field.selection) && field.selection.includes(optionValue)
                    : field.singleSelected && field.selection === optionValue
                Layout.fillWidth: true
                implicitHeight: Math.max(32, implicitContentHeight + 10)
                text: modelData.label || optionValue
                fill: chosen ? "#243755" : "#1f2636"
                outline: chosen ? "#587cba" : "transparent"
                Accessible.role: field.multiple ? Accessible.CheckBox : Accessible.RadioButton
                Accessible.checked: chosen
                onClicked: {
                    if (field.multiple) {
                        const selected = Array.isArray(field.selection) ? field.selection.slice() : []
                        const index = selected.indexOf(optionValue)
                        if (index >= 0) selected.splice(index, 1)
                        else selected.push(optionValue)
                        field.selection = selected
                    } else {
                        field.selection = optionValue
                        field.singleSelected = true
                    }
                }
            }
        }
        TextField {
            visible: !!field.question.allowOther
            Layout.fillWidth: true
            placeholderText: "其他回答"
            color: "#e3ecff"
            background: Rectangle {
                implicitHeight: 36
                color: "#10121a"
                radius: 6
                border.color: "#2a3345"
            }
            onTextChanged: {
                field.otherText = text
            }
        }
    }

    ColumnLayout {
        anchors.fill: parent
        spacing: 7
        RowLayout {
            Layout.fillWidth: true
            Text {
                Layout.fillWidth: true
                text: root.ask && root.ask.title ? root.ask.title : "需要回答"
                color: "#edf2ff"
                font.pixelSize: 13
                font.weight: Font.DemiBold
                elide: Text.ElideRight
            }
            Text {
                text: root.canControl ? "远程会话问题" : "只读会话"
                color: root.canControl ? "#a6e3a1" : "#f9e2af"
                font.pixelSize: 9
            }
        }
        Text {
            visible: !!root.ask["unsupported"] || fields.count === 0
            Layout.fillWidth: true
            text: "此问题类型暂不支持在桌面端回答。"
            color: "#f9e2af"
            font.pixelSize: 11
            wrapMode: Text.Wrap
        }
        ScrollView {
            id: scroll
            visible: !root.ask["unsupported"]
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.minimumHeight: 36
            contentWidth: availableWidth
            clip: true
            ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
            ColumnLayout {
                id: body
                width: scroll.availableWidth - 10
                spacing: 8
                Repeater {
                    id: fields
                    model: root.questionModel
                    delegate: AskField {}
                }
            }
        }
        RowLayout {
            Layout.fillWidth: true
            Text {
                Layout.fillWidth: true
                text: root.submitting ? "正在提交到当前会话…"
                    : root.canControl ? "回答仅发送到当前远程会话。" : "先申请会话控制，再提交回答。"
                color: root.submitting ? "#9ba7bd" : root.canControl ? "#8a95ad" : "#f9e2af"
                font.pixelSize: 10
                elide: Text.ElideRight
            }
            DeskButton {
                visible: !root.canControl
                text: "申请控制"
                iconCodepoint: 0xf0c0
                fill: "#263652"
                outline: "#3b5379"
                enabled: !root.submitting
                onClicked: root.requestControl()
            }
            DeskButton {
                visible: root.canControl
                text: root.submitting ? "提交中…" : "提交回答"
                iconCodepoint: 0xf00c
                fill: "#263652"
                outline: "#3b5379"
                enabled: !root.submitting && root.answers !== null
                onClicked: root.submitted(root.answers)
            }
        }
    }
}
