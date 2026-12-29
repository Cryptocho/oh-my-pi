import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import '../remote/session_controller.dart';
import 'theme.dart';

class SessionCommandItem {
  const SessionCommandItem({
    required this.action,
    required this.title,
    required this.icon,
    this.subtitle,
    this.searchTerms = const [],
    this.enabled = true,
    this.disabledReason,
    this.imagineModeEnabled,
  });

  final String action;
  final String title;
  final String? subtitle;
  final IconData icon;
  final List<String> searchTerms;
  final bool enabled;
  final String? disabledReason;
  final bool? imagineModeEnabled;
}

class SessionCommandSheet extends StatefulWidget {
  const SessionCommandSheet({
    required this.items,
    this.goalItems = const [],
    super.key,
  });

  final List<SessionCommandItem> items;
  final List<SessionCommandItem> goalItems;

  @override
  State<SessionCommandSheet> createState() => _SessionCommandSheetState();
}

class _SessionCommandSheetState extends State<SessionCommandSheet> {
  final _search = TextEditingController();
  String _query = '';
  bool _showGoalMenu = false;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final insets = MediaQuery.viewInsetsOf(context).bottom;
    final maxHeight = (MediaQuery.sizeOf(context).height - insets - 24)
        .clamp(240.0, 720.0)
        .toDouble();
    final query = _query.trim().toLowerCase();
    bool matches(SessionCommandItem item) =>
        query.isEmpty ||
        [
          item.title,
          if (item.subtitle != null) item.subtitle!,
          ...item.searchTerms,
        ].any((value) => value.toLowerCase().contains(query));
    final visible = _showGoalMenu
        ? widget.goalItems.where(matches).toList(growable: false)
        : [
            ...widget.items.where(matches),
            if (query.isNotEmpty) ...widget.goalItems.where(matches),
          ];

    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.only(bottom: insets),
        child: SizedBox(
          height: maxHeight,
          child: Column(
            children: [
              const SizedBox(height: 8),
              Container(
                width: 34,
                height: 4,
                decoration: BoxDecoration(
                  color: Mocha.overlay,
                  borderRadius: BorderRadius.circular(4),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 2, 16, 4),
                child: Row(
                  children: [
                    if (_showGoalMenu)
                      IconButton(
                        tooltip: '返回会话命令',
                        onPressed: () {
                          _search.clear();
                          setState(() {
                            _query = '';
                            _showGoalMenu = false;
                          });
                        },
                        icon: const Icon(Icons.arrow_back_rounded),
                      ),
                    Expanded(
                      child: Text(
                        _showGoalMenu ? '目标管理' : '会话命令',
                        style: const TextStyle(
                          color: Mocha.text,
                          fontSize: 20,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    IconButton(
                      tooltip: '关闭',
                      onPressed: () => Navigator.of(context).pop(),
                      icon: const Icon(Icons.close_rounded),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: TextField(
                  key: const ValueKey('session-command-search'),
                  controller: _search,
                  onChanged: (value) => setState(() => _query = value),
                  textInputAction: TextInputAction.search,
                  decoration: InputDecoration(
                    hintText: '搜索命令或操作',
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: 16,
                      vertical: 10,
                    ),
                    prefixIcon: const Icon(Icons.search_rounded),
                    suffixIcon: _query.isEmpty
                        ? null
                        : IconButton(
                            tooltip: '清除搜索',
                            onPressed: () {
                              _search.clear();
                              setState(() => _query = '');
                            },
                            icon: const Icon(Icons.close_rounded),
                          ),
                  ),
                ),
              ),
              const SizedBox(height: 4),
              Expanded(
                child: visible.isEmpty
                    ? Center(
                        child: Text(
                          query.isEmpty ? '当前没有可用命令' : '没有匹配的操作',
                          style: const TextStyle(color: Mocha.muted),
                        ),
                      )
                    : ListView.builder(
                        keyboardDismissBehavior:
                            ScrollViewKeyboardDismissBehavior.onDrag,
                        padding: const EdgeInsets.fromLTRB(8, 0, 8, 8),
                        itemCount: visible.length,
                        itemBuilder: (context, index) {
                          final item = visible[index];
                          return ListTile(
                            key: ValueKey('session-command-${item.action}'),
                            enabled: item.enabled,
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 16,
                            ),
                            minTileHeight: kMinInteractiveDimension,
                            minVerticalPadding: 5,
                            horizontalTitleGap: 12,
                            minLeadingWidth: 26,
                            leading: Icon(
                              item.icon,
                              color: item.enabled ? Mocha.blue : Mocha.muted,
                            ),
                            title: Text(item.title),
                            subtitle: item.disabledReason != null
                                ? Text(
                                    item.disabledReason!,
                                    style: const TextStyle(
                                      color: Mocha.muted,
                                      fontSize: 12,
                                    ),
                                  )
                                : item.subtitle == null
                                ? null
                                : Text(
                                    item.subtitle!,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                            trailing: item.enabled
                                ? const Icon(
                                    Icons.chevron_right_rounded,
                                    color: Mocha.muted,
                                  )
                                : null,
                            onTap: item.enabled
                                ? () {
                                    if (!_showGoalMenu &&
                                        item.action == 'goal_menu') {
                                      _search.clear();
                                      setState(() {
                                        _query = '';
                                        _showGoalMenu = true;
                                      });
                                      return;
                                    }
                                    Navigator.of(context).pop(item);
                                  }
                                : null,
                          );
                        },
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class ResumeSessionSheet extends StatefulWidget {
  const ResumeSessionSheet({required this.sessions, super.key});

  final List<RemoteResumeSession> sessions;

  @override
  State<ResumeSessionSheet> createState() => _ResumeSessionSheetState();
}

class _ResumeSessionSheetState extends State<ResumeSessionSheet> {
  final _search = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final insets = MediaQuery.viewInsetsOf(context).bottom;
    final maxHeight = (MediaQuery.sizeOf(context).height - insets - 24)
        .clamp(240.0, 720.0)
        .toDouble();
    final query = _query.trim().toLowerCase();
    final visible = widget.sessions
        .where((session) {
          if (query.isEmpty) return true;
          return [
            session.title ?? '',
            session.preview ?? '',
            session.id,
          ].any((value) => value.toLowerCase().contains(query));
        })
        .toList(growable: false);

    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.only(bottom: insets),
        child: SizedBox(
          height: maxHeight,
          child: Column(
            children: [
              const SizedBox(height: 10),
              Container(
                width: 34,
                height: 4,
                decoration: BoxDecoration(
                  color: Mocha.overlay,
                  borderRadius: BorderRadius.circular(4),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 17, 16, 12),
                child: Row(
                  children: [
                    const Expanded(
                      child: Text(
                        '恢复会话',
                        style: TextStyle(
                          color: Mocha.text,
                          fontSize: 20,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    IconButton(
                      tooltip: '关闭',
                      onPressed: () => Navigator.of(context).pop(),
                      icon: const Icon(Icons.close_rounded),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: TextField(
                  key: const ValueKey('resume-session-search'),
                  controller: _search,
                  onChanged: (value) => setState(() => _query = value),
                  textInputAction: TextInputAction.search,
                  decoration: InputDecoration(
                    hintText: '搜索会话标题、摘要或 ID',
                    prefixIcon: const Icon(Icons.search_rounded),
                    suffixIcon: _query.isEmpty
                        ? null
                        : IconButton(
                            tooltip: '清除搜索',
                            onPressed: () {
                              _search.clear();
                              setState(() => _query = '');
                            },
                            icon: const Icon(Icons.close_rounded),
                          ),
                  ),
                ),
              ),
              const SizedBox(height: 8),
              Expanded(
                child: visible.isEmpty
                    ? Center(
                        child: Text(
                          query.isEmpty ? '当前文件夹没有可恢复会话' : '没有匹配的会话',
                          style: const TextStyle(color: Mocha.muted),
                        ),
                      )
                    : ListView.separated(
                        keyboardDismissBehavior:
                            ScrollViewKeyboardDismissBehavior.onDrag,
                        padding: const EdgeInsets.fromLTRB(8, 2, 8, 16),
                        itemCount: visible.length,
                        separatorBuilder: (_, _) => const SizedBox(height: 2),
                        itemBuilder: (context, index) {
                          final session = visible[index];
                          final title = session.title?.isNotEmpty == true
                              ? session.title!
                              : '未命名会话';
                          final preview = session.preview?.isNotEmpty == true
                              ? session.preview!
                              : '无消息摘要';
                          final modified = DateTime.fromMillisecondsSinceEpoch(
                            session.modifiedAt,
                          ).toLocal();
                          final date =
                              '${modified.year}-${modified.month.toString().padLeft(2, '0')}-${modified.day.toString().padLeft(2, '0')}';
                          final time =
                              '${modified.hour.toString().padLeft(2, '0')}:${modified.minute.toString().padLeft(2, '0')}';
                          return ListTile(
                            key: ValueKey('resume-session-${session.id}'),
                            minLeadingWidth: 26,
                            leading: const Icon(
                              Icons.history_rounded,
                              color: Mocha.blue,
                            ),
                            title: Text(
                              title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                            subtitle: Text(
                              '$preview\n${session.id}',
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            trailing: Text(
                              '$date\n$time',
                              textAlign: TextAlign.end,
                              style: const TextStyle(
                                color: Mocha.muted,
                                fontSize: 11,
                              ),
                            ),
                            onTap: () => Navigator.of(context).pop(session),
                          );
                        },
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

Future<List<String>?> showSessionProjectFiles({
  required BuildContext context,
  required SessionController session,
  required List<String> selectedPaths,
}) => showModalBottomSheet<List<String>>(
  context: context,
  useRootNavigator: true,
  isScrollControlled: true,
  backgroundColor: Mocha.base,
  builder: (_) =>
      _ProjectFilesSheet(session: session, selectedPaths: selectedPaths),
);

class _ProjectFilesSheet extends StatefulWidget {
  const _ProjectFilesSheet({
    required this.session,
    required this.selectedPaths,
  });

  final SessionController session;
  final List<String> selectedPaths;

  @override
  State<_ProjectFilesSheet> createState() => _ProjectFilesSheetState();
}

class _ProjectFilesSheetState extends State<_ProjectFilesSheet> {
  late final Set<String> _selected = widget.selectedPaths.toSet();
  String _path = '';
  List<RemoteProjectFile> _entries = const [];
  String? _nextCursor;
  String? _error;
  bool _loading = false;
  int _requestRevision = 0;
  late final String _sessionId;
  bool _closeForSessionChangeScheduled = false;

  @override
  void initState() {
    super.initState();
    _sessionId = widget.session.sessionId;
    unawaited(_load(''));
  }

  Future<void> _load(String path, {String? cursor}) async {
    final revision = ++_requestRevision;
    final append = cursor != null && path == _path;
    setState(() {
      _path = path;
      _loading = true;
      _error = null;
      if (!append) {
        _entries = const [];
        _nextCursor = null;
      }
    });
    try {
      final page = await widget.session.listProjectFiles(path, cursor: cursor);
      if (!mounted || revision != _requestRevision || page.path != path) return;
      setState(() {
        _loading = false;
        _error = null;
        if (append) {
          final known = _entries
              .map((entry) => '${entry.directory}\u0000${entry.name}')
              .toSet();
          _entries = [
            ..._entries,
            ...page.entries.where(
              (entry) => known.add('${entry.directory}\u0000${entry.name}'),
            ),
          ];
        } else {
          _entries = page.entries;
        }
        _nextCursor = page.nextCursor;
      });
    } catch (error) {
      if (!mounted || revision != _requestRevision) return;
      setState(() {
        _loading = false;
        _error = '$error';
      });
    }
  }

  String _childPath(String name) => _path.isEmpty ? name : '$_path/$name';

  String _parentPath() {
    final slash = _path.lastIndexOf('/');
    return slash < 0 ? '' : _path.substring(0, slash);
  }

  List<(String, String)> _breadcrumbs() {
    final parts = _path.isEmpty ? const <String>[] : _path.split('/');
    final result = <(String, String)>[('项目根目录', '')];
    var path = '';
    for (final part in parts) {
      path = path.isEmpty ? part : '$path/$part';
      result.add((part, path));
    }
    return result;
  }

  bool get _canBrowse =>
      widget.session.loaded &&
      widget.session.canControl &&
      !widget.session.stale;

  @override
  Widget build(BuildContext context) {
    final insets = MediaQuery.viewInsetsOf(context).bottom;
    final maxHeight = (MediaQuery.sizeOf(context).height - insets - 16)
        .clamp(240.0, 760.0)
        .toDouble();
    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.only(bottom: insets),
        child: SizedBox(
          height: maxHeight,
          child: ListenableBuilder(
            listenable: widget.session,
            builder: (context, _) {
              if (widget.session.sessionId != _sessionId) {
                if (!_closeForSessionChangeScheduled) {
                  _closeForSessionChangeScheduled = true;
                  WidgetsBinding.instance.addPostFrameCallback((_) {
                    if (context.mounted &&
                        ModalRoute.of(context)?.isCurrent == true) {
                      Navigator.of(context).pop();
                    }
                  });
                }
                return const Center(
                  child: Text(
                    '会话已切换，正在关闭项目文件选择器',
                    style: TextStyle(color: Mocha.muted),
                  ),
                );
              }
              return Column(
                children: [
                  const SizedBox(height: 10),
                  Container(
                    width: 34,
                    height: 4,
                    decoration: BoxDecoration(
                      color: Mocha.overlay,
                      borderRadius: BorderRadius.circular(4),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(18, 12, 12, 2),
                    child: Row(
                      children: [
                        const Expanded(
                          child: Text(
                            '选择项目文件',
                            style: TextStyle(
                              color: Mocha.text,
                              fontSize: 19,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        TextButton(
                          onPressed: () =>
                              Navigator.of(context)
                                  .pop(_selected.toList(growable: false)),
                          child: Text(
                            '完成${_selected.isEmpty ? '' : ' · ${_selected.length}'}',
                          ),
                        ),
                        IconButton(
                          tooltip: '关闭',
                          onPressed: () => Navigator.of(context).pop(),
                          icon: const Icon(Icons.close_rounded),
                        ),
                      ],
                    ),
                  ),
                  const Padding(
                    padding: EdgeInsets.fromLTRB(18, 0, 18, 9),
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Text(
                        '电脑会读取所选文件并提供给模型',
                        style: TextStyle(color: Mocha.muted, fontSize: 12),
                      ),
                    ),
                  ),
                  _buildBreadcrumbs(),
                  if (!_canBrowse)
                    const _ProjectFilesNotice(
                      text: '会话权限或同步状态已变化；当前只保留已选项目文件。',
                    ),
                  if (_error != null)
                    _ProjectFilesNotice(
                      text: _error!,
                      actionLabel: _canBrowse ? '重试' : null,
                      onAction: _canBrowse ? () => _load(_path) : null,
                    ),
                  Expanded(
                    child: _loading && _entries.isEmpty
                        ? const Center(
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : _entries.isEmpty && _error == null
                        ? const Center(
                            child: Text(
                              '这个目录里没有可选项目文件',
                              style: TextStyle(color: Mocha.muted),
                            ),
                          )
                        : ListView.builder(
                            keyboardDismissBehavior:
                                ScrollViewKeyboardDismissBehavior.onDrag,
                            itemCount:
                                _entries.length + (_nextCursor == null ? 0 : 1),
                            itemBuilder: (context, index) {
                              if (index == _entries.length) {
                                return Padding(
                                  padding: const EdgeInsets.symmetric(
                                    vertical: 8,
                                    horizontal: 16,
                                  ),
                                  child: OutlinedButton.icon(
                                    onPressed: _loading || !_canBrowse
                                        ? null
                                        : () =>
                                              _load(_path, cursor: _nextCursor),
                                    icon: _loading
                                        ? const SizedBox.square(
                                            dimension: 16,
                                            child: CircularProgressIndicator(
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : const Icon(Icons.expand_more_rounded),
                                    label: const Text('加载更多'),
                                  ),
                                );
                              }
                              final entry = _entries[index];
                              final childPath = _childPath(entry.name);
                              final selected = _selected.contains(childPath);
                              return ListTile(
                                key: ValueKey('project-file-$childPath'),
                                enabled: _canBrowse,
                                minLeadingWidth: 28,
                                leading: Icon(
                                  entry.directory
                                      ? Icons.folder_rounded
                                      : _fileIcon(entry.name),
                                  color: entry.directory
                                      ? Mocha.yellow
                                      : Mocha.blue,
                                ),
                                title: Text(
                                  entry.name,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                subtitle: entry.directory
                                    ? const Text('文件夹')
                                    : null,
                                trailing: entry.directory
                                    ? const Icon(
                                        Icons.chevron_right_rounded,
                                        color: Mocha.muted,
                                      )
                                    : Icon(
                                        selected
                                            ? Icons.check_circle_rounded
                                            : Icons.circle_outlined,
                                        color: selected
                                            ? Mocha.green
                                            : Mocha.muted,
                                      ),
                                onTap: !_canBrowse
                                    ? null
                                    : entry.directory
                                    ? () => _load(childPath)
                                    : () => setState(() {
                                        if (selected) {
                                          _selected.remove(childPath);
                                        } else {
                                          _selected.add(childPath);
                                        }
                                      }),
                              );
                            },
                          ),
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }

  Widget _buildBreadcrumbs() {
    final breadcrumbs = _breadcrumbs();
    return SizedBox(
      height: 44,
      child: Row(
        children: [
          IconButton(
            tooltip: _path.isEmpty ? '项目根目录' : '返回上级目录',
            onPressed: !_canBrowse || _path.isEmpty
                ? null
                : () => _load(_parentPath()),
            icon: const Icon(Icons.arrow_back_rounded),
          ),
          Expanded(
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: [
                  for (var index = 0; index < breadcrumbs.length; index++) ...[
                    if (index > 0)
                      const Icon(
                        Icons.chevron_right_rounded,
                        size: 16,
                        color: Mocha.muted,
                      ),
                    TextButton(
                      onPressed: !_canBrowse || breadcrumbs[index].$2 == _path
                          ? null
                          : () => _load(breadcrumbs[index].$2),
                      style: TextButton.styleFrom(
                        padding: const EdgeInsets.symmetric(horizontal: 6),
                        minimumSize: const Size(32, 36),
                      ),
                      child: Text(
                        breadcrumbs[index].$1,
                        style: TextStyle(
                          color: breadcrumbs[index].$2 == _path
                              ? Mocha.text
                              : Mocha.blue,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _ProjectFilesNotice extends StatelessWidget {
  const _ProjectFilesNotice({
    required this.text,
    this.actionLabel,
    this.onAction,
  });

  final String text;
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 4, 16, 6),
    child: Row(
      children: [
        const Icon(Icons.info_outline_rounded, size: 17, color: Mocha.yellow),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            text,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(color: Mocha.muted, fontSize: 12),
          ),
        ),
        if (actionLabel != null)
          TextButton(onPressed: onAction, child: Text(actionLabel!)),
      ],
    ),
  );
}

IconData _fileIcon(String name) {
  final extension = name.split('.').last.toLowerCase();
  return switch (extension) {
    'dart' ||
    'ts' ||
    'tsx' ||
    'js' ||
    'jsx' ||
    'py' ||
    'rs' ||
    'go' ||
    'java' ||
    'kt' ||
    'swift' ||
    'c' ||
    'h' ||
    'cpp' ||
    'cs' => Icons.code_rounded,
    'md' || 'txt' || 'rst' || 'log' => Icons.description_outlined,
    'json' || 'yaml' || 'yml' || 'toml' || 'xml' => Icons.data_object_rounded,
    'png' ||
    'jpg' ||
    'jpeg' ||
    'webp' ||
    'gif' ||
    'svg' => Icons.image_outlined,
    _ => Icons.insert_drive_file_outlined,
  };
}
