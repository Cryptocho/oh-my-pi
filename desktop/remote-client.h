#pragma once

#include <QAbstractItemModel>
#include <QHash>
#include <QObject>
#include <QProcess>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <QtQml/qqmlregistration.h>

class RemoteMessageModel;

class RemoteClient final : public QObject {
	Q_OBJECT
	QML_ELEMENT
	QML_UNCREATABLE("RemoteClient is provided by Workspace")
	Q_PROPERTY(bool ready READ ready NOTIFY stateChanged)
	Q_PROPERTY(bool configured READ configured NOTIFY stateChanged)
	Q_PROPERTY(bool connected READ connected NOTIFY stateChanged)
	Q_PROPERTY(QString identityName READ identityName NOTIFY stateChanged)
	Q_PROPERTY(QString deviceId READ deviceId NOTIFY stateChanged)
	Q_PROPERTY(QString pairingCode READ pairingCode NOTIFY pairingChanged)
	Q_PROPERTY(QString pairingExpiresAt READ pairingExpiresAt NOTIFY pairingChanged)
	Q_PROPERTY(QVariantList devices READ devices NOTIFY devicesChanged)
	Q_PROPERTY(QVariantList computers READ computers NOTIFY computersChanged)
	Q_PROPERTY(QVariantList instances READ instances NOTIFY instancesChanged)
	Q_PROPERTY(QVariantMap selectedSession READ selectedSession NOTIFY sessionChanged)
	Q_PROPERTY(bool selectionReady READ selectionReady NOTIFY sessionChanged)
	Q_PROPERTY(bool sessionReady READ sessionReady NOTIFY sessionChanged)
	Q_PROPERTY(QString selectedComputerId READ selectedComputerId NOTIFY sessionChanged)
	Q_PROPERTY(QString selectedInstanceId READ selectedInstanceId NOTIFY sessionChanged)
	Q_PROPERTY(QString selectedSessionId READ selectedSessionId NOTIFY sessionChanged)
	Q_PROPERTY(QString controlMode READ controlMode NOTIFY controlChanged)
	Q_PROPERTY(bool sessionOpen READ sessionOpen NOTIFY controlChanged)
	Q_PROPERTY(bool canControl READ canControl NOTIFY controlChanged)
	Q_PROPERTY(bool controlOpenChanging READ controlOpenChanging NOTIFY controlChanged)
	Q_PROPERTY(QVariantMap usage READ usage NOTIFY usageChanged)
	Q_PROPERTY(QVariantMap statistics READ statistics NOTIFY statisticsChanged)
	Q_PROPERTY(bool usageLoading READ usageLoading NOTIFY usageChanged)
	Q_PROPERTY(bool statisticsLoading READ statisticsLoading NOTIFY statisticsChanged)
	Q_PROPERTY(QString usageError READ usageError NOTIFY usageChanged)
	Q_PROPERTY(QString statisticsError READ statisticsError NOTIFY statisticsChanged)
	Q_PROPERTY(QString usageSourceId READ usageSourceId NOTIFY usageChanged)
	Q_PROPERTY(QString statisticsSourceId READ statisticsSourceId NOTIFY statisticsChanged)
	Q_PROPERTY(QString usageRequestSourceId READ usageRequestSourceId NOTIFY usageChanged)
	Q_PROPERTY(QString statisticsRequestSourceId READ statisticsRequestSourceId NOTIFY statisticsChanged)
	Q_PROPERTY(QString statisticsRange READ statisticsRange NOTIFY statisticsChanged)
	Q_PROPERTY(QString usageErrorSourceId READ usageErrorSourceId NOTIFY usageChanged)
	Q_PROPERTY(QString statisticsErrorSourceId READ statisticsErrorSourceId NOTIFY statisticsChanged)
	Q_PROPERTY(QVariantMap settings READ settings NOTIFY settingsChanged)
	Q_PROPERTY(QVariantMap hostSettings READ hostSettings NOTIFY hostSettingsChanged)
	Q_PROPERTY(QString hostPairingCode READ hostPairingCode NOTIFY hostPairingChanged)
	Q_PROPERTY(qlonglong hostPairingExpiresAt READ hostPairingExpiresAt NOTIFY hostPairingChanged)
	Q_PROPERTY(QAbstractItemModel *messages READ messages CONSTANT)
	Q_PROPERTY(QString draft READ draft WRITE setDraft NOTIFY draftChanged)
	Q_PROPERTY(bool busy READ busy NOTIFY sessionChanged)
	Q_PROPERTY(QString status READ status NOTIFY sessionChanged)

public:
	explicit RemoteClient(QObject *parent = nullptr);
	~RemoteClient() override;

	bool ready() const;
	bool configured() const;
	bool connected() const;
	QString identityName() const;
	QString deviceId() const;
	QString pairingCode() const;
	QString pairingExpiresAt() const;
	QVariantList devices() const;
	QVariantList computers() const;
	QVariantList instances() const;
	QVariantMap selectedSession() const;
	bool selectionReady() const;
	bool sessionReady() const;
	QString selectedComputerId() const;
	QString selectedInstanceId() const;
	QString selectedSessionId() const;
	QString controlMode() const;
	bool sessionOpen() const;
	bool canControl() const;
	bool controlOpenChanging() const;
	QVariantMap usage() const;
	QVariantMap statistics() const;
	bool usageLoading() const;
	bool statisticsLoading() const;
	QString usageError() const;
	QString statisticsError() const;
	QString usageSourceId() const;
	QString statisticsSourceId() const;
	QString usageRequestSourceId() const;
	QString statisticsRequestSourceId() const;
	QString statisticsRange() const;
	QString usageErrorSourceId() const;
	QString statisticsErrorSourceId() const;
	QVariantMap settings() const;
	QVariantMap hostSettings() const;
	QString hostPairingCode() const;
	qlonglong hostPairingExpiresAt() const;
	QAbstractItemModel *messages() const;
	QString draft() const;
	void setDraft(const QString &draft);
	bool busy() const;
	QString status() const;

	Q_INVOKABLE void start();
	Q_INVOKABLE void stop();
	Q_INVOKABLE void setup(const QString &address, const QString &activationCode, const QString &name,
		const QString &label, bool allowFileFallback);
	Q_INVOKABLE void beginPairing(const QString &label);
	Q_INVOKABLE void cancelPairing();
	Q_INVOKABLE void setEnabled(bool enabled);
	Q_INVOKABLE void hostSetup(const QString &address, const QString &activationCode, const QString &name,
		const QString &label, bool allowFileFallback);
	Q_INVOKABLE void hostBeginPairing(const QString &label);
	Q_INVOKABLE void hostCancelPairing();
	Q_INVOKABLE void hostSetEnabled(bool enabled);
	Q_INVOKABLE void hostRefresh();
	Q_INVOKABLE void refreshDevices();
	Q_INVOKABLE void revokeDevice(const QString &deviceId);
	Q_INVOKABLE void refreshComputers();
	Q_INVOKABLE void refreshInstances(const QString &computerId);
	Q_INVOKABLE void selectRemoteSession(const QString &computerId, const QString &instanceId,
		const QString &sessionId);
	Q_INVOKABLE void subscribe(const QString &sessionId);
	Q_INVOKABLE void unsubscribe();
	Q_INVOKABLE void loadHistory(const QString &before, int limit);
	Q_INVOKABLE void sendAction(const QVariantMap &action);
	Q_INVOKABLE void requestControl(const QString &sessionId, const QVariantMap &action);
	Q_INVOKABLE void decideControl(const QString &sessionId, const QString &requestId, const QString &decision);
	Q_INVOKABLE void revokeControl(const QString &sessionId, const QString &grantId);
	Q_INVOKABLE void newSession(const QString &computerId, const QString &instanceId, const QString &sessionId);
	Q_INVOKABLE void loadUsage(const QString &computerId, const QString &instanceId, bool refresh);
	Q_INVOKABLE void loadStatistics(const QString &computerId, const QString &instanceId, const QString &range);
	Q_INVOKABLE void setSessionOpen(bool open);

signals:
	void stateChanged();
	void devicesChanged();
	void computersChanged();
	void instancesChanged();
	void sessionChanged();
	void historyChanged();
	void controlChanged();
	void pairingChanged();
	void usageChanged();
	void statisticsChanged();
	void settingsChanged();
	void hostSettingsChanged();
	void hostPairingChanged();
	void draftChanged();
	void errorOccurred(const QString &code, const QString &message);
	void operationFinished(const QString &id, bool ok, const QVariant &result);
	void eventReceived(const QString &name, const QVariantMap &data);

private:
	struct PendingCall {
		QString method;
		QVariantMap params;
	};

	QString sendRequest(const QString &method, const QVariantMap &params = {});
	void readStdout();
	void handleLine(const QByteArray &line);
	void handleEvent(const QString &name, const QVariantMap &data);
	void applyResult(const QString &id, const QString &method, const QVariantMap &params, const QVariant &result);
	void applyInstances(const QVariantList &instances);
	void sendNewSession(const QVariantMap &params);
	void flushPendingNewSession();
	void updateSelectedSession(const QVariantMap &data);
	void updateInstanceOpen(bool open);
	void refreshSelectedInstance();
	void clearRemoteSession();

	QProcess process_;
	QByteArray stdoutBuffer_;
	QHash<QString, PendingCall> pending_;
	RemoteMessageModel *messages_ = nullptr;
	quint64 nextRequest_ = 0;
	QString selectionPendingId_;
	QVariantMap pendingNewSession_;
	bool selectionReady_ = false;
	bool sessionSubscribed_ = false;
	bool ready_ = false;
	bool configured_ = false;
	bool connected_ = false;
	bool sessionOpen_ = false;
	bool canControl_ = false;
	bool controlOpenChanging_ = false;
	bool usageLoading_ = false;
	bool statisticsLoading_ = false;
	bool busy_ = false;
	QString identityName_;
	QString deviceId_;
	QString pairingCode_;
	QString pairingExpiresAt_;
	QString selectedComputerId_;
	QString selectedInstanceId_;
	QString selectedSessionId_;
	QString controlMode_ = QStringLiteral("read");
	QString draft_;
	QString status_;
	QString usageError_;
	QString statisticsError_;
	QString usageSourceId_;
	QString statisticsSourceId_;
	QString usageRequestSourceId_;
	QString statisticsRequestSourceId_;
	QString statisticsRange_;
	QString usageErrorSourceId_;
	QString statisticsErrorSourceId_;
	QString usagePendingId_;
	QString statisticsPendingId_;
	QString hostPairingCode_;
	qlonglong hostPairingExpiresAt_ = 0;
	QVariantList devices_;
	QVariantList computers_;
	QVariantList instances_;
	QVariantMap selectedSession_;
	QVariantMap usage_;
	QVariantMap statistics_;
	QVariantMap settings_;
	QVariantMap hostSettings_;
};
