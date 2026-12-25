#include <QEvent>
#include <QFont>
#include <QFontMetricsF>
#include <QGuiApplication>
#include <QInputDevice>
#include <QQuickItem>
#include <QQmlApplicationEngine>
#include <QWheelEvent>
#include <QtMath>

namespace {

class DiscreteWheelFilter final : public QObject {
public:
	using QObject::QObject;

	bool eventFilter(QObject *watched, QEvent *event) override {
		return event->type() == QEvent::Wheel &&
			handleWheel(watched, static_cast<const QWheelEvent *>(event));
	}

private:
	static bool isFlickable(const QQuickItem *item) {
		const auto *meta = item->metaObject();
		return meta->indexOfProperty("contentY") >= 0 &&
			meta->indexOfProperty("contentHeight") >= 0 &&
			meta->indexOfProperty("originY") >= 0;
	}

	static bool isTextEditor(const QQuickItem *item) {
		for (auto *meta = item->metaObject(); meta; meta = meta->superClass()) {
			const QByteArray name(meta->className());
			if (name.contains("TextEdit") || name == "QQuickTextArea") return true;
		}
		return false;
	}

	static qreal fontStep(const QQuickItem *item, bool vertical) {
		const QVariant value = item->property("font");
		if (!value.canConvert<QFont>()) return 0;
		const QFontMetricsF metrics(value.value<QFont>());
		return vertical ? metrics.lineSpacing() : metrics.averageCharWidth();
	}

	static QQuickItem *textEditorIn(QQuickItem *root) {
		if (isTextEditor(root)) return root;
		for (QQuickItem *child : root->childItems()) {
			if (QQuickItem *editor = textEditorIn(child)) return editor;
		}
		return nullptr;
	}

	static qreal uniformRowStep(QQuickItem *list) {
		auto *content = list->property("contentItem").value<QQuickItem *>();
		if (!content) return 0;
		qreal rowHeight = 0;
		for (QQuickItem *row : content->childItems()) {
			if (!row->isVisible() || row->height() <= 0) continue;
			if (rowHeight == 0) rowHeight = row->height();
			else if (qAbs(row->height() - rowHeight) > 0.5) return 0;
		}
		return rowHeight > 0 ? rowHeight + list->property("spacing").toReal() : 0;
	}

	static qreal stepSize(QQuickItem *delivered, QQuickItem *scrollable, bool vertical) {
		for (QQuickItem *item = delivered; item; item = item->parentItem()) {
			if (isTextEditor(item)) {
				const qreal step = fontStep(item, vertical);
				if (step > 0) return step;
			}
			if (item == scrollable) break;
		}
		const bool listView = QByteArray(scrollable->metaObject()->className()).contains("ListView");
		const bool chatTranscript = scrollable->metaObject()->indexOfProperty("wheelScrolling") >= 0;
		if (vertical && listView && !chatTranscript) {
			const qreal row = uniformRowStep(scrollable);
			if (row > 0) return row;
		}
		if (QQuickItem *editor = textEditorIn(delivered)) {
			const qreal step = fontStep(editor, vertical);
			if (step > 0) return step;
		}
		if (!listView) {
			if (QQuickItem *editor = textEditorIn(scrollable)) {
				const qreal step = fontStep(editor, vertical);
				if (step > 0) return step;
			}
		}
		const QFontMetricsF metrics(QGuiApplication::font());
		return vertical ? metrics.lineSpacing() : metrics.averageCharWidth();
	}

	bool handleWheel(QObject *watched, const QWheelEvent *wheel) {
		const auto *device = wheel->pointingDevice();
		const bool touchpad = device && device->type() == QInputDevice::DeviceType::TouchPad;
		// Keep touchpad gestures and synthesized continuous scrolling native.
		if (touchpad || wheel->source() != Qt::MouseEventNotSynthesized ||
			wheel->modifiers() != Qt::NoModifier) {
			return false;
		}

		if (wheel->angleDelta().isNull()) return false;

		const QPoint angle = wheel->angleDelta();
		const bool vertical = qAbs(angle.y()) >= qAbs(angle.x()) && angle.y() != 0;
		const int rawDelta = vertical ? angle.y() : angle.x();
		const QByteArray axis = vertical ? QByteArrayLiteral("contentY") : QByteArrayLiteral("contentX");
		const QByteArray extent = vertical ? QByteArrayLiteral("contentHeight") : QByteArrayLiteral("contentWidth");
		const QByteArray origin = vertical ? QByteArrayLiteral("originY") : QByteArrayLiteral("originX");
		const QByteArray size = vertical ? QByteArrayLiteral("height") : QByteArrayLiteral("width");

		// Qt delivers one wheel event to the window and then bubbles it through
		// the actual item chain. Use that chain instead of childAt(): visual
		// overlays (for example a MouseArea with no accepted buttons) can sit
		// above a scroll view without being the item Qt ultimately scrolls.
		auto *item = qobject_cast<QQuickItem *>(watched);
		if (!item) return false;
		for (QQuickItem *candidate = item; candidate; candidate = candidate->parentItem()) {
			if (!isFlickable(candidate) || candidate->metaObject()->indexOfProperty(axis.constData()) < 0 ||
				candidate->metaObject()->indexOfProperty(extent.constData()) < 0 ||
				candidate->metaObject()->indexOfProperty(origin.constData()) < 0) {
				continue;
			}
			const qreal current = candidate->property(axis.constData()).toReal();
			const qreal minimum = candidate->property(origin.constData()).toReal();
			const qreal maximum = qMax(minimum, minimum +
				candidate->property(extent.constData()).toReal() -
				candidate->property(size.constData()).toReal());
			const qreal step = stepSize(item, candidate, vertical) * 3;
			const qreal requested = -qreal(rawDelta) / 120.0 * step;
			const qreal next = qBound(minimum, current + requested, maximum);
			if (qFuzzyCompare(next + 1, current + 1)) continue;

			// ChatPane uses this during its synchronous contentYChanged signal to
			// disable follow mode when a wheel scroll moves away from the end.
			const bool followsWheel = candidate->metaObject()->indexOfProperty("wheelScrolling") >= 0;
			if (followsWheel) candidate->setProperty("wheelScrolling", true);
			candidate->setProperty(axis.constData(), next);
			if (followsWheel) candidate->setProperty("wheelScrolling", false);
			return true;
		}
		// Let Qt handle exhausted nested scrollables and non-scroll controls.
		return false;
	}
};

} // namespace

int main(int argc, char *argv[])
{
	QGuiApplication app(argc, argv);
	QGuiApplication::setApplicationName(QStringLiteral("OMP Desktop"));
	QGuiApplication::setOrganizationName(QStringLiteral("OMP"));
	QGuiApplication::setFont(QFont(QStringLiteral("JetBrainsMono Nerd Font"), 10));
	DiscreteWheelFilter wheelFilter(&app);
	app.installEventFilter(&wheelFilter);

	QQmlApplicationEngine engine;
	engine.loadFromModule(QStringLiteral("OmpDesktop"), QStringLiteral("Main"));
	if (engine.rootObjects().isEmpty()) {
		return 1;
	}

	return app.exec();
}
