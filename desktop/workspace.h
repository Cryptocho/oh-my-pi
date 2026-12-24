#pragma once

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

	Q_INVOKABLE void selectSession(int index);
	Q_INVOKABLE void newSession(const QString &directory);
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

private:
	std::unique_ptr<WorkspacePrivate::WorkspaceData> data_;
};
