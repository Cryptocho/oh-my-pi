#include "workspace.h"
#include "remote-client.h"

#include <QDir>
#include <QFileInfo>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QProcess>
#include <QQueue>
#include <QRegularExpression>
#include <QTimer>
#include <QUuid>
#include <QStringList>
#include <QVariantList>
#include <QVector>

#include <algorithm>
#include <memory>
#include <vector>

namespace WorkspacePrivate {

enum SessionRole {
	SessionTitleRole = Qt::UserRole + 1,
	SessionFolderRole,
	SessionStatusRole,
	SessionOpenRole,
};

struct SessionRow {
	QString title;
	QString folder;
	QString status;
	bool controlOpen = false;
};

class SessionListModel final : public QAbstractListModel {
public:
	explicit SessionListModel(QObject *parent = nullptr) : QAbstractListModel(parent) {}

	int rowCount(const QModelIndex &parent = {}) const override {
		return parent.isValid() ? 0 : static_cast<int>(rows_.size());
	}

	QVariant data(const QModelIndex &index, int role) const override {
		if (!index.isValid() || index.row() < 0 || index.row() >= rows_.size()) return {};
		const SessionRow &row = rows_.at(index.row());
		switch (role) {
			case SessionTitleRole: return row.title;
			case SessionFolderRole: return row.folder;
			case SessionStatusRole: return row.status;
			case SessionOpenRole: return row.controlOpen;
			default: return {};
		}
	}

	QHash<int, QByteArray> roleNames() const override {
		return {{SessionTitleRole, "title"}, {SessionFolderRole, "folder"}, {SessionStatusRole, "status"},
			{SessionOpenRole, "controlOpen"}};
	}

	void append(const SessionRow &row) {
		const int index = static_cast<int>(rows_.size());
		beginInsertRows({}, index, index);
		rows_.append(row);
		endInsertRows();
	}

	void update(int index, const SessionRow &row) {
		if (index < 0 || index >= rows_.size()) return;
		rows_[index] = row;
		emit dataChanged(this->index(index, 0), this->index(index, 0),
			{SessionTitleRole, SessionFolderRole, SessionStatusRole, SessionOpenRole});
	}

private:
	QVector<SessionRow> rows_;
};

enum MessageRole {
	MessageKindRole = Qt::UserRole + 1,
	MessageBodyRole,
	MessageLabelRole,
};

struct MessageRow {
	QString id;
	QString kind;
	QString body;
	QString label;
};

class MessageListModel final : public QAbstractListModel {
public:
	explicit MessageListModel(QObject *parent = nullptr) : QAbstractListModel(parent) {}

	int rowCount(const QModelIndex &parent = {}) const override {
		return parent.isValid() ? 0 : static_cast<int>(rows_.size());
	}

	QVariant data(const QModelIndex &index, int role) const override {
		if (!index.isValid() || index.row() < 0 || index.row() >= rows_.size()) return {};
		const MessageRow &row = rows_.at(index.row());
		switch (role) {
			case MessageKindRole: return row.kind;
			case MessageBodyRole: return row.body;
			case MessageLabelRole: return row.label;
			default: return {};
		}
	}

	QHash<int, QByteArray> roleNames() const override {
		return {{MessageKindRole, "kind"}, {MessageBodyRole, "body"}, {MessageLabelRole, "label"}};
	}

	void upsert(const QString &id, const QString &kind, const QString &body, const QString &label = {}) {
		const auto found = indexes_.constFind(id);
		if (found != indexes_.cend()) {
			const int row = found.value();
			rows_[row] = {id, kind, body, label};
			emit dataChanged(index(row, 0), index(row, 0), {MessageKindRole, MessageBodyRole, MessageLabelRole});
			return;
		}
		const int row = static_cast<int>(rows_.size());
		beginInsertRows({}, row, row);
		rows_.append({id, kind, body, label});
		indexes_.insert(id, row);
		endInsertRows();
	}

private:
	QVector<MessageRow> rows_;
	QHash<QString, int> indexes_;
};

QString jsonValueText(const QJsonValue &value) {
	if (value.isString()) return value.toString();
	if (value.isUndefined() || value.isNull()) return {};
	if (value.isObject()) return QString::fromUtf8(QJsonDocument(value.toObject()).toJson(QJsonDocument::Compact));
	if (value.isArray()) return QString::fromUtf8(QJsonDocument(value.toArray()).toJson(QJsonDocument::Compact));
	return value.toVariant().toString();
}

QString messageBody(const QJsonObject &message) {
	const QJsonValue content = message.value("content");
	if (content.isString()) return content.toString();
	if (!content.isArray()) return message.value("text").toString();

	QStringList parts;
	for (const QJsonValue &value : content.toArray()) {
		if (!value.isObject()) continue;
		const QJsonObject part = value.toObject();
		if (part.value("type").toString() == "text") {
			const QString text = part.value("text").toString();
			if (!text.isEmpty()) parts.append(text);
		}
	}
	return parts.join(QLatin1Char('\n'));
}

QString compactValue(const QJsonValue &value) {
	QString text = jsonValueText(value);
	constexpr qsizetype limit = 6000;
	if (text.size() > limit) text = text.left(limit) + QStringLiteral("…");
	return text;
}

struct ParsedFormField {
	QString name;
	QString label;
	QString type;
	QStringList optionLabels;
	QStringList optionValues;
	QVector<int> selectedOptions;
	QString value;
	QString placeholder;
	bool required = false;
	bool secret = false;
};

struct UiFieldMapping {
	QString name;
	QString type;
	QStringList optionLabels;
	QStringList optionValues;
	bool required = false;
};

struct QueuedUiRequest {
	QString id;
	QString method;
	QVariantMap question;
	QVector<UiFieldMapping> fields;
	QJsonObject hiddenData;
};

QString decodeFormText(QString text) {
	const QHash<QString, QString> named{{QStringLiteral("amp"), QStringLiteral("&")},
		{QStringLiteral("lt"), QStringLiteral("<")}, {QStringLiteral("gt"), QStringLiteral(">")},
		{QStringLiteral("quot"), QStringLiteral("\"")}, {QStringLiteral("apos"), QStringLiteral("'")},
		{QStringLiteral("nbsp"), QStringLiteral(" ")}, {QStringLiteral("mdash"), QStringLiteral("—")},
		{QStringLiteral("ndash"), QStringLiteral("–")}, {QStringLiteral("hellip"), QStringLiteral("…")}};
	static const QRegularExpression entity(QStringLiteral("&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|[a-zA-Z][a-zA-Z0-9]+);"));
	QVector<QRegularExpressionMatch> matches;
	auto it = entity.globalMatch(text);
	while (it.hasNext()) matches.append(it.next());
	for (auto match = matches.crbegin(); match != matches.crend(); ++match) {
		const QString code = match->captured(1);
		QString decoded;
		if (code.startsWith(QLatin1Char('#'))) {
			bool ok = false;
			const bool hex = code.startsWith(QStringLiteral("#x"), Qt::CaseInsensitive);
			const uint scalar = code.mid(hex ? 2 : 1).toUInt(&ok, hex ? 16 : 10);
			if (ok && scalar <= 0x10ffff && !(scalar >= 0xd800 && scalar <= 0xdfff)) {
				const char32_t character = static_cast<char32_t>(scalar);
				decoded = QString::fromUcs4(&character, 1);
			}
		} else {
			const auto found = named.constFind(code.toLower());
			if (found != named.cend()) decoded = found.value();
		}
		if (!decoded.isNull()) text.replace(match->capturedStart(), match->capturedLength(), decoded);
	}
	return text;
}

bool parseSimpleHtmlForm(const QString &html, QVector<ParsedFormField> *fields, QJsonObject *hiddenData,
	QString *error) {
	if (html.size() > 1024 * 1024) {
		*error = QStringLiteral("The form is too large for the desktop form reader.");
		return false;
	}

	QHash<QString, int> groups;
	QHash<QString, QString> nameKinds;
	QHash<QString, int> ids;
	QHash<QString, QString> labelsFor;
	QVector<QString> fieldsetLabels;
	QString currentLabel;
	QString currentLegend;
	QString legendText;
	QString optionText;
	QString optionValue;
	bool optionSelected = false;
	QString textareaText;
	QString currentLabelFor;
	bool inLabel = false;
	bool inLegend = false;
	bool inOption = false;
	int selectIndex = -1;
	int textareaIndex = -1;
	int labelFieldIndex = -1;
	int labelOptionIndex = -1;
	int selectOptionIndex = -1;
	qsizetype position = 0;

	auto setError = [error](const QString &message) {
		*error = message;
		return false;
	};
	auto fieldLabel = [&currentLegend](const QHash<QString, QString> &attrs, const QString &name) {
		const QString explicitLabel = attrs.value(QStringLiteral("aria-label")).trimmed();
		return !explicitLabel.isEmpty() ? explicitLabel : (!currentLegend.isEmpty() ? currentLegend : name);
	};
	auto addTextField = [&](const QString &name, const QString &label, const QString &value, const QString &placeholder,
							bool required, bool secret, int *index) {
		if (name.isEmpty()) return setError(QStringLiteral("A text field has no name."));
		if (nameKinds.contains(name)) return setError(QStringLiteral("The form repeats a field name."));
		ParsedFormField field;
		field.name = name;
		field.label = label;
		field.type = QStringLiteral("text");
		field.value = value;
		field.placeholder = placeholder;
		field.required = required;
		field.secret = secret;
		*index = fields->size();
		fields->append(field);
		nameKinds.insert(name, field.type);
		return true;
	};

	auto findTagEnd = [&html](qsizetype start) {
		QChar quote;
		for (qsizetype i = start; i < html.size(); ++i) {
			const QChar character = html.at(i);
			if (!quote.isNull()) {
				if (character == quote) quote = {};
			} else if (character == QLatin1Char('"') || character == QLatin1Char('\'')) {
				quote = character;
			} else if (character == QLatin1Char('>')) {
				return i;
			}
		}
		return qsizetype(-1);
	};

	while (position < html.size()) {
		const qsizetype open = html.indexOf(QLatin1Char('<'), position);
		const qsizetype textEnd = open < 0 ? html.size() : open;
		const QString text = decodeFormText(html.mid(position, textEnd - position));
		if (inLabel) currentLabel += text;
		if (inLegend) legendText += text;
		if (inOption) optionText += text;
		if (textareaIndex >= 0) textareaText += text;
		if (open < 0) break;
		if (html.mid(open, 4) == QStringLiteral("<!--")) {
			const qsizetype commentEnd = html.indexOf(QStringLiteral("-->"), open + 4);
			if (commentEnd < 0) return setError(QStringLiteral("The form contains an unterminated comment."));
			position = commentEnd + 3;
			continue;
		}
		const qsizetype end = findTagEnd(open + 1);
		if (end < 0) return setError(QStringLiteral("The form contains an incomplete tag."));
		QString raw = html.mid(open + 1, end - open - 1).trimmed();
		position = end + 1;
		if (raw.isEmpty() || raw.startsWith(QLatin1Char('!')) || raw.startsWith(QLatin1Char('?'))) continue;

		bool closing = false;
		if (raw.startsWith(QLatin1Char('/'))) {
			closing = true;
			raw.remove(0, 1);
		}
		qsizetype cursor = 0;
		while (cursor < raw.size() && (raw.at(cursor).isLetterOrNumber() || raw.at(cursor) == QLatin1Char('-') ||
									   raw.at(cursor) == QLatin1Char(':')))
			++cursor;
		const QString tag = raw.left(cursor).toLower();
		if (tag.isEmpty()) continue;
		if (!closing && (tag == QLatin1String("script") || tag == QLatin1String("style"))) {
			const QString closeTag = QStringLiteral("</%1").arg(tag);
			const qsizetype close = html.indexOf(closeTag, position, Qt::CaseInsensitive);
			if (close < 0) return setError(QStringLiteral("The form contains an unterminated script or style block."));
			if (tag == QLatin1String("script"))
				return setError(QStringLiteral("This form requires script behavior that the desktop does not execute."));
			const qsizetype closeEnd = findTagEnd(close + 2 + tag.size());
			if (closeEnd < 0) return setError(QStringLiteral("The form contains an incomplete style block."));
			position = closeEnd + 1;
			continue;
		}
		if (tag == QLatin1String("booldeck"))
			return setError(QStringLiteral("Swipe-card questions are not supported by the desktop form."));

		QHash<QString, QString> attrs;
		while (cursor < raw.size()) {
			while (cursor < raw.size() && (raw.at(cursor).isSpace() || raw.at(cursor) == QLatin1Char('/'))) ++cursor;
			const qsizetype keyStart = cursor;
			while (cursor < raw.size() && !raw.at(cursor).isSpace() && raw.at(cursor) != QLatin1Char('=') &&
				   raw.at(cursor) != QLatin1Char('/'))
				++cursor;
			if (cursor == keyStart) break;
			const QString key = raw.mid(keyStart, cursor - keyStart).toLower();
			while (cursor < raw.size() && raw.at(cursor).isSpace()) ++cursor;
			QString value;
			if (cursor < raw.size() && raw.at(cursor) == QLatin1Char('=')) {
				++cursor;
				while (cursor < raw.size() && raw.at(cursor).isSpace()) ++cursor;
				if (cursor < raw.size() && (raw.at(cursor) == QLatin1Char('"') || raw.at(cursor) == QLatin1Char('\''))) {
					const QChar quote = raw.at(cursor++);
					const qsizetype valueStart = cursor;
					while (cursor < raw.size() && raw.at(cursor) != quote) ++cursor;
					value = raw.mid(valueStart, cursor - valueStart);
					if (cursor < raw.size()) ++cursor;
				} else {
					const qsizetype valueStart = cursor;
					while (cursor < raw.size() && !raw.at(cursor).isSpace() && raw.at(cursor) != QLatin1Char('/')) ++cursor;
					value = raw.mid(valueStart, cursor - valueStart);
				}
			}
			if (!attrs.contains(key)) attrs.insert(key, decodeFormText(value));
		}

		if (closing) {
			if (tag == QLatin1String("legend")) {
				inLegend = false;
				if (!fieldsetLabels.isEmpty()) fieldsetLabels.last() = legendText.simplified();
				currentLegend = fieldsetLabels.isEmpty() ? QString() : fieldsetLabels.constLast();
			} else if (tag == QLatin1String("fieldset")) {
				if (!fieldsetLabels.isEmpty()) fieldsetLabels.removeLast();
				currentLegend = fieldsetLabels.isEmpty() ? QString() : fieldsetLabels.constLast();
			} else if (tag == QLatin1String("label")) {
				if (labelFieldIndex >= 0 && labelFieldIndex < fields->size()) {
					const QString label = currentLabel.simplified();
					if (!label.isEmpty()) {
						ParsedFormField &field = (*fields)[labelFieldIndex];
						if (labelOptionIndex >= 0 && labelOptionIndex < field.optionLabels.size())
							field.optionLabels[labelOptionIndex] = label;
						else
							field.label = label;
					}
				}
				if (!currentLabelFor.isEmpty()) {
					const auto fieldIndex = ids.constFind(currentLabelFor);
					if (fieldIndex != ids.cend()) {
						ParsedFormField &field = (*fields)[fieldIndex.value()];
						if (!currentLabel.simplified().isEmpty()) field.label = currentLabel.simplified();
					} else {
						labelsFor.insert(currentLabelFor, currentLabel.simplified());
					}
				}
				inLabel = false;
				labelFieldIndex = -1;
				labelOptionIndex = -1;
				currentLabelFor.clear();
			} else if (tag == QLatin1String("option") && selectIndex >= 0) {
				ParsedFormField &field = (*fields)[selectIndex];
				QString label = optionText.simplified();
				if (label.isEmpty()) label = optionValue;
				QString value = optionValue.isEmpty() ? label : optionValue;
				selectOptionIndex = field.optionLabels.size();
				field.optionLabels.append(label);
				field.optionValues.append(value);
				if (optionSelected) field.selectedOptions.append(selectOptionIndex);
				inOption = false;
			} else if (tag == QLatin1String("select")) {
				if (selectIndex >= 0) {
					ParsedFormField &field = (*fields)[selectIndex];
					if (field.selectedOptions.size() == 1 && field.type == QLatin1String("single"))
						field.value = field.optionLabels.at(field.selectedOptions.first());
				}
				selectIndex = -1;
				selectOptionIndex = -1;
			} else if (tag == QLatin1String("textarea")) {
				if (textareaIndex >= 0) (*fields)[textareaIndex].value = textareaText;
				textareaIndex = -1;
			}
			continue;
		}

		if (tag == QLatin1String("fieldset")) {
			fieldsetLabels.append(QString());
		} else if (tag == QLatin1String("legend")) {
			inLegend = true;
			legendText.clear();
		} else if (tag == QLatin1String("label")) {
			inLabel = true;
			currentLabel.clear();
			currentLabelFor = attrs.value(QStringLiteral("for"));
			labelFieldIndex = -1;
			labelOptionIndex = -1;
		} else if (tag == QLatin1String("input")) {
			const QString kind = attrs.value(QStringLiteral("type"), QStringLiteral("text")).toLower();
			const QString name = attrs.value(QStringLiteral("name"));
			if (kind == QLatin1String("hidden") || kind == QLatin1String("submit") ||
				kind == QLatin1String("reset") || kind == QLatin1String("button")) {
				if (kind == QLatin1String("hidden") && !name.isEmpty()) hiddenData->insert(name, attrs.value(QStringLiteral("value")));
				continue;
			}
			if (attrs.contains(QStringLiteral("disabled"))) continue;
			const QString fallbackLabel = fieldLabel(attrs, name);
			const bool required = attrs.contains(QStringLiteral("required"));
			if (kind == QLatin1String("radio") || kind == QLatin1String("checkbox")) {
				if (name.isEmpty()) return setError(QStringLiteral("A choice field has no name."));
				const QString key = kind + QLatin1Char(':') + name;
				int fieldIndex = groups.value(key, -1);
				if (fieldIndex < 0) {
					if (nameKinds.contains(name)) return setError(QStringLiteral("The form repeats a field name."));
					ParsedFormField field;
					field.name = name;
					field.label = fallbackLabel;
					field.type = kind == QLatin1String("radio") ? QStringLiteral("single") : QStringLiteral("multiple");
					field.required = required;
					fieldIndex = fields->size();
					fields->append(field);
					groups.insert(key, fieldIndex);
					nameKinds.insert(name, field.type);
				}
				ParsedFormField &field = (*fields)[fieldIndex];
				field.required = field.required || required;
				const QString value = attrs.value(QStringLiteral("value"), QStringLiteral("on"));
				const int optionIndex = field.optionValues.size();
				field.optionValues.append(value);
				field.optionLabels.append(value);
				if (attrs.contains(QStringLiteral("checked"))) field.selectedOptions.append(optionIndex);
				if (inLabel) {
					labelFieldIndex = fieldIndex;
					labelOptionIndex = optionIndex;
				}
				const QString htmlId = attrs.value(QStringLiteral("id"));
				if (!htmlId.isEmpty()) {
					ids.insert(htmlId, fieldIndex);
					const QString label = labelsFor.value(htmlId);
					if (!label.isEmpty()) field.optionLabels[optionIndex] = label;
				}
			} else if (kind == QLatin1String("text") || kind == QLatin1String("password") ||
					   kind == QLatin1String("email") || kind == QLatin1String("url") ||
					   kind == QLatin1String("tel") || kind == QLatin1String("search") ||
					   kind == QLatin1String("number") || kind == QLatin1String("date") ||
					   kind == QLatin1String("time")) {
				int fieldIndex = -1;
				if (!addTextField(name, fallbackLabel, attrs.value(QStringLiteral("value")),
						attrs.value(QStringLiteral("placeholder")), required, kind == QLatin1String("password"), &fieldIndex))
					return false;
				if (inLabel) labelFieldIndex = fieldIndex;
				const QString htmlId = attrs.value(QStringLiteral("id"));
				if (!htmlId.isEmpty()) {
					ids.insert(htmlId, fieldIndex);
					const QString label = labelsFor.value(htmlId);
					if (!label.isEmpty()) (*fields)[fieldIndex].label = label;
				}
			} else {
				return setError(QStringLiteral("The form contains an unsupported input type: %1").arg(kind));
			}
		} else if (tag == QLatin1String("select")) {
			const QString name = attrs.value(QStringLiteral("name"));
			if (name.isEmpty()) return setError(QStringLiteral("A select field has no name."));
			if (nameKinds.contains(name)) return setError(QStringLiteral("The form repeats a field name."));
			ParsedFormField field;
			field.name = name;
			field.label = fieldLabel(attrs, name);
			field.type = attrs.contains(QStringLiteral("multiple")) ? QStringLiteral("multiple") : QStringLiteral("single");
			field.required = attrs.contains(QStringLiteral("required"));
			selectIndex = fields->size();
			fields->append(field);
			nameKinds.insert(name, field.type);
			const QString htmlId = attrs.value(QStringLiteral("id"));
			if (!htmlId.isEmpty()) ids.insert(htmlId, selectIndex);
			if (inLabel) labelFieldIndex = selectIndex;
		} else if (tag == QLatin1String("option") && selectIndex >= 0) {
			inOption = true;
			optionText.clear();
			optionValue = attrs.value(QStringLiteral("value"));
			optionSelected = attrs.contains(QStringLiteral("selected"));
		} else if (tag == QLatin1String("textarea")) {
			const QString name = attrs.value(QStringLiteral("name"));
			if (!addTextField(name, fieldLabel(attrs, name), {}, attrs.value(QStringLiteral("placeholder")),
					attrs.contains(QStringLiteral("required")), false, &textareaIndex))
				return false;
			textareaText.clear();
			if (inLabel) labelFieldIndex = textareaIndex;
		}
	}

	if (fields->isEmpty()) return setError(QStringLiteral("This form has no supported named fields."));
	for (ParsedFormField &field : *fields) {
		if (field.label.trimmed().isEmpty()) field.label = field.name;
		if (field.type == QLatin1String("single") && field.value.isEmpty() && !field.selectedOptions.isEmpty())
			field.value = field.optionLabels.at(field.selectedOptions.first());
	}
	return true;
}

struct WorkspaceData {
	struct PendingCommand {
		QString command;
		QString draftText;
		quint64 order = 0;
		QString report;
		quint64 generation = 0;
		QString sessionId;
		QString range;
	};

	struct Session {
		QString title;
		QString cwd;
		QString sessionId;
		QString status = QStringLiteral("starting");
		QString modelName;
		QString draft;
		bool titleLocked = false;
		bool busy = false;
		bool ready = false;
		bool rpcStarted = false;
		bool protocolV2 = false;
		bool loadingHistory = false;
		bool failureReported = false;
		bool controlOpen = false;
		bool controlOpenKnown = false;
		bool controlOpenChanging = false;
		bool controlRequestsLoading = false;
		bool desktopStatusLoading = false;
		bool desktopStatusRefreshQueued = false;
		quint64 desktopStatusGeneration = 0;
		QVariantMap desktopStatus;
		QString desktopStatusError;
		QString controlRequestError;
		QVariantList controlRequests;
		QVariantMap usageReport;
		QVariantMap statisticsReport;
		bool usageReportLoading = false;
		bool statisticsReportLoading = false;
		quint64 usageReportGeneration = 0;
		quint64 statisticsReportGeneration = 0;
		QString usageReportError;
		QString statisticsReportError;
		QString stderrText;
		QByteArray stdoutBuffer;
		QProcess *process = nullptr;
		QTimer *desktopStatusTimer = nullptr;
		MessageListModel *messages = nullptr;
		QHash<QString, PendingCommand> pending;
		QQueue<QJsonObject> outgoing;
		QQueue<QueuedUiRequest> uiRequests;
		QVariantMap question;
		QString chunkId;
		int chunkCount = 0;
		int chunkIndex = 0;
		int chunkByteLength = 0;
		QByteArray chunkBuffer;
	};

	explicit WorkspaceData(Workspace *workspace)
		: owner(workspace), remote(new RemoteClient(workspace)), sessionModel(new SessionListModel(workspace)) {}

	Workspace *owner;
	RemoteClient *remote;
	SessionListModel *sessionModel;
	std::vector<std::unique_ptr<Session>> sessionList;
	int current = -1;
	quint64 nextRequest = 0;
	quint64 nextMessage = 0;
	bool shuttingDown = false;

	Session *active() const {
		if (current < 0 || static_cast<size_t>(current) >= sessionList.size()) return nullptr;
		return sessionList[static_cast<size_t>(current)].get();
	}

	void updateRow(int index) {
		if (index < 0 || static_cast<size_t>(index) >= sessionList.size()) return;
		const Session &session = *sessionList[static_cast<size_t>(index)];
		sessionModel->update(index, {session.title, session.cwd, session.status, session.controlOpen});
	}

	void setStatus(Session &session, const QString &status) {
		if (session.status == status) return;
		session.status = status;
		const int index = indexOf(session);
		updateRow(index);
		if (current == index) emit owner->statusChanged();
		scheduleDesktopStatus(session);
	}

	void setControlOpen(Session &session, bool open) {
		if (session.controlOpenKnown && session.controlOpen == open) return;
		session.controlOpen = open;
		session.controlOpenKnown = true;
		updateRow(indexOf(session));
	}

	void setTitle(Session &session, const QString &title, bool lockTitle) {
		if (!title.trimmed().isEmpty() && session.title != title) {
			session.title = title;
			updateRow(indexOf(session));
		}
		if (lockTitle) session.titleLocked = true;
	}

	void setTitleFromFirstPrompt(Session &session, const QString &prompt) {
		if (session.titleLocked) return;
		QString title = prompt.simplified();
		if (title.isEmpty()) return;
		constexpr qsizetype titleLimit = 52;
		if (title.size() > titleLimit) title = title.left(titleLimit - 1) + QStringLiteral("…");
		const QString base = title;
		int suffix = 2;
		auto titleExists = [this, &session](const QString &candidate) {
			return std::any_of(sessionList.cbegin(), sessionList.cend(), [&session, &candidate](const auto &other) {
				return other.get() != &session && other->title == candidate;
			});
		};
		while (titleExists(title)) {
			const QString ending = QStringLiteral(" · %1").arg(suffix++);
			title = base.left(qMax<qsizetype>(0, titleLimit - ending.size())) + ending;
		}
		setTitle(session, title, true);
	}

	int indexOf(const Session &session) const {
		for (size_t i = 0; i < sessionList.size(); ++i) {
			if (sessionList[i].get() == &session) return static_cast<int>(i);
		}
		return -1;
	}

	void setBusy(Session &session, bool busy) {
		if (session.busy == busy) return;
		session.busy = busy;
		if (indexOf(session) == current) emit owner->busyChanged();
		scheduleDesktopStatus(session);
	}

	void setDraft(Session &session, const QString &draft) {
		if (session.draft == draft) return;
		session.draft = draft;
		if (indexOf(session) == current) emit owner->draftChanged();
	}

	void publishQuestion(Session &session) {
		const QVariantMap next = session.uiRequests.isEmpty() ? QVariantMap() : session.uiRequests.head().question;
		session.question = next;
		if (indexOf(session) == current) emit owner->questionChanged();
	}

	void enqueueUiRequest(Session &session, QueuedUiRequest request) {
		const bool wasEmpty = session.uiRequests.isEmpty();
		session.uiRequests.enqueue(std::move(request));
		if (wasEmpty) publishQuestion(session);
	}

	void removeUiRequest(Session &session, const QString &id) {
		if (id.isEmpty() || session.uiRequests.isEmpty()) return;
		const bool removedActive = session.uiRequests.head().id == id;
		QQueue<QueuedUiRequest> remaining;
		while (!session.uiRequests.isEmpty()) {
			QueuedUiRequest request = session.uiRequests.dequeue();
			if (request.id != id) remaining.enqueue(std::move(request));
		}
		session.uiRequests = std::move(remaining);
		if (removedActive) publishQuestion(session);
	}

	void clearUiRequests(Session &session, bool respondCancelled) {
		if (respondCancelled && session.ready) {
			while (!session.uiRequests.isEmpty()) {
				const QueuedUiRequest request = session.uiRequests.dequeue();
				writeFrame(session, {{"type", "extension_ui_response"}, {"id", request.id}, {"cancelled", true}});
			}
		} else {
			session.uiRequests.clear();
		}
		publishQuestion(session);
	}

	void finishUiRequest(Session &session) {
		if (session.uiRequests.isEmpty()) return;
		session.uiRequests.dequeue();
		publishQuestion(session);
	}

	UiFieldMapping addQuestionField(const ParsedFormField &field, QVariantList *questionFields) {
		QVariantList options;
		for (const QString &label : field.optionLabels) options.append(label);
		QVariant value;
		if (field.type == QLatin1String("text")) {
			value = field.value;
		} else if (field.type == QLatin1String("single")) {
			if (!field.selectedOptions.isEmpty()) value = field.optionLabels.value(field.selectedOptions.first());
		} else {
			QVariantList selected;
			for (const int index : field.selectedOptions) selected.append(field.optionLabels.value(index));
			value = selected;
		}
		QVariantMap item{{QStringLiteral("name"), field.name}, {QStringLiteral("label"), field.label},
			{QStringLiteral("type"), field.type}, {QStringLiteral("options"), options},
			{QStringLiteral("value"), value}, {QStringLiteral("required"), field.required},
			{QStringLiteral("placeholder"), field.placeholder}};
		if (field.secret) item.insert(QStringLiteral("secret"), true);
		questionFields->append(item);
		return {field.name, field.type, field.optionLabels, field.optionValues, field.required};
	}

void enqueueUnsupportedUiRequest(Session &session, const QString &id, const QString &method, const QString &title,
	const QString &reason) {
	QueuedUiRequest request;
	request.id = id;
	request.method = method;
	request.question = {{QStringLiteral("type"), QStringLiteral("unsupported")},
		{QStringLiteral("title"), title.isEmpty() ? QStringLiteral("此请求无法显示") : title},
		{QStringLiteral("message"), reason.isEmpty() ? QStringLiteral("此交互类型尚不受桌面端支持。") : reason}};
	enqueueUiRequest(session, std::move(request));
}

	QString newId() { return QStringLiteral("desktop-%1").arg(++nextRequest); }

	QString newMessageId() { return QStringLiteral("desktop-message-%1").arg(++nextMessage); }

	void appendMessage(Session &session, const QString &kind, const QString &body, const QString &label = {}) {
		session.messages->upsert(newMessageId(), kind, body, label);
	}

	bool writeFrame(Session &session, const QJsonObject &frame, QString *error = nullptr) {
		if (!session.process || session.process->state() != QProcess::Running) {
			if (error) *error = QStringLiteral("omp RPC process is not running");
			return false;
		}
		QByteArray bytes = QJsonDocument(frame).toJson(QJsonDocument::Compact);
		bytes.append('\n');
		const qint64 written = session.process->write(bytes);
		if (written != bytes.size()) {
			if (error) *error = session.process->errorString();
			return false;
		}
		return true;
	}

	void requestControlOpen(Session &session) {
		if (!session.ready || session.sessionId.isEmpty()) return;
		const QString id = newId();
		session.pending.insert(id,
			{QStringLiteral("get_control_open"), {}, ++nextRequest, {}, 0, session.sessionId});
		if (!writeFrame(session, {{"type", "get_control_open"}, {"id", id}, {"sessionId", session.sessionId}})) {
			session.pending.remove(id);
			session.controlOpenKnown = false;
			if (indexOf(session) == current) emit owner->controlOpenChanged();
		}
	}

	void requestControlRequests(Session &session) {
		if (!session.ready || session.sessionId.isEmpty() || session.controlRequestsLoading) return;
		session.controlRequestsLoading = true;
		session.controlRequestError.clear();
		const QString id = newId();
		session.pending.insert(id,
			{QStringLiteral("get_control_requests"), {}, ++nextRequest, {}, 0, session.sessionId});
		if (!writeFrame(session,
				{{"type", "get_control_requests"}, {"id", id}, {"sessionId", session.sessionId}})) {
			session.pending.remove(id);
			session.controlRequestsLoading = false;
			session.controlRequestError = QStringLiteral("无法读取控制请求");
		}
		if (indexOf(session) == current) emit owner->controlRequestsChanged();
	}

	void requestDesktopStatus(Session &session) {
		if (!session.ready) return;
		if (session.desktopStatusLoading) {
			session.desktopStatusRefreshQueued = true;
			return;
		}
		session.desktopStatusLoading = true;
		session.desktopStatusError.clear();
		const quint64 generation = ++session.desktopStatusGeneration;
		const QString id = newId();
		session.pending.insert(id,
			{QStringLiteral("get_desktop_status"), {}, ++nextRequest, {}, generation, session.sessionId});
		if (!writeFrame(session, {{"type", "get_desktop_status"}, {"id", id}})) {
			session.pending.remove(id);
			session.desktopStatusLoading = false;
			session.desktopStatusError = QStringLiteral("无法读取状态栏数据");
		}
		if (indexOf(session) == current) emit owner->desktopStatusChanged();
	}

	void scheduleDesktopStatus(Session &session) {
		if (session.ready && session.desktopStatusTimer) session.desktopStatusTimer->start(180);
	}

	void requestDesktopReport(Session &session, const QString &report, const QString &range, bool refresh) {
		if (!session.ready || (report != QLatin1String("usage") && report != QLatin1String("statistics")))
			return;
		quint64 generation = 0;
		if (report == QLatin1String("usage")) {
			generation = ++session.usageReportGeneration;
			session.usageReportLoading = true;
			session.usageReportError.clear();
		} else {
			generation = ++session.statisticsReportGeneration;
			session.statisticsReportLoading = true;
			session.statisticsReportError.clear();
		}
		const QString id = newId();
		session.pending.insert(id,
			{QStringLiteral("get_desktop_report"), {}, ++nextRequest, report, generation, session.sessionId, range});
		QJsonObject frame{{"type", "get_desktop_report"}, {"id", id}, {"report", report}, {"refresh", refresh}};
		if (!range.isEmpty()) frame.insert(QStringLiteral("range"), range);
		if (!writeFrame(session, frame)) {
			session.pending.remove(id);
			if (report == QLatin1String("usage")) {
				session.usageReportLoading = false;
				session.usageReportError = QStringLiteral("无法读取用量报告");
			} else {
				session.statisticsReportLoading = false;
				session.statisticsReportError = QStringLiteral("无法读取统计报告");
			}
		}
		if (indexOf(session) == current) emit owner->reportChanged();
	}

	void restoreLatestDraft(Session &session) {
		if (!session.draft.isEmpty()) return;
		const PendingCommand *latest = nullptr;
		for (auto it = session.pending.cbegin(); it != session.pending.cend(); ++it) {
			if (it->command == QLatin1String("prompt") && !it->draftText.isEmpty() && (!latest || it->order > latest->order))
				latest = &it.value();
		}
		if (latest) setDraft(session, latest->draftText);
	}

	void failSession(Session &session, const QString &reason) {
		if (session.failureReported || shuttingDown) return;
		session.failureReported = true;
		session.ready = false;
		setBusy(session, false);
		setStatus(session, QStringLiteral("error"));
		clearUiRequests(session, false);
		session.chunkBuffer.clear();
		session.chunkId.clear();
		session.chunkCount = 0;
		session.chunkIndex = 0;
		session.chunkByteLength = 0;
		if (session.process && session.process->state() == QProcess::Running) session.process->terminate();
		QString detail = reason.trimmed();
		if (!session.stderrText.trimmed().isEmpty()) {
			if (!detail.isEmpty()) detail += QLatin1Char('\n');
			detail += session.stderrText.trimmed();
		}
		appendMessage(session, QStringLiteral("system"), detail.isEmpty() ? QStringLiteral("omp stopped unexpectedly") : detail,
			QStringLiteral("Process error"));
		restoreLatestDraft(session);
		session.pending.clear();
		session.outgoing.clear();
	}

	void sendStartupCommands(Session &session) {
		QJsonArray events;
		for (const QString &event : {
				 QStringLiteral("agent_start"), QStringLiteral("agent_end"), QStringLiteral("agent_pause"),
				 QStringLiteral("message_start"), QStringLiteral("message_update"), QStringLiteral("message_end"),
				 QStringLiteral("tool_execution_start"), QStringLiteral("tool_execution_update"),
				 QStringLiteral("tool_execution_end"), QStringLiteral("turn_start"), QStringLiteral("turn_end"),
				 QStringLiteral("notify"), QStringLiteral("auto_retry_start"), QStringLiteral("auto_retry_end")})
			events.append(event);

		QJsonObject filter{{"type", "set_event_filter"}, {"id", newId()}, {"events", events}, {"messageUpdates", "full"}};
		if (!writeFrame(session, filter)) {
			failSession(session, QStringLiteral("Could not configure RPC event stream"));
			return;
		}

		const QString stateId = newId();
		session.pending.insert(stateId, {QStringLiteral("get_state"), {}, ++nextRequest});
		if (!writeFrame(session, {{"type", "get_state"}, {"id", stateId}})) {
			session.pending.remove(stateId);
			failSession(session, QStringLiteral("Could not read initial session state"));
			return;
		}

		session.loadingHistory = true;
		requestMessagePage(session);
	}

	void startRpcSession(Session &session) {
		if (session.rpcStarted || session.failureReported) return;
		session.rpcStarted = true;
		sendStartupCommands(session);
	}

	void submitPrompt(Session &session, const QString &text) {
		if (text.isEmpty() || session.failureReported || !session.process ||
			(session.process->state() == QProcess::NotRunning && !session.ready)) return;

		const QString id = newId();
		setTitleFromFirstPrompt(session, text);
		const QString originalDraft = session.draft == text ? text : QString();
		session.pending.insert(id, {QStringLiteral("prompt"), originalDraft, ++nextRequest});
		const QJsonObject frame{{"type", "prompt"}, {"id", id}, {"message", text}};

		if (session.ready && !session.loadingHistory) {
			QString error;
			if (!writeFrame(session, frame, &error)) {
				session.pending.remove(id);
				appendMessage(session, QStringLiteral("system"), error, QStringLiteral("Send failed"));
				return;
			}
		} else {
			session.outgoing.enqueue(frame);
		}
		if (!originalDraft.isEmpty()) setDraft(session, {});
	}

	void flushOutgoing(Session &session) {
		while (session.ready && !session.loadingHistory && !session.outgoing.isEmpty()) {
			const QJsonObject frame = session.outgoing.dequeue();
			QString error;
			if (!writeFrame(session, frame, &error)) {
				failSession(session, error);
				return;
			}
		}
	}

	void requestMessagePage(Session &session, const QString &cursor = {}) {
		const QString id = newId();
		QJsonObject frame{{"type", "get_messages_page"}, {"id", id}, {"limit", 256}};
		if (!cursor.isEmpty()) frame.insert(QStringLiteral("cursor"), cursor);
		session.pending.insert(id, {QStringLiteral("get_messages_page"), {}, ++nextRequest});
		if (!writeFrame(session, frame)) {
			session.pending.remove(id);
			appendMessage(session, QStringLiteral("system"), QStringLiteral("Could not load the session transcript"),
				QStringLiteral("History unavailable"));
			session.loadingHistory = false;
			flushOutgoing(session);
		}
	}

	void upsertMessage(Session &session, const QJsonObject &message, const QString &id, bool includeToolResult = false) {
		const QString role = message.value("role").toString();
		QString kind;
		if (role == QLatin1String("user")) kind = QStringLiteral("user");
		else if (role == QLatin1String("assistant")) kind = QStringLiteral("assistant");
		else if (role == QLatin1String("toolResult") && includeToolResult) kind = QStringLiteral("tool");
		else if (role == QLatin1String("custom")) kind = QStringLiteral("system");
		else return;

		QString body = messageBody(message);
		if (kind == QLatin1String("assistant") && body.isEmpty()) return;
		const QString label = kind == QLatin1String("tool") ? message.value("toolName").toString() : QString();
		session.messages->upsert(id, kind, body, label);
	}

	void handleResponse(Session &session, const QJsonObject &frame) {
		const QString id = frame.value("id").toString();
		auto it = session.pending.find(id);
		if (it == session.pending.end()) return;
		const PendingCommand pending = it.value();
		session.pending.erase(it);
		if (pending.command == QLatin1String("negotiate_protocol")) {
			session.protocolV2 = frame.value("success").toBool() &&
				frame.value("data").toObject().value("protocolVersion").toInt() == 2;
			if (!session.protocolV2) {
				appendMessage(session, QStringLiteral("system"),
					QStringLiteral("RPC v2 is unavailable; large responses are limited to about 1 MiB."),
					QStringLiteral("Protocol limit"));
			}
			startRpcSession(session);
			return;
		}
		if (!frame.value("success").toBool()) {
			QString error = frame.value("error").toString(QStringLiteral("RPC command failed"));
			const bool isCurrent = indexOf(session) == current;
			if (pending.command == QLatin1String("get_desktop_status")) {
				if (pending.generation == session.desktopStatusGeneration &&
					pending.sessionId == session.sessionId) {
					session.desktopStatusLoading = false;
					session.desktopStatusError = error;
					if (isCurrent) emit owner->desktopStatusChanged();
					if (session.desktopStatusRefreshQueued) {
						session.desktopStatusRefreshQueued = false;
						scheduleDesktopStatus(session);
					}
				}
				return;
			}
			if (pending.command == QLatin1String("get_desktop_report")) {
				if (pending.sessionId == session.sessionId) {
					if (pending.report == QLatin1String("usage") &&
						pending.generation == session.usageReportGeneration) {
						session.usageReportLoading = false;
						session.usageReportError = error;
					} else if (pending.report == QLatin1String("statistics") &&
						pending.generation == session.statisticsReportGeneration) {
						session.statisticsReportLoading = false;
						session.statisticsReportError = error;
					}
					if (isCurrent) emit owner->reportChanged();
				}
				return;
			}
			if (pending.command == QLatin1String("get_control_open")) {
				if (pending.sessionId == session.sessionId) {
					session.controlOpenKnown = false;
					if (isCurrent) emit owner->controlOpenChanged();
				}
				return;
			}
			if (pending.command == QLatin1String("get_control_requests")) {
				if (pending.sessionId == session.sessionId) {
					session.controlRequestsLoading = false;
					session.controlRequestError = error;
					if (isCurrent) emit owner->controlRequestsChanged();
				}
				return;
			}
			if (pending.command == QLatin1String("decide_control_request")) {
				if (pending.sessionId == session.sessionId) {
					session.controlRequestError = error;
					if (isCurrent) emit owner->controlRequestsChanged();
				}
				return;
			}
			if (pending.command == QLatin1String("set_control_open")) {
				if (pending.sessionId == session.sessionId) {
					session.controlOpenChanging = false;
					if (isCurrent) emit owner->controlOpenChanged();
				}
				return;
			}
			if (pending.command == QLatin1String("get_messages_page")) {
				error += QStringLiteral("\nDesktop RPC frame limit: %1 MiB.")
					.arg(session.protocolV2 ? 64 : 1);
			}
			appendMessage(session, QStringLiteral("system"), error, QStringLiteral("Request failed"));
			if (pending.command == QLatin1String("prompt") && !pending.draftText.isEmpty() && session.draft.isEmpty())
				setDraft(session, pending.draftText);
			if (pending.command == QLatin1String("get_messages_page")) {
				session.loadingHistory = false;
				flushOutgoing(session);
			}
			return;
		}

		const QJsonObject data = frame.value("data").toObject();
		if (pending.command == QLatin1String("get_desktop_status")) {
			if (pending.generation != session.desktopStatusGeneration ||
				pending.sessionId != session.sessionId)
				return;
			session.desktopStatus = data.toVariantMap();
			session.desktopStatusLoading = false;
			session.desktopStatusError.clear();
			if (indexOf(session) == current) emit owner->desktopStatusChanged();
			if (session.desktopStatusRefreshQueued) {
				session.desktopStatusRefreshQueued = false;
				scheduleDesktopStatus(session);
			}
			return;
		}
		if (pending.command == QLatin1String("get_desktop_report")) {
			if (pending.sessionId != session.sessionId) return;
			if (pending.report == QLatin1String("usage") &&
				pending.generation == session.usageReportGeneration) {
				session.usageReport = data.toVariantMap();
				session.usageReportLoading = false;
				session.usageReportError.clear();
			} else if (pending.report == QLatin1String("statistics") &&
				pending.generation == session.statisticsReportGeneration) {
				session.statisticsReport = data.toVariantMap();
				session.statisticsReportLoading = false;
				session.statisticsReportError.clear();
			} else {
				return;
			}
			if (indexOf(session) == current) emit owner->reportChanged();
			return;
		}
		if (pending.command == QLatin1String("get_control_open") ||
			pending.command == QLatin1String("set_control_open")) {
			const QString responseSessionId = data.value("sessionId").toString();
			if (pending.sessionId != session.sessionId || responseSessionId != pending.sessionId)
				return;
			if (pending.command == QLatin1String("set_control_open"))
				session.controlOpenChanging = false;
			setControlOpen(session, data.value("open").toBool());
			if (indexOf(session) == current) emit owner->controlOpenChanged();
			return;
		}
		if (pending.command == QLatin1String("get_control_requests")) {
			if (pending.sessionId != session.sessionId ||
				data.value("sessionId").toString() != pending.sessionId)
				return;
			session.controlRequests = data.value("requests").toArray().toVariantList();
			session.controlRequestsLoading = false;
			session.controlRequestError.clear();
			if (indexOf(session) == current) emit owner->controlRequestsChanged();
			return;
		}
		if (pending.command == QLatin1String("decide_control_request")) {
			if (pending.sessionId != session.sessionId) return;
			session.controlRequestError = data.value("applied").toBool()
				? QString() : QStringLiteral("控制请求已过期或已处理");
			requestControlRequests(session);
			if (indexOf(session) == current) emit owner->controlRequestsChanged();
			return;
		}
		if (pending.command == QLatin1String("get_state")) {
			const QJsonObject model = data.value("model").toObject();
			const QString responseSessionId = data.value("sessionId").toString();
			if (!responseSessionId.isEmpty() && session.sessionId != responseSessionId) {
				session.sessionId = responseSessionId;
				session.controlOpenKnown = false;
				session.controlRequests.clear();
				session.controlRequestsLoading = false;
				session.controlRequestError.clear();
				session.desktopStatusLoading = false;
				session.desktopStatusRefreshQueued = false;
				++session.desktopStatusGeneration;
				session.usageReportLoading = false;
				session.statisticsReportLoading = false;
				++session.usageReportGeneration;
				++session.statisticsReportGeneration;
				updateRow(indexOf(session));
				if (indexOf(session) == current) {
					emit owner->controlOpenChanged();
					emit owner->controlRequestsChanged();
					emit owner->reportChanged();
				}
			}
			session.modelName = model.value("name").toString();
			if (session.modelName.isEmpty()) session.modelName = model.value("id").toString();
			if (session.modelName.isEmpty()) session.modelName = model.value("provider").toString();
			const QString sessionName = data.value("sessionName").toString().trimmed();
			if (!sessionName.isEmpty()) setTitle(session, sessionName, true);
			const int index = indexOf(session);
			if (index == current) emit owner->modelNameChanged();
			requestControlOpen(session);
			requestControlRequests(session);
			scheduleDesktopStatus(session);
			return;
		}
		if (pending.command == QLatin1String("get_messages_page")) {
			for (const QJsonValue &value : data.value("messages").toArray()) {
				if (!value.isObject()) continue;
				const QString id = QStringLiteral("history-%1").arg(session.messages->rowCount());
				upsertMessage(session, value.toObject(), id, true);
			}
			const QString cursor = data.value("nextCursor").toString();
			if (!cursor.isEmpty()) {
				requestMessagePage(session, cursor);
			} else {
				session.loadingHistory = false;
				flushOutgoing(session);
			}
		}
	}

	void handleMessageEvent(Session &session, const QJsonObject &frame) {
		const QJsonObject message = frame.value("message").toObject();
		const QString id = frame.value("messageId").toString();
		if (id.isEmpty()) return;
		upsertMessage(session, message, id);
		scheduleDesktopStatus(session);
	}

	void handleUiRequest(Session &session, const QJsonObject &frame) {
		const QString method = frame.value("method").toString();
		const QString id = frame.value("id").toString();
		if (method == QLatin1String("cancel")) {
			removeUiRequest(session, frame.value("targetId").toString());
			return;
		}
		if (method == QLatin1String("set_editor_text")) {
			setDraft(session, frame.value("text").toString());
			return;
		}
		if (method == QLatin1String("setTitle")) {
			const QString title = frame.value("title").toString().trimmed();
			setTitle(session, title, true);
			return;
		}
		if (method == QLatin1String("setStatus") || method == QLatin1String("setWidget")) return;
		if (method == QLatin1String("notify")) {
			appendMessage(session, QStringLiteral("system"), frame.value("message").toString(),
				frame.value("notifyType").toString(QStringLiteral("info")));
			return;
		}
		if (method == QLatin1String("open_url")) {
			QString text = frame.value("instructions").toString();
			if (!text.isEmpty()) text += QLatin1Char('\n');
			text += frame.value("url").toString();
			appendMessage(session, QStringLiteral("system"), text, QStringLiteral("Open URL"));
			return;
		}
		if (method == QLatin1String("select") || method == QLatin1String("confirm") ||
			method == QLatin1String("input") || method == QLatin1String("editor")) {
			QueuedUiRequest request;
			request.id = id;
			request.method = method;
			request.question = {{QStringLiteral("type"), method},
				{QStringLiteral("title"), frame.value("title").toString()},
				{QStringLiteral("message"), frame.value("message").toString()}};
			if (method == QLatin1String("select")) {
				QVariantList options;
				for (const QJsonValue &option : frame.value("options").toArray()) options.append(option.toString());
				request.question.insert(QStringLiteral("options"), options);
			}
			if (method == QLatin1String("input")) {
				request.question.insert(QStringLiteral("message"), frame.value("placeholder").toString());
				request.question.insert(QStringLiteral("secret"), frame.value("secret").toBool());
			}
			if (method == QLatin1String("editor"))
				request.question.insert(QStringLiteral("message"), frame.value("prefill").toString());
			enqueueUiRequest(session, std::move(request));
			return;
		}
		if (method == QLatin1String("ask")) {
			QueuedUiRequest request;
			request.id = id;
			request.method = method;
			QVariantList fields;
			const QJsonArray questions = frame.value("questions").toArray();
			for (int index = 0; index < questions.size(); ++index) {
				const QJsonObject item = questions.at(index).toObject();
				ParsedFormField field;
				field.name = item.value("id").toString();
				field.label = item.value("question").toString().trimmed();
				field.required = false;
				for (const QJsonValue &option : item.value("options").toArray()) {
					const QString label = option.isString() ? option.toString() : option.toObject().value("label").toString();
					if (label.isEmpty()) continue;
					const QString description = option.isObject() ? option.toObject().value("description").toString().trimmed() : QString();
					field.optionLabels.append(description.isEmpty() ? label : QStringLiteral("%1 — %2").arg(label, description));
					field.optionValues.append(label);
				}
				field.type = field.optionLabels.isEmpty()
					? QStringLiteral("text")
					: item.value("multi").toBool() ? QStringLiteral("multiple") : QStringLiteral("single");
				const int recommended = item.value("recommended").toInt(-1);
				if (recommended >= 0 && recommended < field.optionLabels.size()) field.selectedOptions.append(recommended);
				if (field.name.isEmpty() || field.label.isEmpty()) {
					enqueueUnsupportedUiRequest(session, id, method, frame.value("title").toString(),
						QStringLiteral("One of the ask questions is missing its id or label."));
					return;
				}
				request.fields.append(addQuestionField(field, &fields));
			}
			if (fields.isEmpty()) {
				enqueueUnsupportedUiRequest(session, id, method, frame.value("title").toString(),
					QStringLiteral("This ask request contains no questions."));
				return;
			}
			request.question = {{QStringLiteral("type"), QStringLiteral("ask")},
				{QStringLiteral("title"), frame.value("title").toString(QStringLiteral("需要你的回答"))},
				{QStringLiteral("message"), frame.value("message").toString()},
				{QStringLiteral("fields"), fields}};
			enqueueUiRequest(session, std::move(request));
			return;
		}
		if (method == QLatin1String("form")) {
			QueuedUiRequest request;
			request.id = id;
			request.method = method;
			QVector<ParsedFormField> fields;
			QString error;
			if (!parseSimpleHtmlForm(frame.value("html").toString(), &fields, &request.hiddenData, &error)) {
				enqueueUnsupportedUiRequest(session, id, method, QStringLiteral("需要填写表单"), error);
				return;
			}
			QVariantList questionFields;
			for (const ParsedFormField &field : fields)
				request.fields.append(addQuestionField(field, &questionFields));
			request.question = {{QStringLiteral("type"), QStringLiteral("ask")},
				{QStringLiteral("title"), QStringLiteral("请填写表单")},
				{QStringLiteral("message"), QStringLiteral("填写下列字段后提交。")},
				{QStringLiteral("fields"), questionFields}};
			enqueueUiRequest(session, std::move(request));
			return;
		}
		if (!id.isEmpty()) {
			enqueueUnsupportedUiRequest(session, id, method, frame.value("title").toString(),
				QStringLiteral("This UI request type cannot be rendered safely in the desktop client. Cancel it or stop the run."));
		}
	}

	void handleRpcChunk(Session &session, const QJsonObject &frame) {
		const QString id = frame.value("chunkId").toString();
		const int index = frame.value("index").toInt(-1);
		const int count = frame.value("count").toInt(-1);
		const int byteLength = frame.value("byteLength").toInt(-1);
		constexpr int frameLimit = 1024 * 1024;
		constexpr int chunkLimit = 256 * 1024;
		constexpr int reassembledLimit = 64 * 1024 * 1024;
		const int expectedCount = byteLength > 0 ? (byteLength + chunkLimit - 1) / chunkLimit : 0;
		if (!session.protocolV2 || id.isEmpty() || id.size() > 128 || index < 0 || count < 2 ||
			byteLength < frameLimit || byteLength > reassembledLimit || count != expectedCount || index >= count) {
			failSession(session, QStringLiteral("Invalid RPC chunk sequence."));
			return;
		}
		const QByteArray encoded = frame.value("data").toString().toLatin1();
		const QByteArray bytes = QByteArray::fromBase64(encoded);
		if (bytes.isEmpty() || bytes.size() > chunkLimit || bytes.toBase64() != encoded) {
			failSession(session, QStringLiteral("Invalid RPC chunk data."));
			return;
		}
		if (session.chunkCount == 0) {
			if (index != 0) {
				failSession(session, QStringLiteral("RPC chunk sequence did not start at index zero."));
				return;
			}
			session.chunkId = id;
			session.chunkCount = count;
			session.chunkIndex = 0;
			session.chunkByteLength = byteLength;
			session.chunkBuffer.clear();
			session.chunkBuffer.reserve(byteLength);
		}
		if (session.chunkId != id || session.chunkCount != count || session.chunkByteLength != byteLength ||
			session.chunkIndex != index) {
			failSession(session, QStringLiteral("RPC chunk sequence was interrupted."));
			return;
		}
		session.chunkBuffer.append(bytes);
		++session.chunkIndex;
		if (session.chunkBuffer.size() > session.chunkByteLength) {
			failSession(session, QStringLiteral("RPC chunk sequence exceeded its declared size."));
			return;
		}
		if (session.chunkIndex != session.chunkCount) return;
		if (session.chunkBuffer.size() != session.chunkByteLength) {
			failSession(session, QStringLiteral("RPC chunk sequence was incomplete."));
			return;
		}

		const QByteArray complete = std::move(session.chunkBuffer);
		session.chunkId.clear();
		session.chunkCount = 0;
		session.chunkIndex = 0;
		session.chunkByteLength = 0;
		QJsonParseError parseError;
		const QJsonDocument document = QJsonDocument::fromJson(complete, &parseError);
		if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
			failSession(session, QStringLiteral("Invalid reassembled RPC frame: %1").arg(parseError.errorString()));
			return;
		}
		handleFrame(session, document.object());
	}

	void handleFrame(Session &session, const QJsonObject &frame) {
		if (session.failureReported) return;
		const QString type = frame.value("type").toString();
		if (type == QLatin1String("ready")) {
			if (session.ready || session.failureReported) return;
			session.ready = true;
			session.loadingHistory = true;
			setStatus(session, QStringLiteral("ready"));
			bool supportsV2 = false;
			for (const QJsonValue &version : frame.value("supportedProtocolVersions").toArray()) {
				if (version.toInt() == 2) supportsV2 = true;
			}
			if (supportsV2) {
				const QString id = newId();
				session.pending.insert(id, {QStringLiteral("negotiate_protocol"), {}, ++nextRequest});
				if (!writeFrame(session, {{"type", "negotiate_protocol"}, {"id", id}, {"protocolVersion", 2}}))
					failSession(session, QStringLiteral("Could not negotiate RPC protocol v2"));
			} else {
				startRpcSession(session);
			}
			return;
		}
		if (type == QLatin1String("response")) {
			handleResponse(session, frame);
			return;
		}
		if (type == QLatin1String("extension_ui_request")) {
			handleUiRequest(session, frame);
			return;
		}
		if (type == QLatin1String("control_open_state")) {
			const QString sessionId = frame.value("sessionId").toString();
			if (!sessionId.isEmpty() && sessionId == session.sessionId) {
				setControlOpen(session, frame.value("open").toBool());
				if (indexOf(session) == current) emit owner->controlOpenChanged();
			}
			return;
		}
		if (type == QLatin1String("control_requests_update")) {
			const QString sessionId = frame.value("sessionId").toString();
			if (!sessionId.isEmpty() && sessionId == session.sessionId) {
				session.controlRequests = frame.value("requests").toArray().toVariantList();
				session.controlRequestsLoading = false;
				session.controlRequestError.clear();
				if (indexOf(session) == current) emit owner->controlRequestsChanged();
			}
			return;
		}
		if (type == QLatin1String("rpc_frame_error")) {
			appendMessage(session, QStringLiteral("system"), frame.value("error").toString(QStringLiteral("RPC frame could not be delivered.")),
				QStringLiteral("Protocol limit"));
			return;
		}
		if (type == QLatin1String("message_start") || type == QLatin1String("message_update") || type == QLatin1String("message_end")) {
			handleMessageEvent(session, frame);
			return;
		}
		if (type == QLatin1String("agent_start")) {
			setBusy(session, true);
			setStatus(session, QStringLiteral("working"));
			return;
		}
		if (type == QLatin1String("agent_end") || type == QLatin1String("agent_pause") || type == QLatin1String("session_settled")) {
			const bool pendingWork = type == QLatin1String("agent_end") &&
				(!frame.value("isTerminal").toBool(true) || frame.value("awaitingAsyncWork").toBool());
			setBusy(session, pendingWork);
			if (session.ready) setStatus(session, pendingWork ? QStringLiteral("working") : QStringLiteral("ready"));
			return;
		}
		if (type == QLatin1String("prompt_result")) {
			if (frame.value("status").toString() == QLatin1String("error")) {
				const QString error = frame.value("error").toObject().value("message").toString();
				if (!error.isEmpty()) appendMessage(session, QStringLiteral("system"), error, QStringLiteral("Request failed"));
			}
			return;
		}
		if (type == QLatin1String("tool_execution_start") || type == QLatin1String("tool_execution_update") ||
			type == QLatin1String("tool_execution_end")) {
			const QString id = QStringLiteral("tool-%1").arg(frame.value("toolCallId").toString());
			const QString name = frame.value("toolName").toString();
			QString body;
			if (type == QLatin1String("tool_execution_start")) {
				body = compactValue(frame.value("args"));
				if (body.isEmpty()) body = QStringLiteral("Running…");
			} else if (type == QLatin1String("tool_execution_update")) {
				body = compactValue(frame.value("partialResult"));
				if (body.isEmpty()) body = compactValue(frame.value("args"));
			} else {
				body = compactValue(frame.value("result"));
				if (body.isEmpty()) body = frame.value("isError").toBool() ? QStringLiteral("Tool failed") : QStringLiteral("Done");
			}
			QString label = name;
			if (frame.value("isError").toBool()) label += QStringLiteral(" · error");
			session.messages->upsert(id, QStringLiteral("tool"), body, label);
			scheduleDesktopStatus(session);
			return;
		}
		if (type == QLatin1String("notify")) {
			appendMessage(session, QStringLiteral("system"), frame.value("message").toString(),
				frame.value("notifyType").toString(QStringLiteral("info")));
		}
	}

	void readOutput(Session &session) {
		if (session.failureReported) return;
		session.stdoutBuffer += session.process->readAllStandardOutput();
		qsizetype newline = -1;
		while ((newline = session.stdoutBuffer.indexOf('\n')) >= 0) {
			const QByteArray line = session.stdoutBuffer.left(newline).trimmed();
			session.stdoutBuffer.remove(0, newline + 1);
			if (line.isEmpty()) continue;
			QJsonParseError parseError;
			const QJsonDocument document = QJsonDocument::fromJson(line, &parseError);
			if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
				if (session.chunkCount > 0) {
					failSession(session, QStringLiteral("Invalid RPC chunk sequence."));
					return;
				}
				appendMessage(session, QStringLiteral("system"),
					QStringLiteral("Invalid RPC output: %1").arg(parseError.errorString()), QStringLiteral("Protocol error"));
				continue;
			}
			const QJsonObject frame = document.object();
			if (frame.value("type").toString() == QLatin1String("rpc_chunk")) {
				handleRpcChunk(session, frame);
			} else if (session.chunkCount > 0) {
				failSession(session, QStringLiteral("RPC chunk sequence was interrupted."));
			} else {
				handleFrame(session, frame);
			}
		}
	}

	void createSession(const QString &directory, bool fresh = false) {
		QString path = directory;
		if (path.isEmpty()) {
			if (const Session *session = active()) path = session->cwd;
			else path = QDir::currentPath();
		}
		path = QDir::cleanPath(QFileInfo(path).absoluteFilePath());

		auto session = std::make_unique<Session>();
		session->cwd = path;
		if (fresh) session->sessionId = QUuid::createUuid().toString(QUuid::WithoutBraces).toLower();
		QFileInfo pathInfo(path);
		session->title = pathInfo.fileName();
		if (session->title.isEmpty()) session->title = path;
		session->messages = new MessageListModel(owner);
		session->process = new QProcess(owner);
		session->desktopStatusTimer = new QTimer(owner);
		session->desktopStatusTimer->setSingleShot(true);
		Session *raw = session.get();
		QObject::connect(raw->desktopStatusTimer, &QTimer::timeout, owner,
			[this, raw] { requestDesktopStatus(*raw); });
		const int index = static_cast<int>(sessionList.size());
		sessionList.push_back(std::move(session));
		sessionModel->append({raw->title, raw->cwd, raw->status, raw->controlOpen});

		if (!pathInfo.exists() || !pathInfo.isDir()) {
			failSession(*raw, QStringLiteral("Working directory does not exist: %1").arg(path));
			return;
		}

		auto *process = raw->process;
		process->setWorkingDirectory(path);
		QObject::connect(process, &QProcess::readyReadStandardOutput, owner, [this, raw] { readOutput(*raw); });
		QObject::connect(process, &QProcess::readyReadStandardError, owner, [raw] {
			raw->stderrText += QString::fromUtf8(raw->process->readAllStandardError());
			constexpr qsizetype limit = 16000;
			if (raw->stderrText.size() > limit) raw->stderrText = raw->stderrText.right(limit);
		});
		QObject::connect(process, &QProcess::errorOccurred, owner, [this, raw](QProcess::ProcessError error) {
			if (error == QProcess::FailedToStart) failSession(*raw, raw->process->errorString());
		});
		QObject::connect(process, &QProcess::finished, owner,
			[this, raw](int exitCode, QProcess::ExitStatus exitStatus) {
				if (shuttingDown || raw->failureReported) return;
				const QString reason = exitStatus == QProcess::CrashExit
					? QStringLiteral("omp crashed (exit code %1)").arg(exitCode)
					: QStringLiteral("omp exited (exit code %1)").arg(exitCode);
				failSession(*raw, reason);
			});

		QStringList arguments{QStringLiteral("--mode"), QStringLiteral("rpc-ui")};
		if (fresh) {
			arguments << QStringLiteral("--session-id") << raw->sessionId;
		}
		process->start(QStringLiteral("omp"), arguments);
		if (current < 0) {
			current = index;
			emit owner->currentIndexChanged();
			emit owner->cwdChanged();
			emit owner->statusChanged();
			emit owner->modelNameChanged();
			emit owner->busyChanged();
			emit owner->messagesChanged();
			emit owner->draftChanged();
			emit owner->questionChanged();
			emit owner->desktopStatusChanged();
			emit owner->controlOpenChanged();
			emit owner->controlRequestsChanged();
			emit owner->reportChanged();
		}
	}
};

} // namespace WorkspacePrivate

using WorkspacePrivate::QueuedUiRequest;
using WorkspacePrivate::UiFieldMapping;
using WorkspacePrivate::WorkspaceData;

Workspace::Workspace(QObject *parent) : QObject(parent), data_(std::make_unique<WorkspaceData>(this)) {
	data_->remote->start();
	data_->createSession(QDir::currentPath());
}

Workspace::~Workspace() {
	if (!data_) return;
	data_->remote->stop();
	data_->shuttingDown = true;
	for (const auto &session : data_->sessionList) {
		if (session->process && session->process->state() == QProcess::Running) {
			data_->writeFrame(*session, {{"type", "abort"}, {"id", data_->newId()}});
			session->process->terminate();
		}
	}
	for (const auto &session : data_->sessionList) {
		if (!session->process || session->process->state() == QProcess::NotRunning) continue;
		if (!session->process->waitForFinished(500)) {
			session->process->kill();
			session->process->waitForFinished(1000);
		}
	}
}

QAbstractItemModel *Workspace::sessions() const { return data_->sessionModel; }
int Workspace::currentIndex() const { return data_->current; }
QString Workspace::cwd() const { const auto *session = data_->active(); return session ? session->cwd : QString(); }
QString Workspace::status() const { const auto *session = data_->active(); return session ? session->status : QString(); }
QString Workspace::modelName() const { const auto *session = data_->active(); return session ? session->modelName : QString(); }
bool Workspace::busy() const { const auto *session = data_->active(); return session && session->busy; }
QAbstractItemModel *Workspace::messages() const { const auto *session = data_->active(); return session ? session->messages : nullptr; }
QString Workspace::draft() const { const auto *session = data_->active(); return session ? session->draft : QString(); }
QVariantMap Workspace::question() const { const auto *session = data_->active(); return session ? session->question : QVariantMap(); }
RemoteClient *Workspace::remote() const { return data_->remote; }
QVariantMap Workspace::desktopStatus() const { const auto *session = data_->active(); return session ? session->desktopStatus : QVariantMap(); }
bool Workspace::desktopStatusLoading() const { const auto *session = data_->active(); return session && session->desktopStatusLoading; }
QString Workspace::desktopStatusError() const { const auto *session = data_->active(); return session ? session->desktopStatusError : QString(); }
bool Workspace::controlOpen() const { const auto *session = data_->active(); return session && session->controlOpen; }
bool Workspace::controlOpenKnown() const { const auto *session = data_->active(); return session && session->controlOpenKnown; }
bool Workspace::controlOpenChanging() const { const auto *session = data_->active(); return session && session->controlOpenChanging; }
QVariantList Workspace::controlRequests() const { const auto *session = data_->active(); return session ? session->controlRequests : QVariantList(); }
bool Workspace::controlRequestsLoading() const { const auto *session = data_->active(); return session && session->controlRequestsLoading; }
QString Workspace::controlRequestError() const { const auto *session = data_->active(); return session ? session->controlRequestError : QString(); }
QVariantMap Workspace::usageReport() const { const auto *session = data_->active(); return session ? session->usageReport : QVariantMap(); }
QVariantMap Workspace::statisticsReport() const { const auto *session = data_->active(); return session ? session->statisticsReport : QVariantMap(); }
bool Workspace::usageReportLoading() const { const auto *session = data_->active(); return session && session->usageReportLoading; }
bool Workspace::statisticsReportLoading() const { const auto *session = data_->active(); return session && session->statisticsReportLoading; }
QString Workspace::usageReportError() const { const auto *session = data_->active(); return session ? session->usageReportError : QString(); }
QString Workspace::statisticsReportError() const { const auto *session = data_->active(); return session ? session->statisticsReportError : QString(); }

void Workspace::setDraft(const QString &draft) {
	if (auto *session = data_->active()) data_->setDraft(*session, draft);
}

void Workspace::selectSession(int index) {
	if (index < 0 || static_cast<size_t>(index) >= data_->sessionList.size() || index == data_->current) return;
	data_->current = index;
	emit currentIndexChanged();
	emit cwdChanged();
	emit statusChanged();
	emit modelNameChanged();
	emit busyChanged();
	emit messagesChanged();
	emit draftChanged();
	emit questionChanged();
	emit desktopStatusChanged();
	emit controlOpenChanged();
	emit controlRequestsChanged();
	emit reportChanged();
	if (auto *session = data_->active()) {
		if (!session->controlOpenKnown) data_->requestControlOpen(*session);
		data_->requestControlRequests(*session);
		data_->scheduleDesktopStatus(*session);
	}
}

void Workspace::newSession(const QString &directory) {
	data_->createSession(directory, true);
	const int index = static_cast<int>(data_->sessionList.size()) - 1;
	if (index != data_->current) selectSession(index);
}

void Workspace::refreshDesktopStatus() {
	auto *session = data_->active();
	if (!session) return;
	if (session->desktopStatusTimer) session->desktopStatusTimer->stop();
	data_->requestDesktopStatus(*session);
}

void Workspace::setControlOpen(bool open) {
	auto *session = data_->active();
	if (!session || !session->ready || session->sessionId.isEmpty() || session->controlOpenChanging)
		return;
	if (session->controlOpenKnown && session->controlOpen == open) return;
	session->controlOpenChanging = true;
	emit controlOpenChanged();
	const QString id = data_->newId();
	session->pending.insert(id,
		{QStringLiteral("set_control_open"), {}, ++data_->nextRequest, {}, 0, session->sessionId});
	if (!data_->writeFrame(*session,
			{{"type", "set_control_open"}, {"id", id}, {"sessionId", session->sessionId}, {"open", open}})) {
		session->pending.remove(id);
		session->controlOpenChanging = false;
		emit controlOpenChanged();
	}
}

void Workspace::refreshControlRequests() {
	if (auto *session = data_->active()) data_->requestControlRequests(*session);
}

void Workspace::decideControlRequest(const QString &requestId, const QString &decision) {
	auto *session = data_->active();
	if (!session || !session->ready || session->sessionId.isEmpty() || requestId.isEmpty() ||
		(decision != QLatin1String("allow_10m") && decision != QLatin1String("allow_session") &&
			decision != QLatin1String("deny")))
		return;
	session->controlRequestError.clear();
	const QString id = data_->newId();
	session->pending.insert(id,
		{QStringLiteral("decide_control_request"), {}, ++data_->nextRequest, {}, 0,
			session->sessionId, requestId});
	if (!data_->writeFrame(*session, {{"type", "decide_control_request"}, {"id", id},
			{"sessionId", session->sessionId}, {"requestId", requestId}, {"decision", decision}})) {
		session->pending.remove(id);
		session->controlRequestError = QStringLiteral("无法处理控制请求");
	}
	emit controlRequestsChanged();
}

void Workspace::loadDesktopReport(const QString &report, const QString &range, bool refresh) {
	auto *session = data_->active();
	if (!session) return;
	data_->requestDesktopReport(*session, report, range, refresh);
}

void Workspace::send(const QString &message) {
	if (auto *session = data_->active()) data_->submitPrompt(*session, message);
}

void Workspace::abort() {
	if (auto *session = data_->active(); session && session->ready) {
		data_->clearUiRequests(*session, true);
		data_->writeFrame(*session, {{"type", "abort"}, {"id", data_->newId()}});
	}
}

void Workspace::answer(const QString &value) {
	auto *session = data_->active();
	if (!session || session->uiRequests.isEmpty() || !session->ready) return;
	const QueuedUiRequest &request = session->uiRequests.head();
	if (!value.isEmpty() && (request.method == QLatin1String("ask") || request.method == QLatin1String("form"))) return;
	if (request.question.value(QStringLiteral("type")).toString() == QLatin1String("unsupported") && !value.isEmpty()) return;
	QJsonObject response{{"type", "extension_ui_response"}, {"id", request.id}};
	if (value.isEmpty()) {
		response.insert(QStringLiteral("cancelled"), true);
	} else if (request.method == QLatin1String("confirm")) {
		response.insert(QStringLiteral("confirmed"), value.compare(QStringLiteral("yes"), Qt::CaseInsensitive) == 0);
	} else {
		response.insert(QStringLiteral("value"), value);
	}
	if (data_->writeFrame(*session, response)) data_->finishUiRequest(*session);
}

void Workspace::answerForm(const QVariantList &values) {
	auto *session = data_->active();
	if (!session || session->uiRequests.isEmpty() || !session->ready) return;
	const QueuedUiRequest &request = session->uiRequests.head();
	if ((request.method != QLatin1String("ask") && request.method != QLatin1String("form")) ||
		values.size() != request.fields.size())
		return;

	auto selectedValues = [](const UiFieldMapping &field, const QVariant &input) {
		QStringList selected;
		if (field.type == QLatin1String("text")) {
			if (!input.toString().isEmpty()) selected.append(input.toString());
			return selected;
		}
		QStringList labels = input.toStringList();
		if (labels.isEmpty() && input.canConvert<QVariantList>()) {
			for (const QVariant &item : input.toList()) {
				const QString label = item.toString();
				if (!label.isEmpty()) labels.append(label);
			}
		} else if (field.type == QLatin1String("single") && !input.toString().isEmpty()) {
			labels = {input.toString()};
		}
		for (const QString &label : labels) {
			const int index = field.optionLabels.indexOf(label);
			selected.append(index >= 0 ? field.optionValues.value(index, label) : label);
			if (field.type == QLatin1String("single")) break;
		}
		return selected;
	};

	QJsonObject response{{"type", "extension_ui_response"}, {"id", request.id}};
	if (request.method == QLatin1String("ask")) {
		QJsonArray answers;
		for (int index = 0; index < request.fields.size(); ++index) {
			const UiFieldMapping &field = request.fields.at(index);
			const QStringList selected = selectedValues(field, values.at(index));
			if (field.required && selected.isEmpty()) {
				session->uiRequests.head().question.insert(QStringLiteral("message"),
					QStringLiteral("Please answer all required questions."));
				data_->publishQuestion(*session);
				return;
			}
			QJsonArray selectedOptions;
			if (field.type != QLatin1String("text")) {
				for (const QString &value : selected) selectedOptions.append(value);
			}
			QJsonObject answer{{"id", field.name}, {"selectedOptions", selectedOptions}};
			if (field.type == QLatin1String("text") && !selected.isEmpty())
				answer.insert(QStringLiteral("customInput"), selected.first());
			answers.append(answer);
		}
		response.insert(QStringLiteral("answers"), answers);
	} else {
		QJsonObject data = request.hiddenData;
		for (int index = 0; index < request.fields.size(); ++index) {
			const UiFieldMapping &field = request.fields.at(index);
			const QStringList selected = selectedValues(field, values.at(index));
			if (field.required && selected.isEmpty()) {
				session->uiRequests.head().question.insert(QStringLiteral("message"),
					QStringLiteral("Please fill all required fields."));
				data_->publishQuestion(*session);
				return;
			}
			if (field.type == QLatin1String("multiple")) {
				QJsonArray list;
				for (const QString &value : selected) list.append(value);
				data.insert(field.name, list);
			} else {
				data.insert(field.name, selected.isEmpty() ? QString() : selected.first());
			}
		}
		response.insert(QStringLiteral("data"), data);
	}
	if (data_->writeFrame(*session, response)) data_->finishUiRequest(*session);
}
