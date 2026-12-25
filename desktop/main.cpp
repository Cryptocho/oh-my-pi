#include <QApplication>
#include <QEvent>
#include <QFont>
#include <QFontMetricsF>
#include <QGuiApplication>
#include <QInputDevice>
#include <QPointer>
#include <QQuickItem>
#include <QQuickWindow>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QStringList>
#include <QSystemTrayIcon>
#include <QTimer>
#include <QVector>
#include <QWheelEvent>
#include <QtMath>

#include <algorithm>
#include <cstdio>

#include "tray-controller.h"

namespace {

class DiscreteWheelFilter final : public QObject {
public:
	explicit DiscreteWheelFilter(QObject *parent = nullptr)
		: QObject(parent), m_traceEnabled(qEnvironmentVariable("OMP_WHEEL_TRACE") == QStringLiteral("1")) {
		if (m_traceEnabled) {
			m_traceTimer.setSingleShot(true);
			connect(&m_traceTimer, &QTimer::timeout, this, [this] { flushTrace(); });
		}
	}

	bool eventFilter(QObject *watched, QEvent *event) override {
		if (event->type() != QEvent::Wheel) return false;
		const auto *wheel = static_cast<const QWheelEvent *>(event);
		if (m_traceEnabled && qobject_cast<QQuickWindow *>(watched)) beginTrace(wheel);
		return handleWheel(watched, wheel);
	}

private:
	struct TraceEntry {
		QPoint angle;
		QPoint pixel;
		QString device;
		QString source;
		QString phase;
		QString outcome;
		QString target;
		QPointer<QQuickItem> targetItem;
		QByteArray axis;
		qreal requested = 0;
		qreal immediate = 0;
		qreal initialOffset = 0;
		bool settled = false;
	};

	struct TraceGroup {
		QString device;
		QString source;
		QString phase;
		QString outcome;
		QString target;
		QPointer<QQuickItem> targetItem;
		QByteArray axis;
		int count = 0;
		qint64 angleX = 0;
		qint64 angleY = 0;
		qint64 pixelX = 0;
		qint64 pixelY = 0;
		qreal requested = 0;
		qreal immediate = 0;
		qreal initialOffset = 0;
		bool settled = false;
	};

	static const char *deviceName(const QInputDevice *device) {
		if (!device) return "unknown";
		switch (device->type()) {
		case QInputDevice::DeviceType::Mouse: return "mouse";
		case QInputDevice::DeviceType::TouchPad: return "touchpad";
		case QInputDevice::DeviceType::TouchScreen: return "touchscreen";
		case QInputDevice::DeviceType::Stylus: return "stylus";
		default: return "other";
		}
	}

	static const char *sourceName(Qt::MouseEventSource source) {
		switch (source) {
		case Qt::MouseEventNotSynthesized: return "physical";
		case Qt::MouseEventSynthesizedBySystem: return "system";
		case Qt::MouseEventSynthesizedByQt: return "qt";
		case Qt::MouseEventSynthesizedByApplication: return "application";
		default: return "unknown";
		}
	}

	static const char *phaseName(Qt::ScrollPhase phase) {
		switch (phase) {
		case Qt::NoScrollPhase: return "none";
		case Qt::ScrollBegin: return "begin";
		case Qt::ScrollUpdate: return "update";
		case Qt::ScrollEnd: return "end";
		case Qt::ScrollMomentum: return "momentum";
		default: return "unknown";
		}
	}

	void beginTrace(const QWheelEvent *wheel) {
		TraceEntry entry;
		entry.angle = wheel->angleDelta();
		entry.pixel = wheel->pixelDelta();
		entry.device = QString::fromLatin1(deviceName(wheel->pointingDevice()));
		entry.source = QString::fromLatin1(sourceName(wheel->source()));
		entry.phase = QString::fromLatin1(phaseName(wheel->phase()));
		m_traceEntries.append(entry);
		m_currentTrace = m_traceEntries.size() - 1;
		m_traceEvent = wheel;
		m_traceTimer.start(1000);
	}

	TraceEntry *traceFor(const QWheelEvent *wheel) {
		if (!m_traceEnabled || wheel != m_traceEvent ||
			m_currentTrace < 0 || m_currentTrace >= m_traceEntries.size()) {
			return nullptr;
		}
		return &m_traceEntries[m_currentTrace];
	}

	static void traceResult(TraceEntry *entry, const QString &outcome, QQuickItem *target = nullptr,
		const QByteArray &axis = {}, qreal requested = 0, qreal immediate = 0, qreal initialOffset = 0) {
		if (!entry || !entry->outcome.isEmpty()) return;
		entry->outcome = outcome;
		entry->target = target ? QString::fromLatin1(target->metaObject()->className()) : QStringLiteral("none");
		entry->targetItem = target;
		entry->axis = axis;
		entry->requested = requested;
		entry->immediate = immediate;
		entry->initialOffset = initialOffset;
		entry->settled = target && !axis.isEmpty();
	}

	void flushTrace() {
		if (m_traceEntries.isEmpty()) return;

		QVector<TraceGroup> groups;
		qint64 angleX = 0;
		qint64 angleY = 0;
		qint64 pixelX = 0;
		qint64 pixelY = 0;
		for (const TraceEntry &entry : m_traceEntries) {
			angleX += entry.angle.x();
			angleY += entry.angle.y();
			pixelX += entry.pixel.x();
			pixelY += entry.pixel.y();
			const QString outcome = entry.outcome.isEmpty() ? QStringLiteral("no-scrollable") : entry.outcome;
			const QString target = entry.target.isEmpty() ? QStringLiteral("none") : entry.target;
			auto found = std::find_if(groups.begin(), groups.end(), [&](const TraceGroup &group) {
				return group.device == entry.device && group.source == entry.source && group.phase == entry.phase &&
					group.outcome == outcome && group.target == target && group.targetItem == entry.targetItem &&
					group.axis == entry.axis;
			});
			if (found == groups.end()) {
				TraceGroup group;
				group.device = entry.device;
				group.source = entry.source;
				group.phase = entry.phase;
				group.outcome = outcome;
				group.target = target;
				group.targetItem = entry.targetItem;
				group.axis = entry.axis;
				group.initialOffset = entry.initialOffset;
				group.settled = entry.settled;
				groups.append(group);
				found = groups.end() - 1;
			}
			++found->count;
			found->angleX += entry.angle.x();
			found->angleY += entry.angle.y();
			found->pixelX += entry.pixel.x();
			found->pixelY += entry.pixel.y();
			found->requested += entry.requested;
			found->immediate += entry.immediate;
		}

		QStringList routes;
		for (TraceGroup &group : groups) {
			QString route = QStringLiteral("%1:%2/%3/%4")
				.arg(group.outcome, group.target, group.device, group.source);
			route += QStringLiteral("/%1 n=%2 a=(%3,%4) p=(%5,%6)")
				.arg(group.phase).arg(group.count).arg(group.angleX).arg(group.angleY)
				.arg(group.pixelX).arg(group.pixelY);
			if (group.settled && group.targetItem) {
				const qreal settled = group.targetItem->property(group.axis.constData()).toReal() - group.initialOffset;
				route += QStringLiteral(" req=%1 now=%2 settled=%3")
					.arg(group.requested, 0, 'f', 1).arg(group.immediate, 0, 'f', 1).arg(settled, 0, 'f', 1);
			} else if (!qFuzzyIsNull(group.requested) || !qFuzzyIsNull(group.immediate)) {
				route += QStringLiteral(" req=%1 now=%2")
					.arg(group.requested, 0, 'f', 1).arg(group.immediate, 0, 'f', 1);
			}
			routes.append(route);
		}
		const QByteArray line = QStringLiteral("[wheel] n=%1 angle=(%2,%3) px=(%4,%5) %6")
			.arg(m_traceEntries.size()).arg(angleX).arg(angleY).arg(pixelX).arg(pixelY)
			.arg(routes.join(QStringLiteral("; "))).toUtf8();
		std::fprintf(stderr, "%s\n", line.constData());

		m_traceEntries.clear();
		m_currentTrace = -1;
		m_traceEvent = nullptr;
	}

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
		TraceEntry *trace = traceFor(wheel);
		const auto *device = wheel->pointingDevice();
		const QPoint angle = wheel->angleDelta();
		const bool discretePhysicalWheel = wheel->source() == Qt::MouseEventNotSynthesized &&
			wheel->phase() == Qt::NoScrollPhase && !angle.isNull() &&
			angle.x() % QWheelEvent::DefaultDeltasPerStep == 0 &&
			angle.y() % QWheelEvent::DefaultDeltasPerStep == 0;
		const bool touchpad = device && device->type() == QInputDevice::DeviceType::TouchPad &&
			!discretePhysicalWheel;
		// Wayland can label a physical mouse wheel as TouchPad; keep only its
		// unphased, full-angle notches on the discrete path. Native touchpad
		// gestures (including phased, smooth, and pixel-only events) bypass it.
		if (touchpad) {
			traceResult(trace, QStringLiteral("touchpad"));
			return false;
		}
		if (wheel->source() != Qt::MouseEventNotSynthesized) {
			traceResult(trace, QStringLiteral("synthesized"));
			return false;
		}
		if (wheel->modifiers() != Qt::NoModifier) {
			traceResult(trace, QStringLiteral("modified"));
			return false;
		}

		if (wheel->angleDelta().isNull()) {
			traceResult(trace, QStringLiteral("zero-angle"));
			return false;
		}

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
		if (!item) {
			if (!qobject_cast<QQuickWindow *>(watched)) traceResult(trace, QStringLiteral("no-scrollable"));
			return false;
		}
		QQuickItem *lastScrollable = nullptr;
		qreal lastRequested = 0;
		qreal lastOffset = 0;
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
			lastScrollable = candidate;
			lastRequested = requested;
			lastOffset = current;
			const qreal next = qBound(minimum, current + requested, maximum);
			if (qFuzzyCompare(next + 1, current + 1)) continue;

			// ChatPane uses this during its synchronous contentYChanged signal to
			// disable follow mode when a wheel scroll moves away from the end.
			const bool followsWheel = candidate->metaObject()->indexOfProperty("wheelScrolling") >= 0;
			if (followsWheel) candidate->setProperty("wheelScrolling", true);
			candidate->setProperty(axis.constData(), next);
			const qreal immediate = candidate->property(axis.constData()).toReal() - current;
			if (followsWheel) candidate->setProperty("wheelScrolling", false);
			traceResult(trace, QStringLiteral("handled"), candidate, axis, requested, immediate, current);
			return true;
		}
		// Let Qt handle exhausted nested scrollables and non-scroll controls.
		traceResult(trace, lastScrollable ? QStringLiteral("boundary") : QStringLiteral("no-scrollable"),
			lastScrollable ? lastScrollable : item, lastScrollable ? axis : QByteArray{},
			lastScrollable ? lastRequested : 0, 0, lastOffset);
		return false;
	}

	bool m_traceEnabled = false;
	QTimer m_traceTimer;
	QVector<TraceEntry> m_traceEntries;
	int m_currentTrace = -1;
	const QWheelEvent *m_traceEvent = nullptr;
};

} // namespace

int main(int argc, char *argv[])
{
	QApplication app(argc, argv);
	QApplication::setApplicationName(QStringLiteral("OMP Desktop"));
	QApplication::setOrganizationName(QStringLiteral("OMP"));
	QApplication::setFont(QFont(QStringLiteral("JetBrainsMono Nerd Font"), 10));
	app.setQuitOnLastWindowClosed(false);

	DesktopTrayController desktopApp(QSystemTrayIcon::isSystemTrayAvailable(), &app);
	DiscreteWheelFilter wheelFilter(&app);
	app.installEventFilter(&wheelFilter);

	QQmlApplicationEngine engine;
	engine.rootContext()->setContextProperty(QStringLiteral("desktopApp"), &desktopApp);
	engine.loadFromModule(QStringLiteral("OmpDesktop"), QStringLiteral("Main"));
	if (engine.rootObjects().isEmpty()) {
		return 1;
	}

	auto *window = qobject_cast<QWindow *>(engine.rootObjects().constFirst());
	if (!window) {
		return 1;
	}
	desktopApp.attachWindow(window);

	return app.exec();
}
