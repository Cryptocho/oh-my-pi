#include <QFont>
#include <QGuiApplication>
#include <QQmlApplicationEngine>

int main(int argc, char *argv[])
{
	QGuiApplication app(argc, argv);
	QGuiApplication::setApplicationName(QStringLiteral("OMP Desktop"));
	QGuiApplication::setOrganizationName(QStringLiteral("OMP"));
	QGuiApplication::setFont(QFont(QStringLiteral("JetBrainsMono Nerd Font"), 10));

	QQmlApplicationEngine engine;
	engine.loadFromModule(QStringLiteral("OmpDesktop"), QStringLiteral("Main"));
	if (engine.rootObjects().isEmpty()) {
		return 1;
	}

	return app.exec();
}
