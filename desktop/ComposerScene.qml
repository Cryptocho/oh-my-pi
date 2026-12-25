pragma ComponentBehavior: Bound

import QtQuick

// The left side of the rim is the existing dragon's walking track.
Item {
    id: scene
    property bool busy: false
    property bool focused: false
    enabled: false

    Rectangle {
        anchors.fill: parent
        radius: 16
        color: "transparent"
        border.color: scene.focused ? "#434452" : "#30313b"
        Behavior on border.color { ColorAnimation { duration: 180 } }
    }

    // Draw only the lit corner. The texture stays still while its opacity changes.
    Canvas {
        id: light
        anchors { right: parent.right; top: parent.top; bottom: parent.bottom; margins: -9 }
        width: Math.min(scene.width, 244)
        property real pulse: 0
        opacity: scene.busy ? 0.88 + 0.12 * pulse : scene.focused ? 0.88 : 0.6
        Behavior on opacity { enabled: !scene.busy; NumberAnimation { duration: 220 } }
        SequentialAnimation on pulse {
            running: scene.busy && scene.visible
            loops: Animation.Infinite
            NumberAnimation { to: 1; duration: 1350; easing.type: Easing.InOutSine }
            NumberAnimation { to: 0; duration: 1350; easing.type: Easing.InOutSine }
        }
        onWidthChanged: requestPaint()
        onHeightChanged: requestPaint()
        onPaint: {
            const ctx = getContext("2d")
            ctx.reset()
            const right = width - 10, top = 10, bottom = height - 10
            if (right <= 16 || bottom - top < 32) return
            const line = ctx.createLinearGradient(0, 0, right, 0)
            line.addColorStop(0, "#00ffbf4b")
            line.addColorStop(0.45, "#26ffbf4b")
            line.addColorStop(0.78, "#beffc344")
            line.addColorStop(1, "#ff985e")
            ctx.beginPath()
            ctx.moveTo(0, top)
            ctx.lineTo(right - 15, top)
            ctx.arcTo(right, top, right, top + 15, 15)
            ctx.lineTo(right, bottom - 15)
            ctx.arcTo(right, bottom, right - 15, bottom, 15)
            ctx.lineTo(0, bottom)
            ctx.strokeStyle = line
            for (const [size, alpha] of [[16, 0.04], [9, 0.075], [5, 0.13], [2, 0.94]]) {
                ctx.lineWidth = size
                ctx.globalAlpha = alpha
                ctx.stroke()
            }
            ctx.globalAlpha = 1
            ctx.clip()
            const glow = ctx.createRadialGradient(right, top + 45, 0, right, top + 45, 73)
            glow.addColorStop(0, "#aaff9b48")
            glow.addColorStop(0.25, "#2eff8748")
            glow.addColorStop(1, "#00ff6e49")
            ctx.fillStyle = glow
            ctx.fillRect(0, 0, width, height)
            ctx.fillStyle = "#ffc384"
            for (let i = 1; i <= 104; i++) {
                const t = (i * 0.618034) % 1
                ctx.globalAlpha = 0.1 + (1 - t) * 0.25
                ctx.fillRect(right - Math.floor(t * t * 77), top + (i * i * 17 + i * 31) % 61, 1, 1)
            }
        }
    }

    component Critter: Canvas {
        id: sprite
        required property var rows
        required property string fur
        property bool blink: false
        property real hop: 0
        width: 2 * Math.max(...rows.map(line => line.length))
        height: rows.length * 2
        anchors.bottom: parent.top
        anchors.bottomMargin: Math.round(hop) - 1
        onBlinkChanged: requestPaint()
        onPaint: {
            const ctx = getContext("2d")
            ctx.reset()
            const palette = { o: fur, h: Qt.lighter(fur, 1.22), s: Qt.darker(fur, 1.4),
                x: "#222131", w: "#ffe8cb", b: "#f69592" }
            for (let y = 0; y < rows.length; y++) {
                for (let x = 0; x < rows[y].length; x++) {
                    const pixel = rows[y][x]
                    if (pixel === ".") continue
                    ctx.fillStyle = blink && pixel === "x" && rows[y + 1]?.[x] === "x" ? fur : palette[pixel]
                    ctx.fillRect(x * 2, y * 2, 2, 2)
                }
            }
        }
    }

    // A little traveller between the dragon and the group on the right.
    Critter {
        x: Math.round(scene.width * 0.48)
        fur: "#d98a60"
        rows: [
            "...hhhh...........",
            "..hoooos....o..o..",
            ".hoossoos...o..o..",
            ".hoooosos..hooooo.",
            ".hoososos..ooxoxo.",
            "..soooos..boooooo.",
            ".shhhhhhhhhhhhhs..",
            "ssssssssssssss...."
        ]
    }
    Critter {
        id: jumper
        anchors { right: swimmer.left; rightMargin: 12 }
        fur: "#9883d3"
        rows: [
            "...h......h...",
            "....o....o....",
            "...hhhhhhh....",
            "..hooooooos...",
            ".hooxoooxooo..",
            ".soooooooooss.",
            "o.sssssssss..o",
            "...s.s.s.s...."
        ]
        SequentialAnimation on hop {
            running: scene.busy && scene.visible
            loops: Animation.Infinite
            PauseAnimation { duration: 2400 }
            NumberAnimation { to: 5; duration: 145; easing.type: Easing.OutQuad }
            NumberAnimation { to: 0; duration: 145; easing.type: Easing.InQuad }
            onStopped: jumper.hop = 0
        }
    }
    Critter {
        id: swimmer
        anchors { right: crab.left; rightMargin: 5 }
        fur: "#649af5"
        rows: [
            ".......hhhhhhh........",
            ".....hhooooooohh......",
            "....hoooooooooooh.....",
            "...hoooooooooooooo..oh",
            "..hooooooooooooooohhos",
            "..ooxxoooooxxooooooos.",
            ".hooboooooooboooooss..",
            ".hooowwwwwwwwwwooss...",
            "..sswwwwwwwwwwwss.....",
            "....sssssssssss......."
        ]
    }
    Critter {
        id: crab
        anchors { right: cat.left; rightMargin: 6 }
        fur: "#ed8a70"
        rows: [
            "......hhh......hhh......",
            "..h...oxo......oxo...h..",
            ".hh.o.oxo......oxo.o.hh.",
            ".hooohhhhhhhhhhhhhhooos.",
            "..oosoooooooooooooosso..",
            "...ssooooooooooooooss...",
            "....oobboooooooobboo....",
            "..soooooooowwoooooooos..",
            "..s.soooooooooooooos.s..",
            "....ssssssssssssssss....",
            "....oo..oo....oo..oo...."
        ]
    }
    Critter {
        id: cat
        anchors { right: parent.right; rightMargin: 19 }
        fur: "#ad99ee"
        rows: [
            "..h...........h.......",
            "..hh.........hh.......",
            "..hoh.......hoh.......",
            "..hbohhhhhhhobh.......",
            "..hooooooooooos.......",
            ".hooooooooooooos..hh..",
            ".hoooxoooooxoooos..oh.",
            ".ooooxoooooxoooos..os.",
            "hhoobooowoooboohh.os..",
            ".sooooowwwoooooosss...",
            "hhoooowwwwwoooohh.....",
            "..soowwwwwwwooss......",
            "...sss.....sss........"
        ]
        SequentialAnimation {
            running: scene.busy && scene.visible
            loops: Animation.Infinite
            PauseAnimation { duration: 3250 }
            PropertyAction { target: cat; property: "blink"; value: true }
            PauseAnimation { duration: 135 }
            PropertyAction { target: cat; property: "blink"; value: false }
            onStopped: cat.blink = false
        }
    }
}
