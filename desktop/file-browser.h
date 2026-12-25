#pragma once

#include <QAbstractListModel>
#include <QFont>
#include <QQuickTextDocument>
#include <QSyntaxHighlighter>
#include <QVector>
#include <QtQml/qqmlregistration.h>

class FileBrowserModel : public QAbstractListModel {
	Q_OBJECT
	QML_ELEMENT
	Q_PROPERTY(QFont codeFont READ codeFont CONSTANT)
	Q_PROPERTY(QString rootPath READ rootPath WRITE setRootPath NOTIFY rootPathChanged)
	Q_PROPERTY(QString selectedPath READ selectedPath NOTIFY fileChanged)
	Q_PROPERTY(QString selectedRelativePath READ selectedRelativePath NOTIFY fileChanged)
	Q_PROPERTY(QString selectedFileName READ selectedFileName NOTIFY fileChanged)
	Q_PROPERTY(QString fileContent READ fileContent NOTIFY fileChanged)
	Q_PROPERTY(QString markdownPreviewHtml READ markdownPreviewHtml NOTIFY fileChanged)
	Q_PROPERTY(bool isMarkdownFile READ isMarkdownFile NOTIFY fileChanged)
	Q_PROPERTY(QString fileError READ fileError NOTIFY fileChanged)
	Q_PROPERTY(int lineCount READ lineCount NOTIFY fileChanged)

public:
	explicit FileBrowserModel(QObject* parent = nullptr);

	enum Role {
		NameRole = Qt::UserRole + 1,
		PathRole,
		DepthRole,
		IsDirectoryRole,
		ExpandedRole,
		IsMessageRole,
	};

	QString rootPath() const;
	QFont codeFont() const;
	void setRootPath(const QString& path);

	QString selectedPath() const;
	QString selectedRelativePath() const;
	QString selectedFileName() const;
	QString fileContent() const;
	QString markdownPreviewHtml() const;
	bool isMarkdownFile() const;
	QString fileError() const;
	int lineCount() const;

	int rowCount(const QModelIndex& parent = {}) const override;
	QVariant data(const QModelIndex& index, int role = Qt::DisplayRole) const override;
	QHash<int, QByteArray> roleNames() const override;

	Q_INVOKABLE void toggleExpanded(const QString& path);
	Q_INVOKABLE void openFile(const QString& path);

signals:
	void rootPathChanged();
	void fileChanged();

private:
	struct Entry {
		QString name;
		QString path;
		int depth = 0;
		bool isDirectory = false;
		bool expanded = false;
		bool isMessage = false;
	};

	QVector<Entry> listDirectory(const QString& path, int depth) const;
	static Entry messageEntry(const QString& text, int depth);
	bool isWithinRoot(const QString& canonicalPath) const;
	void setFileError(const QString& error);

	QString rootPath_;
	QString selectedPath_;
	QString selectedRelativePath_;
	QString selectedFileName_;
	QString fileContent_;
	QString markdownPreviewHtml_;
	bool isMarkdownFile_ = false;
	QString fileError_;
	int lineCount_ = 0;
	QVector<Entry> entries_;
};

class FileSyntaxHighlighter : public QSyntaxHighlighter {
	Q_OBJECT
	QML_ELEMENT
	Q_PROPERTY(QQuickTextDocument* textDocument READ textDocument WRITE setTextDocument)
	Q_PROPERTY(QString sourceName READ sourceName WRITE setSourceName NOTIFY sourceNameChanged)

public:
	explicit FileSyntaxHighlighter(QObject* parent = nullptr);

	QQuickTextDocument* textDocument() const;
	void setTextDocument(QQuickTextDocument* document);

	QString sourceName() const;
	void setSourceName(const QString& sourceName);

signals:
	void sourceNameChanged();

protected:
	void highlightBlock(const QString& text) override;

private:
	QQuickTextDocument* textDocument_ = nullptr;
	QString sourceName_;
};
