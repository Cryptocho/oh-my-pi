pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Shapes

Item {
    id: pet

    implicitWidth: 72
    implicitHeight: 60
    property bool busy: false
    property real step: 0
    readonly property real hop: 3.4 * step * step
    property real breath: 0

    component Art: Shape {
        width: 72
        height: 60
        preferredRendererType: Shape.CurveRenderer
    }

    component Ink: ShapePath {
        id: ink
        required property string d
        strokeWidth: -1
        fillColor: "#f8f7ff"
        joinStyle: ShapePath.RoundJoin
        capStyle: ShapePath.RoundCap
        PathSvg { path: ink.d }
    }

    SequentialAnimation on breath {
        running: pet.visible && !pet.busy
        loops: Animation.Infinite
        PauseAnimation { duration: 1300 }
        NumberAnimation { to: 1; duration: 900; easing.type: Easing.InOutSine }
        NumberAnimation { to: 0; duration: 1100; easing.type: Easing.InOutSine }
        onStopped: pet.breath = 0
    }

    Rectangle {
        x: 17; y: 56
        width: 48; height: 4; radius: 2
        color: "#55000000"
        scale: 1 - pet.hop * 0.06
    }

    component Foot: Art {
        id: foot
        required property real stride
        x: stride * 6
        y: stride > 0 ? -4 * stride : 2 * stride
        transform: Rotation { origin.x: 35; origin.y: 55; angle: -22 * foot.stride }
        Ink { fillColor: "#b2a4d9"; d: "M29 52 Q29 61 38 60 Q45 59 39 54 L36 51 Z" }
        Ink { d: "M29 52 Q31 60 38 58 Q43 57 39 54 L36 51 Z" }
    }
    Foot { stride: -pet.step }
    Foot { stride: pet.step; x: 19 + stride * 6 }

    Item {
        y: -pet.hop - pet.breath

        // A curled tail, with a little split fin on the tip.
        Art {
            transform: Rotation { origin.x: 25; origin.y: 48; angle: 5 * pet.step + 3 * pet.breath }
            Ink {
                d: "M29 41 C10 52 3 30 10 25 L7 20 C-6 29 2 58 32 52 Z"
                fillGradient: LinearGradient {
                    x1: 10; y1: 27; x2: 6; y2: 51
                    GradientStop { position: 0; color: "#ffffff" }
                    GradientStop { position: 1; color: "#a99dd8" }
                }
            }
            Ink { fillColor: "#beaeef"; d: "M4 23 Q7 17 2 13 Q13 12 13 21 L15 20 Q15 24 11 27 Z" }
            Ink { d: "M5 15 Q11 17 10 23 Q9 18 5 15" }
        }

        Art {
            // Far horn and ear.
            Ink { fillColor: "#c2b5eb"; d: "M49 15 Q56 14 56 7 Q63 14 57 20 Q66 14 70 17 Q68 26 57 25 Z" }
            Ink { d: "M51 15 Q56 13 56 7 Q59 11 56 15 Z M59 20 Q64 16 70 17 L61 21 Z" }
            Ink {
                d: "M19 38 Q17 34 21 31 L18 32 Q20 27 25 24 Q30 13 44 13 Q59 12 63 26 Q71 33 68 44 Q65 57 44 57 Q21 58 18 47 Q16 42 19 38 Z"
                fillGradient: RadialGradient {
                    centerX: 48; centerY: 27; focalX: 50; focalY: 25; centerRadius: 32
                    GradientStop { position: 0; color: "#ffffff" }
                    GradientStop { position: 0.65; color: "#f3efff" }
                    GradientStop { position: 0.9; color: "#d9d2f0" }
                    GradientStop { position: 1; color: "#afa3d6" }
                }
            }
            Ink { fillColor: "#eff2ff"; d: "M42 55 C34 48 43 34 55 35 C68 35 69 51 57 54 Q51 56 42 55" }
            Ink { fillColor: "#ffffff"; d: "M45 51 Q43 46 49 42 Q45 47 45 51" }
            // Horn, ear, and the shadow of the fringe.
            Ink {
                d: "M37 17 C29 16 28 11 28 7 Q21 13 27 21 Q21 16 16 18 Q18 28 28 27 L24 31 Q30 31 35 26 L35 29 Q41 27 43 21 Q49 26 55 23 L50 19 Q55 21 59 20 Q51 11 37 17 Z"
                fillGradient: LinearGradient {
                    x1: 30; y1: 10; x2: 31; y2: 30
                    GradientStop { position: 0; color: "#ffffff" }
                    GradientStop { position: 1; color: "#bdaee9" }
                }
            }
            Ink { fillColor: "#b49ddd"; d: "M26 14 L31 15 L26 16 Z M18 20 Q26 21 29 25 Q21 25 18 20" }
            Ink {
                d: "M25 27 Q31 21 33 17 Q37 14 41 14 C38 3 52 3 52 10 C49 6 42 8 45 13 Q54 12 60 19 Q53 19 48 17 L52 22 Q45 22 42 18 Q39 25 35 26 L36 21 Q31 27 25 27"
                fillGradient: LinearGradient {
                    x1: 44; y1: 14; x2: 45; y2: 27
                    GradientStop { position: 0; color: "#ffffff" }
                    GradientStop { position: 1; color: "#e5e4ff" }
                }
            }
            Ink { fillColor: "#f2b3cf"; d: "M35 32 q4 -3 8 0 q-4 4 -8 0 M59 31 q3 -3 6 0 q-3 4 -6 0" }
            Ink { fillColor: "transparent"; strokeColor: "#594675"; strokeWidth: 1.4; d: "M48 31 Q50 34 52 31 Q54 34 56 31" }
        }

        Item {
            id: eyes
            property real open: 1
            y: -pet.breath
            transform: Scale { origin.y: 28; yScale: eyes.open }
            SequentialAnimation on open {
                running: pet.visible
                loops: Animation.Infinite
                PauseAnimation { duration: 3850 }
                NumberAnimation { to: 0.16; duration: 76 }
                PauseAnimation { duration: 72 }
                NumberAnimation { to: 1; duration: 102 }
            }
            component Eye: Art {
                Ink { fillColor: "#43335f"; d: "M39 24 Q42 25 43 24 C49 23 48 32 43 31 Q40 31 41 26 Z" }
                Ink { fillColor: "#b994fc"; d: "M42 29 Q44 28 46 29 Q44 32 42 29" }
                Ink { fillColor: "white"; d: "M42 26 a1.2 1.2 0 1 0 2.4 0 a1.2 1.2 0 1 0 -2.4 0" }
            }
            Eye {}
            Eye { transform: Scale { origin.x: 51.7; xScale: -1 } }
        }

        // Tiny paws under the chin.
        Art {
            y: pet.step * 1.5 - pet.breath
            Ink { fillColor: "#baadde"; d: "M34 34 Q37 35 39 35 Q50 33 45 41 Q42 46 35 40 Q33 38 34 34 M65 34 Q66 40 61 42 Q57 43 57 38 Q57 34 65 34" }
            Ink { d: "M34 34 Q44 34 45 37 Q46 42 40 41 Q33 39 34 34 M65 33 Q65 40 61 40 Q58 41 58 37 Q59 34 65 33" }
        }

        Art {
            transform: Rotation { origin.x: 30; origin.y: 38; angle: -13 * pet.step - 5 * pet.breath }
            Ink {
                d: "M30 38 C26 29 17 26 10 29 Q17 34 13 38 Q18 37 19 44 Q24 42 27 47 Q31 45 30 38"
                fillGradient: LinearGradient {
                    x1: 18; y1: 28; x2: 15; y2: 44
                    GradientStop { position: 0; color: "#eee9ff" }
                    GradientStop { position: 1; color: "#9888cf" }
                }
            }
            Ink { d: "M11 29 Q22 25 30 36 Q24 31 19 31 Q26 35 27 42 Q22 33 11 29" }
        }
    }
}
