#include "file-browser.h"

#include <QColor>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFont>
#include <QRegularExpression>
#include <QStringDecoder>
#include <QTextCharFormat>
#include <utility>

namespace {

constexpr qsizetype MaximumFileBytes = 2 * 1024 * 1024;
constexpr qsizetype MaximumDirectoryEntries = 1200;

QTextCharFormat makeCharFormat(const QColor& color, bool bold = false) {
	QTextCharFormat result;
	result.setForeground(color);
	if (bold)
		result.setFontWeight(QFont::DemiBold);
	return result;
}

} // namespace

FileBrowserModel::FileBrowserModel(QObject* parent) : QAbstractListModel(parent) {}

FileBrowserModel::Entry FileBrowserModel::messageEntry(const QString& text, int depth) {
	Entry entry;
	entry.name = text;
	entry.depth = depth;
	entry.isMessage = true;
	return entry;
}

QString FileBrowserModel::rootPath() const {
	return rootPath_;
}

void FileBrowserModel::setRootPath(const QString& path) {
	const QFileInfo info(path);
	const QString canonicalPath = info.isDir() ? info.canonicalFilePath() : QString{};
	const QString nextRoot = canonicalPath.isEmpty() ? QString{} : QDir::cleanPath(canonicalPath);
	const bool changed = nextRoot != rootPath_;

	beginResetModel();
	rootPath_ = nextRoot;
	entries_ = rootPath_.isEmpty() ? QVector<Entry>{messageEntry("无法打开工作目录", 0)} : listDirectory(rootPath_, 0);
	selectedPath_.clear();
	selectedRelativePath_.clear();
	selectedFileName_.clear();
	fileContent_.clear();
	fileError_.clear();
	lineCount_ = 0;
	endResetModel();

	if (changed)
		emit rootPathChanged();
	emit fileChanged();
}

QString FileBrowserModel::selectedPath() const {
	return selectedPath_;
}

QString FileBrowserModel::selectedRelativePath() const {
	return selectedRelativePath_;
}

QString FileBrowserModel::selectedFileName() const {
	return selectedFileName_;
}

QString FileBrowserModel::fileContent() const {
	return fileContent_;
}

QString FileBrowserModel::fileError() const {
	return fileError_;
}

int FileBrowserModel::lineCount() const {
	return lineCount_;
}

int FileBrowserModel::rowCount(const QModelIndex& parent) const {
	return parent.isValid() ? 0 : entries_.size();
}

QVariant FileBrowserModel::data(const QModelIndex& index, int role) const {
	if (!index.isValid() || index.row() < 0 || index.row() >= entries_.size())
		return {};

	const Entry& entry = entries_.at(index.row());
	switch (role) {
	case Qt::DisplayRole:
	case NameRole:
		return entry.name;
	case PathRole:
		return entry.path;
	case DepthRole:
		return entry.depth;
	case IsDirectoryRole:
		return entry.isDirectory;
	case ExpandedRole:
		return entry.expanded;
	case IsMessageRole:
		return entry.isMessage;
	default:
		return {};
	}
}

QHash<int, QByteArray> FileBrowserModel::roleNames() const {
	return {
		{NameRole, "name"},
		{PathRole, "path"},
		{DepthRole, "depth"},
		{IsDirectoryRole, "isDirectory"},
		{ExpandedRole, "expanded"},
		{IsMessageRole, "isMessage"},
	};
}

void FileBrowserModel::toggleExpanded(const QString& path) {
	if (path.isEmpty())
		return;

	for (qsizetype row = 0; row < entries_.size(); ++row) {
		Entry& entry = entries_[row];
		if (entry.path != path || !entry.isDirectory || entry.isMessage)
			continue;

		if (entry.expanded) {
			qsizetype end = row + 1;
			while (end < entries_.size() && entries_.at(end).depth > entry.depth)
				++end;
			if (end > row + 1) {
				beginRemoveRows({}, static_cast<int>(row + 1), static_cast<int>(end - 1));
				entries_.remove(row + 1, end - row - 1);
				endRemoveRows();
			}
			entry.expanded = false;
		} else {
			const QVector<Entry> children = listDirectory(entry.path, entry.depth + 1);
			entry.expanded = true;
			if (!children.isEmpty()) {
				beginInsertRows({}, static_cast<int>(row + 1), static_cast<int>(row + children.size()));
				for (qsizetype i = 0; i < children.size(); ++i)
					entries_.insert(row + 1 + i, children.at(i));
				endInsertRows();
			}
		}

		const QModelIndex changedIndex = index(static_cast<int>(row), 0);
		emit dataChanged(changedIndex, changedIndex, {ExpandedRole});
		return;
	}
}

void FileBrowserModel::openFile(const QString& path) {
	const QFileInfo info(path);
	const QString canonicalPath = info.canonicalFilePath();
	if (canonicalPath.isEmpty() || info.isSymLink() || !info.isFile() || !isWithinRoot(canonicalPath)) {
		selectedPath_.clear();
		selectedRelativePath_.clear();
		selectedFileName_.clear();
		fileContent_.clear();
		lineCount_ = 0;
		fileError_ = "此文件不在工作目录内，无法打开";
		emit fileChanged();
		return;
	}

	selectedPath_ = canonicalPath;
	selectedRelativePath_ = QDir(rootPath_).relativeFilePath(canonicalPath);
	selectedFileName_ = info.fileName();
	fileContent_.clear();
	lineCount_ = 0;

	if (!info.isReadable()) {
		setFileError("没有读取此文件的权限");
		return;
	}
	if (info.size() > MaximumFileBytes) {
		setFileError("文件超过 2 MiB，未加载");
		return;
	}

	QFile file(canonicalPath);
	if (!file.open(QIODevice::ReadOnly)) {
		setFileError(QString("无法读取文件：%1").arg(file.errorString()));
		return;
	}
	const QByteArray bytes = file.read(MaximumFileBytes + 1);
	if (bytes.size() > MaximumFileBytes) {
		setFileError("文件超过 2 MiB，未加载");
		return;
	}
	if (file.error() != QFile::NoError) {
		setFileError(QString("读取文件失败：%1").arg(file.errorString()));
		return;
	}
	if (bytes.contains('\0')) {
		setFileError("此文件包含二进制数据，无法作为代码预览");
		return;
	}

	QStringDecoder decoder(QStringDecoder::Utf8);
	const QString decoded = decoder(bytes);
	if (decoder.hasError()) {
		setFileError("此文件不是有效的 UTF-8 文本");
		return;
	}

	fileContent_ = decoded;
	lineCount_ = decoded.count(QLatin1Char('\n')) + 1;
	fileError_.clear();
	emit fileChanged();
}

QVector<FileBrowserModel::Entry> FileBrowserModel::listDirectory(const QString& path, int depth) const {
	const QFileInfo directoryInfo(path);
	if (!directoryInfo.isReadable())
		return {messageEntry("无法读取此目录", depth)};

	const QDir directory(path);
	const QFileInfoList children = directory.entryInfoList(
		QDir::AllEntries | QDir::NoDotAndDotDot | QDir::Hidden | QDir::System,
		QDir::DirsFirst | QDir::Name | QDir::IgnoreCase);
	QVector<Entry> entries;
	entries.reserve(qMin(children.size(), static_cast<qsizetype>(MaximumDirectoryEntries + 1)));

	for (const QFileInfo& info : children) {
		if (info.isSymLink() || (!info.isDir() && !info.isFile()))
			continue;

		const QString canonicalPath = info.canonicalFilePath();
		if (canonicalPath.isEmpty() || !isWithinRoot(canonicalPath))
			continue;
		if (entries.size() >= MaximumDirectoryEntries) {
			entries.push_back(messageEntry("目录项过多，后续内容已隐藏", depth));
			break;
		}

		Entry entry;
		entry.name = info.fileName();
		entry.path = canonicalPath;
		entry.depth = depth;
		entry.isDirectory = info.isDir();
		entries.push_back(std::move(entry));
	}

	if (entries.isEmpty())
		entries.push_back(messageEntry("此目录为空", depth));
	return entries;
}

bool FileBrowserModel::isWithinRoot(const QString& canonicalPath) const {
	if (rootPath_.isEmpty())
		return false;
	const QString relativePath = QDir::fromNativeSeparators(QDir(rootPath_).relativeFilePath(canonicalPath));
	return relativePath != "." && relativePath != ".." && !relativePath.startsWith("../")
		&& !QDir::isAbsolutePath(relativePath);
}

void FileBrowserModel::setFileError(const QString& error) {
	fileContent_.clear();
	lineCount_ = 0;
	fileError_ = error;
	emit fileChanged();
}

FileSyntaxHighlighter::FileSyntaxHighlighter(QObject* parent) : QSyntaxHighlighter(parent) {}

QQuickTextDocument* FileSyntaxHighlighter::textDocument() const {
	return textDocument_;
}

void FileSyntaxHighlighter::setTextDocument(QQuickTextDocument* document) {
	if (textDocument_ == document)
		return;
	textDocument_ = document;
	setDocument(document ? document->textDocument() : nullptr);
}

QString FileSyntaxHighlighter::sourceName() const {
	return sourceName_;
}

void FileSyntaxHighlighter::setSourceName(const QString& sourceName) {
	if (sourceName_ == sourceName)
		return;
	sourceName_ = sourceName;
	emit sourceNameChanged();
	rebuildRules();
}

void FileSyntaxHighlighter::rebuildRules() {
	rules_.clear();
	const QString suffix = QFileInfo(sourceName_).suffix().toLower();
	const bool hashComments = suffix == "py" || suffix == "sh" || suffix == "bash" || suffix == "yml"
		|| suffix == "yaml" || suffix == "toml" || suffix == "rb";
	const bool slashComments = suffix == "c" || suffix == "cc" || suffix == "cpp" || suffix == "h"
		|| suffix == "hpp" || suffix == "js" || suffix == "jsx" || suffix == "ts" || suffix == "tsx"
		|| suffix == "qml" || suffix == "rs" || suffix == "java" || suffix == "go" || suffix == "css";

	const auto addRule = [this](const QString& pattern, const QColor& color, bool bold = false) {
		Rule rule;
		rule.pattern = QRegularExpression(pattern);
		rule.format = makeCharFormat(color, bold);
		rules_.push_back(std::move(rule));
	};

	if (suffix == "json" || suffix == "jsonc") {
		addRule(R"(\b(?:true|false|null)\b)", QColor("#c792ea"), true);
	} else if (suffix == "qml" || suffix == "js" || suffix == "jsx" || suffix == "ts" || suffix == "tsx"
		|| suffix == "cpp" || suffix == "cc" || suffix == "h" || suffix == "hpp" || suffix == "c"
		|| suffix == "rs" || suffix == "java" || suffix == "go" || suffix == "py") {
		addRule(
			R"(\b(?:class|struct|enum|interface|type|function|fn|def|return|if|else|for|while|switch|case|break|continue|const|let|var|mut|static|readonly|public|private|protected|import|export|from|as|new|this|self|super|true|false|null|None|async|await|try|catch|throw|in|of|extends|implements|namespace|using|package|mod|pub|impl|match|where|is|with|yield)\b)",
			QColor("#c792ea"), true);
	}

	addRule(R"(\b(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)", QColor("#f2a97d"));
	if (slashComments)
		addRule(R"(//.*|/\*.*?\*/)", QColor("#78839a"));
	if (hashComments)
		addRule(R"(#.*)", QColor("#78839a"));
	addRule(R"("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)", QColor("#b9d99c"));
	if (textDocument_)
		rehighlight();
}

void FileSyntaxHighlighter::highlightBlock(const QString& text) {
	for (const Rule& rule : rules_) {
		auto matches = rule.pattern.globalMatch(text);
		while (matches.hasNext()) {
			const QRegularExpressionMatch match = matches.next();
			setFormat(match.capturedStart(), match.capturedLength(), rule.format);
		}
	}
}
