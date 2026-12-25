#include "file-browser.h"

#include <QColor>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFont>
#include <QGuiApplication>
#include <QRegularExpression>
#include <QSet>
#include <QStringDecoder>
#include <QStringList>
#include <QTextBlock>
#include <QTextCharFormat>
#include <QTextCursor>
#include <QTextDocument>
#include <QTextFragment>
#include <QStringView>
#include <QUrl>
#include <algorithm>
#include <utility>

namespace {

constexpr qsizetype MaximumFileBytes = 2 * 1024 * 1024;
constexpr qsizetype MaximumDirectoryEntries = 1200;

QTextCharFormat makeCharFormat(const QColor& color, bool bold = false, bool italic = false) {
	QTextCharFormat result;
	result.setForeground(color);
	if (bold)
		result.setFontWeight(QFont::DemiBold);
	if (italic)
		result.setFontItalic(true);
	return result;
}

bool isMarkdownName(const QString& name) {
	const QString suffix = QFileInfo(name).suffix().toLower();
	return suffix == "md" || suffix == "markdown" || suffix == "mdown" || suffix == "mkd";
}

QString safeMarkdownHtml(const QString& source) {
	QTextDocument document;
	document.setResourceProvider([](const QUrl&) { return QVariant{}; });
	document.setDefaultStyleSheet(QStringLiteral(
		"body { color: #cbd3e2; background-color: transparent; }"
		"h1, h2, h3, h4, h5, h6 { color: #91baff; margin-top: 0.7em; margin-bottom: 0.3em; }"
		"p { margin: 0.35em 0; }"
		"pre, code { font-family: 'JetBrainsMono Nerd Font'; color: #b9d99c; }"
		"pre { background-color: #151a26; padding: 0.45em; }"
		"blockquote { color: #929db2; }"
		"table { border-collapse: collapse; }"
		"th, td { border: 1px solid #354057; padding: 3px 8px; }"));
	QTextDocument::MarkdownFeatures features = QTextDocument::MarkdownDialectGitHub;
	features |= QTextDocument::MarkdownNoHTML;
	document.setMarkdown(source, features);

	QVector<QPair<int, int>> images;
	for (QTextBlock block = document.begin(); block.isValid(); block = block.next()) {
		for (auto iterator = block.begin(); !iterator.atEnd(); ++iterator) {
			const QTextFragment fragment = iterator.fragment();
			if (fragment.isValid() && fragment.charFormat().isImageFormat())
				images.push_back({fragment.position(), fragment.length()});
		}
	}
	std::sort(images.begin(), images.end(), [](const auto& left, const auto& right) {
		return left.first > right.first;
	});
	for (const auto& [position, length] : images) {
		QTextCursor cursor(&document);
		cursor.setPosition(position);
		cursor.setPosition(position + length, QTextCursor::KeepAnchor);
		cursor.removeSelectedText();
	}

	QVector<QPair<int, int>> links;
	for (QTextBlock block = document.begin(); block.isValid(); block = block.next()) {
		for (auto iterator = block.begin(); !iterator.atEnd(); ++iterator) {
			const QTextFragment fragment = iterator.fragment();
			if (fragment.isValid() && fragment.charFormat().isAnchor())
				links.push_back({fragment.position(), fragment.length()});
		}
	}
	for (const auto& [position, length] : links) {
		QTextCursor cursor(&document);
		cursor.setPosition(position);
		cursor.setPosition(position + length, QTextCursor::KeepAnchor);
		QTextCharFormat safeFormat;
		safeFormat.setAnchor(false);
		safeFormat.setAnchorHref({});
		safeFormat.setAnchorNames(QStringList{});
		safeFormat.setForeground(QColor("#cbd3e2"));
		safeFormat.setFontUnderline(false);
		cursor.mergeCharFormat(safeFormat);
	}
	return document.toHtml();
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

QFont FileBrowserModel::codeFont() const {
	QFont font = QGuiApplication::font();
	font.setStyleHint(QFont::Monospace);
	return font;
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
	markdownPreviewHtml_.clear();
	isMarkdownFile_ = false;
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

QString FileBrowserModel::markdownPreviewHtml() const {
	return markdownPreviewHtml_;
}

bool FileBrowserModel::isMarkdownFile() const {
	return isMarkdownFile_;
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
		markdownPreviewHtml_.clear();
		isMarkdownFile_ = false;
		lineCount_ = 0;
		fileError_ = "此文件不在工作目录内，无法打开";
		emit fileChanged();
		return;
	}

	selectedPath_ = canonicalPath;
	selectedRelativePath_ = QDir(rootPath_).relativeFilePath(canonicalPath);
	selectedFileName_ = info.fileName();
	fileContent_.clear();
	markdownPreviewHtml_.clear();
	isMarkdownFile_ = isMarkdownName(selectedFileName_);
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
	markdownPreviewHtml_ = isMarkdownFile_ ? safeMarkdownHtml(decoded) : QString{};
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
	rehighlight();
}

void FileSyntaxHighlighter::highlightBlock(const QString& text) {
	const QString suffix = QFileInfo(sourceName_).suffix().toLower();
	const bool markdown = isMarkdownName(sourceName_);
	const bool python = suffix == "py" || suffix == "pyw";
	const bool rust = suffix == "rs";
	const bool dart = suffix == "dart";
	const bool json = suffix == "json" || suffix == "jsonc";
	const bool slashComments = suffix == "c" || suffix == "h" || suffix == "cc" || suffix == "hh"
		|| suffix == "cpp" || suffix == "cxx" || suffix == "hpp" || suffix == "hxx"
		|| suffix == "js" || suffix == "jsx" || suffix == "mjs" || suffix == "cjs"
		|| suffix == "ts" || suffix == "tsx" || suffix == "qml" || rust || dart
		|| suffix == "java" || suffix == "go" || suffix == "css" || suffix == "jsonc";
	const bool hashComments = python || suffix == "sh" || suffix == "bash" || suffix == "yml"
		|| suffix == "yaml" || suffix == "toml" || suffix == "rb";
	const bool nestedBlockComments = rust || dart;

	const QTextCharFormat keywordFormat = makeCharFormat(QColor("#c792ea"), true);
	const QTextCharFormat typeFormat = makeCharFormat(QColor("#82c7df"));
	const QTextCharFormat functionFormat = makeCharFormat(QColor("#82aaff"));
	const QTextCharFormat stringFormat = makeCharFormat(QColor("#b9d99c"));
	const QTextCharFormat commentFormat = makeCharFormat(QColor("#78839a"), false, true);
	const QTextCharFormat numberFormat = makeCharFormat(QColor("#f2a97d"));
	const QTextCharFormat punctuationFormat = makeCharFormat(QColor("#8f9bb1"));
	const QTextCharFormat headingFormat = makeCharFormat(QColor("#91baff"), true);
	const QTextCharFormat markdownFormat = makeCharFormat(QColor("#d6a5ff"));

	static const QSet<QString> commonTypes{
		"bool", "boolean", "byte", "char", "double", "float", "int", "long", "short", "string", "void",
		"str", "list", "dict", "tuple", "set", "object", "number", "unknown", "never", "any",
		"Vec", "Option", "Result", "String", "Future", "Map", "List", "Set", "Object", "Uint8List",
		"ValueNotifier", "Widget", "BuildContext",
	};
	static const QSet<QString> javascriptKeywords{
		"abstract", "any", "as", "async", "await", "boolean", "break", "case", "catch", "class",
		"const", "continue", "debugger", "declare", "default", "delete", "do", "else", "enum", "export",
		"extends", "false", "finally", "for", "from", "function", "get", "if", "implements", "import",
		"in", "instanceof", "interface", "keyof", "let", "namespace", "new", "null", "of", "package",
		"private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super",
		"switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "unknown", "var",
		"void", "while", "with", "yield",
	};
	static const QSet<QString> cppKeywords{
		"alignas", "auto", "bool", "break", "case", "catch", "char", "class", "const", "constexpr",
		"continue", "decltype", "default", "delete", "do", "double", "else", "enum", "explicit", "extern",
		"false", "float", "for", "friend", "if", "inline", "int", "long", "namespace", "new", "noexcept",
		"nullptr", "operator", "private", "protected", "public", "return", "short", "signed", "sizeof",
		"static", "struct", "switch", "template", "this", "throw", "true", "try", "typedef", "typename",
		"union", "unsigned", "using", "virtual", "void", "volatile", "while",
	};
	static const QSet<QString> rustKeywords{
		"as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
		"false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
		"ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
		"use", "where", "while",
	};
	static const QSet<QString> pythonKeywords{
		"and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
		"else", "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is",
		"lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True", "try", "while",
		"with", "yield",
	};
	static const QSet<QString> dartKeywords{
		"abstract", "as", "assert", "async", "await", "base", "break", "case", "catch", "class", "const",
		"continue", "covariant", "default", "deferred", "do", "dynamic", "else", "enum", "export", "extends",
		"extension", "external", "factory", "false", "final", "finally", "for", "Function", "get", "hide",
		"if", "implements", "import", "in", "interface", "is", "late", "library", "mixin", "new", "null",
		"on", "operator", "part", "required", "rethrow", "return", "sealed", "set", "show", "static", "super",
		"switch", "sync", "this", "throw", "true", "try", "typedef", "var", "when", "while", "with", "yield",
	};
	static const QSet<QString> jsonKeywords{"false", "null", "true"};
	static const QRegularExpression numberPattern(
		R"rx((?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[bB][01](?:_?[01])*|0[oO][0-7](?:_?[0-7])*|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)(?:[uUlLfFdD]*))rx");
	static const QRegularExpression markdownInlineCode(R"(`+[^`]*`+)");
	static const QRegularExpression markdownLinkLabel(R"rx(\[([^\]]+)\](?:\([^)]+\)|\[[^\]]*\])?)rx");

	if (markdown) {
		const QString trimmed = text.trimmed();
		if (trimmed.startsWith(u'#')) {
			const qsizetype start = text.indexOf(u'#');
			setFormat(static_cast<int>(start), text.size() - static_cast<int>(start), headingFormat);
		} else if (trimmed.startsWith(u'>') || trimmed.startsWith(u'-') || trimmed.startsWith(u'*')
			|| trimmed.startsWith(u'`') || trimmed.startsWith(u'~')) {
			const qsizetype start = text.indexOf(trimmed.at(0));
			setFormat(static_cast<int>(start), text.size() - static_cast<int>(start), markdownFormat);
		}
		auto codeMatches = markdownInlineCode.globalMatch(text);
		while (codeMatches.hasNext()) {
			const QRegularExpressionMatch match = codeMatches.next();
			setFormat(match.capturedStart(), match.capturedLength(), stringFormat);
		}
		auto linkMatches = markdownLinkLabel.globalMatch(text);
		while (linkMatches.hasNext()) {
			const QRegularExpressionMatch match = linkMatches.next();
			setFormat(match.capturedStart(1), match.capturedLength(1), typeFormat);
		}
		setCurrentBlockState(0);
		return;
	}

	const QSet<QString>* keywords = nullptr;
	if (python)
		keywords = &pythonKeywords;
	else if (rust)
		keywords = &rustKeywords;
	else if (dart)
		keywords = &dartKeywords;
	else if (json)
		keywords = &jsonKeywords;
	else if (suffix == "c" || suffix == "h" || suffix == "cc" || suffix == "hh" || suffix == "cpp"
		|| suffix == "cxx" || suffix == "hpp" || suffix == "hxx")
		keywords = &cppKeywords;
	else
		keywords = &javascriptKeywords;

	const auto isIdentifierStart = [](QChar c) { return c.isLetter() || c == u'_' || c == u'$'; };
	const auto isIdentifierPart = [&isIdentifierStart](QChar c) { return c.isLetterOrNumber() || isIdentifierStart(c); };
	const auto isEscaped = [&text](qsizetype position) {
		qsizetype slashes = 0;
		while (position > 0 && text.at(--position) == u'\\')
			++slashes;
		return (slashes % 2) != 0;
	};

	int state = previousBlockState();
	qsizetype i = 0;
	if (state == 1 || state >= 100) {
		const bool nested = state >= 100;
		int depth = nested ? state - 100 : 1;
		const qsizetype start = i;
		while (i < text.size()) {
			if (nested && text.mid(i, 2) == "/*") {
				++depth;
				i += 2;
			} else if (text.mid(i, 2) == "*/") {
				--depth;
				i += 2;
				if (depth == 0)
					break;
			} else {
				++i;
			}
		}
		setFormat(static_cast<int>(start), static_cast<int>(i - start), commentFormat);
		if (depth > 0) {
			setCurrentBlockState(nested ? 100 + depth : 1);
			return;
		}
		state = 0;
	}
	if (state == 2 || state == 3 || state == 4) {
		const qsizetype start = i;
		const QString terminator = state == 2 ? "'''" : state == 3 ? "\"\"\"" : "`";
		bool closed = false;
		while (i < text.size()) {
			if (text.mid(i, terminator.size()) == terminator && !isEscaped(i)) {
				i += terminator.size();
				closed = true;
				break;
			}
			++i;
		}
		setFormat(static_cast<int>(start), static_cast<int>(i - start), stringFormat);
		if (!closed) {
			setCurrentBlockState(state);
			return;
		}
		state = 0;
	}

	while (i < text.size()) {
		const QChar character = text.at(i);
		if (slashComments && text.mid(i, 2) == "//") {
			setFormat(static_cast<int>(i), text.size() - static_cast<int>(i), commentFormat);
			break;
		}
		if (slashComments && text.mid(i, 2) == "/*") {
			const qsizetype start = i;
			i += 2;
			int depth = 1;
			while (i < text.size()) {
				if (nestedBlockComments && text.mid(i, 2) == "/*") {
					++depth;
					i += 2;
				} else if (text.mid(i, 2) == "*/") {
					--depth;
					i += 2;
					if (depth == 0)
						break;
				} else {
					++i;
				}
			}
			setFormat(static_cast<int>(start), static_cast<int>(i - start), commentFormat);
			if (depth > 0) {
				setCurrentBlockState(nestedBlockComments ? 100 + depth : 1);
				return;
			}
			continue;
		}
		if (hashComments && character == u'#') {
			setFormat(static_cast<int>(i), text.size() - static_cast<int>(i), commentFormat);
			break;
		}

		if (python && (text.mid(i, 3) == "'''" || text.mid(i, 3) == "\"\"\"")) {
			const bool singleQuote = character == u'\'';
			const QString terminator = singleQuote ? "'''" : "\"\"\"";
			const qsizetype start = i;
			i += 3;
			bool closed = false;
			while (i < text.size()) {
				if (text.mid(i, 3) == terminator && !isEscaped(i)) {
					i += 3;
					closed = true;
					break;
				}
				++i;
			}
			setFormat(static_cast<int>(start), static_cast<int>(i - start), stringFormat);
			if (!closed) {
				setCurrentBlockState(singleQuote ? 2 : 3);
				return;
			}
			continue;
		}

		if (character == u'"' || character == u'\'' || character == u'`') {
			const qsizetype start = i++;
			bool closed = false;
			while (i < text.size()) {
				if (text.at(i) == character && !isEscaped(i)) {
					++i;
					closed = true;
					break;
				}
				++i;
			}
			setFormat(static_cast<int>(start), static_cast<int>(i - start), stringFormat);
			if (character == u'`' && !closed) {
				setCurrentBlockState(4);
				return;
			}
			continue;
		}

		if (character.isDigit() || (character == u'.' && i + 1 < text.size() && text.at(i + 1).isDigit())) {
			const QRegularExpressionMatch number = numberPattern.match(
				text, i, QRegularExpression::NormalMatch, QRegularExpression::AnchorAtOffsetMatchOption);
			if (number.hasMatch() && number.capturedLength() > 0) {
				setFormat(static_cast<int>(i), number.capturedLength(), numberFormat);
				i += number.capturedLength();
				continue;
			}
		}

		if (isIdentifierStart(character)) {
			const qsizetype start = i++;
			while (i < text.size() && isIdentifierPart(text.at(i)))
				++i;
			const QString word = text.mid(start, i - start);
			if (keywords->contains(word)) {
				setFormat(static_cast<int>(start), static_cast<int>(i - start), keywordFormat);
			} else if (commonTypes.contains(word) || (!word.isEmpty() && word.at(0).isUpper())) {
				setFormat(static_cast<int>(start), static_cast<int>(i - start), typeFormat);
			} else {
				qsizetype next = i;
				while (next < text.size() && text.at(next).isSpace())
					++next;
				if (next < text.size() && text.at(next) == u'(')
					setFormat(static_cast<int>(start), static_cast<int>(i - start), functionFormat);
			}
			continue;
		}

		if (QStringView(u"{}[]();:,.<>+-=*/%!&|^~?").contains(character))
			setFormat(static_cast<int>(i), 1, punctuationFormat);
		++i;
	}
	setCurrentBlockState(0);
}
