import QtCore
import QtQuick
import QtMultimedia

Item {
    id: scene

    property bool foreground: true
    readonly property bool showingIntro: !player.dismissed && player.intro.toString() !== ""

    function skip() {
        player.dismissed = true
    }

    // The bundled copies are the default; matching files in the user's data directory override them.
    MediaPlayer {
        id: player

        readonly property string directory: ".local/share/omp-desktop/boot/"
        readonly property url localIntro: StandardPaths.locate(StandardPaths.HomeLocation, directory + "intro.mp4")
        readonly property url localBackground: StandardPaths.locate(StandardPaths.HomeLocation, directory + "loop.mp4")
        readonly property url intro: localIntro.toString() !== "" ? localIntro : "qrc:/desktop-assets/boot/intro.mp4"
        readonly property url background: localBackground.toString() !== "" ? localBackground : "qrc:/desktop-assets/boot/loop.mp4"
        property bool dismissed: false
        readonly property bool active: scene.showingIntro || (scene.visible && scene.foreground)

        source: scene.showingIntro ? intro : background
        loops: scene.showingIntro ? MediaPlayer.Once : MediaPlayer.Infinite
        videoOutput: video
        onActiveChanged: {
            if (!active && playing)
                pause()
            else if (active && (playbackState === MediaPlayer.PausedState || mediaStatus === MediaPlayer.LoadedMedia))
                play()
        }
        onMediaStatusChanged: {
            if (mediaStatus === MediaPlayer.LoadedMedia && active)
                play()
            else if (scene.showingIntro && (mediaStatus === MediaPlayer.EndOfMedia || mediaStatus === MediaPlayer.InvalidMedia))
                Qt.callLater(scene.skip)
        }
        onErrorOccurred: if (scene.showingIntro) Qt.callLater(scene.skip)
        onPositionChanged: if (scene.showingIntro) stalled.restart()
    }

    // A local decoder can stall without emitting an error. Never trap the user on the splash.
    Timer {
        id: stalled
        interval: 3000
        running: scene.showingIntro
        onTriggered: scene.skip()
    }

    VideoOutput {
        id: video
        anchors.fill: parent
        visible: player.source.toString() !== "" && player.error === MediaPlayer.NoError
        fillMode: scene.showingIntro ? VideoOutput.PreserveAspectFit : VideoOutput.PreserveAspectCrop
        endOfStreamPolicy: VideoOutput.KeepLastFrame
        opacity: scene.showingIntro ? 1 : 0.22
        Behavior on opacity { NumberAnimation { duration: 260; easing.type: Easing.OutCubic } }
    }
}
