#include <QCoreApplication>
#include <QElapsedTimer>
#include <QEvent>
#include <QFont>
#include <QGuiApplication>
#include <QInputDevice>
#include <QMouseEvent>
#include <QPointer>
#include <QQuickItem>
#include <QQuickWindow>
#include <QQmlApplicationEngine>
#include <QTimer>
#include <QWheelEvent>
#include <QtMath>

namespace {

class SmoothWheelFilter final : public QObject {
public:
	explicit SmoothWheelFilter(QObject *parent = nullptr) : QObject(parent) {
		animationTimer_.setInterval(16);
		animationTimer_.setTimerType(Qt::PreciseTimer);
		QObject::connect(&animationTimer_, &QTimer::timeout, this, [this] { advance(); });
	}

	bool eventFilter(QObject *watched, QEvent *event) override {
		if (event->type() == QEvent::Wheel) {
			return handleWheel(watched, static_cast<const QWheelEvent *>(event));
		}

		if (event->type() == QEvent::MouseButtonPress ||
			event->type() == QEvent::KeyPress ||
			event->type() == QEvent::WindowDeactivate ||
			(event->type() == QEvent::Hide && target_ &&
				(watched == target_->window() || isActiveTargetOrAncestor(watched)))) {
			stop();
		}
		return false;
	}

private:
	static bool isFlickable(const QQuickItem *item) {
		const auto *meta = item->metaObject();
		return meta->indexOfProperty("contentY") >= 0 &&
			meta->indexOfProperty("contentHeight") >= 0 &&
			meta->indexOfProperty("originY") >= 0;
	}

	static QQuickItem *deepestItemAt(QQuickItem *item, QPointF point) {
		while (QQuickItem *child = item->childAt(point.x(), point.y())) {
			point = child->mapFromItem(item, point);
			item = child;
		}
		return item;
	}

	bool isActiveTargetOrAncestor(QObject *object) const {
		auto *item = qobject_cast<QQuickItem *>(object);
		if (!item || !target_) return false;
		for (auto *current = target_.data(); current; current = current->parentItem()) {
			if (current == item) return true;
		}
		return false;
	}

	void stop() {
		animationTimer_.stop();
		setWheelScrolling(false);
		target_.clear();
		axis_.clear();
		direction_ = 0;
		destination_ = 0;
		velocity_ = 0;
	}

	void advance() {
		if (!target_) {
			stop();
			return;
		}

		const qreal elapsed = qBound<qreal>(0.001, frameClock_.restart() / 1000.0, 0.05);
		const QByteArray extent = axis_ == "contentY" ? QByteArrayLiteral("contentHeight") : QByteArrayLiteral("contentWidth");
		const QByteArray origin = axis_ == "contentY" ? QByteArrayLiteral("originY") : QByteArrayLiteral("originX");
		const QByteArray size = axis_ == "contentY" ? QByteArrayLiteral("height") : QByteArrayLiteral("width");
		const qreal minimum = target_->property(origin.constData()).toReal();
		const qreal maximum = qMax(minimum, minimum +
			target_->property(extent.constData()).toReal() -
			target_->property(size.constData()).toReal());
		destination_ = qBound(minimum, destination_, maximum);

		// Exact critically-damped spring step. Keep velocity across same-way
		// wheel events instead of restarting motion for every notch.
		constexpr qreal angularFrequency = 22.0;
		const qreal current = target_->property(axis_.constData()).toReal();
		const qreal error = current - destination_;
		const qreal combined = velocity_ + angularFrequency * error;
		const qreal decay = qExp(-angularFrequency * elapsed);
		const qreal next = destination_ + (error + combined * elapsed) * decay;
		velocity_ = (velocity_ - angularFrequency * combined * elapsed) * decay;
		const qreal bounded = qBound(minimum, next, maximum);
		if ((bounded <= minimum && velocity_ < 0) || (bounded >= maximum && velocity_ > 0))
			velocity_ = 0;
		target_->setProperty(axis_.constData(), bounded);

		// Snap the small final remainder so a burst settles shortly after release.
		if (qAbs(destination_ - bounded) < 8 && qAbs(velocity_) < 160) {
			target_->setProperty(axis_.constData(), destination_);
			stop();
		}
	}

	bool handleWheel(QObject *watched, const QWheelEvent *wheel) {
		const auto *device = wheel->pointingDevice();
		const bool touchpad = device && device->type() == QInputDevice::DeviceType::TouchPad;
		// Keep touchpad gestures and synthesized continuous scrolling native. On
		// Wayland, discrete mouse wheels can also carry scroll phases; pixelDelta
		// is not a reliable way to distinguish them from touchpads.
		if (touchpad || wheel->source() != Qt::MouseEventNotSynthesized ||
			wheel->modifiers() != Qt::NoModifier) {
			stop();
			return false;
		}

		// ScrollBegin/ScrollEnd may have no delta. Don't let those phase markers
		// cancel an in-flight discrete-wheel animation.
		if (wheel->angleDelta().isNull()) return false;

		auto *window = qobject_cast<QQuickWindow *>(watched);
		if (!window) return false;

		const QPoint angle = wheel->angleDelta();
		const bool vertical = qAbs(angle.y()) >= qAbs(angle.x()) && angle.y() != 0;
		const int rawDelta = vertical ? angle.y() : angle.x();
		const QByteArray axis = vertical ? QByteArrayLiteral("contentY") : QByteArrayLiteral("contentX");
		const QByteArray extent = vertical ? QByteArrayLiteral("contentHeight") : QByteArrayLiteral("contentWidth");
		const QByteArray origin = vertical ? QByteArrayLiteral("originY") : QByteArrayLiteral("originX");
		const QByteArray size = vertical ? QByteArrayLiteral("height") : QByteArrayLiteral("width");
		const qreal requested = -qreal(rawDelta) / 120.0 * 432.0;

		QQuickItem *item = deepestItemAt(window->contentItem(), wheel->position());
		QQuickItem *scrollable = nullptr;
		qreal start = 0;
		qreal destination = 0;
		qreal minimum = 0;
		qreal maximum = 0;
		for (QQuickItem *candidate = item; candidate; candidate = candidate->parentItem()) {
			if (!isFlickable(candidate) || candidate->metaObject()->indexOfProperty(axis.constData()) < 0 ||
				candidate->metaObject()->indexOfProperty(extent.constData()) < 0 ||
				candidate->metaObject()->indexOfProperty(origin.constData()) < 0) {
				continue;
			}
			const qreal current = candidate->property(axis.constData()).toReal();
			minimum = candidate->property(origin.constData()).toReal();
			maximum = qMax(minimum, minimum +
				candidate->property(extent.constData()).toReal() -
				candidate->property(size.constData()).toReal());
			const qreal next = qBound(minimum, current + requested, maximum);
			if (!qFuzzyCompare(next + 1, current + 1)) {
				scrollable = candidate;
				start = current;
				destination = next;
				break;
			}
		}

		// Leave controls and exhausted nested scrollables to Qt's normal propagation.
		if (!scrollable) {
			if (target_) stop();
			return false;
		}

		const int direction = requested > 0 ? 1 : -1;
		const bool continuing = target_ == scrollable && axis_ == axis && animationTimer_.isActive();
		if (continuing && direction_ == direction) {
			destination = qBound(minimum, destination_ + requested, maximum);
		} else if (continuing) {
			start = scrollable->property(axis.constData()).toReal();
			destination = qBound(minimum, start + requested, maximum);
			velocity_ = 0;
		} else {
			stop();
			destination = qBound(minimum, start + requested, maximum);
			target_ = scrollable;
			axis_ = axis;
			direction_ = direction;
			velocity_ = 0;
			destination_ = destination;
			setWheelScrolling(true);
			frameClock_.start();
			animationTimer_.start();
			return true;
		}

		destination_ = destination;
		direction_ = direction;
		return true;
	}

	void setWheelScrolling(bool scrolling) {
		if (target_ && target_->metaObject()->indexOfProperty("wheelScrolling") >= 0)
			target_->setProperty("wheelScrolling", scrolling);
	}

	QTimer animationTimer_;
	QElapsedTimer frameClock_;
	QPointer<QQuickItem> target_;
	QByteArray axis_;
	int direction_ = 0;
	qreal destination_ = 0;
	qreal velocity_ = 0;
};

} // namespace

int main(int argc, char *argv[])
{
	QGuiApplication app(argc, argv);
	QGuiApplication::setApplicationName(QStringLiteral("OMP Desktop"));
	QGuiApplication::setOrganizationName(QStringLiteral("OMP"));
	QGuiApplication::setFont(QFont(QStringLiteral("JetBrainsMono Nerd Font"), 10));
	SmoothWheelFilter smoothWheel(&app);
	app.installEventFilter(&smoothWheel);

	QQmlApplicationEngine engine;
	engine.loadFromModule(QStringLiteral("OmpDesktop"), QStringLiteral("Main"));
	if (engine.rootObjects().isEmpty()) {
		return 1;
	}

	return app.exec();
}
