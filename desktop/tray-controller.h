#pragma once

#include <QObject>
#include <QPointer>

class QSystemTrayIcon;
class QMenu;
class QWindow;

class DesktopTrayController final : public QObject {
	Q_OBJECT
	Q_PROPERTY(bool trayAvailable READ trayAvailable CONSTANT)

public:
	explicit DesktopTrayController(bool trayAvailable, QObject *parent = nullptr);
	~DesktopTrayController() override;

	bool trayAvailable() const;
	void attachWindow(QWindow *window);

	Q_INVOKABLE void quit();

protected:
	bool eventFilter(QObject *watched, QEvent *event) override;

private:
	void showWindow();

	bool m_trayAvailable;
	bool m_quitting = false;
	QPointer<QWindow> m_window;
	QSystemTrayIcon *m_trayIcon;
	QMenu *m_menu = nullptr;
};
