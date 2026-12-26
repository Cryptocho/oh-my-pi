pragma ComponentBehavior: Bound

import QtCore
import QtQuick
import QtQuick.Controls.Basic

Item {
    id: strip

    property bool busy: false
    property bool waiting: false
    implicitHeight: 60

    function wake() {
        if (current === "white-dragon")
            whiteDragon.wake()
    }

    Settings {
        id: settings
        category: "Companion"
        property string character: "bailong"
    }
    readonly property url localSheet: StandardPaths.locate(StandardPaths.HomeLocation,
        ".local/share/omp-desktop/sunroom/spritesheet-extended.png")
    readonly property url sheet: localSheet.toString() !== "" ? localSheet
        : "qrc:/desktop-assets/sunroom/spritesheet-extended.png"
    readonly property url cache: StandardPaths.locate(StandardPaths.HomeLocation,
        ".local/share/omp-desktop/bailong/frames-128.png")
    readonly property string current: settings.character === "bailong" && bailong.ready ? "bailong"
        : settings.character === "sunroom" && sprite.ready ? "sunroom"
        : settings.character === "white-dragon" ? "white-dragon" : "round"

    // Locally decoded VP9 alpha frames, 24 fps: idle (96), move01left/right (121 each).
    component Bailong: Item {
        id: film
        property int direction: 0
        property real frame: 0
        readonly property bool ready: image.status === Image.Ready
        readonly property int count: direction === 0 ? 96 : 121
        readonly property int index: (direction === 0 ? 0 : direction < 0 ? 96 : 217)
            + Math.min(count - 1, Math.floor(frame))
        width: height
        clip: true
        onDirectionChanged: if (visible && ready) playback.restart()
        NumberAnimation on frame {
            id: playback
            running: film.visible && film.ready
            loops: Animation.Infinite
            from: 0
            to: film.count
            duration: Math.round(1000 * film.count / 24)
        }
        Image {
            id: image
            source: settings.character === "bailong" || chooser.visible ? strip.cache : ""
            asynchronous: true
            x: -(film.index % 18) * film.width
            y: -Math.floor(film.index / 18) * film.height
            width: film.width * 18
            height: film.height * 19
        }
    }

    // Original Dot-White-Dragon sheet, in the same order and timing as the supplied GIFs.
    component Sunroom: Item {
        id: spriteView
        required property int row
        property int frame: 0
        readonly property bool ready: atlas.status === Image.Ready
        readonly property var delays: row === 0 ? [420, 220, 150, 110, 150, 350]
            : row === 3 ? [140, 140, 140, 330] : [140, 140, 140, 140, 140, 140, 140, 140]
        width: height * 192 / 208
        clip: true
        onRowChanged: frame = 0
        Timer {
            running: spriteView.visible && spriteView.ready
            repeat: true
            interval: spriteView.delays[spriteView.frame] ?? 140
            onTriggered: spriteView.frame = (spriteView.frame + 1) % spriteView.delays.length
        }
        Image {
            id: atlas
            source: settings.character === "sunroom" || chooser.visible ? strip.sheet : ""
            asynchronous: true
            sourceSize.width: 768
            x: -spriteView.frame * spriteView.width
            y: -spriteView.row * spriteView.height
            width: spriteView.width * 8
            height: spriteView.height * 11
        }
    }

    Item {
        id: pet
        width: 72
        height: 60
        anchors.bottom: parent.bottom
        readonly property real track: strip.width >= 2 * width ? strip.width - width - 16 : 0
        property real position: 1
        property int direction: -1
        x: strip.current === "white-dragon" ? (strip.width - width) / 2
            : (strip.width - width - track) / 2 + position * track
        transformOrigin: Item.Bottom
        scale: strip.current === "white-dragon" ? 1 : Math.max(0, Math.min(1, strip.width / width))

        // Short exploratory trots between rests; continuous laps during inference.
        property bool strolling: false
        property real speed: strip.current === "white-dragon" ? 0 : strip.busy ? 116 : strolling ? 66 : 0
        Behavior on speed {
            enabled: strip.current !== "white-dragon"
            NumberAnimation { duration: 220 }
        }
        property real phase: 0
        FrameAnimation {
            id: motion
            running: pet.visible && strip.current !== "white-dragon" && pet.speed > 0
                && !button.hovered && !chooser.visible
            onTriggered: {
                const distance = pet.speed * Math.min(frameTime, 0.05)
                pet.phase = (pet.phase + distance * Math.PI / 21) % (2 * Math.PI)
                if (pet.track > 0) {
                    pet.position = Math.max(0, Math.min(1, pet.position + pet.direction * distance / pet.track))
                    if (pet.position === 0 || pet.position === 1)
                        pet.direction = pet.position === 0 ? 1 : -1
                }
            }
        }
        SequentialAnimation {
            running: pet.visible && strip.current !== "white-dragon" && !strip.busy
            loops: Animation.Infinite
            PauseAnimation { duration: 7800 }
            PropertyAction { target: pet; property: "strolling"; value: true }
            PauseAnimation { duration: 1540 }
            PropertyAction { target: pet; property: "strolling"; value: false }
            onStopped: pet.strolling = false
        }

        RoundDragon {
            visible: strip.current === "round"
            busy: strip.busy
            step: motion.running ? Math.sin(pet.phase) * Math.min(1, pet.speed / 60) : 0
            transform: Scale { origin.x: 36; xScale: pet.direction }
        }
        Sunroom {
            id: sprite
            visible: strip.current === "sunroom"
            anchors.centerIn: parent
            height: parent.height
            row: motion.running ? (pet.direction > 0 ? 1 : 2) : 0
        }
        Bailong {
            id: bailong
            visible: strip.current === "bailong"
            anchors.centerIn: parent
            anchors.verticalCenterOffset: 1
            height: 66
            direction: motion.running ? pet.direction : 0
        }
        WhiteDragonPet {
            id: whiteDragon
            visible: strip.current === "white-dragon"
            anchors.centerIn: parent
            busy: strip.busy
            waiting: strip.waiting
        }
        AbstractButton {
            id: button
            objectName: "petButton"
            anchors.centerIn: parent
            width: strip.current === "round" ? parent.width : 56
            height: parent.height
            text: "切换伙伴"
            focusPolicy: Qt.TabFocus
            hoverEnabled: true
            HoverHandler { cursorShape: Qt.PointingHandCursor }
            onHoveredChanged: if (hovered && strip.current === "white-dragon") whiteDragon.wake()
            onClicked: {
                strip.wake()
                chooser.open()
            }
            ToolTip.visible: (hovered || visualFocus) && !chooser.visible
            ToolTip.delay: 600
            ToolTip.text: text
        }
    }

    component Choice: AbstractButton {
        id: choice
        required property string character
        readonly property bool selected: strip.current === character
        width: (parent.width - 36) / 4
        height: 150
        hoverEnabled: true
        HoverHandler { cursorShape: choice.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
        onClicked: {
            settings.character = character
            settings.sync()
            chooser.close()
        }
        background: Rectangle {
            radius: 14
            color: choice.down ? "#323f5b" : choice.selected ? "#25304b" : choice.hovered ? "#262b3b" : "#1c2030"
            border.color: choice.visualFocus ? "#c4ddff" : choice.selected ? "#8aaffd" : choice.hovered ? "#555c72" : "#33374b"
            border.width: choice.visualFocus ? 2 : 1
            Rectangle {
                visible: choice.selected
                x: 12; y: 12; width: 8; height: 8; radius: 4
                color: "#8dbaff"
            }
        }
        contentItem: Text {
            text: choice.text
            color: !choice.enabled ? "#858ba3" : choice.selected ? "#c2daff" : "#edf1ff"
            font.weight: Font.DemiBold
            horizontalAlignment: Text.AlignHCenter
            verticalAlignment: Text.AlignBottom
            bottomPadding: 14
        }
        Text {
            visible: !choice.enabled
            anchors.horizontalCenter: parent.horizontalCenter
            y: 48
            text: "素材未就绪"
            color: "#aeb5ce"
        }
    }

    Popup {
        id: chooser
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: Math.min(676, parent.width - 32)
        height: 264
        padding: 20
        modal: true
        focus: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        onOpened: (first.selected ? first
            : round.selected ? round
            : little.selected ? little
            : whiteDragonChoice).forceActiveFocus(Qt.PopupFocusReason)
        Overlay.modal: Rectangle { color: "#80050810" }
        background: Rectangle {
            radius: 20
            color: "#141722"
            border.color: "#42475d"
        }
        Text {
            text: "切换伙伴"
            color: "#f3f5ff"
            font.pointSize: 12
            font.weight: Font.DemiBold
        }
        AbstractButton {
            id: dismiss
            anchors { right: parent.right; top: parent.top; topMargin: -5; rightMargin: -5 }
            width: 32; height: 32
            hoverEnabled: true
            text: "关闭"
            onClicked: chooser.close()
            background: Rectangle { radius: 10; color: dismiss.hovered || dismiss.visualFocus ? "#303649" : "transparent" }
            contentItem: Text {
                text: "×"
                color: "#aeb5ce"
                font.pixelSize: 20
                horizontalAlignment: Text.AlignHCenter
                verticalAlignment: Text.AlignVCenter
            }
        }
        Row {
            y: 40
            width: parent.width
            spacing: 12
            Choice {
                id: first
                objectName: "bailongDragon"
                text: "GPT 白龙娘"
                character: "bailong"
                enabled: bailong.ready
                KeyNavigation.right: round
                Bailong { anchors.horizontalCenter: parent.horizontalCenter; y: 5; height: 108 }
            }
            Choice {
                id: round
                objectName: "roundDragon"
                text: "大肥龙"
                character: "round"
                KeyNavigation.left: first
                KeyNavigation.right: little
                RoundDragon { anchors.horizontalCenter: parent.horizontalCenter; y: 30; scale: 1.37 }
            }
            Choice {
                id: little
                objectName: "littleDragon"
                text: "小龙娘"
                character: "sunroom"
                enabled: sprite.ready
                KeyNavigation.left: round
                Sunroom { anchors.horizontalCenter: parent.horizontalCenter; y: 9; height: 100; row: 3 }
            }
            Choice {
                id: whiteDragonChoice
                objectName: "whiteDragonPixel"
                text: "白龙娘 · 像素"
                character: "white-dragon"
                enabled: whiteDragonPreview.ready
                KeyNavigation.left: little
                WhiteDragonPet {
                    id: whiteDragonPreview
                    visible: chooser.visible
                    anchors.horizontalCenter: parent.horizontalCenter
                    y: 30
                    width: 72
                    height: 60
                    busy: strip.busy
                    waiting: strip.waiting
                }
            }
        }
        Text {
            anchors { bottom: parent.bottom; horizontalCenter: parent.horizontalCenter }
            text: '<a href="https://github.com/jingh12312-rgb/bailong-desktop-pet">白龙娘 · jingh12312-rgb</a> &nbsp; | &nbsp; '
                + '<a href="https://github.com/sunmy0619/codex-sunroom-theme/tree/main/docs/gallery/dot-white-dragon">Sunroom</a>'
                + ' · ZipZipPipe / GPT Dot · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/">CC BY-NC-SA 4.0</a>'
            font.pointSize: 8.5
            color: "#9da5bd"
            linkColor: "#a7bef8"
            onLinkActivated: link => Qt.openUrlExternally(link)
        }
    }
}
