#include "remote-client.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QStringList>
#include <QVector>

#include <algorithm>

namespace {

QVariantMap mapOf(const QVariant &value) {
	return value.toMap();
}

QVariantList listOf(const QVariant &value) {
	return value.toList();
}

QString textOf(const QVariantMap &block) {
	QString text = block.value(QStringLiteral("text")).toString();
	if (text.isEmpty()) text = block.value(QStringLiteral("summary")).toString();
	if (text.isEmpty()) text = block.value(QStringLiteral("intent")).toString();
	if (text.isEmpty()) text = block.value(QStringLiteral("editableText")).toString();
	return text;
}

QStringList stringsOf(const QVariant &value) {
	QStringList result;
	for (const QVariant &item : value.toList()) {
		const QString text = item.toString();
		if (!text.isEmpty()) result.append(text);
	}
	return result;
}

QString sessionKey(const QString &computerId, const QString &instanceId, const QString &sessionId) {
	return QStringLiteral("remote:%1:%2:%3").arg(computerId, instanceId, sessionId);
}

QString reportSourceKey(const QString &computerId, const QString &instanceId) {
	return QStringLiteral("remote:%1:%2").arg(computerId, instanceId);
}

} // namespace

class RemoteMessageModel final : public QAbstractListModel {
public:
	enum Role {
		KindRole = Qt::UserRole + 1,
		BodyRole,
		LabelRole,
	};

	explicit RemoteMessageModel(QObject *parent = nullptr) : QAbstractListModel(parent) {}

	int rowCount(const QModelIndex &parent = {}) const override {
		return parent.isValid() ? 0 : blocks_.size();
	}

	QVariant data(const QModelIndex &index, int role) const override {
		if (!index.isValid() || index.row() < 0 || index.row() >= blocks_.size()) return {};
		const QVariantMap &block = blocks_.at(index.row());
		switch (role) {
			case KindRole: return block.value(QStringLiteral("kind"));
			case BodyRole: return textOf(block);
			case LabelRole: {
				QString label = block.value(QStringLiteral("title")).toString();
				if (label.isEmpty()) label = block.value(QStringLiteral("toolName")).toString();
				if (label.isEmpty()) label = block.value(QStringLiteral("kind")).toString();
				return label;
			}
			default: return {};
		}
	}

	QHash<int, QByteArray> roleNames() const override {
		return {{KindRole, "kind"}, {BodyRole, "body"}, {LabelRole, "label"}};
	}

	void replace(const QVariantList &incoming) {
		QVector<QVariantMap> next;
		QHash<QString, int> indexes;
		for (const QVariant &value : incoming) {
			QVariantMap block = mapOf(value);
			const QString id = block.value(QStringLiteral("blockId")).toString();
			if (id.isEmpty()) continue;
			const auto found = indexes.constFind(id);
			if (found != indexes.cend()) {
				next[found.value()] = std::move(block);
				continue;
			}
			indexes.insert(id, next.size());
			next.append(std::move(block));
		}
		beginResetModel();
		blocks_ = std::move(next);
		indexes_ = std::move(indexes);
		endResetModel();
	}

	void merge(const QVariantList &incoming, const QStringList &removed = {}) {
		if (!removed.isEmpty()) {
			for (int row = blocks_.size() - 1; row >= 0; --row) {
				const QString id = blocks_.at(row).value(QStringLiteral("blockId")).toString();
				if (!removed.contains(id)) continue;
				beginRemoveRows({}, row, row);
				blocks_.removeAt(row);
				endRemoveRows();
			}
			rebuildIndex();
		}
		for (const QVariant &value : incoming) {
			QVariantMap block = mapOf(value);
			const QString id = block.value(QStringLiteral("blockId")).toString();
			if (id.isEmpty()) continue;
			const auto found = indexes_.constFind(id);
			if (found != indexes_.cend()) {
				const int row = found.value();
				blocks_[row] = std::move(block);
				emit dataChanged(index(row, 0), index(row, 0), {KindRole, BodyRole, LabelRole});
				continue;
			}
			const int row = blocks_.size();
			beginInsertRows({}, row, row);
			blocks_.append(std::move(block));
			indexes_.insert(id, row);
			endInsertRows();
		}
	}

	void prependHistory(const QVariantList &incoming) {
		QVector<QVariantMap> prepend;
		for (const QVariant &value : incoming) {
			QVariantMap block = mapOf(value);
			const QString id = block.value(QStringLiteral("blockId")).toString();
			if (id.isEmpty() || indexes_.contains(id)) continue;
			if (std::any_of(prepend.cbegin(), prepend.cend(), [&id](const QVariantMap &item) {
					return item.value(QStringLiteral("blockId")).toString() == id;
				}))
				continue;
			prepend.append(std::move(block));
		}
		if (prepend.isEmpty()) return;
		const int count = prepend.size();
		beginInsertRows({}, 0, count - 1);
		for (int index = prepend.size() - 1; index >= 0; --index) blocks_.prepend(std::move(prepend[index]));
		endInsertRows();
		rebuildIndex();
	}

	void clear() {
		if (blocks_.isEmpty()) return;
		beginResetModel();
		blocks_.clear();
		indexes_.clear();
		endResetModel();
	}

private:
	void rebuildIndex() {
		indexes_.clear();
		for (int row = 0; row < blocks_.size(); ++row)
			indexes_.insert(blocks_.at(row).value(QStringLiteral("blockId")).toString(), row);
	}

	QVector<QVariantMap> blocks_;
	QHash<QString, int> indexes_;
};

RemoteClient::RemoteClient(QObject *parent)
	: QObject(parent), messages_(new RemoteMessageModel(this)) {
	connect(&process_, &QProcess::readyReadStandardOutput, this, &RemoteClient::readStdout);
	connect(&process_, &QProcess::readyReadStandardError, this, [this] {
		process_.readAllStandardError();
	});
	connect(&process_, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
		if (error != QProcess::FailedToStart) return;
		ready_ = false;
		connected_ = false;
		emit stateChanged();
		emit errorOccurred(QStringLiteral("helper"), QStringLiteral("无法启动 OMP 远程助手，请检查 omp 命令是否可用。"));
	});
	connect(&process_, qOverload<int, QProcess::ExitStatus>(&QProcess::finished), this,
		[this](int, QProcess::ExitStatus) {
			ready_ = false;
			connected_ = false;
			pending_.clear();
			if (usageLoading_) {
				usageLoading_ = false;
				usageError_ = QStringLiteral("远程助手已停止");
				emit usageChanged();
			}
			if (statisticsLoading_) {
				statisticsLoading_ = false;
				statisticsError_ = QStringLiteral("远程助手已停止");
				emit statisticsChanged();
			}
			controlOpenChanging_ = false;
			emit controlChanged();
			emit stateChanged();
		});
}

RemoteClient::~RemoteClient() {
	stop();
}

bool RemoteClient::ready() const { return ready_; }
bool RemoteClient::configured() const { return configured_; }
bool RemoteClient::connected() const { return connected_; }
QString RemoteClient::identityName() const { return identityName_; }
QString RemoteClient::deviceId() const { return deviceId_; }
QString RemoteClient::pairingCode() const { return pairingCode_; }
QString RemoteClient::pairingExpiresAt() const { return pairingExpiresAt_; }
QVariantList RemoteClient::devices() const { return devices_; }
QVariantList RemoteClient::computers() const { return computers_; }
QVariantList RemoteClient::instances() const { return instances_; }
QVariantMap RemoteClient::selectedSession() const { return selectedSession_; }
bool RemoteClient::selectionReady() const { return selectionReady_; }
bool RemoteClient::sessionReady() const { return selectionReady_ && sessionSubscribed_; }
QString RemoteClient::selectedComputerId() const { return selectedComputerId_; }
QString RemoteClient::selectedInstanceId() const { return selectedInstanceId_; }
QString RemoteClient::selectedSessionId() const { return selectedSessionId_; }
QString RemoteClient::controlMode() const { return controlMode_; }
bool RemoteClient::sessionOpen() const { return sessionOpen_; }
bool RemoteClient::canControl() const { return canControl_; }
bool RemoteClient::controlOpenChanging() const { return controlOpenChanging_; }
QVariantMap RemoteClient::usage() const { return usage_; }
QVariantMap RemoteClient::statistics() const { return statistics_; }
bool RemoteClient::usageLoading() const { return usageLoading_; }
bool RemoteClient::statisticsLoading() const { return statisticsLoading_; }
QString RemoteClient::usageError() const { return usageError_; }
QString RemoteClient::statisticsError() const { return statisticsError_; }
QString RemoteClient::usageSourceId() const { return usageSourceId_; }
QString RemoteClient::statisticsSourceId() const { return statisticsSourceId_; }
QString RemoteClient::usageRequestSourceId() const { return usageRequestSourceId_; }
QString RemoteClient::statisticsRequestSourceId() const { return statisticsRequestSourceId_; }
QString RemoteClient::statisticsRange() const { return statisticsRange_; }
QString RemoteClient::usageErrorSourceId() const { return usageErrorSourceId_; }
QString RemoteClient::statisticsErrorSourceId() const { return statisticsErrorSourceId_; }
QVariantMap RemoteClient::settings() const { return settings_; }
QVariantMap RemoteClient::hostSettings() const { return hostSettings_; }
QString RemoteClient::hostPairingCode() const { return hostPairingCode_; }
qlonglong RemoteClient::hostPairingExpiresAt() const { return hostPairingExpiresAt_; }
QAbstractItemModel *RemoteClient::messages() const { return messages_; }
QString RemoteClient::draft() const { return draft_; }
bool RemoteClient::busy() const { return busy_; }
QString RemoteClient::status() const { return status_; }

void RemoteClient::setDraft(const QString &draft) {
	if (draft_ == draft) return;
	draft_ = draft;
	emit draftChanged();
}

void RemoteClient::start() {
	if (process_.state() != QProcess::NotRunning) return;
	stdoutBuffer_.clear();
	ready_ = false;
	process_.setProgram(QStringLiteral("omp"));
	process_.setArguments({QStringLiteral("__desktop-remote")});
	process_.start();
	emit stateChanged();
}

void RemoteClient::stop() {
	if (process_.state() == QProcess::NotRunning) return;
	process_.closeWriteChannel();
	process_.terminate();
	if (!process_.waitForFinished(400)) {
		process_.kill();
		process_.waitForFinished(1000);
	}
}

QString RemoteClient::sendRequest(const QString &method, const QVariantMap &params) {
	if (process_.state() != QProcess::Running) {
		emit errorOccurred(QStringLiteral("disconnected"), QStringLiteral("远程助手尚未连接。"));
		return {};
	}
	const QString id = QString::number(++nextRequest_);
	QJsonObject request{{QStringLiteral("id"), id}, {QStringLiteral("method"), method}};
	if (!params.isEmpty()) request.insert(QStringLiteral("params"), QJsonObject::fromVariantMap(params));
	QByteArray line = QJsonDocument(request).toJson(QJsonDocument::Compact);
	line.append('\n');
	if (process_.write(line) != line.size()) {
		emit errorOccurred(QStringLiteral("write"), QStringLiteral("无法发送远程请求。"));
		return {};
	}
	pending_.insert(id, {method, params});
	return id;
}

void RemoteClient::readStdout() {
	stdoutBuffer_.append(process_.readAllStandardOutput());
	for (;;) {
		const qsizetype newline = stdoutBuffer_.indexOf('\n');
		if (newline < 0) break;
		const QByteArray line = stdoutBuffer_.left(newline).trimmed();
		stdoutBuffer_.remove(0, newline + 1);
		if (line.isEmpty()) continue;
		handleLine(line);
	}
	if (stdoutBuffer_.size() > 8 * 1024 * 1024) {
		stdoutBuffer_.clear();
		emit errorOccurred(QStringLiteral("protocol"), QStringLiteral("远程助手输出超过限制。"));
	}
}

void RemoteClient::handleLine(const QByteArray &line) {
	QJsonParseError parseError;
	const QJsonDocument document = QJsonDocument::fromJson(line, &parseError);
	if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
		emit errorOccurred(QStringLiteral("protocol"), QStringLiteral("远程助手返回了无效的 JSON 消息。"));
		return;
	}
	const QJsonObject frame = document.object();
	const QString eventName = frame.value(QStringLiteral("event")).toString();
	if (!eventName.isEmpty()) {
		const QVariantMap data = frame.value(QStringLiteral("data")).toObject().toVariantMap();
		handleEvent(eventName, data);
		emit eventReceived(eventName, data);
		return;
	}
	const QString id = frame.value(QStringLiteral("id")).toString();
	auto it = pending_.find(id);
	if (id.isEmpty() || it == pending_.end()) return;
	const PendingCall pending = it.value();
	pending_.erase(it);
	bool ok = frame.value(QStringLiteral("ok")).toBool();
	QVariant result;
	if (frame.value(QStringLiteral("result")).isObject())
		result = frame.value(QStringLiteral("result")).toObject().toVariantMap();
	else if (frame.value(QStringLiteral("result")).isArray())
		result = frame.value(QStringLiteral("result")).toArray().toVariantList();
	else
		result = frame.value(QStringLiteral("result")).toVariant();
	const QVariantMap resultMap = result.toMap();
	const QVariantMap acknowledgement = resultMap.value(QStringLiteral("ack")).toMap();
	const bool rejectedAck = (resultMap.contains(QStringLiteral("accepted")) &&
		!resultMap.value(QStringLiteral("accepted")).toBool()) ||
		(acknowledgement.contains(QStringLiteral("accepted")) &&
			!acknowledgement.value(QStringLiteral("accepted")).toBool());
	if (ok && rejectedAck) ok = false;
	if (ok) {
		applyResult(id, pending.method, pending.params, result);
	} else {
		if (pending.method == QLatin1String("selectRemoteSession") && id == selectionPendingId_) {
			selectionPendingId_.clear();
			selectionReady_ = false;
			pendingNewSession_.clear();
		}
		if (pending.method == QLatin1String("report")) {
			const QString report = pending.params.value(QStringLiteral("report")).toString();
			const QJsonObject error = frame.value(QStringLiteral("error")).toObject();
			QString message = error.value(QStringLiteral("message")).toString();
			if (message.isEmpty()) message = resultMap.value(QStringLiteral("message")).toString();
			if (message.isEmpty()) message = QStringLiteral("远程报表读取失败");
			if (report == QLatin1String("usage") && id == usagePendingId_) {
				usageLoading_ = false;
				usageError_ = message;
				usageErrorSourceId_ = usageRequestSourceId_;
				emit usageChanged();
			} else if (report != QLatin1String("usage") && id == statisticsPendingId_) {
				statisticsLoading_ = false;
				statisticsError_ = message;
				statisticsErrorSourceId_ = statisticsRequestSourceId_;
				emit statisticsChanged();
			}
		}
		if (pending.method == QLatin1String("setSessionOpen")) {
			controlOpenChanging_ = false;
			emit controlChanged();
		}
		const QJsonObject error = frame.value(QStringLiteral("error")).toObject();
		QString code = error.value(QStringLiteral("code")).toString();
		QString message = error.value(QStringLiteral("message")).toString();
		if (code.isEmpty()) code = resultMap.value(QStringLiteral("code")).toString();
		if (message.isEmpty()) message = resultMap.value(QStringLiteral("message")).toString();
		if (code.isEmpty()) code = QStringLiteral("remote");
		if (message.isEmpty()) message = QStringLiteral("远程请求失败");
		emit errorOccurred(code, message);
	}
	emit operationFinished(id, ok, result);
}

void RemoteClient::handleEvent(const QString &name, const QVariantMap &data) {
	if (name == QLatin1String("ready")) {
		ready_ = true;
		configured_ = data.value(QStringLiteral("configured")).toBool();
		connected_ = data.value(QStringLiteral("connected")).toBool();
		identityName_ = data.value(QStringLiteral("identity")).toString();
		if (identityName_.isEmpty()) identityName_ = data.value(QStringLiteral("identityName")).toString();
		deviceId_ = data.value(QStringLiteral("deviceId")).toString();
		settings_ = data.value(QStringLiteral("settings")).toMap();
		hostSettings_ = data.value(QStringLiteral("hostSettings")).toMap();
		if (data.contains(QStringLiteral("computers"))) computers_ = listOf(data.value(QStringLiteral("computers")));
		if (data.contains(QStringLiteral("devices"))) devices_ = listOf(data.value(QStringLiteral("devices")));
		emit stateChanged();
		emit settingsChanged();
		emit hostSettingsChanged();
		emit computersChanged();
		emit devicesChanged();
		if (configured_) {
			refreshDevices();
			refreshComputers();
			refreshInstances({});
		}
		return;
	}
	if (name == QLatin1String("devicesChanged")) {
		devices_ = data.value(QStringLiteral("devices")).toList();
		emit devicesChanged();
		return;
	}
	if (name == QLatin1String("computersChanged")) {
		computers_ = data.value(QStringLiteral("computers")).toList();
		emit computersChanged();
		return;
	}
	if (name == QLatin1String("instancesChanged")) {
		applyInstances(data.value(QStringLiteral("instances")).toList());
		return;
	}
	if (name == QLatin1String("session")) {
		if (data.value(QStringLiteral("computerId")).toString() != selectedComputerId_ ||
			data.value(QStringLiteral("instanceId")).toString() != selectedInstanceId_ ||
			data.value(QStringLiteral("sessionId")).toString() != selectedSessionId_)
			return;
		updateSelectedSession(data.value(QStringLiteral("payload")).toMap());
		return;
	}
	if (name == QLatin1String("history")) {
		if (data.value(QStringLiteral("computerId")).toString() != selectedComputerId_ ||
			data.value(QStringLiteral("instanceId")).toString() != selectedInstanceId_ ||
			data.value(QStringLiteral("sessionId")).toString() != selectedSessionId_)
			return;
		messages_->prependHistory(data.value(QStringLiteral("blocks")).toList());
		selectedSession_.insert(QStringLiteral("before"), data.value(QStringLiteral("before")));
		emit historyChanged();
		return;
	}
	if (name == QLatin1String("pairingChanged")) {
		pairingCode_ = data.value(QStringLiteral("code")).toString();
		pairingExpiresAt_ = data.value(QStringLiteral("expiresAt")).toString();
		emit pairingChanged();
		return;
	}
	if (name == QLatin1String("hostSettingsChanged")) {
		hostSettings_ = data.value(QStringLiteral("hostSettings")).toMap();
		emit hostSettingsChanged();
		return;
	}
	if (name == QLatin1String("hostPairingChanged")) {
		hostPairingCode_ = data.value(QStringLiteral("code")).toString();
		hostPairingExpiresAt_ = data.value(QStringLiteral("expiresAt")).toLongLong();
		emit hostPairingChanged();
		return;
	}
	if (name == QLatin1String("controlChanged")) {
		if (data.value(QStringLiteral("computerId")).toString() != selectedComputerId_ ||
			data.value(QStringLiteral("instanceId")).toString() != selectedInstanceId_ ||
			data.value(QStringLiteral("sessionId")).toString() != selectedSessionId_)
			return;
		if (data.contains(QStringLiteral("controlMode")))
			controlMode_ = data.value(QStringLiteral("controlMode")).toString();
		if (data.contains(QStringLiteral("canControl")))
			canControl_ = data.value(QStringLiteral("canControl")).toBool();
		if (data.contains(QStringLiteral("sessionOpen")))
			sessionOpen_ = data.value(QStringLiteral("sessionOpen")).toBool();
		controlOpenChanging_ = false;
		updateInstanceOpen(sessionOpen_);
		if (data.contains(QStringLiteral("rights")))
			selectedSession_.insert(QStringLiteral("rights"), data.value(QStringLiteral("rights")));
		selectedSession_.insert(QStringLiteral("controlOpen"), sessionOpen_);
		emit controlChanged();
		emit sessionChanged();
		return;
	}
	if (name == QLatin1String("sessionChanged")) {
		const QVariantMap selected = data.value(QStringLiteral("selectedSession")).toMap();
		if (selected.isEmpty() &&
			data.value(QStringLiteral("computerId")).toString() == selectedComputerId_ &&
			data.value(QStringLiteral("instanceId")).toString() == selectedInstanceId_ &&
			data.value(QStringLiteral("sessionId")).toString() == selectedSessionId_ &&
			!selectedSessionId_.isEmpty()) {
			clearRemoteSession();
			return;
		}
		if (!selected.isEmpty() && selected.value(QStringLiteral("computerId")).toString() == selectedComputerId_ &&
			selected.value(QStringLiteral("instanceId")).toString() == selectedInstanceId_ &&
			selected.value(QStringLiteral("sessionId")).toString() == selectedSessionId_)
			updateSelectedSession(selected);
		return;
	}
	if (name == QLatin1String("stateChanged")) {
		const bool wasConnected = connected_;
		if (data.contains(QStringLiteral("configured")))
			configured_ = data.value(QStringLiteral("configured")).toBool();
		if (data.contains(QStringLiteral("connected")))
			connected_ = data.value(QStringLiteral("connected")).toBool();
		if (data.contains(QStringLiteral("identityName")))
			identityName_ = data.value(QStringLiteral("identityName")).toString();
		if (data.contains(QStringLiteral("deviceId")))
			deviceId_ = data.value(QStringLiteral("deviceId")).toString();
		if (wasConnected && !connected_) {
			selectionReady_ = false;
			sessionSubscribed_ = false;
			selectionPendingId_.clear();
			pendingNewSession_.clear();
			canControl_ = false;
			sessionOpen_ = false;
			controlOpenChanging_ = false;
			controlMode_ = QStringLiteral("read");
			selectedSession_.remove(QStringLiteral("rights"));
			selectedSession_.insert(QStringLiteral("controlOpen"), false);
			emit controlChanged();
			emit sessionChanged();
		}
		emit stateChanged();
		return;
	}
	if (name == QLatin1String("errorOccurred")) {
		QString code = data.value(QStringLiteral("code")).toString();
		QString message = data.value(QStringLiteral("message")).toString();
		if (code.isEmpty()) code = QStringLiteral("remote");
		if (message.isEmpty()) message = QStringLiteral("远程请求失败");
		emit errorOccurred(code, message);
		return;
	}
	if (name == QLatin1String("settings")) {
		settings_ = data;
		if (data.contains(QStringLiteral("configured")))
			configured_ = data.value(QStringLiteral("configured")).toBool();
		emit settingsChanged();
		emit stateChanged();
		return;
	}
	if (name == QLatin1String("state")) {
		if (data.contains(QStringLiteral("connected")))
			connected_ = data.value(QStringLiteral("connected")).toBool();
		if (data.contains(QStringLiteral("configured"))) configured_ = data.value(QStringLiteral("configured")).toBool();
		emit stateChanged();
		return;
	}
}

void RemoteClient::applyResult(const QString &id, const QString &method, const QVariantMap &params, const QVariant &result) {
	const QVariantMap resultMap = mapOf(result);
	if (method == QLatin1String("send")) {
		const QVariantMap action = params.value(QStringLiteral("action")).toMap();
		const QVariantMap ask = selectedSession_.value(QStringLiteral("ask")).toMap();
		const bool sameTarget = params.value(QStringLiteral("computerId")).toString() == selectedComputerId_ &&
			params.value(QStringLiteral("instanceId")).toString() == selectedInstanceId_ &&
			params.value(QStringLiteral("sessionId")).toString() == selectedSessionId_;
		if (sameTarget && action.value(QStringLiteral("kind")).toString() == QLatin1String("ask") &&
			!ask.isEmpty() && action.value(QStringLiteral("askId")).toString() ==
				ask.value(QStringLiteral("askId")).toString()) {
			selectedSession_.remove(QStringLiteral("ask"));
			emit sessionChanged();
		}
		return;
	}
	if (method == QLatin1String("setup")) {
		configured_ = !resultMap.contains(QStringLiteral("configured")) ||
			resultMap.value(QStringLiteral("configured")).toBool();
		settings_ = resultMap.value(QStringLiteral("settings")).toMap();
		emit stateChanged();
		emit settingsChanged();
		refreshDevices();
		refreshComputers();
		refreshInstances({});
		return;
	}
	if (method == QLatin1String("hostSetup")) {
		hostSettings_ = resultMap.value(QStringLiteral("hostSettings")).toMap();
		emit hostSettingsChanged();
		const QVariantMap pairing = resultMap.value(QStringLiteral("pairing")).toMap();
		if (!pairing.isEmpty()) {
			hostPairingCode_ = pairing.value(QStringLiteral("code")).toString();
			hostPairingExpiresAt_ = pairing.value(QStringLiteral("expiresAt")).toLongLong();
			emit hostPairingChanged();
		}
		return;
	}
	if (method == QLatin1String("hostBeginPairing")) {
		hostPairingCode_ = resultMap.value(QStringLiteral("code")).toString();
		hostPairingExpiresAt_ = resultMap.value(QStringLiteral("expiresAt")).toLongLong();
		emit hostPairingChanged();
		return;
	}
	if (method == QLatin1String("hostCancelPairing")) {
		hostPairingCode_.clear();
		hostPairingExpiresAt_ = 0;
		emit hostPairingChanged();
		return;
	}
	if (method == QLatin1String("hostSetEnabled") || method == QLatin1String("hostRefresh")) {
		hostSettings_ = resultMap.value(QStringLiteral("hostSettings")).toMap();
		emit hostSettingsChanged();
		return;
	}
	if (method == QLatin1String("pair")) {
		pairingCode_ = resultMap.value(QStringLiteral("code")).toString();
		pairingExpiresAt_ = resultMap.value(QStringLiteral("expiresAt")).toString();
		emit pairingChanged();
		return;
	}
	if (method == QLatin1String("cancelPairing")) {
		pairingCode_.clear();
		pairingExpiresAt_.clear();
		emit pairingChanged();
		return;
	}
	if (method == QLatin1String("setEnabled")) {
		settings_.insert(QStringLiteral("enabled"), params.value(QStringLiteral("enabled")));
		emit settingsChanged();
		return;
	}
	if (method == QLatin1String("revokeDevice")) {
		refreshDevices();
		return;
	}
	if (method == QLatin1String("devices")) {
		devices_ = result.toList();
		if (devices_.isEmpty() && resultMap.contains(QStringLiteral("devices")))
			devices_ = resultMap.value(QStringLiteral("devices")).toList();
		emit devicesChanged();
		return;
	}
	if (method == QLatin1String("computers")) {
		computers_ = result.toList();
		if (computers_.isEmpty() && resultMap.contains(QStringLiteral("computers")))
			computers_ = resultMap.value(QStringLiteral("computers")).toList();
		emit computersChanged();
		return;
	}
	if (method == QLatin1String("instances")) {
		QVariantList received = result.toList();
		if (received.isEmpty() && resultMap.contains(QStringLiteral("instances")))
			received = resultMap.value(QStringLiteral("instances")).toList();
		applyInstances(received);
		return;
	}
	if (method == QLatin1String("subscribe")) {
		if (params.value(QStringLiteral("computerId")).toString() != selectedComputerId_ ||
			params.value(QStringLiteral("instanceId")).toString() != selectedInstanceId_ ||
			params.value(QStringLiteral("sessionId")).toString() != selectedSessionId_)
			return;
		updateSelectedSession(resultMap);
		return;
	}
	if (method == QLatin1String("selectRemoteSession")) {
		if (id != selectionPendingId_ ||
			params.value(QStringLiteral("computerId")).toString() != selectedComputerId_ ||
			params.value(QStringLiteral("instanceId")).toString() != selectedInstanceId_ ||
			params.value(QStringLiteral("sessionId")).toString() != selectedSessionId_)
			return;
		selectionPendingId_.clear();
		selectionReady_ = true;
		emit sessionChanged();
		subscribe(selectedSessionId_);
		flushPendingNewSession();
		return;
	}
	if (method == QLatin1String("history")) {
		if (params.value(QStringLiteral("computerId")).toString() == selectedComputerId_ &&
			params.value(QStringLiteral("instanceId")).toString() == selectedInstanceId_ &&
			params.value(QStringLiteral("sessionId")).toString() == selectedSessionId_ &&
			resultMap.value(QStringLiteral("sessionId")).toString() == selectedSessionId_) {
			messages_->prependHistory(resultMap.value(QStringLiteral("blocks")).toList());
			selectedSession_.insert(QStringLiteral("before"), resultMap.value(QStringLiteral("before")));
		}
		emit historyChanged();
		return;
	}
	if (method == QLatin1String("report")) {
		const QString report = params.value(QStringLiteral("report")).toString();
		const QVariantMap reportData = resultMap;
		if (report == QLatin1String("usage") && id == usagePendingId_) {
			usage_ = reportData;
			usageLoading_ = false;
			usageError_.clear();
			usageErrorSourceId_.clear();
			usageSourceId_ = usageRequestSourceId_;
			emit usageChanged();
		} else if ((report == QLatin1String("dashboard") || report == QLatin1String("statistics")) &&
			id == statisticsPendingId_) {
			statistics_ = reportData;
			statisticsLoading_ = false;
			statisticsError_.clear();
			statisticsErrorSourceId_.clear();
			statisticsSourceId_ = statisticsRequestSourceId_;
			statisticsRange_ = params.value(QStringLiteral("range")).toString();
			if (statisticsRange_.isEmpty()) statisticsRange_ = QStringLiteral("24h");
			emit statisticsChanged();
		}
		return;
	}
	if (method == QLatin1String("newSession")) {
		refreshInstances(params.value(QStringLiteral("computerId")).toString());
		return;
	}
}

void RemoteClient::applyInstances(const QVariantList &instances) {
	QVariantList normalized;
	normalized.reserve(instances.size());
	for (const QVariant &value : instances) {
		QVariantMap instance = mapOf(value);
		const QString computerId = instance.value(QStringLiteral("computerId")).toString();
		const QString instanceId = instance.value(QStringLiteral("instanceId")).toString();
		const QVariantMap statusMap = instance.value(QStringLiteral("status")).toMap();
		const QString sessionId = instance.value(QStringLiteral("sessionId")).toString().isEmpty()
			? statusMap.value(QStringLiteral("sessionId")).toString()
			: instance.value(QStringLiteral("sessionId")).toString();
		instance.insert(QStringLiteral("sessionId"), sessionId);
		instance.insert(QStringLiteral("key"), sessionKey(computerId, instanceId, sessionId));
		instance.insert(QStringLiteral("source"), QStringLiteral("remote"));
		if (instance.value(QStringLiteral("title")).toString().isEmpty())
			instance.insert(QStringLiteral("title"), statusMap.value(QStringLiteral("title")));
		if (instance.value(QStringLiteral("project")).toString().isEmpty())
			instance.insert(QStringLiteral("project"), statusMap.value(QStringLiteral("project")));
		if (instance.value(QStringLiteral("state")).toString().isEmpty())
			instance.insert(QStringLiteral("state"), statusMap.value(QStringLiteral("state")));
		if (!instance.contains(QStringLiteral("controlOpen")) && statusMap.contains(QStringLiteral("controlOpen")))
			instance.insert(QStringLiteral("controlOpen"), statusMap.value(QStringLiteral("controlOpen")));
		normalized.append(instance);
	}
	instances_ = std::move(normalized);
	refreshSelectedInstance();
	emit instancesChanged();
}

void RemoteClient::refreshSelectedInstance() {
	if (selectedComputerId_.isEmpty() || selectedInstanceId_.isEmpty()) return;
	for (const QVariant &value : instances_) {
		const QVariantMap instance = value.toMap();
		if (instance.value(QStringLiteral("computerId")).toString() != selectedComputerId_ ||
			instance.value(QStringLiteral("instanceId")).toString() != selectedInstanceId_)
			continue;
		const QVariantMap statusMap = instance.value(QStringLiteral("status")).toMap();
		if (!statusMap.isEmpty()) selectedSession_.insert(QStringLiteral("status"), statusMap);
		for (const QString &key : {QStringLiteral("title"), QStringLiteral("project"), QStringLiteral("state"),
				QStringLiteral("online"), QStringLiteral("controlOpen")})
			if (instance.contains(key)) selectedSession_.insert(key, instance.value(key));
		if (instance.contains(QStringLiteral("controlOpen"))) {
			sessionOpen_ = instance.value(QStringLiteral("controlOpen")).toBool();
			emit controlChanged();
		}
		const QString mode = instance.value(QStringLiteral("controlMode")).toString();
		if (!mode.isEmpty()) controlMode_ = mode;
		canControl_ = controlMode_ == QLatin1String("owner") || controlMode_ == QLatin1String("control");
		const QString nextStatus = selectedSession_.value(QStringLiteral("state")).toString();
		if (!nextStatus.isEmpty()) status_ = nextStatus;
		busy_ = status_ == QLatin1String("working");
		emit sessionChanged();
		return;
	}
}

void RemoteClient::updateInstanceOpen(bool open) {
	for (int index = 0; index < instances_.size(); ++index) {
		QVariantMap instance = instances_.at(index).toMap();
		if (instance.value(QStringLiteral("computerId")).toString() != selectedComputerId_ ||
			instance.value(QStringLiteral("instanceId")).toString() != selectedInstanceId_)
			continue;
		instance.insert(QStringLiteral("controlOpen"), open);
		QVariantMap statusMap = instance.value(QStringLiteral("status")).toMap();
		statusMap.insert(QStringLiteral("controlOpen"), open);
		instance.insert(QStringLiteral("status"), statusMap);
		instances_[index] = instance;
		emit instancesChanged();
		return;
	}
}

void RemoteClient::updateSelectedSession(const QVariantMap &data) {
	if (data.value(QStringLiteral("sessionId")).toString() != selectedSessionId_ || selectedSessionId_.isEmpty())
		return;
	const QString type = data.value(QStringLiteral("type")).toString();
	if (type == QLatin1String("snapshot") || type == QLatin1String("subscribed")) {
		selectionReady_ = true;
		sessionSubscribed_ = true;
		if (data.contains(QStringLiteral("blocks"))) messages_->replace(data.value(QStringLiteral("blocks")).toList());
	} else if (type == QLatin1String("delta")) {
		messages_->merge(data.value(QStringLiteral("blocks")).toList(),
			stringsOf(data.value(QStringLiteral("remove"))));
	} else if (type == QLatin1String("history")) {
		messages_->prependHistory(data.value(QStringLiteral("blocks")).toList());
		selectedSession_.insert(QStringLiteral("before"), data.value(QStringLiteral("before")));
		emit historyChanged();
	}
	if (data.contains(QStringLiteral("status"))) {
		const QVariantMap statusMap = data.value(QStringLiteral("status")).toMap();
		selectedSession_.insert(QStringLiteral("status"), statusMap);
		for (const QString &key : {QStringLiteral("state"), QStringLiteral("project"), QStringLiteral("title"),
				QStringLiteral("contextUsed"), QStringLiteral("contextLimit"), QStringLiteral("tokenRate")})
			if (statusMap.contains(key)) selectedSession_.insert(key, statusMap.value(key));
		const QString nextStatus = statusMap.value(QStringLiteral("state")).toString();
		if (!nextStatus.isEmpty()) status_ = nextStatus;
		busy_ = status_ == QLatin1String("working");
	}
	if (data.contains(QStringLiteral("rights"))) selectedSession_.insert(QStringLiteral("rights"), data.value(QStringLiteral("rights")));
	if (data.contains(QStringLiteral("ask")))
		selectedSession_.insert(QStringLiteral("ask"), data.value(QStringLiteral("ask")));
	else if (type == QLatin1String("snapshot") || type == QLatin1String("subscribed"))
		selectedSession_.remove(QStringLiteral("ask"));
	if (data.contains(QStringLiteral("controlRequests")))
		selectedSession_.insert(QStringLiteral("controlRequests"), data.value(QStringLiteral("controlRequests")));
	if (type == QLatin1String("control_request") && data.contains(QStringLiteral("request"))) {
		QVariantList requests = selectedSession_.value(QStringLiteral("controlRequests")).toList();
		requests.append(data.value(QStringLiteral("request")));
		selectedSession_.insert(QStringLiteral("controlRequests"), requests);
	}
	if (type == QLatin1String("control_decision")) {
		const QString requestId = data.value(QStringLiteral("requestId")).toString();
		QVariantList requests;
		for (const QVariant &value : selectedSession_.value(QStringLiteral("controlRequests")).toList()) {
			const QVariantMap request = value.toMap();
			if (request.value(QStringLiteral("requestId")).toString() != requestId &&
				request.value(QStringLiteral("id")).toString() != requestId)
				requests.append(value);
		}
		selectedSession_.insert(QStringLiteral("controlRequests"), requests);
	}
	if (data.contains(QStringLiteral("controlOpen")) || data.contains(QStringLiteral("open"))) {
		sessionOpen_ = data.value(data.contains(QStringLiteral("controlOpen"))
			? QStringLiteral("controlOpen") : QStringLiteral("open")).toBool();
		controlOpenChanging_ = false;
		selectedSession_.insert(QStringLiteral("controlOpen"), sessionOpen_);
		updateInstanceOpen(sessionOpen_);
	}
	if (data.contains(QStringLiteral("controlMode"))) controlMode_ = data.value(QStringLiteral("controlMode")).toString();
	const QVariantMap rights = data.value(QStringLiteral("rights")).toMap();
	if (!data.contains(QStringLiteral("controlMode")) && !rights.isEmpty()) {
		const QString rightsMode = rights.value(QStringLiteral("controlMode"),
			rights.value(QStringLiteral("mode"))).toString();
		if (!rightsMode.isEmpty()) controlMode_ = rightsMode;
	}
	if (controlMode_.isEmpty()) controlMode_ = QStringLiteral("read");
	canControl_ = controlMode_ == QLatin1String("owner") || controlMode_ == QLatin1String("control") ||
		rights.value(QStringLiteral("canControl")).toBool();
	if (data.contains(QStringLiteral("controlOpen")) || data.contains(QStringLiteral("open")) ||
		data.contains(QStringLiteral("rights")) ||
		data.contains(QStringLiteral("controlMode")))
		emit controlChanged();
	emit sessionChanged();
	flushPendingNewSession();
}

void RemoteClient::clearRemoteSession() {
	selectedComputerId_.clear();
	selectedInstanceId_.clear();
	selectedSessionId_.clear();
	selectedSession_.clear();
	selectionReady_ = false;
	sessionSubscribed_ = false;
	controlMode_ = QStringLiteral("read");
	sessionOpen_ = false;
	canControl_ = false;
	busy_ = false;
	status_.clear();
	draft_.clear();
	messages_->clear();
	emit draftChanged();
	emit sessionChanged();
	emit controlChanged();
}

void RemoteClient::setup(const QString &address, const QString &activationCode, const QString &name,
	const QString &label, bool allowFileFallback) {
	sendRequest(QStringLiteral("setup"), {{QStringLiteral("address"), address},
		{QStringLiteral("activationCode"), activationCode}, {QStringLiteral("name"), name},
		{QStringLiteral("label"), label}, {QStringLiteral("allowFileFallback"), allowFileFallback}});
}

void RemoteClient::beginPairing(const QString &label) {
	sendRequest(QStringLiteral("pair"), {{QStringLiteral("label"), label}});
}

void RemoteClient::cancelPairing() { sendRequest(QStringLiteral("cancelPairing")); }
void RemoteClient::setEnabled(bool enabled) { sendRequest(QStringLiteral("setEnabled"), {{QStringLiteral("enabled"), enabled}}); }
void RemoteClient::hostSetup(const QString &address, const QString &activationCode, const QString &name,
	const QString &label, bool allowFileFallback) {
	sendRequest(QStringLiteral("hostSetup"), {{QStringLiteral("address"), address},
		{QStringLiteral("activationCode"), activationCode}, {QStringLiteral("name"), name},
		{QStringLiteral("label"), label}, {QStringLiteral("allowFileFallback"), allowFileFallback}});
}
void RemoteClient::hostBeginPairing(const QString &label) {
	sendRequest(QStringLiteral("hostBeginPairing"), {{QStringLiteral("label"), label}});
}
void RemoteClient::hostCancelPairing() { sendRequest(QStringLiteral("hostCancelPairing")); }
void RemoteClient::hostSetEnabled(bool enabled) {
	sendRequest(QStringLiteral("hostSetEnabled"), {{QStringLiteral("enabled"), enabled}});
}
void RemoteClient::hostRefresh() { sendRequest(QStringLiteral("hostRefresh")); }
void RemoteClient::refreshDevices() { sendRequest(QStringLiteral("devices")); }
void RemoteClient::revokeDevice(const QString &id) { sendRequest(QStringLiteral("revokeDevice"), {{QStringLiteral("deviceId"), id}}); }
void RemoteClient::refreshComputers() { sendRequest(QStringLiteral("computers")); }
void RemoteClient::refreshInstances(const QString &computerId) {
	sendRequest(QStringLiteral("instances"), {{QStringLiteral("computerId"), computerId}});
}

void RemoteClient::selectRemoteSession(const QString &computerId, const QString &instanceId, const QString &sessionId) {
	if (!ready_ || !connected_ || computerId.isEmpty() || instanceId.isEmpty() || sessionId.isEmpty()) return;
	if (!selectedSessionId_.isEmpty()) unsubscribe();
	clearRemoteSession();
	selectionReady_ = false;
	sessionSubscribed_ = false;
	selectionPendingId_.clear();
	pendingNewSession_.clear();
	selectedComputerId_ = computerId;
	selectedInstanceId_ = instanceId;
	selectedSessionId_ = sessionId;
	selectedSession_ = {{QStringLiteral("key"), sessionKey(computerId, instanceId, sessionId)},
		{QStringLiteral("source"), QStringLiteral("remote")}, {QStringLiteral("computerId"), computerId},
		{QStringLiteral("instanceId"), instanceId}, {QStringLiteral("sessionId"), sessionId}};
	refreshSelectedInstance();
	emit sessionChanged();
	selectionPendingId_ = sendRequest(QStringLiteral("selectRemoteSession"),
		{{QStringLiteral("computerId"), computerId}, {QStringLiteral("instanceId"), instanceId},
		 {QStringLiteral("sessionId"), sessionId}});
}

void RemoteClient::subscribe(const QString &sessionId) {
	if (!selectionReady_ || sessionId.isEmpty() || sessionId != selectedSessionId_) return;
	sendRequest(QStringLiteral("subscribe"), {{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), sessionId}});
}

void RemoteClient::unsubscribe() {
	if (selectedComputerId_.isEmpty() || selectedInstanceId_.isEmpty() || selectedSessionId_.isEmpty()) return;
	sendRequest(QStringLiteral("unsubscribe"), {{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), selectedSessionId_}});
}

void RemoteClient::loadHistory(const QString &before, int limit) {
	if (!sessionReady() || selectedSessionId_.isEmpty()) return;
	QVariantMap params{{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), selectedSessionId_},
		{QStringLiteral("limit"), qBound(1, limit, 256)}};
	if (!before.isEmpty()) params.insert(QStringLiteral("before"), before);
	sendRequest(QStringLiteral("history"), params);
}

void RemoteClient::sendAction(const QVariantMap &action) {
	if (!sessionReady() || selectedSessionId_.isEmpty() || !canControl_) return;
	sendRequest(QStringLiteral("send"), {{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), selectedSessionId_},
		{QStringLiteral("action"), action}});
}

void RemoteClient::requestControl(const QString &sessionId, const QVariantMap &action) {
	if (!sessionReady() || sessionId.isEmpty() || selectedSessionId_ != sessionId) {
		emit errorOccurred(QStringLiteral("stale_selection"), QStringLiteral("远程会话已切换，未发送控制请求。"));
		return;
	}
	const QString actionKind = action.value(QStringLiteral("kind")).toString();
	if (actionKind.isEmpty()) return;
	sendRequest(QStringLiteral("requestControl"), {{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), sessionId},
		{QStringLiteral("action"), actionKind}});
}

void RemoteClient::decideControl(const QString &sessionId, const QString &requestId, const QString &decision) {
	if (!sessionReady() || sessionId.isEmpty() || selectedSessionId_ != sessionId || requestId.isEmpty()) {
		emit errorOccurred(QStringLiteral("stale_selection"), QStringLiteral("远程会话已切换，未处理控制请求。"));
		return;
	}
	sendRequest(QStringLiteral("decideControl"), {{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), sessionId},
		{QStringLiteral("requestId"), requestId}, {QStringLiteral("decision"), decision}});
}

void RemoteClient::revokeControl(const QString &sessionId, const QString &grantId) {
	if (!sessionReady() || sessionId.isEmpty() || selectedSessionId_ != sessionId || grantId.isEmpty()) {
		emit errorOccurred(QStringLiteral("stale_selection"), QStringLiteral("远程会话已切换，未撤销控制权。"));
		return;
	}
	sendRequest(QStringLiteral("revokeControl"), {{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), sessionId},
		{QStringLiteral("grantId"), grantId}});
}

void RemoteClient::sendNewSession(const QVariantMap &params) {
	sendRequest(QStringLiteral("newSession"), params);
}

void RemoteClient::flushPendingNewSession() {
	if (!sessionReady() || pendingNewSession_.isEmpty()) return;
	const QVariantMap pending = pendingNewSession_;
	pendingNewSession_.clear();
	sendNewSession(pending);
}

void RemoteClient::newSession(const QString &computerId, const QString &instanceId, const QString &sessionId) {
	if (!connected_ || computerId.isEmpty() || instanceId.isEmpty() || sessionId.isEmpty() ||
		computerId != selectedComputerId_ || instanceId != selectedInstanceId_ || sessionId != selectedSessionId_) {
		emit errorOccurred(QStringLiteral("stale_selection"), QStringLiteral("远程会话已切换，未创建新会话。"));
		return;
	}
	const QVariantMap params{{QStringLiteral("computerId"), computerId},
		{QStringLiteral("instanceId"), instanceId}, {QStringLiteral("sessionId"), sessionId}};
	if (!sessionReady()) {
		if (!selectionPendingId_.isEmpty() || selectionReady_) pendingNewSession_ = params;
		return;
	}
	sendNewSession(params);
}

void RemoteClient::loadUsage(const QString &computerId, const QString &instanceId, bool refresh) {
	usageLoading_ = true;
	usageError_.clear();
	usageErrorSourceId_.clear();
	usageRequestSourceId_ = reportSourceKey(computerId, instanceId);
	emit usageChanged();
	usagePendingId_ = sendRequest(QStringLiteral("report"), {{QStringLiteral("computerId"), computerId},
		{QStringLiteral("instanceId"), instanceId}, {QStringLiteral("report"), QStringLiteral("usage")},
		{QStringLiteral("refresh"), refresh}});
	if (usagePendingId_.isEmpty()) {
		usageLoading_ = false;
		usageError_ = QStringLiteral("远程连接未就绪");
		usageErrorSourceId_ = usageRequestSourceId_;
		emit usageChanged();
	}
}

void RemoteClient::loadStatistics(const QString &computerId, const QString &instanceId, const QString &range) {
	statisticsLoading_ = true;
	statisticsError_.clear();
	statisticsErrorSourceId_.clear();
	statisticsRequestSourceId_ = reportSourceKey(computerId, instanceId);
	emit statisticsChanged();
	statisticsPendingId_ = sendRequest(QStringLiteral("report"), {{QStringLiteral("computerId"), computerId},
		{QStringLiteral("instanceId"), instanceId}, {QStringLiteral("report"), QStringLiteral("dashboard")},
		{QStringLiteral("range"), range}});
	if (statisticsPendingId_.isEmpty()) {
		statisticsLoading_ = false;
		statisticsError_ = QStringLiteral("远程连接未就绪");
		statisticsErrorSourceId_ = statisticsRequestSourceId_;
		emit statisticsChanged();
	}
}

void RemoteClient::setSessionOpen(bool open) {
	if (!sessionReady() || !connected_ || selectedSessionId_.isEmpty() || controlMode_ != QLatin1String("owner")) return;
	controlOpenChanging_ = true;
	emit controlChanged();
	const QString id = sendRequest(QStringLiteral("setSessionOpen"), {{QStringLiteral("computerId"), selectedComputerId_},
		{QStringLiteral("instanceId"), selectedInstanceId_}, {QStringLiteral("sessionId"), selectedSessionId_},
		{QStringLiteral("open"), open}});
	if (id.isEmpty()) {
		controlOpenChanging_ = false;
		emit controlChanged();
	}
}
