import QtQuick

Canvas {
    id: glyph
    required property string symbol
    property color ink: "#abb5ca"
    implicitWidth: 18
    implicitHeight: width
    onSymbolChanged: requestPaint()
    onInkChanged: requestPaint()

    onPaint: {
        const ctx = getContext("2d")
        ctx.reset()
        ctx.scale(width / 24, height / 24)
        if (symbol === "prism") {
            const face = (path, top, bottom) => {
                const gradient = ctx.createLinearGradient(8, 2, 15, 22)
                gradient.addColorStop(0, top)
                gradient.addColorStop(1, bottom)
                ctx.fillStyle = gradient
                ctx.path = path
                ctx.fill()
            }
            face("M12 1 L22 7 L12 13 L2 7 Z", "#f4fbff", "#81baff")
            face("M2 7 L12 13 L12 23 L2 17 Z", "#95eaff", "#4c73ee")
            face("M22 7 L12 13 L12 23 L22 17 Z", "#4e74eb", "#ba95ff")
            face("M12 1 L12 13 L2 7 Z", "#eefcff", "#59ccff")
            face("M12 13 L22 7 L22 17 Z", "#5c92ff", "#796cfa")
            return
        }
        const paths = {
            plus: "M5 12 H19 M12 5 V19",
            folder: "M2 7 Q2 5 4 5 H9 L12 8 H20 Q22 8 22 10 V18 Q22 20 20 20 H4 Q2 20 2 18 Z M2 10 H22",
            chat: "M3 6 Q3 3 6 3 H18 Q21 3 21 6 V14 Q21 17 18 17 H10 L4 21 V17 Q3 16 3 14 Z M8 10 H16",
            files: "M9 3 H4 Q3 3 3 4 V20 Q3 21 4 21 H20 Q21 21 21 20 V4 Q21 3 20 3 Z M9 3 V21 M13 9 L16 12 L13 15",
            sidebar: "M5 4 H19 Q21 4 21 6 V18 Q21 20 19 20 H5 Q3 20 3 18 V6 Q3 4 5 4 Z M9 4 V20",
            terminal: "M4 6 L10 12 L4 18 M12 18 H20",
            right: "M9 6 L15 12 L9 18",
            up: "M5 11 L12 4 L19 11 M12 4 V20",
            down: "M5 13 L12 20 L19 13 M12 20 V4",
            stop: "M7 6 H17 Q18 6 18 7 V17 Q18 18 17 18 H7 Q6 18 6 17 V7 Q6 6 7 6 Z"
        }
        ctx.path = paths[symbol] || ""
        ctx.lineWidth = 1.8
        ctx.lineJoin = "round"
        ctx.lineCap = "round"
        ctx.fillStyle = ink
        ctx.strokeStyle = ink
        if (symbol === "stop")
            ctx.fill()
        else
            ctx.stroke()
    }
}
