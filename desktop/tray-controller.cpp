#include "tray-controller.h"

#include <QAction>
#include <QCloseEvent>
#include <QColor>
#include <QCoreApplication>
#include <QGuiApplication>
#include <QIcon>
#include <QLinearGradient>
#include <QMenu>
#include <QPainter>
#include <QPainterPath>
#include <QPixmap>
#include <QSystemTrayIcon>
#include <QWindow>

namespace {

QIcon makeTrayIcon()
{
	const auto draw = [](int size) {
		QPixmap pixmap(size, size);
		pixmap.fill(Qt::transparent);

		QPainter painter(&pixmap);
		painter.setRenderHint(QPainter::Antialiasing);
		painter.scale(size / 64.0, size / 64.0);

		QPainterPath tile;
		tile.addRoundedRect(QRectF(3.5, 3.5, 57, 57), 17, 17);
		QLinearGradient background(8, 5, 55, 59);
		background.setColorAt(0, QColor("#25344a"));
		background.setColorAt(1, QColor("#101722"));
		painter.fillPath(tile, background);
		painter.setPen(QPen(QColor("#7188a8"), 1.1));
		painter.drawPath(tile);

		QLinearGradient ring(16, 15, 47, 50);
		ring.setColorAt(0, QColor("#a2fff0"));
		ring.setColorAt(0.52, QColor("#58d7c4"));
		ring.setColorAt(1, QColor("#6aa9f7"));
		QPen ringPen(QBrush(ring), 5.5, Qt::SolidLine, Qt::RoundCap);
		painter.setPen(ringPen);
		painter.setBrush(Qt::NoBrush);
		painter.drawEllipse(QRectF(17, 17, 30, 30));

		QPainterPath spark;
		spark.moveTo(41, 17);
		spark.lineTo(45, 10);
		spark.quadTo(46.5, 9, 47.5, 11);
		spark.lineTo(49, 17);
		spark.lineTo(55, 19);
		spark.quadTo(57, 20, 55, 22);
		spark.lineTo(49, 24);
		spark.lineTo(47, 29);
		spark.quadTo(46, 31, 44.5, 29);
		spark.lineTo(42, 24);
		spark.lineTo(37, 22);
		spark.quadTo(35, 21, 37, 19);
		spark.closeSubpath();
		painter.setPen(Qt::NoPen);
		painter.setBrush(QColor("#d9fff7"));
		painter.drawPath(spark);

		return pixmap;
	};

	QIcon icon;
	for (const int size : {16, 22, 32, 48, 64}) {
		icon.addPixmap(draw(size));
	}
	return icon;
}

} // namespace

DesktopTrayController::DesktopTrayController(bool trayAvailable, QObject *parent)
	: QObject(parent),
	  m_trayAvailable(trayAvailable),
	  m_trayIcon(new QSystemTrayIcon(this))
{
	const QIcon icon = makeTrayIcon();
	QGuiApplication::setWindowIcon(icon);

	if (!m_trayAvailable) return;

	m_trayIcon->setIcon(icon);
	m_trayIcon->setToolTip(QStringLiteral("OMP Desktop"));

	m_menu = new QMenu;
	m_menu->addAction(QStringLiteral("显示窗口"), this, &DesktopTrayController::showWindow);
	m_menu->addSeparator();
	m_menu->addAction(QStringLiteral("退出"), this, &DesktopTrayController::quit);
	m_trayIcon->setContextMenu(m_menu);

	connect(m_trayIcon, &QSystemTrayIcon::activated, this,
		[this](QSystemTrayIcon::ActivationReason reason) {
			if (reason == QSystemTrayIcon::Trigger ||
				reason == QSystemTrayIcon::DoubleClick ||
				reason == QSystemTrayIcon::MiddleClick) {
				showWindow();
			}
		});
	m_trayIcon->show();
}

DesktopTrayController::~DesktopTrayController()
{
	m_trayIcon->setContextMenu(nullptr);
	delete m_menu;
}

bool DesktopTrayController::trayAvailable() const
{
	return m_trayAvailable;
}

void DesktopTrayController::attachWindow(QWindow *window)
{
	if (m_window) m_window->removeEventFilter(this);
	m_window = window;
	if (m_window) m_window->installEventFilter(this);
}

void DesktopTrayController::quit()
{
	m_quitting = true;
	if (m_window) m_window->close();
	QCoreApplication::quit();
}

bool DesktopTrayController::eventFilter(QObject *watched, QEvent *event)
{
	if (watched == m_window && event->type() == QEvent::Close && !m_quitting) {
		static_cast<QCloseEvent *>(event)->ignore();
		if (m_trayAvailable && QSystemTrayIcon::isSystemTrayAvailable()) {
			m_window->hide();
		} else {
			m_window->showMinimized();
		}
		return true;
	}
	return QObject::eventFilter(watched, event);
}

void DesktopTrayController::showWindow()
{
	if (!m_window) return;
	const Qt::WindowStates state = m_window->windowState();
	if (state.testFlag(Qt::WindowFullScreen)) {
		m_window->showFullScreen();
	} else if (state.testFlag(Qt::WindowMaximized)) {
		m_window->showMaximized();
	} else {
		m_window->showNormal();
	}
	m_window->raise();
	m_window->requestActivate();
}
