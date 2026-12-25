#include <QCoreApplication>
#include <QEvent>
#include <QFont>
#include <QGuiApplication>
#include <QMouseEvent>
#include <QPointer>
#include <QPropertyAnimation>
#include <QQuickItem>
#include <QQuickWindow>
#include <QQmlApplicationEngine>
#include <QWheelEvent>
#include <QtMath>

namespace {

class SmoothWheelFilter final : public QObject {
public:
	explicit SmoothWheelFilter(QObject *parent = nullptr) : QObject(parent), animation_(this) {
		animation_.setEasingCurve(QEasingCurve::OutCubic);
		QObject::connect(&animation_, &QPropertyAnimation::finished, this, [this] {
			setWheelScrolling(false);
			target_.clear();
			axis_.clear();
			direction_ = 0;
			burstCount_ = 0;
		});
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
		animation_.stop();
		setWheelScrolling(false);
		target_.clear();
		axis_.clear();
		direction_ = 0;
		burstCount_ = 0;
	}

	bool handleWheel(QObject *watched, const QWheelEvent *wheel) {
		// Pixel-delta, phased, and modified wheel input stays entirely native.
		if (!wheel->pixelDelta().isNull() || wheel->angleDelta().isNull() ||
			wheel->modifiers() != Qt::NoModifier || wheel->phase() != Qt::NoScrollPhase) {
			stop();
			return false;
		}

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
		const bool continuing = target_ == scrollable && axis_ == axis &&
			direction_ == direction && animation_.state() == QAbstractAnimation::Running;
		if (continuing) {
			start = scrollable->property(axis.constData()).toReal();
			destination = qBound(minimum, animation_.endValue().toReal() + requested, maximum);
			++burstCount_;
		} else {
			stop();
			burstCount_ = 1;
		}

		// Stop before retargeting; Qt's property animation must not be reconfigured live.
		animation_.stop();
		target_ = scrollable;
		axis_ = axis;
		direction_ = direction;
		setWheelScrolling(true);
		animation_.setTargetObject(scrollable);
		animation_.setPropertyName(axis);
		animation_.setStartValue(start);
		animation_.setEndValue(destination);
		animation_.setDuration(qMin(250, 145 + (burstCount_ - 1) * 18));
		animation_.start();
		return true;
	}

	void setWheelScrolling(bool scrolling) {
		if (target_ && target_->metaObject()->indexOfProperty("wheelScrolling") >= 0)
			target_->setProperty("wheelScrolling", scrolling);
	}

	QPropertyAnimation animation_;
	QPointer<QQuickItem> target_;
	QByteArray axis_;
	int direction_ = 0;
	int burstCount_ = 0;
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
