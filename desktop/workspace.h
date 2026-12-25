#pragma once

#include "remote-client.h"

#include <QAbstractItemModel>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>

#include <memory>

namespace WorkspacePrivate {
struct WorkspaceData;
}

class Workspace : public QObject {
	Q_OBJECT
	QML_ELEMENT
	Q_PROPERTY(QAbstractItemModel *sessions READ sessions CONSTANT)
	Q_PROPERTY(int currentIndex READ currentIndex NOTIFY currentIndexChanged)
	Q_PROPERTY(QString cwd READ cwd NOTIFY cwdChanged)
	Q_PROPERTY(QString status READ status NOTIFY statusChanged)
	Q_PROPERTY(QString modelName READ modelName NOTIFY modelNameChanged)
	Q_PROPERTY(bool busy READ busy NOTIFY busyChanged)
	Q_PROPERTY(QAbstractItemModel *messages READ messages NOTIFY messagesChanged)
	Q_PROPERTY(QString draft READ draft WRITE setDraft NOTIFY draftChanged)
	Q_PROPERTY(QVariantMap question READ question NOTIFY questionChanged)
	Q_PROPERTY(RemoteClient *remote READ remote CONSTANT)
	Q_PROPERTY(QVariantMap desktopStatus READ desktopStatus NOTIFY desktopStatusChanged)
	Q_PROPERTY(bool desktopStatusLoading READ desktopStatusLoading NOTIFY desktopStatusChanged)
	Q_PROPERTY(QString desktopStatusError READ desktopStatusError NOTIFY desktopStatusChanged)
	Q_PROPERTY(bool controlOpen READ controlOpen NOTIFY controlOpenChanged)
	Q_PROPERTY(bool controlOpenKnown READ controlOpenKnown NOTIFY controlOpenChanged)
	Q_PROPERTY(bool controlOpenChanging READ controlOpenChanging NOTIFY controlOpenChanged)
	Q_PROPERTY(QVariantList controlRequests READ controlRequests NOTIFY controlRequestsChanged)
	Q_PROPERTY(bool controlRequestsLoading READ controlRequestsLoading NOTIFY controlRequestsChanged)
	Q_PROPERTY(QString controlRequestError READ controlRequestError NOTIFY controlRequestsChanged)
	Q_PROPERTY(QVariantMap usageReport READ usageReport NOTIFY reportChanged)
	Q_PROPERTY(QVariantMap statisticsReport READ statisticsReport NOTIFY reportChanged)
	Q_PROPERTY(bool usageReportLoading READ usageReportLoading NOTIFY reportChanged)
	Q_PROPERTY(bool statisticsReportLoading READ statisticsReportLoading NOTIFY reportChanged)
	Q_PROPERTY(QString usageReportError READ usageReportError NOTIFY reportChanged)
	Q_PROPERTY(QString statisticsReportError READ statisticsReportError NOTIFY reportChanged)

public:
	explicit Workspace(QObject *parent = nullptr);
	~Workspace() override;

	QAbstractItemModel *sessions() const;
	int currentIndex() const;
	QString cwd() const;
	QString status() const;
	QString modelName() const;
	bool busy() const;
	QAbstractItemModel *messages() const;
	QString draft() const;
	void setDraft(const QString &draft);
	QVariantMap question() const;
	RemoteClient *remote() const;
	QVariantMap desktopStatus() const;
	bool desktopStatusLoading() const;
	QString desktopStatusError() const;
	bool controlOpen() const;
	bool controlOpenKnown() const;
	bool controlOpenChanging() const;
	QVariantList controlRequests() const;
	bool controlRequestsLoading() const;
	QString controlRequestError() const;
	QVariantMap usageReport() const;
	QVariantMap statisticsReport() const;
	bool usageReportLoading() const;
	bool statisticsReportLoading() const;
	QString usageReportError() const;
	QString statisticsReportError() const;

	Q_INVOKABLE void selectSession(int index);
	Q_INVOKABLE void newSession(const QString &directory);
	Q_INVOKABLE void refreshDesktopStatus();
	Q_INVOKABLE void setControlOpen(bool open);
	Q_INVOKABLE void refreshControlRequests();
	Q_INVOKABLE void decideControlRequest(const QString &requestId, const QString &decision);
	Q_INVOKABLE void loadDesktopReport(const QString &report, const QString &range, bool refresh);
	Q_INVOKABLE void send(const QString &message);
	Q_INVOKABLE void abort();
	Q_INVOKABLE void answer(const QString &value);
	Q_INVOKABLE void answerForm(const QVariantList &values);

signals:
	void currentIndexChanged();
	void cwdChanged();
	void statusChanged();
	void modelNameChanged();
	void busyChanged();
	void messagesChanged();
	void draftChanged();
	void questionChanged();
	void desktopStatusChanged();
	void controlOpenChanged();
	void controlRequestsChanged();
	void reportChanged();

private:
	std::unique_ptr<WorkspacePrivate::WorkspaceData> data_;
};
