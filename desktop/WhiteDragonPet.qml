pragma ComponentBehavior: Bound

import QtQuick

Item {
    id: pet

    width: 72
    height: 60
    property bool busy: false
    property bool waiting: false
    property bool asleep: false
    readonly property bool ready: image.status === Image.Ready
    readonly property string pose: waiting ? "sit" : busy ? "work" : asleep ? "sleep" : "sit"

    function wake() {
        asleep = false
        if (visible && !busy && !waiting)
            idleTimer.restart()
    }
    onBusyChanged: if (busy) wake()
    onWaitingChanged: if (waiting) wake()
    onVisibleChanged: if (visible) wake()

    Timer {
        id: idleTimer
        interval: 60000
        repeat: false
        running: pet.visible && !pet.busy && !pet.waiting && !pet.asleep
        onTriggered: pet.asleep = true
    }

    Image {
        id: image
        anchors.fill: parent
        source: !pet.visible ? "" : pet.pose === "work"
            ? "qrc:/desktop-assets/white-dragon/work.png"
            : pet.pose === "sleep" ? "qrc:/desktop-assets/white-dragon/sleep.png"
            : "qrc:/desktop-assets/white-dragon/sit.png"
        asynchronous: false
        smooth: true
    }
}
