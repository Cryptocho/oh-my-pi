import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter_highlight/flutter_highlight.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:image_picker/image_picker.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:mime/mime.dart';

import '../remote/app_state.dart';
import '../remote/file_downloads.dart';
import '../remote/file_transfers.dart';
import '../remote/image_transfers.dart';
import '../remote/models.dart';
import '../remote/remote_client.dart';
import '../remote/session_controller.dart';
import '../save_image.dart';
import 'advisor_card.dart';
import 'ask_card.dart';
import 'remote_status.dart';
import 'session_subagents.dart';
import 'agent_summary.dart';
import 'session_tools.dart';
import 'session_todos.dart';
import 'session_transients.dart';
import 'theme.dart';
import 'tool_activity.dart';

class _OpenSessionRoute {
  _OpenSessionRoute(this.route, this.order, {this.resumeSubscription});

  final Route<dynamic> route;
  int order;
  Future<void> Function()? resumeSubscription;
}

class SessionPage extends StatefulWidget {
  static final Expando<Map<String, List<_OpenSessionRoute>>> _openRoutes =
      Expando('open session routes');
  static final Expando<Route<dynamic>> _activeRoutes = Expando(
    'active session routes',
  );
  static final Expando<String> _pendingInstanceClose = Expando(
    'pending instance close',
  );
  static int _nextOpenRouteOrder = 0;

  const SessionPage({
    required this.app,
    required this.instance,
    required this.initialSessionId,
    super.key,
  });

  final RemoteAppState app;
  final RemoteInstance instance;
  final String initialSessionId;

  static bool hasPendingInstanceClose(RemoteAppState app) =>
      _pendingInstanceClose[app] != null;

  static bool beginInstanceClose(RemoteAppState app, String instanceId) {
    if (hasPendingInstanceClose(app)) return false;
    _pendingInstanceClose[app] = instanceId;
    return true;
  }

  static void endInstanceClose(RemoteAppState app, String instanceId) {
    if (_pendingInstanceClose[app] == instanceId) {
      _pendingInstanceClose[app] = null;
    }
  }

  static Route<dynamic>? openRouteForInstance(
    RemoteAppState app,
    String instanceId,
  ) {
    final routes = _openRoutes[app]?[instanceId];
    return routes == null || routes.isEmpty ? null : routes.last.route;
  }

  static void registerOpenRoute(
    RemoteAppState app,
    String instanceId,
    Route<dynamic> route, {
    Future<void> Function()? resumeSubscription,
  }) {
    final routes = _openRoutes[app] ??= {};
    final instanceRoutes = routes.putIfAbsent(
      instanceId,
      () => <_OpenSessionRoute>[],
    );
    final existing = instanceRoutes.where(
      (entry) => identical(entry.route, route),
    );
    if (existing.isNotEmpty) {
      final openRoute = existing.first..resumeSubscription = resumeSubscription;
      openRoute.order = ++_nextOpenRouteOrder;
      if (route.isCurrent) _activeRoutes[app] = route;
      return;
    }
    instanceRoutes.add(
      _OpenSessionRoute(
        route,
        ++_nextOpenRouteOrder,
        resumeSubscription: resumeSubscription,
      ),
    );
    if (route.isCurrent) _activeRoutes[app] = route;
  }

  static void unregisterOpenRoute(
    RemoteAppState app,
    String instanceId,
    Route<dynamic> route,
  ) {
    final routes = _openRoutes[app];
    final instanceRoutes = routes?[instanceId];
    if (routes == null || instanceRoutes == null) return;
    instanceRoutes.removeWhere((entry) => identical(entry.route, route));
    if (identical(_activeRoutes[app], route)) _activeRoutes[app] = null;
    if (instanceRoutes.isEmpty) {
      routes.remove(instanceId);
    }
  }

  static Future<void> resumeTopSessionRoute(RemoteAppState app) async {
    final top = _topSessionRoute(app);
    if (top == null) return;
    if (identical(_activeRoutes[app], top.route)) return;
    _activeRoutes[app] = top.route;
    final resumeSubscription = top.resumeSubscription;
    if (resumeSubscription != null) await resumeSubscription();
  }

  static _OpenSessionRoute? _topSessionRoute(RemoteAppState app) {
    final routes = _openRoutes[app];
    if (routes == null) return null;
    _OpenSessionRoute? top;
    for (final instanceRoutes in routes.values) {
      for (final openRoute in instanceRoutes) {
        if (!openRoute.route.isActive ||
            (top != null && openRoute.order <= top.order)) {
          continue;
        }
        top = openRoute;
      }
    }
    return top;
  }

  static bool _isSubscriptionOwner(RemoteAppState app, Route<dynamic>? route) =>
      route != null && identical(_topSessionRoute(app)?.route, route);

  @override
  State<SessionPage> createState() => _SessionPageState();
}

class _SessionPageState extends State<SessionPage> {
  static const int _maxImages = 32;
  static const int _maxTotalImageBytes = 64 * 1024 * 1024;
  static const int _maxPendingComposerReceipts = 32;
  static final Expando<Map<(String, String, String), _ComposerDraft>>
  _composerDrafts = Expando('session composer drafts');

  late final SessionController _session;
  final TextEditingController _composer = TextEditingController();
  final FocusNode _composerFocus = FocusNode();
  final ScrollController _scroll = ScrollController(keepScrollOffset: false);
  final ImagePicker _picker = ImagePicker();
  final List<_ImageAttachment> _images = [];
  final List<_PhoneAttachment> _phoneFiles = [];
  final List<String> _projectFiles = [];
  final LinkedHashMap<String, ImageDownload> _attachmentCache =
      LinkedHashMap<String, ImageDownload>();
  final Map<String, Future<ImageDownload>> _attachmentLoads = {};
  final Map<String, String> _operationStates = {};
  final Map<String, _PendingComposerSend> _pendingComposerSends = {};
  var _downloadingFile = false;
  int _composerRevision = 0;
  String _lastComposerText = '';
  String? _transferProgress;
  int _cachedAttachmentBytes = 0;
  int _attachmentGeneration = 0;
  bool _sending = false;
  bool _todosExpanded = false;
  bool _subagentsExpanded = false;
  bool _keyboardOpen = false;
  bool _rewinding = false;
  bool _selectingAttachments = false;
  bool _imaginePending = false;
  bool? _imaginePendingFrom;
  Timer? _imaginePendingTimer;
  bool _sessionStarted = false;
  late String _sessionId;
  String? _shownHistoryError;
  RemoteSnapshot? _seenSnapshot;
  String? _firstBlock;
  final _expandedBlocks = <String>{};
  bool _userDragging = false;
  bool _userScrolling = false;
  bool _followLatest = true;
  bool _latestScrollScheduled = false;
  double? _pendingSnapshotOffset;
  Route<dynamic>? _registeredRoute;

  @override
  void initState() {
    super.initState();
    _sessionId = widget.initialSessionId;
    final draft = _draftsForApp()[_composerDraftKey];
    _composer.value = draft?.text ?? TextEditingValue.empty;
    _images.addAll(draft?.images ?? const []);
    _phoneFiles.addAll(draft?.phoneFiles ?? const []);
    _projectFiles.addAll(draft?.projectFiles ?? const []);
    _lastComposerText = _composer.text;
    _composer.addListener(_onComposerChanged);
    _session = SessionController(
      app: widget.app,
      instance: widget.instance,
      sessionId: widget.initialSessionId,
      canSubscribe: () =>
          SessionPage._isSubscriptionOwner(widget.app, _registeredRoute),
    )..addListener(_onSessionChanged);
    _scroll.addListener(_onScroll);
  }

  Map<(String, String, String), _ComposerDraft> _draftsForApp() =>
      _composerDrafts[widget.app] ??= {};

  (String, String, String) get _composerDraftKey =>
      (widget.app.identityId, widget.instance.instanceId, _sessionId);

  void _onComposerChanged() {
    final currentText = _composer.text;
    if (currentText != _lastComposerText) {
      _composerRevision++;
      _lastComposerText = currentText;
    }
    _saveComposerDraft(contentChanged: false);
  }

  void _saveComposerDraft({bool contentChanged = true}) {
    if (contentChanged) _composerRevision++;
    final value = _composer.value;
    final drafts = _draftsForApp();
    final key = _composerDraftKey;
    if (value.text.isEmpty &&
        _images.isEmpty &&
        _phoneFiles.isEmpty &&
        _projectFiles.isEmpty) {
      drafts.remove(key);
    } else {
      drafts[key] = _ComposerDraft(
        text: TextEditingValue(text: value.text, selection: value.selection),
        images: List.unmodifiable(_images),
        phoneFiles: List.unmodifiable(_phoneFiles),
        projectFiles: List.unmodifiable(_projectFiles),
      );
    }
  }

  void _clearComposerAfterSend(TextEditingValue submittedValue) {
    if (_composer.text == submittedValue.text) _composer.clear();
  }

  void _reconcilePendingComposerSends(String targetSessionId) {
    for (final entry in _pendingComposerSends.entries.toList()) {
      final id = entry.key;
      final pending = entry.value;
      if (pending.sessionId != targetSessionId) {
        _pendingComposerSends.remove(id);
        continue;
      }
      if (_session.isActionConfirmed(id)) {
        if (_composerRevision == pending.composerRevision) {
          _clearComposerAfterSend(pending.text);
          _images.clear();
          _phoneFiles.clear();
          _projectFiles.clear();
          _saveComposerDraft(contentChanged: false);
        }
        _pendingComposerSends.remove(id);
        continue;
      }
      if (!_session.isActionPending(id)) _pendingComposerSends.remove(id);
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final route = ModalRoute.of(context);
    if (route != null) {
      if (!identical(route, _registeredRoute)) {
        _registeredRoute = route;
        SessionPage.registerOpenRoute(
          widget.app,
          widget.instance.instanceId,
          route,
          resumeSubscription: _session.resumeSubscription,
        );
        final app = widget.app;
        unawaited(
          route.completed.then<void>(
            (_) => SessionPage.resumeTopSessionRoute(app),
          ),
        );
      }
      if (!_sessionStarted) {
        _sessionStarted = true;
        unawaited(_session.start());
      }
    }
    final open = MediaQuery.viewInsetsOf(context).bottom > 0;
    if (open && !_keyboardOpen) {
      _todosExpanded = false;
      _subagentsExpanded = false;
    }
    _keyboardOpen = open;
  }

  void _onScroll() {
    final position = _scroll.position;
    final nearLatest = position.extentAfter < 48;
    if (_followLatest != nearLatest) {
      setState(() => _followLatest = nearLatest);
    }
    if (_session.stale && _userScrolling && !_followLatest) {
      _pendingSnapshotOffset = position.pixels;
    }
    if (!nearLatest &&
        position.extentBefore < 64 &&
        !_session.stale &&
        _session.historyError == null) {
      unawaited(_session.loadOlder());
    }
  }

  // Covers replacement of a streaming block, lazy sliver extent corrections,
  // keyboard insets and composer growth, not just a change in message count.
  bool _onMetrics(ScrollMetricsNotification event) {
    if (event.depth != 0) return false;
    if (_followLatest) {
      if (!_userDragging) _scheduleScrollToLatest();
    }
    return false;
  }

  void _scheduleScrollToLatest() {
    if (_latestScrollScheduled) return;
    _latestScrollScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _latestScrollScheduled = false;
      if (mounted && _followLatest && !_userDragging) _scrollToLatest();
    });
  }

  void _toggleBlock(String id) {
    setState(() {
      // Expanding is a reading action. Don't scroll past its start.
      if (_expandedBlocks.add(id)) {
        _followLatest = false;
        // Short results that still fit don't trigger a metrics notification.
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted &&
              _scroll.hasClients &&
              _scroll.position.extentAfter == 0) {
            setState(() => _followLatest = true);
          }
        });
      } else {
        _expandedBlocks.remove(id);
      }
    });
  }

  void _onSessionChanged() {
    if (!mounted) return;
    final targetSessionId = _session.sessionId;
    _reconcilePendingComposerSends(targetSessionId);
    final snapshotChanged = !identical(_seenSnapshot, _session.snapshot);
    if (snapshotChanged) _seenSnapshot = _session.snapshot;
    if (_session.stale &&
        !_followLatest &&
        _pendingSnapshotOffset == null &&
        _scroll.hasClients) {
      _pendingSnapshotOffset = _scroll.position.pixels;
    }
    final savedSnapshotOffset =
        snapshotChanged &&
            targetSessionId == _sessionId &&
            !_followLatest &&
            !_userDragging &&
            !_userScrolling &&
            _scroll.hasClients
        ? (_pendingSnapshotOffset ?? _scroll.position.pixels)
        : null;
    if (snapshotChanged) _pendingSnapshotOffset = null;
    if (_imaginePending &&
        (_session.stale ||
            !_session.loaded ||
            !_session.canControl ||
            _session.imagineModeEnabled != _imaginePendingFrom)) {
      _clearImaginePending(rebuild: false);
    }
    if (_shownHistoryError != _session.historyError) {
      _shownHistoryError = _session.historyError;
      if (_shownHistoryError case final error?) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && _session.historyError == error) _message(error);
        });
      }
    }
    if (_sessionId != _session.sessionId) {
      _clearImaginePending(rebuild: false);
      _sessionId = _session.sessionId;
      _todosExpanded = false;
      _subagentsExpanded = false;
      _firstBlock = null;
      _expandedBlocks.clear();
      _followLatest = true;
      _attachmentGeneration++;
      _attachmentCache.clear();
      _attachmentLoads.clear();
      _cachedAttachmentBytes = 0;
      final draft = _draftsForApp()[_composerDraftKey];
      _images
        ..clear()
        ..addAll(draft?.images ?? const []);
      _phoneFiles
        ..clear()
        ..addAll(draft?.phoneFiles ?? const []);
      _projectFiles
        ..clear()
        ..addAll(draft?.projectFiles ?? const []);
      _composer.value = draft?.text ?? TextEditingValue.empty;
      _lastComposerText = _composer.text;
      _operationStates.clear();
    }
    if (_session.activeAgents.isEmpty) _subagentsExpanded = false;
    if (_session.todos.isEmpty) _todosExpanded = false;
    for (final operation in _session.operations) {
      final previous = _operationStates[operation.operationId];
      if (previous != null &&
          previous != operation.state &&
          operation.state != 'running' &&
          !(operation.kind == 'rewind' && operation.state == 'complete')) {
        _message(_operationFeedback(operation));
      }
      _operationStates[operation.operationId] = operation.state;
    }
    setState(() {});
    if (savedSnapshotOffset != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted ||
            _sessionId != targetSessionId ||
            _followLatest ||
            _userDragging ||
            _userScrolling ||
            !_scroll.hasClients) {
          return;
        }
        final position = _scroll.position;
        final offset = savedSnapshotOffset
            .clamp(position.minScrollExtent, position.maxScrollExtent)
            .toDouble();
        if ((position.pixels - offset).abs() > 0.5) {
          position.jumpTo(offset);
        }
      });
    }
  }

  @override
  void dispose() {
    _imaginePendingTimer?.cancel();
    _attachmentGeneration++;
    _attachmentCache.clear();
    _attachmentLoads.clear();
    _cachedAttachmentBytes = 0;
    final route = _registeredRoute;
    if (route != null) {
      SessionPage.unregisterOpenRoute(
        widget.app,
        widget.instance.instanceId,
        route,
      );
    }
    _session
      ..removeListener(_onSessionChanged)
      ..dispose();
    _composer.dispose();
    _composerFocus.dispose();
    _scroll
      ..removeListener(_onScroll)
      ..dispose();
    super.dispose();
  }

  void _clearImaginePending({bool rebuild = true}) {
    _imaginePendingTimer?.cancel();
    _imaginePendingTimer = null;
    _imaginePending = false;
    _imaginePendingFrom = null;
    if (rebuild && mounted) setState(() {});
  }

  Future<void> _openAttachmentMenu() async {
    final target = _sessionId;
    if (!_session.loaded || _session.stale || !_session.canControl) {
      _message('会话同步完成且拥有控制权后才能添加附件。');
      return;
    }
    final choice = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: Mocha.surface,
      builder: (context) => SafeArea(
        child: Wrap(
          children: [
            ListTile(
              leading: const Icon(Icons.file_upload_outlined),
              title: const Text('上传本地文件'),
              subtitle: Text(
                _session.isOwner
                    ? '发送时保存到电脑所有者的 ~/Downloads'
                    : '发送时作为会话附件上传到电脑',
              ),
              onTap: () => Navigator.pop(context, 'phone'),
            ),
            ListTile(
              leading: const Icon(Icons.folder_open_rounded),
              title: const Text('引用电脑项目文件'),
              subtitle: const Text('只引用当前项目中的文件，不上传'),
              onTap: () => Navigator.pop(context, 'computer'),
            ),
            ListTile(
              leading: const Icon(Icons.photo_library_outlined),
              title: const Text('从相册选择'),
              onTap: () => Navigator.pop(context, 'gallery'),
            ),
            ListTile(
              leading: const Icon(Icons.camera_alt_outlined),
              title: const Text('拍摄照片'),
              onTap: () => Navigator.pop(context, 'camera'),
            ),
          ],
        ),
      ),
    );
    if (!mounted || target != _sessionId || choice == null) return;
    switch (choice) {
      case 'gallery':
        await _selectImage(ImageSource.gallery);
        return;
      case 'camera':
        await _selectImage(ImageSource.camera);
        return;
      case 'computer':
        await _selectProjectFiles();
        return;
      case 'phone':
        await _selectPhoneFiles();
        return;
    }
  }

  Future<void> _selectImage(ImageSource options) async {
    if (_selectingAttachments) {
      _message('附件选择正在进行，请稍后再试。');
      return;
    }
    _selectingAttachments = true;
    try {
      await _selectImageUnlocked(options);
    } finally {
      _selectingAttachments = false;
    }
  }

  Future<void> _selectImageUnlocked(ImageSource options) async {
    final target = _sessionId;
    if (_images.length >= _maxImages ||
        _images.length + _phoneFiles.length >= FileTransferClient.maxFiles) {
      _message('单次操作最多添加 32 个附件');
      return;
    }
    try {
      final remaining = math.min(
        _maxImages - _images.length,
        FileTransferClient.maxFiles - _images.length - _phoneFiles.length,
      );
      if (remaining <= 0) {
        _message('单次操作最多添加 32 个附件');
        return;
      }
      final List<XFile> images;
      if (options == ImageSource.gallery && remaining > 1) {
        images = await _picker.pickMultiImage(limit: remaining);
      } else {
        final image = await _picker.pickImage(source: options);
        images = [?image];
      }
      if (!mounted || target != _sessionId || _sending || images.isEmpty) {
        return;
      }

      final selected = images.take(remaining);
      var totalSize = _images.fold<int>(0, (total, item) => total + item.size);
      totalSize += _phoneFiles.fold<int>(0, (total, item) => total + item.size);
      var unreadable = 0;
      var invalidSize = 0;
      var invalidFormat = 0;
      var totalSizeExceeded = 0;
      final additions = <_ImageAttachment>[];
      for (final image in selected) {
        final int size;
        try {
          size = await image.length();
        } catch (_) {
          unreadable++;
          continue;
        }
        if (!mounted || target != _sessionId || _sending) return;
        if (size <= 0 || size > ImageTransferClient.maxImageBytes) {
          invalidSize++;
          continue;
        }
        final mime = _imageMime(image);
        if (mime == null || !mime.startsWith('image/')) {
          invalidFormat++;
          continue;
        }
        if (totalSize + size > _maxTotalImageBytes) {
          totalSizeExceeded++;
          continue;
        }
        additions.add(_ImageAttachment(image, mime, size));
        totalSize += size;
      }

      if (!mounted || target != _sessionId || _sending) return;
      if (additions.isNotEmpty) {
        setState(() {
          _images.addAll(additions);
          _saveComposerDraft();
        });
      }
      final feedback = <String>[
        if (images.length > remaining) '最多还能添加 $remaining 张图片，超出部分已忽略',
        if (unreadable > 0) '$unreadable 张图片无法读取',
        if (invalidSize > 0) '$invalidSize 张图片必须大于 0 且不超过 32 MiB',
        if (invalidFormat > 0) '$invalidFormat 张图片格式无法识别',
        if (totalSizeExceeded > 0) '附件总量不能超过 64 MiB，$totalSizeExceeded 张图片未添加',
      ];
      if (feedback.isNotEmpty) {
        _message('${feedback.join('；')}；原图不会被压缩');
      }
    } catch (_) {
      if (mounted && target == _sessionId) _message('无法读取所选图片');
    }
  }

  Future<void> _selectProjectFiles() async {
    if (!_session.loaded || _session.stale || !_session.canControl) {
      _message('会话同步完成且拥有控制权后才能选择项目文件。');
      return;
    }
    final target = _sessionId;
    final selected = await showSessionProjectFiles(
      context: context,
      session: _session,
      selectedPaths: List.unmodifiable(_projectFiles),
    );
    if (!mounted || selected == null || target != _sessionId) return;
    setState(() {
      _projectFiles
        ..clear()
        ..addAll(selected);
      _saveComposerDraft();
    });
  }

  Future<void> _selectPhoneFiles() async {
    if (_selectingAttachments) {
      _message('附件选择正在进行，请稍后再试。');
      return;
    }
    _selectingAttachments = true;
    try {
      await _selectPhoneFilesUnlocked();
    } finally {
      _selectingAttachments = false;
    }
  }

  Future<void> _selectPhoneFilesUnlocked() async {
    if (!_session.loaded || _session.stale || !_session.canControl) {
      _message('会话同步完成且拥有控制权后才能上传本地文件。');
      return;
    }
    final target = _sessionId;
    try {
      final selected = await FilePicker.pickFiles(
        type: FileType.any,
        dialogTitle: '选择要上传的文件',
      );
      if (!mounted || target != _sessionId || _sending || selected.isEmpty) {
        return;
      }
      final remaining =
          FileTransferClient.maxFiles - _phoneFiles.length - _images.length;
      if (remaining <= 0) {
        _message('单次操作最多添加 32 个手机文件');
        return;
      }

      var totalSize = _phoneFiles.fold<int>(
        0,
        (total, attachment) => total + attachment.size,
      );
      totalSize += _images.fold<int>(0, (total, image) => total + image.size);
      var unreadable = 0;
      var invalidSize = 0;
      var totalSizeExceeded = 0;
      var invalidName = 0;
      final additions = <_PhoneAttachment>[];
      for (final file in selected.take(remaining)) {
        if (!mounted || target != _sessionId || _sending) return;
        final knownSize = file.lengthSync();
        if (knownSize != null &&
            (knownSize < 0 || knownSize > FileTransferClient.maxFileBytes)) {
          invalidSize++;
          continue;
        }
        if (knownSize != null &&
            totalSize + knownSize > FileTransferClient.maxStagedBytes) {
          totalSizeExceeded++;
          continue;
        }
        var name = file.name.replaceAll(r'\', '/').split('/').last;
        if (name.isEmpty || name == '.' || name == '..') name = 'attachment';
        if (utf8.encode(name).length > 512 ||
            RegExp(r'[\x00-\x1F\x7F\u0080-\u009F]').hasMatch(name)) {
          invalidName++;
          continue;
        }

        final contents = BytesBuilder(copy: false);
        var size = 0;
        var tooLarge = false;
        var totalExceeded = false;
        try {
          await for (final chunk in file.readAsByteStream()) {
            size += chunk.length;
            if (size > FileTransferClient.maxFileBytes) {
              tooLarge = true;
              break;
            }
            if (totalSize + size > FileTransferClient.maxStagedBytes) {
              totalExceeded = true;
              break;
            }
            contents.add(chunk);
          }
        } catch (_) {
          unreadable++;
          continue;
        }
        if (tooLarge) {
          invalidSize++;
          continue;
        }
        if (totalExceeded) {
          totalSizeExceeded++;
          continue;
        }
        if (knownSize != null && size != knownSize) {
          unreadable++;
          continue;
        }

        final bytes = contents.takeBytes();
        final detectedMime =
            lookupMimeType(name, headerBytes: bytes.take(512).toList()) ??
            'application/octet-stream';
        final mime =
            RegExp(
              r'^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$',
              caseSensitive: false,
            ).hasMatch(detectedMime)
            ? detectedMime
            : 'application/octet-stream';
        additions.add(_PhoneAttachment(name, mime, bytes));
        totalSize += size;
      }

      if (!mounted || target != _sessionId || _sending) return;
      if (additions.isNotEmpty) {
        setState(() {
          _phoneFiles.addAll(additions);
          _saveComposerDraft();
        });
      }
      final feedback = <String>[
        if (selected.length > remaining) '最多还能添加 $remaining 个手机文件，超出部分已忽略',
        if (unreadable > 0) '$unreadable 个文件无法读取',
        if (invalidSize > 0) '$invalidSize 个文件必须不超过 32 MiB',
        if (totalSizeExceeded > 0)
          '手机文件总量不能超过 64 MiB，$totalSizeExceeded 个文件未添加',
        if (invalidName > 0) '$invalidName 个文件名过长，未添加',
      ];
      if (feedback.isNotEmpty) _message(feedback.join('；'));
    } catch (_) {
      if (mounted && target == _sessionId) _message('无法读取所选文件');
    }
  }

  Future<void> _send(String kind) async {
    if (_sending) return;
    final submittedValue = _composer.value;
    final submittedRevision = _composerRevision;
    final text = submittedValue.text.trim();
    if (text.isEmpty &&
        _images.isEmpty &&
        _phoneFiles.isEmpty &&
        _projectFiles.isEmpty) {
      return;
    }
    String? globalFastCommand;
    try {
      globalFastCommand = _globalFastCommand(text);
    } catch (error) {
      _message('$error');
      return;
    }
    if (globalFastCommand != null) {
      if (_images.isNotEmpty ||
          _phoneFiles.isNotEmpty ||
          _projectFiles.isNotEmpty) {
        _message('/globalfast 不接受附件');
        return;
      }
      if (!_session.isOwner) {
        _message('只有电脑所有者可以更改 Global Fast');
        return;
      }
      final enabled = switch (globalFastCommand) {
        'on' => true,
        'off' => false,
        _ => null,
      };
      final targetSession = _session.sessionId;
      setState(() => _sending = true);
      try {
        if (enabled == null) {
          await _session.toggleGlobalFastMode();
        } else {
          await _session.setGlobalFastMode(enabled);
        }
        if (!mounted || _sessionId != targetSession) return;
        _clearComposerAfterSend(submittedValue);
        _message(
          enabled == null
              ? 'Global Fast 已切换'
              : 'Global Fast 已${enabled ? '开启' : '关闭'}',
        );
      } catch (error) {
        _message('$error');
      } finally {
        if (mounted) setState(() => _sending = false);
      }
      return;
    }
    final images = List<_ImageAttachment>.of(_images);
    final phoneFiles = List<_PhoneAttachment>.of(_phoneFiles);
    final projectFiles = List<String>.of(_projectFiles);
    final quickBtwQuestion = _quickBtwQuestion(submittedValue.text);
    if (quickBtwQuestion != null) {
      if (phoneFiles.isNotEmpty || projectFiles.isNotEmpty) {
        _message('顺便问暂不支持手机文件或项目文件；草稿已保留。');
        return;
      }
      await _openQuickBtw(quickBtwQuestion, images, submittedValue);
      return;
    }
    final messageText = [
      if (text.isNotEmpty) text,
      ...projectFiles.map(_projectFileReference),
    ].join(' ');
    final client = widget.app.client;
    if (client == null || !client.isOpen) {
      _message('连接已断开，消息没有发送');
      return;
    }
    final targetSession = _session.sessionId;
    final instanceId = widget.instance.instanceId;
    final transferClient = ImageTransferClient(client);
    final fileTransferClient = FileTransferClient(client);
    final imageTransferIds = <String>[];
    final fileTransferIds = <String>[];
    setState(() => _sending = true);
    try {
      await _uploadImages(
        images: images,
        transferIds: imageTransferIds,
        client: client,
        targetSession: targetSession,
      );
      await _uploadPhoneFiles(
        files: phoneFiles,
        transferIds: fileTransferIds,
        client: client,
        targetSession: targetSession,
      );
      if (!mounted || _sessionId != targetSession) {
        throw StateError('会话已切换，消息没有发送');
      }
      if (_transferProgress != null) setState(() => _transferProgress = null);
      await _session.sendAction(
        {
          'kind': kind,
          'text': messageText,
          if (imageTransferIds.isNotEmpty)
            'images': imageTransferIds
                .map((transferId) => {'transferId': transferId})
                .toList(),
          if (fileTransferIds.isNotEmpty)
            'files': fileTransferIds
                .map((transferId) => {'transferId': transferId})
                .toList(),
        },
        imageTransferIds: imageTransferIds,
        fileTransferIds: fileTransferIds,
        awaitAck: true,
        acknowledgementLabel: '消息发送',
      );
      if (!mounted || _sessionId != targetSession) return;
      final clearSubmittedDraft = _composer.text == submittedValue.text;
      final submittedAttachmentsStillCurrent =
          listEquals(_images, images) &&
          listEquals(_phoneFiles, phoneFiles) &&
          listEquals(_projectFiles, projectFiles);
      final dismissKeyboard =
          clearSubmittedDraft &&
          submittedAttachmentsStillCurrent &&
          _composerFocus.hasFocus;
      _clearComposerAfterSend(submittedValue);
      setState(() {
        _images.removeWhere(images.contains);
        _phoneFiles.removeWhere(phoneFiles.contains);
        _projectFiles.removeWhere(projectFiles.contains);
        _transferProgress = null;
        _saveComposerDraft();
      });
      if (dismissKeyboard) {
        _composerFocus.unfocus();
        unawaited(
          SystemChannels.textInput.invokeMethod<void>('TextInput.hide'),
        );
      }
      _scrollToLatest();
    } on RemoteActionUnconfirmed catch (error) {
      _pendingComposerSends[error.actionId] = _PendingComposerSend(
        sessionId: targetSession,
        text: submittedValue,
        composerRevision: submittedRevision,
      );
      while (_pendingComposerSends.length > _maxPendingComposerReceipts) {
        _pendingComposerSends.remove(_pendingComposerSends.keys.first);
      }
      _reconcilePendingComposerSends(targetSession);
      if (mounted) setState(() => _transferProgress = null);
    } catch (error) {
      for (final transferId in imageTransferIds) {
        await transferClient.cancel(
          instanceId: instanceId,
          sessionId: targetSession,
          transferId: transferId,
          quiet: true,
        );
      }
      for (final transferId in fileTransferIds) {
        await fileTransferClient.cancel(
          instanceId: instanceId,
          sessionId: targetSession,
          transferId: transferId,
          quiet: true,
        );
      }
      if (mounted) setState(() => _transferProgress = null);
      _message('$error');
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  String? _globalFastCommand(String text) {
    final words = text.trim().split(RegExp(r'\s+'));
    if (words.first.toLowerCase() != '/globalfast') return null;
    if (words.length == 1) return 'toggle';
    if (words.length == 2) {
      final target = words[1].toLowerCase();
      if (target == 'on' || target == 'off' || target == 'toggle') {
        return target;
      }
    }
    throw StateError('用法：/globalfast [on|off|toggle]');
  }

  Future<void> _uploadImages({
    required List<_ImageAttachment> images,
    required List<String> transferIds,
    required RemoteClient client,
    required String targetSession,
  }) async {
    final transferClient = ImageTransferClient(client);
    final instanceId = widget.instance.instanceId;
    for (var index = 0; index < images.length; index++) {
      final image = images[index];
      final uploaded = await transferClient.upload(
        instanceId: instanceId,
        sessionId: targetSession,
        mime: image.mime,
        name: '手机图片 ${index + 1}',
        size: image.size,
        readChunk: (offset, length) async {
          final bytes = BytesBuilder(copy: false);
          await for (final chunk in image.file.openRead(
            offset,
            offset + length,
          )) {
            bytes.add(chunk);
          }
          return bytes.takeBytes();
        },
        isCurrent: () =>
            mounted &&
            identical(widget.app.client, client) &&
            _session.sessionId == targetSession &&
            !_session.stale &&
            _session.canControl,
        onProgress: (complete, total) {
          if (!mounted) return;
          setState(
            () => _transferProgress =
                '上传图片 ${index + 1}/${images.length} · ${_formatBytes(complete)} / ${_formatBytes(total)}',
          );
        },
      );
      transferIds.add(uploaded.transferId);
    }
  }

  Future<void> _openQuickBtw(
    String question,
    List<_ImageAttachment> images,
    TextEditingValue submittedValue,
  ) async {
    final targetSession = _session.sessionId;
    setState(() => _sending = true);
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Mocha.base,
      builder: (_) => _BtwSheet(
        session: _session,
        initialQuestion: question,
        onSubmitInitial: () => _submitQuickBtw(
          question: question,
          images: images,
          targetSession: targetSession,
          submittedValue: submittedValue,
        ),
      ),
    );
  }

  Future<String> _submitQuickBtw({
    required String question,
    required List<_ImageAttachment> images,
    required String targetSession,
    required TextEditingValue submittedValue,
  }) async {
    if (!mounted || _sessionId != targetSession) {
      throw StateError('会话已切换，问题和图片草稿已保留。');
    }
    if (!_sending) setState(() => _sending = true);
    final client = widget.app.client;
    if (client == null || !client.isOpen) {
      if (mounted) setState(() => _sending = false);
      throw StateError('连接已断开，问题和图片草稿已保留。');
    }
    final transferClient = ImageTransferClient(client);
    final transferIds = <String>[];
    try {
      await _uploadImages(
        images: images,
        transferIds: transferIds,
        client: client,
        targetSession: targetSession,
      );
      if (!mounted || _sessionId != targetSession) {
        throw StateError('会话已切换，问题和图片草稿已保留。');
      }
      if (_transferProgress != null) setState(() => _transferProgress = null);
      final operationId = await _session.askBtw(
        question,
        imageTransferIds: transferIds,
      );
      if (mounted && _sessionId == targetSession) {
        _clearComposerAfterSend(submittedValue);
        setState(() {
          _images.removeWhere(images.contains);
          _transferProgress = null;
          _saveComposerDraft();
        });
        _scrollToLatest();
        _message('顺便问已创建独立话题；不占用主会话回复。');
      }
      return operationId;
    } catch (error) {
      for (final transferId in transferIds) {
        await transferClient.cancel(
          instanceId: widget.instance.instanceId,
          sessionId: targetSession,
          transferId: transferId,
          quiet: true,
        );
      }
      if (mounted) setState(() => _transferProgress = null);
      rethrow;
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _uploadPhoneFiles({
    required List<_PhoneAttachment> files,
    required List<String> transferIds,
    required RemoteClient client,
    required String targetSession,
  }) async {
    final transferClient = FileTransferClient(client);
    final instanceId = widget.instance.instanceId;
    for (var index = 0; index < files.length; index++) {
      final file = files[index];
      final uploaded = await transferClient.upload(
        instanceId: instanceId,
        sessionId: targetSession,
        mime: file.mime,
        name: file.name,
        size: file.size,
        readChunk: (offset, length) =>
            Future.value(file.bytes.sublist(offset, offset + length)),
        isCurrent: () =>
            mounted &&
            identical(widget.app.client, client) &&
            _session.sessionId == targetSession &&
            !_session.stale &&
            _session.canControl,
        onProgress: (complete, total) {
          if (!mounted) return;
          setState(
            () => _transferProgress =
                '上传手机文件 ${index + 1}/${files.length} · ${_formatBytes(complete)} / ${_formatBytes(total)}',
          );
        },
      );
      transferIds.add(uploaded.transferId);
    }
  }

  Future<void> _interrupt() async {
    try {
      await _session.sendAction({'kind': 'interrupt'});
    } catch (error) {
      _message('$error');
    }
  }

  Future<void> _requestControl() async {
    try {
      await _session.requestControl();
      _message('已发送申请；等待实例所有者在电脑或手机批准');
    } catch (error) {
      _message('$error');
    }
  }

  Future<void> _answerAsk(Map<String, Object?> answers) async {
    final ask = _session.ask;
    if (ask == null) return;
    try {
      await _session.sendAction({
        'kind': 'ask',
        'askId': ask.askId,
        'answers': answers,
      });
      _message('回答已发送，等待电脑确认');
    } catch (error) {
      _message('$error');
    }
  }

  Future<ImageDownload> _loadAttachment(String id) {
    final cached = _attachmentCache.remove(id);
    if (cached != null) {
      _attachmentCache[id] = cached;
      return Future.value(cached);
    }
    final existing = _attachmentLoads[id];
    if (existing != null) return existing;

    final targetSession = _session.sessionId;
    final generation = _attachmentGeneration;
    late final Future<ImageDownload> load;
    load = _session
        .fetchAttachment(id)
        .then((data) {
          if (mounted &&
              _session.sessionId == targetSession &&
              generation == _attachmentGeneration &&
              data.size <= 16 * 1024 * 1024) {
            while (_cachedAttachmentBytes + data.size > 16 * 1024 * 1024 &&
                _attachmentCache.isNotEmpty) {
              final oldest = _attachmentCache.keys.first;
              _cachedAttachmentBytes -= _attachmentCache.remove(oldest)!.size;
            }
            _attachmentCache[id] = data;
            _cachedAttachmentBytes += data.size;
          }
          return data;
        })
        .whenComplete(() {
          if (identical(_attachmentLoads[id], load)) {
            _attachmentLoads.remove(id);
          }
        });
    _attachmentLoads[id] = load;
    return load;
  }

  void _evictAttachment(String id) {
    final cached = _attachmentCache.remove(id);
    if (cached != null) _cachedAttachmentBytes -= cached.size;
    _attachmentLoads.remove(id);
  }

  Future<void> _openAttachment(String id, [ImageDownload? loaded]) async {
    try {
      final data = loaded ?? await _loadAttachment(id);
      if (!mounted) return;
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (context) => _AttachmentViewer(
            image: data,
            load: () => _loadAttachment(id),
            onDecodeError: () => _evictAttachment(id),
          ),
        ),
      );
      if (mounted) setState(() => _transferProgress = null);
    } on FormatException {
      if (mounted) setState(() => _transferProgress = null);
      _message('附件编码无效');
    } catch (error) {
      if (mounted) setState(() => _transferProgress = null);
      _message('$error');
    }
  }

  bool _onScrollNotification(ScrollNotification event) {
    if (event.depth != 0) return false;
    if (event is ScrollStartNotification) {
      _userDragging = event.dragDetails != null;
      if (_userDragging) _userScrolling = true;
    } else if (event is UserScrollNotification) {
      _userScrolling = event.direction != ScrollDirection.idle;
    } else if (event is ScrollEndNotification) {
      _userDragging = false;
    }
    if (event is ScrollUpdateNotification &&
        event.dragDetails != null &&
        (event.scrollDelta ?? 0) < 0 &&
        _followLatest) {
      // Mark a deliberate drag toward older messages before lazy sliver
      // extent corrections can report metrics and pull the view back down.
      setState(() => _followLatest = false);
    }
    return false;
  }

  List<SessionCommandItem> _commandItems() {
    final canAct = _session.loaded && !_session.stale && _session.canControl;
    final unavailable = !_session.loaded
        ? '等待同步'
        : _session.stale
        ? '正在同步'
        : _session.canControl
        ? null
        : '旁观模式';
    final result = <SessionCommandItem>[];
    void add(
      String action,
      String title,
      IconData icon, {
      String? subtitle,
      List<String> searchTerms = const [],
      String? disabledReason,
      bool readOnly = false,
    }) {
      result.add(
        SessionCommandItem(
          action: action,
          title: title,
          icon: icon,
          subtitle: subtitle,
          searchTerms: searchTerms,
          enabled:
              (readOnly ? _session.loaded && !_session.stale : canAct) &&
              disabledReason == null,
          disabledReason: disabledReason ?? (readOnly ? null : unavailable),
          imagineModeEnabled: action == 'set_imagine'
              ? _session.imagineModeEnabled
              : null,
        ),
      );
    }

    if (_session.isOwner && _session.imagineModeEnabled != null) {
      add(
        'set_imagine',
        '想象模式 · ${_session.imagineModeEnabled! ? '开启' : '关闭'}',
        Icons.auto_awesome_rounded,
        subtitle: '/imagine',
        searchTerms: const ['想象', '/imagine'],
        disabledReason: _imaginePending ? '正在等待电脑确认' : null,
      );
    }
    add(
      'btw',
      '顺便问',
      Icons.question_answer_outlined,
      subtitle: '独立只读话题',
      searchTerms: const ['顺便问', 'btw', '?'],
    );
    add(
      'model',
      '临时换模型',
      RemoteGlyphs.controls,
      subtitle: _session.status?.model == null
          ? '/model'
          : '当前 · ${_session.status!.model} · /model',
      searchTerms: const ['模型', '/model'],
    );
    add(
      'effort',
      '调整工作量',
      Icons.tune_rounded,
      subtitle: _session.status?.effort == null
          ? '/effort'
          : '当前 · ${_session.status!.effort} · /effort',
      searchTerms: const ['effort', '/effort'],
    );
    add(
      'new_session',
      '在当前项目新建会话',
      Icons.add_comment_outlined,
      subtitle: '/new',
      searchTerms: const ['新会话', '/new'],
      disabledReason: _session.rights?.grant?.source == 'open'
          ? '开放模式仅限当前会话'
          : null,
    );
    add(
      'goal_menu',
      '目标操作',
      Icons.flag_outlined,
      subtitle: '/goal',
      searchTerms: const ['goal', '/goal', '目标'],
      readOnly: true,
    );
    if (_session.isOwner) {
      add(
        'global_fast',
        'Global Fast · ${_session.globalFastModeEnabled ? '开启' : '关闭'}',
        Icons.bolt_rounded,
        subtitle: '/globalfast',
        searchTerms: const ['快速模式', '/globalfast'],
      );
      if (_session.canCloseInstance) {
        add(
          'close_instance',
          '关闭实例',
          Icons.power_settings_new_rounded,
          subtitle: '结束此电脑上的 OMP 实例',
          searchTerms: const ['关闭实例', '退出', '结束 OMP', '/exit', '/quit'],
        );
      }
      if (_session.loaded) {
        final known = !_session.stale && _session.controlOpenKnown;
        final open = known && _session.controlOpen;
        add(
          open ? 'close_control' : 'open_control',
          open ? '停止开放' : '开放会话',
          open ? Icons.lock_open_rounded : Icons.lock_outline_rounded,
          subtitle: open ? '对方可直接接手此会话' : '对方申请控制权时需要你批准',
          searchTerms: const ['开放会话', '控制权'],
          disabledReason: !known
              ? '开放状态正在同步'
              : _session.controlOpenPending
              ? '正在等待电脑确认'
              : null,
        );
      }
    }
    add(
      'prompt_preset',
      '提示词预设 · ${_session.promptPreset}',
      Icons.text_snippet_outlined,
      subtitle: '/promptpreset',
      searchTerms: const ['预设', 'promptpreset', '/promptpreset'],
    );
    add(
      'compact',
      '压缩上下文',
      Icons.compress_rounded,
      subtitle: '/compact',
      searchTerms: const ['compact', '/compact'],
    );
    add(
      'rewind',
      '回退到会话树节点',
      Icons.history_rounded,
      subtitle: '/tree',
      searchTerms: const ['tree', '/tree', '回退'],
    );
    add(
      'interrupt',
      '中断当前任务',
      Icons.stop_circle_outlined,
      subtitle: 'stop',
      searchTerms: const ['停止', 'stop'],
    );
    if (_session.isOwner) {
      add(
        'resume',
        '恢复会话',
        Icons.history_rounded,
        subtitle: _session.status?.state == InstanceState.idle
            ? '/resume'
            : '电脑当前会话忙碌 · /resume',
        searchTerms: const ['resume', '/resume', '历史会话', '恢复'],
        disabledReason: _session.status?.state == InstanceState.idle
            ? null
            : '电脑空闲后才能恢复',
      );
    }
    return result;
  }

  List<SessionCommandItem> _goalCommandItems() {
    final canAct = _session.loaded && !_session.stale && _session.canControl;
    final unavailable = !_session.loaded
        ? '等待同步'
        : _session.stale
        ? '正在同步'
        : _session.canControl
        ? null
        : '旁观模式';
    final result = <SessionCommandItem>[];
    void add(
      String action,
      String title,
      IconData icon, {
      required String subtitle,
      required List<String> searchTerms,
      String? disabledReason,
      bool readOnly = false,
    }) {
      result.add(
        SessionCommandItem(
          action: action,
          title: title,
          icon: icon,
          subtitle: subtitle,
          searchTerms: searchTerms,
          enabled:
              (readOnly ? _session.loaded && !_session.stale : canAct) &&
              disabledReason == null,
          disabledReason: disabledReason ?? (readOnly ? null : unavailable),
        ),
      );
    }

    final goalStatus = _session.goal?.status;
    final activeGoal = goalStatus == 'active' || goalStatus == 'budget-limited';
    final pausedGoal = goalStatus == 'paused';
    add(
      'goal_status',
      '目标状态',
      Icons.flag_outlined,
      subtitle: '/goal show',
      searchTerms: const ['查看目标', '目标状态', '/goal show'],
      readOnly: true,
    );
    add(
      'goal_set',
      '设置新目标',
      Icons.add_task_rounded,
      subtitle: '/goal set',
      searchTerms: const ['设置目标', '新目标', 'goal set', '/goal set'],
      disabledReason: pausedGoal ? '请先恢复或删除暂停的目标' : null,
    );
    add(
      'goal_pause',
      '暂停目标',
      Icons.pause_circle_outline_rounded,
      subtitle: '/goal pause',
      searchTerms: const ['goal pause', '/goal pause', '暂停目标'],
      disabledReason: activeGoal ? null : '没有正在执行的目标',
    );
    add(
      'goal_resume',
      '恢复目标',
      Icons.play_circle_outline_rounded,
      subtitle: '/goal resume',
      searchTerms: const ['goal resume', '/goal resume', '恢复目标'],
      disabledReason: pausedGoal ? null : '没有暂停的目标',
    );
    add(
      'goal_drop',
      '删除目标',
      Icons.delete_outline_rounded,
      subtitle: '/goal drop',
      searchTerms: const ['/goal drop', 'goal drop', '删除目标', 'drop'],
      disabledReason: activeGoal || pausedGoal ? null : '没有可删除的目标',
    );
    return result;
  }

  Future<void> _openCommandSheet() async {
    final targetSession = _session.sessionId;
    var closeForSessionChangeScheduled = false;
    final selection = await showModalBottomSheet<SessionCommandItem>(
      context: context,
      useRootNavigator: true,
      isScrollControlled: true,
      backgroundColor: Mocha.base,
      builder: (sheetContext) => ListenableBuilder(
        listenable: _session,
        builder: (context, _) {
          if (_session.sessionId != targetSession) {
            if (!closeForSessionChangeScheduled) {
              closeForSessionChangeScheduled = true;
              WidgetsBinding.instance.addPostFrameCallback((_) {
                if (sheetContext.mounted &&
                    ModalRoute.of(sheetContext)?.isCurrent == true) {
                  Navigator.of(sheetContext).pop();
                }
              });
            }
            return const SizedBox.shrink();
          }
          return SessionCommandSheet(
            items: _commandItems(),
            goalItems: _goalCommandItems(),
          );
        },
      ),
    );
    if (!mounted ||
        selection == null ||
        _session.sessionId != targetSession ||
        _sessionId != targetSession) {
      return;
    }
    await _handleCommandAction(selection);
  }

  Future<void> _handleCommandAction(SessionCommandItem selection) async {
    final action = selection.action;
    if (action == 'goal_status') {
      if (!_session.loaded || _session.stale) {
        _message(!_session.loaded ? '会话尚未同步完成。' : '会话正在同步，暂时不能查看目标状态。');
        return;
      }
      await _showGoalStatus();
      return;
    }
    if (!_session.canControl || _session.stale || !_session.loaded) {
      _message(
        !_session.loaded
            ? '会话尚未同步完成。'
            : _session.stale
            ? '会话正在同步，暂时不能操作。'
            : '旁观模式；申请控制权后才能执行此操作。',
      );
      return;
    }
    switch (action) {
      case 'open_control':
      case 'close_control':
        try {
          await _session.setControlOpen(action == 'open_control');
        } catch (error) {
          _message(error is RemoteProtocolException ? error.message : '$error');
        }
        return;
      case 'set_imagine':
        final shownState = selection.imagineModeEnabled;
        if (shownState == null || _imaginePending) return;
        if (shownState != _session.imagineModeEnabled) {
          _message('Imagine 状态已变化，请重新打开命令表后再切换。');
          return;
        }
        final targetState = !shownState;
        setState(() {
          _imaginePending = true;
          _imaginePendingFrom = shownState;
        });
        try {
          await _session.setImagineMode(targetState);
          if (!mounted || !_imaginePending) return;
          if (_session.imagineModeEnabled == targetState) {
            _clearImaginePending();
          } else {
            _imaginePendingTimer?.cancel();
            _imaginePendingTimer = Timer(
              const Duration(seconds: 5),
              () => _clearImaginePending(),
            );
          }
        } catch (error) {
          _clearImaginePending();
          _message('$error');
        }
      case 'btw':
        await _openBtw();
        return;
      case 'model':
        await _selectModelOrEffort(showModels: true);
      case 'effort':
        await _selectModelOrEffort(showEfforts: true);
      case 'prompt_preset':
        await _selectPromptPreset();
      case 'compact':
        await _openCompact();
      case 'rewind':
        await _openRewindTree();
      case 'interrupt':
        await _interrupt();
      case 'global_fast':
        if (!_session.isOwner) {
          _message('只有电脑所有者可以更改 Global Fast。');
          return;
        }
        try {
          await _session.toggleGlobalFastMode();
          _message('Global Fast 切换已提交。');
        } catch (error) {
          _message('$error');
        }
      case 'new_session':
        try {
          await _session.sendAction({'kind': 'new_session'});
          _message('已请求在当前项目新建会话');
        } catch (error) {
          _message('$error');
        }
      case 'close_instance':
        await _confirmCloseInstance();
        return;
      case 'resume':
        await _openResumeSessions();
      case 'goal_set':
        await _setGoalObjective();
      case 'goal_pause':
        await _sendGoalAction('pause');
      case 'goal_resume':
        await _sendGoalAction('resume');
      case 'goal_drop':
        await _confirmGoalDrop();
    }
  }

  Future<void> _confirmCloseInstance() async {
    if (!_session.isOwner) {
      _message('只有电脑所有者可以关闭实例。');
      return;
    }
    final targetRoute = ModalRoute.of(context);
    final targetSessionId = _session.sessionId;
    final targetInstanceId = _session.instance.instanceId;
    final targetStatus = _session.status;
    final targetTitle = targetStatus?.title.trim();
    final project = targetStatus?.project.trim();
    final hasRunningWork =
        targetStatus == null ||
        targetStatus.state != InstanceState.idle ||
        (targetStatus.subagentCount ?? 0) > 0;
    final workWarning = targetStatus == null
        ? '实例状态未知；关闭时可能中断正在执行的工作。'
        : hasRunningWork
        ? '当前任务及其子 Agent 会立即中止，未完成的工作可能丢失。'
        : '此操作会结束当前 OMP 实例，无法撤销。';
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('关闭实例？'),
        content: Text(
          '目标：${targetTitle == null || targetTitle.isEmpty ? 'OMP 实例' : targetTitle}\n'
          '项目：${project == null || project.isEmpty ? '未知项目' : project}\n'
          '实例 ID：$targetInstanceId\n\n'
          '$workWarning',
        ),
        actions: [
          TextButton(
            key: const ValueKey('close-instance-cancel'),
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            key: const ValueKey('close-instance-confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('关闭实例'),
          ),
        ],
      ),
    );
    if (!mounted || confirmed != true) return;
    if (!_session.isOwner ||
        _session.sessionId != targetSessionId ||
        _session.instance.instanceId != targetInstanceId ||
        _session.stale ||
        !_session.loaded) {
      _message('实例状态已变化，请重新打开命令面板后再试。');
      return;
    }
    if (!SessionPage.beginInstanceClose(widget.app, targetInstanceId)) {
      _message('正在关闭另一个实例，请稍后再试。');
      return;
    }
    final navigator = Navigator.of(context, rootNavigator: true);
    final progressRoute = DialogRoute<void>(
      context: context,
      barrierDismissible: false,
      builder: (_) => PopScope<void>(
        canPop: false,
        child: AlertDialog(
          title: const Text('正在关闭实例'),
          content: const Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              SizedBox.square(
                dimension: 20,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
              SizedBox(width: 12),
              Flexible(child: Text('等待电脑确认；超时后会保留当前页面。')),
            ],
          ),
        ),
      ),
    );
    unawaited(navigator.push<void>(progressRoute));
    try {
      await _session.sendAction(
        {'kind': 'close_instance'},
        awaitAck: true,
        acknowledgementLabel: '关闭实例',
      );
      final route = targetRoute;
      if (!mounted ||
          route == null ||
          !route.isActive ||
          _session.instance.instanceId != targetInstanceId) {
        return;
      }
      navigator.removeRoute(route);
    } catch (error) {
      if (mounted) _message('$error');
    } finally {
      if (progressRoute.isActive) navigator.removeRoute(progressRoute);
      SessionPage.endInstanceClose(widget.app, targetInstanceId);
    }
  }

  Future<void> _showGoalStatus() async {
    final goal = _session.goal;
    if (goal == null) {
      _message('当前会话没有目标。');
      return;
    }
    final budget = goal.tokenBudget == null
        ? '${goal.tokensUsed} tokens（未设预算）'
        : '${goal.tokensUsed} / ${goal.tokenBudget} tokens（剩余 ${math.max(0, goal.tokenBudget! - goal.tokensUsed)}）';
    await showDialog<void>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('目标状态 · ${_goalStatusLabel(goal.status)}'),
        content: SingleChildScrollView(
          child: Text(
            '目标：${goal.text}\n\n用量：$budget\n耗时：${_goalElapsed(goal.timeUsedSeconds)}',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text('关闭'),
          ),
        ],
      ),
    );
  }

  String _goalStatusLabel(String status) => switch (status) {
    'active' => '进行中',
    'budget-limited' => '预算已用尽',
    'paused' => '已暂停',
    'complete' => '已完成',
    'dropped' => '已删除',
    _ => status,
  };

  String _goalElapsed(int seconds) {
    final duration = Duration(seconds: seconds);
    final hours = duration.inHours;
    final minutes = duration.inMinutes.remainder(60);
    final remainder = duration.inSeconds.remainder(60);
    if (hours > 0) return '$hours小时$minutes分';
    if (minutes > 0) return '$minutes分$remainder秒';
    return '$remainder秒';
  }

  Future<void> _setGoalObjective() async {
    final target = _sessionId;
    var text = '';
    final objective = await showDialog<String>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('设置目标'),
          content: TextField(
            key: const ValueKey('goal-objective-input'),
            autofocus: true,
            minLines: 2,
            maxLines: 6,
            textInputAction: TextInputAction.newline,
            decoration: const InputDecoration(hintText: '描述你希望完成的目标'),
            onChanged: (value) => setDialogState(() => text = value),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              key: const ValueKey('goal-objective-submit'),
              onPressed: text.trim().isEmpty
                  ? null
                  : () => Navigator.of(dialogContext).pop(text.trim()),
              child: const Text('开始目标'),
            ),
          ],
        ),
      ),
    );
    if (!mounted || objective == null || target != _sessionId) return;
    await _sendGoalAction('set', objective: objective);
  }

  Future<void> _confirmGoalDrop() async {
    final target = _sessionId;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('删除目标？'),
        content: const Text('这会移除目标记录；已累计用量仍保留在会话日志中。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            key: const ValueKey('goal-drop-confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('删除目标'),
          ),
        ],
      ),
    );
    if (!mounted || confirmed != true || target != _sessionId) return;
    await _sendGoalAction('drop');
  }

  Future<void> _sendGoalAction(String op, {String? objective}) async {
    final target = _sessionId;
    try {
      await _session.sendAction(
        {
          'kind': 'goal',
          'op': op,
          'objective': ?objective,
          if (op == 'drop') 'confirmed': true,
        },
        awaitAck: true,
        acknowledgementLabel: '目标操作',
      );
      if (!mounted || target != _sessionId) return;
      _message(switch (op) {
        'set' => '目标已提交。',
        'pause' => '已请求暂停目标。',
        'resume' => '已请求恢复目标。',
        'drop' => '已请求删除目标。',
        _ => '目标操作已提交。',
      });
    } catch (error) {
      if (mounted && target == _sessionId) _message('$error');
    }
  }

  Future<void> _openResumeSessions() async {
    if (!_session.isOwner || _session.status?.state != InstanceState.idle) {
      _message('只有电脑所有者可以在会话空闲时恢复历史会话。');
      return;
    }
    final targetSession = _session.sessionId;
    late final List<RemoteResumeSession> sessions;
    try {
      sessions = await _session.listResumableSessions();
    } catch (error) {
      _message('$error');
      return;
    }
    if (!mounted || _session.sessionId != targetSession) return;
    if (sessions.isEmpty) {
      _message('当前文件夹没有可恢复的会话。');
      return;
    }
    final selected = await showModalBottomSheet<RemoteResumeSession>(
      context: context,
      useRootNavigator: true,
      isScrollControlled: true,
      backgroundColor: Mocha.base,
      builder: (_) => ResumeSessionSheet(sessions: sessions),
    );
    if (!mounted ||
        selected == null ||
        _session.sessionId != targetSession ||
        _sessionId != targetSession) {
      return;
    }
    try {
      await _session.resumeSession(selected.id);
    } catch (error) {
      if (mounted) _message('$error');
    }
  }

  Future<void> _openAgentHub({String? expandAgentId}) async {
    await showModalBottomSheet<void>(
      context: context,
      useRootNavigator: true,
      isScrollControlled: true,
      backgroundColor: Mocha.base,
      builder: (_) => _AgentHubSheet(
        session: _session,
        initiallyExpandedAgentId: expandAgentId,
      ),
    );
  }

  Future<void> _openBtw() async {
    final target = _sessionId;
    try {
      await _session.sendAction({'kind': 'btw', 'operation': 'history'});
      if (!mounted || target != _sessionId) return;
      await showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        backgroundColor: Mocha.base,
        builder: (_) => _BtwSheet(session: _session),
      );
    } catch (error) {
      _message('$error');
    }
  }

  Future<void> _openCompact() async {
    final target = _sessionId;
    final choice = await showModalBottomSheet<_CompactChoice>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Mocha.surface,
      builder: (_) => _CompactSheet(modes: _session.compactModes),
    );
    if (!mounted || choice == null || target != _sessionId) return;
    try {
      await _session.compact(mode: choice.mode, focus: choice.focus);
      _message('已提交压缩操作；完成状态会在这里更新。');
    } catch (error) {
      _message('$error');
    }
  }

  Future<void> _openRewindTargets(RemoteBlock block) async {
    final points = _session.rewindPointsFor(block.blockId);
    final canSelect = _session.loaded && _session.canControl && !_session.stale;
    final point = await showModalBottomSheet<RemoteRewindPoint>(
      context: context,
      backgroundColor: Mocha.surface,
      builder: (_) => _RewindTargetsSheet(
        points: points,
        canSelect: canSelect,
        unavailableReason: !_session.loaded
            ? '会话尚未同步完成。'
            : _session.stale
            ? '会话正在同步，暂时无法回退。'
            : !_session.canControl
            ? '旁观模式；申请控制权后才能回退。'
            : null,
      ),
    );
    if (!mounted || point == null) return;
    if (!point.navigable) {
      _message(point.reason ?? '此目标尚不能回退。');
      return;
    }
    await _confirmRewind(point);
  }

  Future<void> _openRewindTree() async {
    final targetSession = _sessionId;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Mocha.surface,
      builder: (_) => _RewindTreeSheet(
        session: _session,
        onSelect: (node) async {
          if (!mounted || targetSession != _sessionId) return;
          await _confirmTreeRewind(node);
        },
      ),
    );
  }

  Future<void> _confirmTreeRewind(RemoteRewindTreeNode node) async {
    if (!node.navigable) {
      _message(node.reason ?? '此会话树节点暂不可回退。');
      return;
    }
    if (node.targetKind == 'user') {
      final point = _session.rewindPoints
          .where((item) => item.pointId == node.pointId)
          .firstOrNull;
      if (point != null && !await _loadRewindText(point.blockId)) return;
    }
    if (!mounted) return;
    final plan = _rewindPlanForTreeNode(node);
    var summarize = false;
    final summaryAvailable = _session.branchSummaryEnabled == true;
    final status = _session.status;
    final busy =
        status?.state == InstanceState.working ||
        status?.state == InstanceState.waiting;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('确认回退到此会话树节点？'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  node.preview,
                  maxLines: 7,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Mocha.text),
                ),
                const SizedBox(height: 12),
                Text(
                  plan.restore
                      ? '原文和图片将放回输入框，不会自动发送。'
                      : plan.reason ?? '手机输入框不会被改写。',
                  style: const TextStyle(color: Mocha.muted, fontSize: 12),
                ),
                if (plan.restore && _hasComposerDraft) ...[
                  const SizedBox(height: 6),
                  const Text(
                    '将替换当前草稿；取消或失败时保留。',
                    style: TextStyle(color: Mocha.yellow, fontSize: 12),
                  ),
                ],
                const SizedBox(height: 6),
                const Text(
                  '原分支会完整保留，不会被覆盖或删除。',
                  style: TextStyle(color: Mocha.muted, fontSize: 12),
                ),
                if (busy) ...[
                  const SizedBox(height: 6),
                  const Text(
                    '当前任务正在运行或等待；确认后桌面会先停止当前任务，再切换到此节点。',
                    style: TextStyle(color: Mocha.yellow, fontSize: 12),
                  ),
                ],
                if (summaryAvailable) ...[
                  const SizedBox(height: 10),
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    controlAffinity: ListTileControlAffinity.leading,
                    value: summarize,
                    onChanged: (value) =>
                        setDialogState(() => summarize = value ?? false),
                    title: const Text('为新落点分支生成摘要'),
                    subtitle: const Text('摘要写入新分支；原分支仍完整保留。'),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(
                dialogContext,
                summaryAvailable ? summarize : true,
              ),
              child: const Text('确认回退'),
            ),
          ],
        ),
      ),
    );
    if (!mounted || confirmed == null) return;
    await _performRewind(
      plan,
      () => _session.selectRewindTreeNode(
        node.pointId,
        summarize: summaryAvailable ? confirmed : null,
      ),
    );
  }

  Future<void> _confirmRewind(RemoteRewindPoint point) async {
    if (point.targetKind == 'user' && !await _loadRewindText(point.blockId)) {
      return;
    }
    if (!mounted) return;
    final plan = _rewindPlanForPoint(point);
    var summarize = false;
    final summaryAvailable = _session.branchSummaryEnabled == true;
    final status = _session.status;
    final busy =
        status?.state == InstanceState.working ||
        status?.state == InstanceState.waiting;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('确认回退到这里？'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  point.preview,
                  maxLines: 7,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Mocha.text),
                ),
                const SizedBox(height: 12),
                Text(
                  plan.restore
                      ? '原文和图片将放回输入框，不会自动发送。'
                      : plan.reason ?? '手机输入框不会被改写。',
                  style: const TextStyle(color: Mocha.muted, fontSize: 12),
                ),
                if (plan.restore && _hasComposerDraft) ...[
                  const SizedBox(height: 6),
                  const Text(
                    '将替换当前草稿；取消或失败时保留。',
                    style: TextStyle(color: Mocha.yellow, fontSize: 12),
                  ),
                ],
                if (busy) ...[
                  const SizedBox(height: 6),
                  const Text(
                    '当前任务正在运行或等待；确认后桌面会先停止当前任务，再切换到此节点。',
                    style: TextStyle(color: Mocha.yellow, fontSize: 12),
                  ),
                ],
                const SizedBox(height: 6),
                const Text(
                  '这之后的旧对话会保留为另一分支，不会覆盖或删除。',
                  style: TextStyle(color: Mocha.muted, fontSize: 12),
                ),
                if (summaryAvailable) ...[
                  const SizedBox(height: 10),
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    controlAffinity: ListTileControlAffinity.leading,
                    value: summarize,
                    onChanged: (value) =>
                        setDialogState(() => summarize = value ?? false),
                    title: const Text('为新落点分支生成摘要'),
                    subtitle: const Text('摘要写入新分支；原分支仍完整保留。'),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(
                dialogContext,
                summaryAvailable ? summarize : true,
              ),
              child: const Text('确认回退'),
            ),
          ],
        ),
      ),
    );
    if (!mounted || confirmed == null) return;
    await _performRewind(
      plan,
      () => _session.rewind(
        point,
        summarize: summaryAvailable ? confirmed : null,
      ),
    );
  }

  bool get _hasComposerDraft =>
      _composer.text.isNotEmpty || _images.isNotEmpty || _phoneFiles.isNotEmpty;

  _RewindComposerPlan _rewindPlanForTreeNode(RemoteRewindTreeNode node) {
    if (node.targetKind != 'user') return const _RewindComposerPlan.preserve();
    final points = _session.rewindPoints
        .where((point) => point.pointId == node.pointId)
        .toList(growable: false);
    if (points.length != 1) {
      return const _RewindComposerPlan.preserve('用户输入尚未同步到手机；继续回退会保留当前草稿。');
    }
    return _rewindPlanForPoint(points.single);
  }

  Future<bool> _loadRewindText(String blockId) async {
    final sessionId = _sessionId;
    final revision = _session.branchRevision;
    await _session.ensureBlockText(blockId, editableText: true);
    return _sessionId == sessionId && _session.branchRevision == revision;
  }

  _RewindComposerPlan _rewindPlanForPoint(RemoteRewindPoint point) {
    if (point.targetKind != 'user') {
      return const _RewindComposerPlan.preserve();
    }
    final matches = _session.blocks
        .where((block) => block.blockId == point.blockId)
        .toList(growable: false);
    if (matches.length != 1 || matches.single.kind != 'user') {
      return const _RewindComposerPlan.preserve('用户输入尚未同步到手机；继续回退会保留当前草稿。');
    }
    final block = matches.single;
    final senderId = block.senderIdentityId?.trim();
    if (senderId != null && senderId.isNotEmpty) {
      final currentIdentityId = widget.app.identityId.trim();
      if (currentIdentityId.isEmpty) {
        return const _RewindComposerPlan.preserve('无法确认当前身份；继续回退会保留当前草稿。');
      }
      if (senderId != currentIdentityId) {
        return const _RewindComposerPlan.preserve('这条消息来自其他用户；保留当前草稿。');
      }
    } else if (block.sender?.trim().isNotEmpty == true) {
      return const _RewindComposerPlan.preserve('旧消息没有可验证的发送身份；保留当前草稿。');
    } else {
      final currentIdentityId = widget.app.identityId.trim();
      if (currentIdentityId.isEmpty) {
        return const _RewindComposerPlan.preserve('无法确认当前身份；保留当前草稿。');
      }
      if (widget.instance.ownerId != currentIdentityId) {
        return const _RewindComposerPlan.preserve('这条消息来自电脑所有者；保留当前草稿。');
      }
    }
    if (block.editableTextBytes != null) {
      return const _RewindComposerPlan.preserve('未能载入完整原文；继续回退会保留当前草稿。');
    }
    if (block.editableText == null) {
      return const _RewindComposerPlan.preserve('这条消息含有手机输入框无法恢复的内容；保留当前草稿。');
    }
    final attachments = block.attachments ?? const <RemoteAttachment>[];
    if (block.attachmentsTruncated) {
      return const _RewindComposerPlan.preserve('原图数量超出手机输入限制；保留当前草稿。');
    }
    if (point.contentKinds.contains('image') && attachments.isEmpty) {
      return const _RewindComposerPlan.preserve('原图未同步到手机；保留当前草稿。');
    }
    if (attachments.length > _maxImages ||
        attachments.any(
          (item) =>
              item.size <= 0 ||
              item.size > ImageTransferClient.maxImageBytes ||
              !item.mime.startsWith('image/'),
        ) ||
        attachments.fold<int>(0, (total, image) => total + image.size) >
            _maxTotalImageBytes) {
      return const _RewindComposerPlan.preserve('原图超出手机输入限制；保留当前草稿。');
    }
    return _RewindComposerPlan.restore(block);
  }

  Future<_RestoredComposerDraft> _loadRewindDraft(RemoteBlock block) async {
    final restoredImages = <_ImageAttachment>[];
    final attachments = block.attachments ?? const <RemoteAttachment>[];
    for (var index = 0; index < attachments.length; index++) {
      final attachment = attachments[index];
      final data = await _loadAttachment(attachment.attachmentId);
      if (data.size != attachment.size || data.mime != attachment.mime) {
        throw StateError('原始图片校验失败。');
      }
      restoredImages.add(
        _ImageAttachment(
          XFile.fromData(
            data.bytes,
            name: attachment.name ?? '回退图片 ${index + 1}',
            mimeType: data.mime,
          ),
          data.mime,
          data.size,
          previewBytes: data.bytes,
        ),
      );
    }
    return _RestoredComposerDraft(
      text: block.editableText!,
      images: restoredImages,
    );
  }

  bool _sameComposerDraft(
    String text,
    List<_ImageAttachment> images,
    List<_PhoneAttachment> phoneFiles,
    List<String> projectFiles,
  ) =>
      _composer.text == text &&
      _images.length == images.length &&
      _phoneFiles.length == phoneFiles.length &&
      _projectFiles.length == projectFiles.length &&
      List.generate(
        _images.length,
        (index) => identical(_images[index], images[index]),
      ).every((same) => same) &&
      List.generate(
        _phoneFiles.length,
        (index) => identical(_phoneFiles[index], phoneFiles[index]),
      ).every((same) => same) &&
      List.generate(
        _projectFiles.length,
        (index) => _projectFiles[index] == projectFiles[index],
      ).every((same) => same);

  Future<void> _performRewind(
    _RewindComposerPlan plan,
    Future<String> Function() rewind,
  ) async {
    if (_sending || _rewinding) {
      _message('当前输入操作尚未完成；回退未执行，手机草稿已保留。');
      return;
    }
    final targetSession = _sessionId;
    final draftText = _composer.text;
    final draftImages = List<_ImageAttachment>.of(_images);
    final draftPhoneFiles = List<_PhoneAttachment>.of(_phoneFiles);
    final draftProjectFiles = List<String>.of(_projectFiles);
    setState(() => _rewinding = true);
    try {
      _RestoredComposerDraft? restored;
      if (plan.block != null) {
        try {
          restored = await _loadRewindDraft(plan.block!);
        } catch (error) {
          if (!mounted || targetSession != _sessionId) return;
          final proceed = await showDialog<bool>(
            context: context,
            builder: (dialogContext) => AlertDialog(
              title: const Text('无法准备原始输入'),
              content: Text('$error\n\n继续回退不会恢复这条消息，手机当前草稿会保留。'),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(dialogContext, false),
                  child: const Text('取消'),
                ),
                FilledButton(
                  onPressed: () => Navigator.pop(dialogContext, true),
                  child: const Text('继续回退'),
                ),
              ],
            ),
          );
          if (!mounted || proceed != true) return;
        }
      }
      if (!mounted || targetSession != _sessionId) return;
      if (!_sameComposerDraft(
        draftText,
        draftImages,
        draftPhoneFiles,
        draftProjectFiles,
      )) {
        throw StateError('手机草稿已变化；回退未执行，请重新确认。');
      }
      await rewind();
      if (!mounted || targetSession != _sessionId) return;
      if (restored != null) {
        final restoredDraft = restored;
        if (_sameComposerDraft(
          draftText,
          draftImages,
          draftPhoneFiles,
          draftProjectFiles,
        )) {
          _composer.value = TextEditingValue(
            text: restoredDraft.text,
            selection: TextSelection.collapsed(
              offset: restoredDraft.text.length,
            ),
          );
          setState(() {
            _images
              ..clear()
              ..addAll(restoredDraft.images);
            _saveComposerDraft();
          });
        }
      }
    } catch (error) {
      if (mounted && targetSession == _sessionId) {
        _message('$error');
      }
    } finally {
      if (mounted && targetSession == _sessionId) {
        setState(() => _rewinding = false);
      }
    }
  }

  Future<void> _selectModelOrEffort({
    bool showModels = false,
    bool showEfforts = false,
  }) async {
    final target = _sessionId;
    final choice = await showModalBottomSheet<_SessionChoice>(
      context: context,
      backgroundColor: Mocha.surface,
      builder: (_) => _ModelEffortSheet(
        models: showModels ? _session.models : const [],
        efforts: showEfforts ? _session.efforts : const [],
        title: showModels ? '临时换模型' : '调整工作量',
      ),
    );
    if (!mounted || choice == null || target != _sessionId) return;

    if (choice.model != null) {
      try {
        await _session.sendAction(
          {'kind': 'model', 'model': choice.model},
          awaitAck: true,
          acknowledgementLabel: '模型切换',
        );
        if (!mounted || target != _sessionId) return;
        if (!await _waitForModelSnapshot(choice.model!, target)) {
          _message('模型已切换，但工作量选项尚未同步。');
          return;
        }
        if (!mounted || target != _sessionId) return;
        if (_session.efforts.isEmpty) {
          _message('当前模型没有可选工作量等级。');
          return;
        }
        final optionalEffort = await showModalBottomSheet<_SessionChoice>(
          context: context,
          backgroundColor: Mocha.surface,
          builder: (_) => _ModelEffortSheet(
            models: const [],
            efforts: _session.efforts,
            title: '选择可选工作量',
            allowSkip: true,
          ),
        );
        if (!mounted ||
            target != _sessionId ||
            optionalEffort?.effort == null) {
          return;
        }
        await _session.sendAction(
          {'kind': 'effort', 'effort': optionalEffort!.effort},
          awaitAck: true,
          acknowledgementLabel: '工作量设置',
        );
      } catch (error) {
        if (mounted && target == _sessionId) _message('$error');
      }
      return;
    }

    if (choice.effort == null) return;
    try {
      await _session.sendAction(
        {'kind': 'effort', 'effort': choice.effort},
        awaitAck: true,
        acknowledgementLabel: '工作量设置',
      );
    } catch (error) {
      if (mounted && target == _sessionId) _message('$error');
    }
  }

  Future<bool> _waitForModelSnapshot(String model, String targetSession) async {
    if (_session.sessionId != targetSession) return false;
    if (!_session.stale && _session.status?.model == model) return true;
    final ready = Completer<void>();
    void onChanged() {
      if (_session.sessionId != targetSession ||
          (!_session.stale && _session.status?.model == model)) {
        if (!ready.isCompleted) ready.complete();
      }
    }

    _session.addListener(onChanged);
    try {
      onChanged();
      await ready.future.timeout(const Duration(seconds: 5));
    } on TimeoutException {
      return false;
    } finally {
      _session.removeListener(onChanged);
    }
    return mounted &&
        _session.sessionId == targetSession &&
        !_session.stale &&
        _session.status?.model == model;
  }

  Future<void> _selectPromptPreset() async {
    final target = _sessionId;
    final selected = _session.promptPreset;
    final preset = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: Mocha.base,
      builder: (_) => _PromptPresetSheet(
        presets: _session.promptPresets,
        selected: selected,
      ),
    );
    if (!mounted ||
        preset == null ||
        preset == selected ||
        target != _sessionId) {
      return;
    }
    try {
      await _session.sendAction(
        {'kind': 'prompt_preset', 'preset': preset},
        awaitAck: true,
        acknowledgementLabel: '提示词预设切换',
      );
    } catch (error) {
      if (mounted && target == _sessionId) _message('$error');
    }
  }

  void _scrollToLatest() {
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    if ((position.pixels - position.maxScrollExtent).abs() > 0.5) {
      position.jumpTo(position.maxScrollExtent);
    }
  }

  void _message(String value) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(value)));
  }

  Future<void> _downloadLocalFile(String path) async {
    if (!_session.isOwner) return;
    if (_downloadingFile) {
      _message('已有文件正在下载，请稍后再试。');
      return;
    }
    _downloadingFile = true;
    _message('正在下载文件…');
    final targetSession = _sessionId;
    try {
      final file = await _session.fetchLocalFile(path);
      if (!mounted || targetSession != _sessionId) return;
      final destination = await FilePicker.saveFile(
        fileName: file.name,
        bytes: file.bytes,
        mimeType: file.mime,
        dialogTitle: '保存文件',
      );
      if (mounted && targetSession == _sessionId && destination != null) {
        _message('已保存：${file.name}');
      }
    } catch (error) {
      if (mounted && targetSession == _sessionId) {
        _message('文件下载失败：$error');
      }
    } finally {
      _downloadingFile = false;
    }
  }

  Future<void> _copyReply(RemoteBlock block) async {
    if (block.kind != 'assistant') return;
    final targetSession = _sessionId;
    final targetRevision = _session.branchRevision;
    var source = block;
    if (source.textBytes != null) {
      await _session.ensureBlockText(block.blockId);
      if (!mounted ||
          _sessionId != targetSession ||
          _session.branchRevision != targetRevision) {
        return;
      }
      final current = _session.blocks
          .where((candidate) => candidate.blockId == block.blockId)
          .firstOrNull;
      if (current == null || current.kind != 'assistant') return;
      source = current;
    }
    if (source.textBytes != null) {
      _message('完整回复尚未载入，请稍后重试复制。');
      return;
    }
    await Clipboard.setData(ClipboardData(text: source.text));
    if (mounted) _message('已复制整条回复');
  }

  String _operationFeedback(RemoteOperation operation) {
    final message = operation.message?.trim();
    final actor = operation.actorName?.trim();
    final owner = actor == null || actor.isEmpty ? '' : '$actor：';
    if (message != null && message.isNotEmpty) return '$owner$message';
    if (operation.kind == 'rewind' &&
        operation.state == 'complete' &&
        operation.result?['restoredTo'] == 'desktop_composer') {
      return '$owner已回退；用户输入已恢复到桌面 TUI 输入框，手机输入框未改动。';
    }
    if (operation.state == 'failed') {
      final code = operation.code;
      return code == null || code.isEmpty ? '$owner操作失败' : '$owner操作失败（$code）';
    }
    final fallback = switch ((operation.kind, operation.state)) {
      ('btw', 'complete') => '顺便问已完成；答案保存在独立话题中。',
      ('btw', 'cancelled') => '顺便问已取消。',
      ('compact', 'complete') => '上下文压缩已完成。',
      ('rewind', 'complete') => '已回退到选定节点；原来的后续内容保留为另一分支。',
      (_, 'cancelled') => '操作已取消。',
      _ => '操作已完成。',
    };
    return '$owner$fallback';
  }

  String _operationProgress(RemoteOperation operation) {
    final actor = operation.actorName?.trim();
    final owner = actor == null || actor.isEmpty ? '' : '$actor · ';
    return '$owner${switch (operation.kind) {
      'btw' => '顺便问正在处理…',
      'compact' => '正在压缩当前会话上下文…',
      'rewind' => '正在切换到选定的会话节点…',
      _ => '操作正在进行…',
    }}';
  }

  @override
  Widget build(BuildContext context) {
    if (_session.instanceUnavailable) {
      return Scaffold(
        backgroundColor: Mocha.mantle,
        appBar: AppBar(title: const Text('实例已离线')),
        body: SafeArea(
          child: Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(
                    Icons.cloud_off_rounded,
                    size: 40,
                    color: Mocha.muted,
                  ),
                  const SizedBox(height: 12),
                  Text(
                    _session.error ?? '此实例已离线或退出。',
                    textAlign: TextAlign.center,
                    style: const TextStyle(color: Mocha.muted, height: 1.4),
                  ),
                  const SizedBox(height: 16),
                  OutlinedButton(
                    onPressed: () => Navigator.maybePop(context),
                    child: const Text('返回实例列表'),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    }
    final status = _session.status ?? widget.instance.status;
    final isWorking = status.state == InstanceState.working;
    final canAct = _session.loaded && _session.canControl && !_session.stale;
    final runningOperation = _session.operations
        .where((operation) => operation.state == 'running')
        .lastOrNull;
    final latestActionEntry = _session.actionStates.entries.lastOrNull;
    final latestAction =
        latestActionEntry == null ||
            _session.isActionConfirmed(latestActionEntry.key)
        ? null
        : latestActionEntry.value;
    final actionUnconfirmed =
        latestAction == '正在恢复电脑确认…' || latestAction == '操作结果未知；没有重试，请到桌面确认';
    final action =
        _transferProgress ??
        (actionUnconfirmed
            ? latestAction
            : runningOperation == null
            ? latestAction
            : _operationProgress(runningOperation));
    return Scaffold(
      backgroundColor: Mocha.mantle,
      appBar: AppBar(
        leadingWidth: 48,
        titleSpacing: 0,
        scrolledUnderElevation: 0,
        title: RemoteSessionTitle(
          instance: widget.instance,
          status: status,
          syncing: !_session.loaded || _session.stale,
        ),
        actions: [
          IconButton(
            tooltip: 'Agent Hub、TODO 与 Goal',
            onPressed: _openAgentHub,
            icon: const Icon(RemoteGlyphs.hub, size: 21),
          ),
          IconButton(
            tooltip: '更多会话操作',
            onPressed: _openCommandSheet,
            icon: const Icon(RemoteGlyphs.more, size: 21),
          ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: Column(
          children: [
            if (_session.stale && _session.loaded)
              const _SessionNotice(
                icon: Icons.sync_problem_rounded,
                color: Mocha.yellow,
                text: '连接中断或事件序号不连续；正在重新同步。控制已停用。',
              ),
            if (_session.rights?.grant case final grant?)
              if (!_session.stale)
                _GrantBar(
                  grant: grant,
                  onRevoke: _session.isOwner ? _revokeGrant : null,
                ),
            Expanded(
              child: _withTaskStrips([
                Expanded(
                  child: _session.loaded
                      ? _buildBlocks(status)
                      : _session.error != null
                      ? _SessionNotice(
                          icon: Icons.cloud_off_rounded,
                          color: Mocha.red,
                          text: _session.error!,
                        )
                      : const Center(child: CircularProgressIndicator()),
                ),
                if (action != null)
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 14,
                      vertical: 4,
                    ),
                    child: Semantics(
                      liveRegion: true,
                      child: Text(
                        action,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          color: Mocha.muted,
                          fontSize: 12,
                        ),
                      ),
                    ),
                  ),
                if (_session.loaded)
                  RemoteStatusBand(
                    status: status,
                    onInterrupt: isWorking && canAct ? _interrupt : null,
                  ),
                if (_session.loaded)
                  SessionTransients(event: _session.latestIrcTransient),
              ]),
            ),
            if (_session.loaded && !_session.queuedMessages.isEmpty)
              _QueuedMessagesPanel(messages: _session.queuedMessages),
            if (!canAct)
              _readOnlyBar()
            else
              _Composer(
                controller: _composer,
                focusNode: _composerFocus,
                fastModeActive: _session.fastModeActive,
                keyboardOpen: _keyboardOpen,
                images: _images,
                phoneFiles: _phoneFiles,
                projectFiles: _projectFiles,
                imagineModeEnabled: _session.imagineModeEnabled == true,
                busy: _sending || _rewinding,
                inputReadOnly: _rewinding,
                onAddAttachment: _openAttachmentMenu,
                onRemoveImage: (index) => setState(() {
                  _images.removeAt(index);
                  _saveComposerDraft();
                }),
                onRemovePhoneFile: (index) => setState(() {
                  _phoneFiles.removeAt(index);
                  _saveComposerDraft();
                }),
                onRemoveProjectFile: (path) => setState(() {
                  _projectFiles.remove(path);
                  _saveComposerDraft();
                }),
                onSend: () => _send(isWorking ? 'steer' : 'send'),
                key: ValueKey(_sessionId),
              ),
          ],
        ),
      ),
    );
  }

  Widget _withTaskStrips(List<Widget> chat) {
    final agents = _session.activeAgents;
    final todos = _session.todos;
    return LayoutBuilder(
      builder: (context, constraints) {
        // Together the two lists take less than half the space above the
        // composer, shrinking as the keyboard opens or a draft grows.
        final maxBodyHeight = (constraints.maxHeight * .23).clamp(0.0, 152.0);
        return Column(
          children: [
            ...chat,
            SessionTodos(
              todos: todos,
              expanded: _todosExpanded,
              maxBodyHeight: maxBodyHeight,
              onToggle: () => setState(() {
                _todosExpanded = !_todosExpanded;
                if (_keyboardOpen) _subagentsExpanded = false;
              }),
            ),
            SessionSubagents(
              agents: agents,
              expanded: _subagentsExpanded,
              maxBodyHeight: maxBodyHeight,
              onToggle: () => setState(() {
                _subagentsExpanded = !_subagentsExpanded;
                if (_keyboardOpen) _todosExpanded = false;
              }),
              onOpenAgent: (agent) => _openAgentHub(expandAgentId: agent.id),
            ),
          ],
        );
      },
    );
  }

  Widget _buildBlocks(InstanceStatus status) {
    // Older desktop hosts projected remote action notices as unpaired system
    // rows. They cannot be reliably attached to a user message on mobile.
    final all = _session.blocks;
    final queuedMessages = _session.queuedMessages;
    final requests = _session.controlRequests;
    if (!all.any((block) => !_isLegacyRemoteSenderNotice(block)) &&
        _session.ask == null &&
        queuedMessages.isEmpty &&
        requests.isEmpty &&
        !_session.hasOlder) {
      return const Center(
        child: Text('此会话暂无可见消息', style: TextStyle(color: Mocha.muted)),
      );
    }
    // The first snapshot block stays at offset zero. Loading history grows
    // the list up from it, while streamed replies grow down.
    if (!all.any((block) => block.blockId == _firstBlock)) {
      _firstBlock = all.firstOrNull?.blockId;
    }
    final blocks = <RemoteBlock>[];
    final folds = <int, ToolFold>{};
    var split = 0;
    for (var i = 0; i < all.length;) {
      if (_isLegacyRemoteSenderNotice(all[i])) {
        i++;
        continue;
      }
      if (all[i].blockId == _firstBlock) split = blocks.length;
      if (all[i].kind != 'tool') {
        blocks.add(all[i++]);
        continue;
      }
      // Keep individual rows lazy, and never fold across the scroll anchor.
      final start = i++;
      while (i < all.length &&
          all[i].kind == 'tool' &&
          all[i].blockId != _firstBlock) {
        i++;
      }
      // Keep the latest three visible. A toggle must save at least two rows.
      if (i - start < 6) {
        blocks.addAll(all.getRange(start, i));
        continue;
      }
      final id = all[start].blockId;
      final open = _expandedBlocks.contains(id);
      final foldable = all
          .getRange(start, i - 3)
          .where(
            (b) =>
                (b.state == 'done' || b.state == null) &&
                (b.attachments?.isEmpty ?? true),
          )
          .toSet();
      if (foldable.length >= 3) {
        folds[blocks.length] = ToolFold(
          count: i - start,
          hidden: foldable.length,
          expanded: open,
          onTap: () => _toggleBlock(id),
        );
        if (!open) {
          blocks.addAll(
            all.getRange(start, i).where((b) => !foldable.contains(b)),
          );
          continue;
        }
      }
      blocks.addAll(all.getRange(start, i));
    }
    const center = ValueKey('live');
    Widget message(int index) => _ChatMessage(
      key: ValueKey(blocks[index].blockId),
      block: blocks[index],
      ownerName: widget.instance.ownerName,
      // Don't shrink the anchor's top margin or remove its sender when
      // the last message of an older page is by the same speaker.
      previous: index > 0 && index != split ? blocks[index - 1] : null,
      next: index + 1 < blocks.length && index + 1 != split
          ? blocks[index + 1]
          : null,
      onRewind: _openRewindTargets,
      onDownloadFile: blocks[index].kind == 'assistant' && _session.isOwner
          ? _downloadLocalFile
          : null,
      onCopyReply: () => _copyReply(blocks[index]),
      onAttachment: _openAttachment,
      loadAttachment: _loadAttachment,
      onAttachmentDecodeError: _evictAttachment,
      loadingText: _session.isBlockTextLoading(blocks[index].blockId),
      onRetryText: () => _session.retryBlockText(blocks[index].blockId),
      expanded: _expandedBlocks.contains(blocks[index].blockId),
      onToggle: () => _toggleBlock(blocks[index].blockId),
      fold: folds[index],
    );
    return Stack(
      children: [
        NotificationListener<ScrollNotification>(
          onNotification: _onScrollNotification,
          child: NotificationListener<ScrollMetricsNotification>(
            onNotification: _onMetrics,
            child: CustomScrollView(
              key: ValueKey(_sessionId),
              center: center,
              controller: _scroll,
              keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
              slivers: [
                if (_session.hasOlder || _session.historyError != null)
                  SliverToBoxAdapter(
                    child: Center(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (_session.loadingOlder)
                            const SizedBox(
                              height: 48,
                              child: Center(
                                child: SizedBox.square(
                                  dimension: 22,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                  ),
                                ),
                              ),
                            )
                          else if (_session.hasOlder)
                            SizedBox(
                              height: 48,
                              child: TextButton.icon(
                                onPressed: _session.stale
                                    ? null
                                    : _session.loadOlder,
                                icon: Icon(
                                  _session.historyError == null
                                      ? Icons.history_rounded
                                      : Icons.refresh_rounded,
                                ),
                                label: Text(
                                  _session.historyError == null
                                      ? '加载更早的消息'
                                      : '重试加载更早的消息',
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                if (split > 0)
                  SliverList.builder(
                    itemCount: split,
                    itemBuilder: (_, index) => message(split - index - 1),
                  ),
                SliverList.builder(
                  key: center,
                  itemCount: blocks.length - split,
                  itemBuilder: (_, index) => message(split + index),
                ),
                if (_session.isOwner && !_session.stale)
                  for (final request in requests)
                    SliverToBoxAdapter(
                      child: _ControlRequestCard(
                        request: request,
                        ownerName: widget.instance.ownerName,
                        computerLabel: widget.instance.computerLabel,
                        project: status.project,
                        sessionTitle: status.title,
                        onDecision: (decision, label) =>
                            _decideControl(request.requestId, decision, label),
                      ),
                    ),
                if (_session.ask case final ask?)
                  SliverToBoxAdapter(
                    child: AskCard(
                      ask: ask,
                      canAnswer: _session.canControl && !_session.stale,
                      onSubmit: _answerAsk,
                    ),
                  ),
                const SliverToBoxAdapter(child: SizedBox(height: 10)),
              ],
            ),
          ),
        ),
        if (!_followLatest)
          Positioned(
            right: 12,
            bottom: 10,
            child: FloatingActionButton.small(
              heroTag: 'jump_latest',
              tooltip: '跳到最新',
              backgroundColor: Mocha.overlay,
              foregroundColor: Mocha.text,
              shape: const CircleBorder(),
              onPressed: _scrollToLatest,
              child: const Icon(Icons.arrow_downward_rounded),
            ),
          ),
      ],
    );
  }

  bool _isLegacyRemoteSenderNotice(RemoteBlock block) {
    if (block.kind != 'system' || block.sender == null) return false;
    final text = block.text;
    if (!text.startsWith('Remote ') || !text.endsWith(')')) return false;
    final marker = ' requested by ${block.sender} (device ';
    final markerIndex = text.indexOf(marker, 'Remote '.length);
    return markerIndex > 'Remote '.length;
  }

  Widget _readOnlyBar() {
    if (_session.loaded &&
        _session.rights?.mode == RightsMode.read &&
        !_session.stale) {
      final open = _session.controlOpenKnown && _session.controlOpen;
      final stateKnown = _session.controlOpenKnown;
      return ColoredBox(
        color: Mocha.base,
        child: Row(
          children: [
            const SizedBox(width: 14),
            Icon(
              open ? Icons.lock_open_rounded : Icons.visibility_outlined,
              size: 18,
              color: open ? Mocha.green : Mocha.muted,
            ),
            const SizedBox(width: 7),
            Expanded(
              child: Text(
                !stateKnown
                    ? '开放状态正在同步'
                    : open
                    ? '所有者已开放此会话'
                    : '旁观模式',
                style: TextStyle(color: open ? Mocha.green : Mocha.muted),
              ),
            ),
            TextButton(
              onPressed: !stateKnown || _session.controlRequestPending
                  ? null
                  : _requestControl,
              child: Text(
                !stateKnown
                    ? '同步中…'
                    : _session.controlRequestPending
                    ? (open ? '正在接手…' : '等待批准')
                    : (open ? '接手' : '申请控制权'),
              ),
            ),
            const SizedBox(width: 6),
          ],
        ),
      );
    }
    return const SizedBox.shrink();
  }

  Future<void> _revokeGrant() async {
    final grant = _session.rights?.grant;
    if (grant == null) return;
    try {
      await _session.revokeControl(grant.grantId);
      _message('已请求收回控制权');
    } catch (error) {
      _message('$error');
    }
  }

  Future<void> _decideControl(
    String requestId,
    String decision,
    String label,
  ) async {
    try {
      await _session.decideControl(requestId, decision);
      _message('$label：已发送决定');
    } catch (error) {
      _message('$error');
    }
  }
}

class _GrantBar extends StatelessWidget {
  const _GrantBar({required this.grant, required this.onRevoke});
  final Grant grant;
  final VoidCallback? onRevoke;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 5),
    child: Row(
      children: [
        const Icon(Icons.verified_user_rounded, size: 16, color: Mocha.mauve),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            grant.source == 'open'
                ? (onRevoke != null
                      ? '${grant.name} 通过开放会话控制此会话'
                      : '你通过开放会话获得控制权')
                : (onRevoke != null
                      ? '${grant.name} 正在控制此会话${_grantExpiry(grant.expiresAt)}'
                      : '你已获得控制权${_grantExpiry(grant.expiresAt)}'),
            style: const TextStyle(color: Mocha.mauve, fontSize: 12),
          ),
        ),
        if (onRevoke != null)
          TextButton(onPressed: onRevoke, child: const Text('收回')),
      ],
    ),
  );
}

class _SessionNotice extends StatelessWidget {
  const _SessionNotice({
    required this.icon,
    required this.color,
    required this.text,
  });
  final IconData icon;
  final Color color;
  final String text;

  @override
  Widget build(BuildContext context) => Container(
    width: double.infinity,
    padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 9),
    color: color.withValues(alpha: .12),
    child: Row(
      children: [
        Icon(icon, color: color, size: 18),
        const SizedBox(width: 9),
        Expanded(
          child: Text(
            text,
            style: const TextStyle(color: Mocha.text, fontSize: 12),
          ),
        ),
      ],
    ),
  );
}

class _ChatMessage extends StatelessWidget {
  const _ChatMessage({
    super.key,
    required this.block,
    required this.ownerName,
    required this.previous,
    required this.next,
    required this.onRewind,
    required this.onDownloadFile,
    required this.onCopyReply,
    required this.onAttachment,
    required this.loadAttachment,
    required this.onAttachmentDecodeError,
    required this.loadingText,
    required this.onRetryText,
    required this.expanded,
    required this.onToggle,
    required this.fold,
  });

  final RemoteBlock block;
  final String ownerName;
  final RemoteBlock? previous;
  final RemoteBlock? next;
  final ValueChanged<RemoteBlock> onRewind;
  final ValueChanged<String>? onDownloadFile;
  final VoidCallback onCopyReply;
  final Future<void> Function(String id, [ImageDownload? loaded]) onAttachment;
  final Future<ImageDownload> Function(String id) loadAttachment;
  final ValueChanged<String> onAttachmentDecodeError;
  final bool loadingText;
  final VoidCallback onRetryText;
  final bool expanded;
  final VoidCallback onToggle;
  final ToolFold? fold;

  String? _userDisplayName(RemoteBlock? message) {
    if (message == null) return null;
    if (message.sender != null) return message.sender;
    final localOwner = ownerName.trim();
    return localOwner.isEmpty ? null : localOwner;
  }

  bool _sameSpeaker(RemoteBlock? other) =>
      (block.kind == 'assistant' || block.kind == 'user') &&
      other?.kind == block.kind &&
      other?.sender == block.sender;

  @override
  Widget build(BuildContext context) {
    final isUser = block.kind == 'user';
    final isTool = block.kind == 'tool';
    final system = block.kind == 'system';
    const advisorPrefix = '[advisor] ';
    final advisor = system && block.text.startsWith(advisorPrefix);
    final diff = block.kind == 'diff';
    final attachments = [
      for (final file in block.attachments ?? const <RemoteAttachment>[])
        _AttachmentPreview(
          key: ValueKey('attachment-${file.attachmentId}'),
          attachment: file,
          load: () => loadAttachment(file.attachmentId),
          onOpen: (image) => onAttachment(file.attachmentId, image),
          onRewind: () => onRewind(block),
          onDecodeError: () => onAttachmentDecodeError(file.attachmentId),
        ),
    ];
    if (isTool) {
      return ToolActivity(
        block: block,
        first: previous?.kind != 'tool',
        last: next?.kind != 'tool',
        fold: fold,
        attachments: attachments,
        onLongPress: () => onRewind(block),
      );
    }

    final grouped = _sameSpeaker(previous);
    final header = isUser
        ? _userDisplayName(block) ?? ''
        : [
            if (!grouped) ?block.sender,
            if (block.title != block.sender) ?block.title,
          ].join(' · ');
    final body = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: system
          ? CrossAxisAlignment.center
          : CrossAxisAlignment.start,
      spacing: 5,
      children: [
        if (header.isNotEmpty)
          Text(
            header,
            style: TextStyle(
              color: diff ? Mocha.teal : Mocha.blue,
              fontWeight: FontWeight.w600,
              fontSize: 13,
            ),
          ),
        if (advisor) ...[
          if (block.textBytes == null)
            AdvisorCard(
              text: block.text.substring(advisorPrefix.length),
              expanded: expanded,
              onToggle: onToggle,
              onLongPress: () => onRewind(block),
              contextMenuBuilder: (_, state) =>
                  _selectableToolbar(state, () => onRewind(block)),
            ),
        ] else if (block.text.isNotEmpty)
          if (diff)
            _CodePanel(
              source: block.text,
              language: 'diff',
              onRewind: () => onRewind(block),
            )
          else
            _MessageMarkdown(
              text: block.text,
              subdued: system,
              onRewind: () => onRewind(block),
              onDownloadFile: block.kind == 'assistant' ? onDownloadFile : null,
            ),
        if (block.textBytes != null)
          if (loadingText)
            const Text(
              '正在载入完整正文…',
              style: TextStyle(color: Mocha.muted, fontSize: 12),
            )
          else
            TextButton(
              onPressed: onRetryText,
              child: const Text('完整正文加载失败 · 重试'),
            ),
        ...attachments,
        if (block.kind == 'assistant' &&
            (block.text.isNotEmpty || block.textBytes != null))
          Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: onCopyReply,
              icon: const Icon(Icons.copy_rounded, size: 16),
              label: const Text('复制回复'),
              style: TextButton.styleFrom(
                visualDensity: VisualDensity.compact,
                foregroundColor: Mocha.muted,
                padding: const EdgeInsets.symmetric(horizontal: 8),
              ),
            ),
          ),
        if (block.state != null && block.state != 'done')
          _MessageState(
            state: block.state!,
            assistant: block.kind == 'assistant',
          ),
      ],
    );

    const round = Radius.circular(18);
    const joint = Radius.circular(5);
    final top = grouped ? joint : round;
    final bottom = _sameSpeaker(next) ? joint : const Radius.circular(3);
    final message = Padding(
      padding: EdgeInsets.fromLTRB(
        10,
        grouped
            ? 3
            : previous?.kind == 'tool'
            ? 0
            : 10,
        10,
        0,
      ),
      child: Align(
        alignment: system
            ? Alignment.center
            : isUser
            ? Alignment.centerRight
            : Alignment.centerLeft,
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxWidth: advisor
                ? 560
                : (MediaQuery.sizeOf(context).width * .84).clamp(0, 560),
          ),
          child: Semantics(
            container: true,
            label: isUser
                ? '用户'
                : system
                ? '系统'
                : 'OMP',
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                color: system
                    ? Mocha.base
                    : isUser
                    ? const Color(0xff354f78)
                    : Mocha.surface,
                borderRadius: system
                    ? BorderRadius.circular(14)
                    : BorderRadius.only(
                        topLeft: isUser ? round : top,
                        topRight: isUser ? top : round,
                        bottomLeft: isUser ? round : bottom,
                        bottomRight: isUser ? bottom : round,
                      ),
              ),
              child: body,
            ),
          ),
        ),
      ),
    );
    if (block.text.isNotEmpty) return message;
    return GestureDetector(
      onLongPress: () => onRewind(block),
      behavior: HitTestBehavior.opaque,
      child: message,
    );
  }
}

class _QueuedMessagesPanel extends StatelessWidget {
  const _QueuedMessagesPanel({required this.messages});

  final RemoteQueuedMessages messages;

  @override
  Widget build(BuildContext context) {
    final count = messages.steering.length + messages.followUp.length;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxHeight: 180),
      child: SingleChildScrollView(
        child: Container(
          margin: const EdgeInsets.fromLTRB(14, 10, 14, 6),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: Mocha.base,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: Mocha.surface),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  const Icon(
                    Icons.pending_actions_rounded,
                    color: Mocha.yellow,
                    size: 17,
                  ),
                  const SizedBox(width: 7),
                  const Text(
                    '排队消息',
                    style: TextStyle(
                      color: Mocha.text,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const Spacer(),
                  Text('$count', style: const TextStyle(color: Mocha.muted)),
                ],
              ),
              for (var index = 0; index < messages.steering.length; index++)
                _QueuedMessageRow(
                  text: messages.steering[index],
                  state: index < messages.liveSteered ? '已接入当前回复' : '当前回复之后',
                  icon: index < messages.liveSteered
                      ? Icons.send_rounded
                      : Icons.arrow_forward_rounded,
                ),
              for (final text in messages.followUp)
                _QueuedMessageRow(
                  text: text,
                  state: '本轮结束后发送',
                  icon: Icons.schedule_rounded,
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class _QueuedMessageRow extends StatelessWidget {
  const _QueuedMessageRow({
    required this.text,
    required this.state,
    required this.icon,
  });

  final String text;
  final String state;
  final IconData icon;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 9),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: Icon(icon, color: Mocha.muted, size: 15),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                state,
                style: const TextStyle(color: Mocha.muted, fontSize: 11),
              ),
              const SizedBox(height: 2),
              Text(
                text.isEmpty ? '[无文字内容]' : text,
                maxLines: 4,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(color: Mocha.text, fontSize: 13),
              ),
            ],
          ),
        ),
      ],
    ),
  );
}

class _PromptPresetSheet extends StatelessWidget {
  const _PromptPresetSheet({required this.presets, required this.selected});

  final List<String> presets;
  final String selected;

  @override
  Widget build(BuildContext context) => SafeArea(
    child: ListView(
      shrinkWrap: true,
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 20),
      children: [
        const ListTile(
          title: Text('切换提示词预设'),
          subtitle: Text('仅影响当前会话；这里只显示可选名称，不传输预设内容。'),
        ),
        const Divider(),
        if (presets.isEmpty)
          const ListTile(enabled: false, title: Text('电脑尚未提供可切换预设')),
        for (final preset in presets)
          ListTile(
            key: ValueKey('prompt-preset-$preset'),
            leading: Icon(
              preset == selected
                  ? Icons.check_circle_rounded
                  : Icons.circle_outlined,
              color: preset == selected ? Mocha.green : Mocha.muted,
            ),
            title: Text(preset),
            selected: preset == selected,
            onTap: () => Navigator.pop(context, preset),
          ),
        if (selected.isNotEmpty && !presets.contains(selected))
          ListTile(
            enabled: false,
            leading: const Icon(
              Icons.warning_amber_rounded,
              color: Mocha.yellow,
            ),
            title: Text(selected),
            subtitle: const Text('当前会话仍在使用，但此预设已不可用'),
          ),
      ],
    ),
  );
}

enum _AttachmentAction { save, rewind }

Future<void> _showAttachmentActions(
  BuildContext context, {
  ImageDownload? image,
  required Future<ImageDownload> Function() load,
  VoidCallback? onRewind,
}) async {
  final action = await showModalBottomSheet<_AttachmentAction>(
    context: context,
    builder: (context) => SafeArea(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ListTile(
            title: const Text('保存到手机'),
            onTap: () => Navigator.pop(context, _AttachmentAction.save),
          ),
          if (onRewind != null)
            ListTile(
              title: const Text('回退到这里'),
              onTap: () => Navigator.pop(context, _AttachmentAction.rewind),
            ),
        ],
      ),
    ),
  );
  if (!context.mounted) return;
  if (action == _AttachmentAction.rewind) {
    onRewind?.call();
    return;
  }
  if (action != _AttachmentAction.save) return;

  try {
    final data = image ?? await load();
    await saveImage(data.bytes);
    if (!context.mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(const SnackBar(content: Text('图片已保存到手机')));
  } catch (error) {
    if (!context.mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text('保存失败：$error')));
  }
}

class _AttachmentViewer extends StatefulWidget {
  const _AttachmentViewer({
    required this.image,
    required this.load,
    required this.onDecodeError,
  });

  final ImageDownload image;
  final Future<ImageDownload> Function() load;
  final VoidCallback onDecodeError;

  @override
  State<_AttachmentViewer> createState() => _AttachmentViewerState();
}

class _AttachmentViewerState extends State<_AttachmentViewer> {
  late ImageDownload _image = widget.image;
  bool _loading = false;
  bool _decodeErrorReported = false;
  Object? _loadError;

  void _reportDecodeError() {
    if (_decodeErrorReported) return;
    _decodeErrorReported = true;
    widget.onDecodeError();
  }

  Future<void> _reload() async {
    setState(() {
      _loading = true;
      _decodeErrorReported = false;
      _loadError = null;
    });
    widget.onDecodeError();
    try {
      final image = await widget.load();
      if (mounted) setState(() => _image = image);
    } catch (error) {
      if (mounted) setState(() => _loadError = error);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final viewPadding = MediaQuery.viewPaddingOf(context);
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: PreferredSize(
        preferredSize: Size.fromHeight(kToolbarHeight + viewPadding.top),
        child: Padding(
          padding: EdgeInsets.only(
            top: viewPadding.top,
            left: viewPadding.left,
            right: viewPadding.right,
          ),
          child: AppBar(
            primary: false,
            backgroundColor: Colors.black,
            foregroundColor: Colors.white,
            leading: Tooltip(
              message: '关闭图片',
              child: TextButton(
                onPressed: () => Navigator.maybePop(context),
                style: TextButton.styleFrom(foregroundColor: Colors.white),
                child: const Text('关闭'),
              ),
            ),
          ),
        ),
      ),
      body: SafeArea(
        top: false,
        child: GestureDetector(
          onLongPress: () => unawaited(
            _showAttachmentActions(context, image: _image, load: widget.load),
          ),
          child: InteractiveViewer(
            minScale: 1,
            maxScale: 5,
            boundaryMargin: const EdgeInsets.all(80),
            child: SizedBox.expand(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _loadError != null
                  ? Center(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            '无法加载图片：$_loadError',
                            style: const TextStyle(color: Colors.white),
                          ),
                          TextButton(
                            onPressed: _reload,
                            child: const Text('重试'),
                          ),
                        ],
                      ),
                    )
                  : Image.memory(
                      _image.bytes,
                      key: ObjectKey(_image),
                      fit: BoxFit.contain,
                      errorBuilder: (_, _, _) {
                        _reportDecodeError();
                        return Center(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const Text(
                                '无法解码此图片附件',
                                style: TextStyle(color: Colors.white),
                              ),
                              TextButton(
                                onPressed: _reload,
                                child: const Text('重新加载'),
                              ),
                            ],
                          ),
                        );
                      },
                    ),
            ),
          ),
        ),
      ),
    );
  }
}

class _AttachmentPreview extends StatefulWidget {
  const _AttachmentPreview({
    super.key,
    required this.attachment,
    required this.load,
    required this.onOpen,
    required this.onRewind,
    required this.onDecodeError,
  });

  final RemoteAttachment attachment;
  final Future<ImageDownload> Function() load;
  final Future<void> Function(ImageDownload image) onOpen;
  final VoidCallback onRewind;
  final VoidCallback onDecodeError;

  @override
  State<_AttachmentPreview> createState() => _AttachmentPreviewState();
}

class _AttachmentPreviewState extends State<_AttachmentPreview> {
  ImageDownload? _image;
  Object? _error;
  bool _loading = false;
  bool _decodeErrorReported = false;
  int _loadGeneration = 0;
  bool _visibilityCheckScheduled = false;
  ScrollPosition? _scrollPosition;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final nextPosition = Scrollable.maybeOf(context)?.position;
    if (!identical(nextPosition, _scrollPosition)) {
      _scrollPosition?.removeListener(_onScroll);
      _scrollPosition = nextPosition;
      _scrollPosition?.addListener(_onScroll);
    }
    _scheduleVisibleLoad();
  }

  @override
  void didUpdateWidget(covariant _AttachmentPreview oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.attachment.attachmentId != widget.attachment.attachmentId) {
      _loadGeneration++;
      _image = null;
      _error = null;
      _loading = false;
      _decodeErrorReported = false;
      _scheduleVisibleLoad();
    }
  }

  void _onScroll() => _scheduleVisibleLoad();

  void _scheduleVisibleLoad() {
    if (_loading ||
        _image != null ||
        _error != null ||
        _visibilityCheckScheduled) {
      return;
    }
    _visibilityCheckScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _visibilityCheckScheduled = false;
      if (!mounted ||
          _loading ||
          _image != null ||
          _error != null ||
          !_isVisible) {
        return;
      }
      unawaited(_load());
    });
  }

  bool get _isVisible {
    final child = context.findRenderObject();
    if (child is! RenderBox || !child.attached || !child.hasSize) return false;
    final viewportObject = RenderAbstractViewport.maybeOf(child);
    if (viewportObject is! RenderViewport) return false;
    final RenderBox viewport = viewportObject;
    if (!viewport.attached || !viewport.hasSize) {
      return false;
    }
    final childRect = child.localToGlobal(Offset.zero) & child.size;
    final viewportRect = viewport.localToGlobal(Offset.zero) & viewport.size;
    return childRect.overlaps(viewportRect);
  }

  Future<void> _load() async {
    if (_loading || _image != null) return;
    final generation = ++_loadGeneration;
    final attachmentId = widget.attachment.attachmentId;
    setState(() {
      _loading = true;
      _error = null;
      _decodeErrorReported = false;
    });
    try {
      final image = await widget.load();
      if (mounted &&
          generation == _loadGeneration &&
          attachmentId == widget.attachment.attachmentId) {
        setState(() => _image = image);
      }
    } catch (error) {
      if (mounted &&
          generation == _loadGeneration &&
          attachmentId == widget.attachment.attachmentId) {
        setState(() => _error = error);
      }
    } finally {
      if (mounted && generation == _loadGeneration) {
        setState(() => _loading = false);
      }
    }
  }

  Future<void> _open() async {
    final attachmentId = widget.attachment.attachmentId;
    final load = widget.load;
    final onOpen = widget.onOpen;
    try {
      final image = _image ?? await load();
      if (!mounted || attachmentId != widget.attachment.attachmentId) return;
      if (_image == null) setState(() => _image = image);
      await onOpen(image);
    } catch (error) {
      if (mounted && attachmentId == widget.attachment.attachmentId) {
        setState(() => _error = error);
      }
    }
  }

  Future<void> _save() => _showAttachmentActions(
    context,
    image: _image,
    load: widget.load,
    onRewind: widget.onRewind,
  );

  void _reportDecodeError() {
    if (_decodeErrorReported) return;
    _decodeErrorReported = true;
    widget.onDecodeError();
    setState(() {
      _image = null;
      _error = StateError('图片无法解码');
    });
  }

  @override
  void dispose() {
    _scrollPosition?.removeListener(_onScroll);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final attachment = widget.attachment;
    final name = attachment.name?.trim();
    return GestureDetector(
      onLongPress: () => unawaited(_save()),
      behavior: HitTestBehavior.opaque,
      child: Semantics(
        button: true,
        label: '打开图片 ${name?.isNotEmpty == true ? name : ''}',
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            onTap: _open,
            borderRadius: BorderRadius.circular(12),
            child: Container(
              constraints: const BoxConstraints(maxWidth: 230),
              decoration: BoxDecoration(
                color: Mocha.mantle.withValues(alpha: .42),
                borderRadius: BorderRadius.circular(12),
              ),
              clipBehavior: Clip.antiAlias,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (_image case final image?)
                    SizedBox(
                      width: 230,
                      height: 160,
                      child: Image.memory(
                        image.bytes,
                        fit: BoxFit.cover,
                        cacheWidth: 460,
                        errorBuilder: (_, _, _) {
                          WidgetsBinding.instance.addPostFrameCallback((_) {
                            if (mounted) _reportDecodeError();
                          });
                          return const Center(
                            child: Icon(
                              Icons.broken_image_outlined,
                              color: Mocha.muted,
                              size: 32,
                            ),
                          );
                        },
                      ),
                    )
                  else
                    SizedBox(
                      width: 230,
                      height: 160,
                      child: Center(
                        child: _loading
                            ? const SizedBox.square(
                                dimension: 24,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : _error != null
                            ? const Icon(
                                Icons.refresh_rounded,
                                color: Mocha.blue,
                                size: 30,
                              )
                            : const Icon(
                                Icons.image_outlined,
                                color: Mocha.blue,
                                size: 30,
                              ),
                      ),
                    ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(10, 7, 10, 8),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          name?.isNotEmpty == true ? name! : '查看图片',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(color: Mocha.text),
                        ),
                        if (attachment.size > 0)
                          Text(
                            _formatBytes(attachment.size),
                            style: const TextStyle(
                              color: Mocha.muted,
                              fontSize: 11,
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _CodePanel extends StatelessWidget {
  const _CodePanel({
    required this.source,
    required this.language,
    this.onRewind,
  });
  final String source;
  final String? language;
  final VoidCallback? onRewind;

  @override
  Widget build(BuildContext context) {
    final diff = language == 'diff' || language == 'patch';
    final text = source.endsWith('\n')
        ? source.substring(0, source.length - 1)
        : source;
    return GestureDetector(
      onLongPress: onRewind,
      behavior: HitTestBehavior.opaque,
      child: Container(
        decoration: BoxDecoration(
          color: Mocha.mantle,
          borderRadius: BorderRadius.circular(10),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                const SizedBox(width: 11),
                Expanded(
                  child: Text(
                    diff ? '变更' : language ?? '代码',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12, color: Mocha.muted),
                  ),
                ),
                IconButton(
                  tooltip: '复制代码',
                  visualDensity: VisualDensity.compact,
                  onPressed: () =>
                      Clipboard.setData(ClipboardData(text: source)),
                  icon: const Icon(
                    Icons.copy_rounded,
                    size: 16,
                    color: Mocha.muted,
                  ),
                ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(11, 0, 11, 11),
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: diff
                    ? _DiffContent(text: text, onRewind: onRewind)
                    : HighlightView(
                        text,
                        language: language ?? 'plaintext',
                        theme: const {
                          'root': TextStyle(
                            color: Mocha.text,
                            backgroundColor: Mocha.mantle,
                          ),
                          'keyword': TextStyle(color: Mocha.mauve),
                          'literal': TextStyle(color: Mocha.peach),
                          'number': TextStyle(color: Mocha.peach),
                          'title': TextStyle(color: Mocha.blue),
                          'name': TextStyle(color: Mocha.blue),
                          'type': TextStyle(color: Mocha.yellow),
                          'attribute': TextStyle(color: Mocha.teal),
                          'string': TextStyle(color: Mocha.green),
                          'comment': TextStyle(color: Mocha.muted),
                        },
                        textStyle: const TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 12,
                          height: 1.45,
                        ),
                      ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _DiffContent extends StatelessWidget {
  const _DiffContent({required this.text, this.onRewind});
  final String text;
  final VoidCallback? onRewind;

  @override
  Widget build(BuildContext context) {
    final lines = text.split('\n');
    return SelectableText.rich(
      TextSpan(
        children: [
          for (var index = 0; index < lines.length; index++) ...[
            TextSpan(
              text: lines[index],
              style: TextStyle(
                color: lines[index].startsWith('+')
                    ? Mocha.green
                    : lines[index].startsWith('-')
                    ? Mocha.red
                    : lines[index].startsWith('@@')
                    ? Mocha.mauve
                    : Mocha.text,
              ),
            ),
            if (index < lines.length - 1) const TextSpan(text: '\n'),
          ],
        ],
        style: const TextStyle(
          fontFamily: 'monospace',
          fontSize: 12,
          height: 1.45,
        ),
      ),
      contextMenuBuilder: (_, state) => _selectableToolbar(state, onRewind),
    );
  }
}

class _MessageMarkdown extends StatefulWidget {
  const _MessageMarkdown({
    required this.text,
    this.subdued = false,
    this.onRewind,
    this.onDownloadFile,
  });
  final String text;
  final bool subdued;
  final VoidCallback? onRewind;
  final ValueChanged<String>? onDownloadFile;

  @override
  State<_MessageMarkdown> createState() => _MessageMarkdownState();
}

class _MessageMarkdownState extends State<_MessageMarkdown> {
  final _linkBuilder = _MarkdownLinkBuilder();
  String? _lastText;
  MarkdownStyleSheet? _lastStyleSheet;
  var _resetLinks = true;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _resetLinks = true;
  }

  @override
  void dispose() {
    _linkBuilder.clear();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    Theme.of(context);
    MediaQuery.textScalerOf(context);
    // Keep the platform font primary for Latin, CJK, and emoji; use the
    // bundled Nerd Font only when the primary face lacks a private-use glyph.
    TextStyle withSymbolFallback(TextStyle style) =>
        style.copyWith(fontFamilyFallback: const ['OmpTitle']);
    final styleSheet = MarkdownStyleSheet(
      a: withSymbolFallback(const TextStyle(color: Mocha.blue)),
      p: withSymbolFallback(
        TextStyle(
          color: widget.subdued ? Mocha.muted : Mocha.text,
          height: 1.45,
          fontSize: widget.subdued ? 12 : 15,
        ),
      ),
      h1: withSymbolFallback(const TextStyle(color: Mocha.text, fontSize: 21)),
      h2: withSymbolFallback(const TextStyle(color: Mocha.text, fontSize: 18)),
      h3: withSymbolFallback(const TextStyle(color: Mocha.text, fontSize: 16)),
      h4: withSymbolFallback(const TextStyle(color: Mocha.text, fontSize: 15)),
      h5: withSymbolFallback(const TextStyle(color: Mocha.text, fontSize: 14)),
      h6: withSymbolFallback(const TextStyle(color: Mocha.text, fontSize: 13)),
      em: withSymbolFallback(const TextStyle(fontStyle: FontStyle.italic)),
      strong: withSymbolFallback(const TextStyle(fontWeight: FontWeight.bold)),
      del: withSymbolFallback(
        const TextStyle(decoration: TextDecoration.lineThrough),
      ),
      checkbox: withSymbolFallback(
        TextStyle(color: widget.subdued ? Mocha.muted : Mocha.text),
      ),
      listBullet: withSymbolFallback(
        TextStyle(color: widget.subdued ? Mocha.muted : Mocha.text),
      ),
      blockquote: withSymbolFallback(
        TextStyle(color: widget.subdued ? Mocha.muted : Mocha.text),
      ),
      tableHead: withSymbolFallback(
        const TextStyle(color: Mocha.text, fontWeight: FontWeight.w600),
      ),
      tableBody: withSymbolFallback(const TextStyle(color: Mocha.text)),
      code: withSymbolFallback(
        const TextStyle(
          color: Mocha.peach,
          fontFamily: 'monospace',
          fontSize: 13,
        ),
      ),
      codeblockDecoration: BoxDecoration(
        color: Mocha.mantle,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: Mocha.overlay),
      ),
      blockquoteDecoration: const BoxDecoration(
        border: Border(left: BorderSide(color: Mocha.blue, width: 3)),
      ),
      blockquotePadding: const EdgeInsets.only(left: 12),
    );
    if (_resetLinks ||
        _lastText != widget.text ||
        _lastStyleSheet != styleSheet) {
      _linkBuilder.clear();
      _resetLinks = false;
    }
    _lastText = widget.text;
    _lastStyleSheet = styleSheet;
    _linkBuilder.updateStyles(styleSheet.styles);
    return MarkdownBody(
      data: widget.text,
      selectable: true,
      // The Markdown package's default toolbar expects the SDK's old
      // MaterialLocalizations. Use the app's material_ui toolbar instead.
      contextMenuBuilder: (_, state) {
        final plainText = state.renderEditable.text?.toPlainText() ?? '';
        final selectedLink = _linkBuilder.hrefAtSelection(
          state.renderEditable.text,
          state.textEditingValue.selection,
        );
        return _selectableToolbar(
          state,
          widget.onRewind,
          linkHref: selectedLink,
          downloadPath: selectedLink == null
              ? localFilePathAtSelection(
                  plainText,
                  state.textEditingValue.selection.start,
                  state.textEditingValue.selection.end,
                )
              : localFilePathFromReference(selectedLink),
          onDownloadFile: widget.onDownloadFile,
        );
      },
      imageBuilder: (uri, title, alt) {
        final label = alt ?? title ?? '图片';
        final path = widget.onDownloadFile == null
            ? null
            : localFilePathFromReference(uri.toString());
        if (path == null) return Text(label);
        return GestureDetector(
          behavior: HitTestBehavior.opaque,
          onLongPress: () => widget.onDownloadFile?.call(path),
          child: Text(label),
        );
      },
      builders: {
        'a': _linkBuilder,
        'pre': _PreformattedBuilder(onRewind: widget.onRewind),
      },
      styleSheet: styleSheet,
    );
  }
}

class _MarkdownLinkBuilder extends MarkdownElementBuilder {
  final _recognizers = <TapGestureRecognizer>[];
  final _hrefByRecognizer = HashMap<GestureRecognizer, String>.identity();
  Map<String, TextStyle?> _styles = const {};

  void updateStyles(Map<String, TextStyle?> styles) => _styles = styles;

  void clear() {
    for (final recognizer in _recognizers) {
      recognizer.dispose();
    }
    _recognizers.clear();
    _hrefByRecognizer.clear();
  }

  String? hrefAtSelection(InlineSpan? span, TextSelection selection) {
    if (span == null || selection.isCollapsed) return null;
    final hrefs = <String>{};
    var offset = 0;

    void visit(InlineSpan current) {
      if (current is TextSpan) {
        final start = offset;
        offset += current.text?.length ?? 0;
        for (final child in current.children ?? const <InlineSpan>[]) {
          visit(child);
        }
        final href = _hrefByRecognizer[current.recognizer];
        if (href != null && selection.start < offset && selection.end > start) {
          hrefs.add(href);
        }
      } else {
        offset += current.toPlainText(includePlaceholders: true).length;
      }
    }

    visit(span);
    return hrefs.length == 1 ? hrefs.single : null;
  }

  @override
  Widget? visitElementAfterWithContext(
    BuildContext context,
    md.Element element,
    TextStyle? preferredStyle,
    TextStyle? parentStyle,
  ) {
    final recognizer = TapGestureRecognizer()..onTap = () {};
    _recognizers.add(recognizer);
    final href = element.attributes['href'];
    if (href != null && href.isNotEmpty) {
      _hrefByRecognizer[recognizer] = href;
    }
    final linkStyle = parentStyle?.merge(preferredStyle) ?? preferredStyle;
    final spans = <InlineSpan>[];

    void append(md.Node node, TextStyle? style) {
      if (node is md.Text) {
        final text = node.text.replaceAll('\n', ' ');
        if (text.isNotEmpty) {
          spans.add(TextSpan(text: text, style: style, recognizer: recognizer));
        }
        return;
      }
      if (node is! md.Element) return;
      if (node.tag == 'br') {
        spans.add(TextSpan(text: '\n', style: style, recognizer: recognizer));
        return;
      }
      if (node.tag == 'img') {
        spans.add(
          WidgetSpan(
            alignment: PlaceholderAlignment.baseline,
            baseline: TextBaseline.alphabetic,
            child: GestureDetector(
              onTap: recognizer.onTap,
              child: Text(
                node.attributes['alt'] ?? node.attributes['title'] ?? '图片',
                style: style,
              ),
            ),
          ),
        );
        return;
      }
      final nestedStyle =
          style?.merge(_styles[node.tag]) ?? _styles[node.tag] ?? style;
      for (final child in node.children ?? const <md.Node>[]) {
        append(child, nestedStyle);
      }
    }

    for (final child in element.children ?? const <md.Node>[]) {
      append(child, linkStyle);
    }
    return Text.rich(TextSpan(style: linkStyle, children: spans));
  }
}

Widget _selectableToolbar(
  EditableTextState state,
  VoidCallback? onRewind, {
  String? linkHref,
  String? downloadPath,
  ValueChanged<String>? onDownloadFile,
}) {
  final items = [...state.contextMenuButtonItems];
  var customItems = 0;
  if (linkHref != null) {
    final copyIndex = items.indexWhere(
      (item) => item.type == ContextMenuButtonType.copy,
    );
    items.insert(
      copyIndex < 0 ? 0 : copyIndex + 1,
      ContextMenuButtonItem(
        type: ContextMenuButtonType.custom,
        label: '复制链接',
        onPressed: () async {
          await Clipboard.setData(ClipboardData(text: linkHref));
          state.hideToolbar();
        },
      ),
    );
    customItems++;
  }
  if (downloadPath != null && onDownloadFile != null) {
    final copyIndex = items.indexWhere(
      (item) => item.type == ContextMenuButtonType.copy,
    );
    items.insert(
      copyIndex < 0 ? customItems : copyIndex + 1 + customItems,
      ContextMenuButtonItem(
        type: ContextMenuButtonType.custom,
        label: '下载文件',
        onPressed: () {
          state.hideToolbar();
          onDownloadFile(downloadPath);
        },
      ),
    );
    customItems++;
  }
  if (onRewind != null) {
    final copyIndex = items.indexWhere(
      (item) => item.type == ContextMenuButtonType.copy,
    );
    items.insert(
      copyIndex < 0 ? customItems : copyIndex + 1 + customItems,
      ContextMenuButtonItem(
        type: ContextMenuButtonType.custom,
        label: '回退到这里',
        onPressed: onRewind,
      ),
    );
  }
  return AdaptiveTextSelectionToolbar.buttonItems(
    anchors: state.contextMenuAnchors,
    buttonItems: items,
  );
}

class _PreformattedBuilder extends MarkdownElementBuilder {
  _PreformattedBuilder({this.onRewind});

  final VoidCallback? onRewind;

  @override
  bool isBlockElement() => true;

  @override
  Widget? visitElementAfterWithContext(
    BuildContext context,
    md.Element element,
    TextStyle? preferredStyle,
    TextStyle? parentStyle,
  ) {
    final code = element.children?.whereType<md.Element>().firstOrNull;
    final source = code == null ? _nodeText(element) : _nodeText(code);
    final className = code?.attributes['class'] ?? '';
    final language = className.startsWith('language-')
        ? className.substring(9)
        : null;
    return _CodePanel(source: source, language: language, onRewind: onRewind);
  }

  String _nodeText(md.Node node) {
    if (node is md.Text) return node.text;
    if (node is md.Element) {
      return node.children?.map(_nodeText).join() ?? '';
    }
    return '';
  }
}

class _MessageState extends StatelessWidget {
  const _MessageState({required this.state, this.assistant = false});
  final String state;
  final bool assistant;

  @override
  Widget build(BuildContext context) {
    final color = switch (state) {
      'running' => Mocha.blue,
      'error' => Mocha.red,
      _ => Mocha.muted,
    };
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (state == 'running')
          const SizedBox.square(
            dimension: 11,
            child: CircularProgressIndicator(strokeWidth: 1.5),
          )
        else
          Icon(
            state == 'error' ? Icons.error_outline : Icons.check_rounded,
            size: 14,
            color: color,
          ),
        const SizedBox(width: 5),
        Text(
          assistant && state == 'running' ? '正在回复' : _blockState(state),
          style: TextStyle(color: color, fontSize: 12),
        ),
      ],
    );
  }
}

class _ControlRequestCard extends StatelessWidget {
  const _ControlRequestCard({
    required this.request,
    required this.ownerName,
    required this.computerLabel,
    required this.project,
    required this.sessionTitle,
    required this.onDecision,
  });

  final ControlRequest request;
  final String ownerName;
  final String computerLabel;
  final String project;
  final String sessionTitle;
  final Future<void> Function(String decision, String label) onDecision;

  @override
  Widget build(BuildContext context) => Card(
    margin: const EdgeInsets.fromLTRB(12, 4, 12, 8),
    child: Padding(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.lock_open_rounded, color: Mocha.yellow),
              const SizedBox(width: 9),
              Expanded(
                child: Text(
                  '${request.name} 申请控制权',
                  style: Theme.of(context).textTheme.titleSmall,
                ),
              ),
            ],
          ),
          const SizedBox(height: 5),
          Text(
            '${request.action} · $ownerName / $computerLabel · $project · ${sessionTitle.isEmpty ? '未命名会话' : sessionTitle}',
            style: const TextStyle(color: Mocha.muted, fontSize: 12),
          ),
          const SizedBox(height: 4),
          const Text(
            '请核对请求者、电脑、项目和会话后再批准。',
            style: TextStyle(color: Mocha.muted, fontSize: 12),
          ),
          const SizedBox(height: 11),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              _DecisionButton(
                decision: 'allow_10m',
                label: '允许 10 分钟',
                color: Mocha.blue,
                onDecision: onDecision,
              ),
              _DecisionButton(
                decision: 'allow_session',
                label: '允许至会话结束',
                color: Mocha.green,
                onDecision: onDecision,
              ),
              _DecisionButton(
                decision: 'deny',
                label: '拒绝',
                color: Mocha.red,
                onDecision: onDecision,
              ),
            ],
          ),
        ],
      ),
    ),
  );
}

class _DecisionButton extends StatelessWidget {
  const _DecisionButton({
    required this.decision,
    required this.label,
    required this.color,
    required this.onDecision,
  });
  final String decision;
  final String label;
  final Color color;
  final Future<void> Function(String decision, String label) onDecision;

  @override
  Widget build(BuildContext context) => OutlinedButton(
    onPressed: () => onDecision(decision, label),
    style: OutlinedButton.styleFrom(
      foregroundColor: color,
      side: BorderSide(color: color.withValues(alpha: .5)),
      visualDensity: VisualDensity.compact,
    ),
    child: Text(label),
  );
}

class _AgentHubSheet extends StatelessWidget {
  const _AgentHubSheet({required this.session, this.initiallyExpandedAgentId});
  final SessionController session;
  final String? initiallyExpandedAgentId;

  @override
  Widget build(BuildContext context) => SafeArea(
    child: Padding(
      padding: const EdgeInsets.fromLTRB(18, 12, 18, 20),
      child: AnimatedBuilder(
        animation: session,
        builder: (context, _) => SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Center(
                child: Container(
                  width: 34,
                  height: 4,
                  decoration: BoxDecoration(
                    color: Mocha.overlay,
                    borderRadius: BorderRadius.circular(4),
                  ),
                ),
              ),
              const SizedBox(height: 18),
              Text('Agent Hub', style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 14),
              if (session.goal case final goal?) ...[
                _HubSection(
                  title: 'Goal',
                  icon: Icons.flag_outlined,
                  child: Text('${goal.status} · ${goal.text}'),
                ),
                const SizedBox(height: 10),
              ],
              _HubSection(
                title: 'TODO',
                icon: Icons.checklist_rounded,
                child: session.todos.isEmpty
                    ? const Text(
                        '暂无 TODO',
                        style: TextStyle(color: Mocha.muted),
                      )
                    : Column(children: todoRows(session.todos)),
              ),
              const SizedBox(height: 10),
              _HubSection(
                title: '子 Agent',
                icon: Icons.account_tree_outlined,
                child: session.agents.isEmpty
                    ? const Text(
                        '暂无子 Agent',
                        style: TextStyle(color: Mocha.muted),
                      )
                    : Column(
                        children: session.agents
                            .map(
                              (agent) => ExpansionTile(
                                key: PageStorageKey('agent-${agent.id}'),
                                initiallyExpanded:
                                    agent.id == initiallyExpandedAgentId,
                                tilePadding: EdgeInsets.zero,
                                title: Text(
                                  agent.displayName,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                subtitle: AgentSummaryDetails(agent: agent),
                                children: [
                                  if (agent.result case final result?
                                      when result.trim().isNotEmpty)
                                    Padding(
                                      padding: const EdgeInsets.only(
                                        bottom: 12,
                                      ),
                                      child: KeyedSubtree(
                                        // ExpansionTile stores its open state
                                        // under its PageStorageKey; keep markdown
                                        // scroll offsets in a separate entry.
                                        key: const PageStorageKey(
                                          'agent-result',
                                        ),
                                        child: _MessageMarkdown(text: result),
                                      ),
                                    ),
                                  const Align(
                                    alignment: Alignment.centerLeft,
                                    child: Text(
                                      '查看子 Agent 不会授予独立控制权。',
                                      style: TextStyle(
                                        color: Mocha.muted,
                                        fontSize: 12,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            )
                            .toList(),
                      ),
              ),
            ],
          ),
        ),
      ),
    ),
  );
}

class _HubSection extends StatelessWidget {
  const _HubSection({
    required this.title,
    required this.icon,
    required this.child,
  });
  final String title;
  final IconData icon;
  final Widget child;

  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(icon, size: 18, color: Mocha.blue),
              const SizedBox(width: 8),
              Text(title, style: Theme.of(context).textTheme.titleSmall),
            ],
          ),
          const SizedBox(height: 8),
          child,
        ],
      ),
    ),
  );
}

class _SessionChoice {
  const _SessionChoice({this.model, this.effort});
  final String? model;
  final String? effort;
}

class _ModelEffortSheet extends StatelessWidget {
  const _ModelEffortSheet({
    required this.models,
    required this.efforts,
    required this.title,
    this.allowSkip = false,
  });
  final List<String> models;
  final List<String> efforts;
  final String title;
  final bool allowSkip;

  @override
  Widget build(BuildContext context) => SafeArea(
    child: ListView(
      shrinkWrap: true,
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 20),
      children: [
        ListTile(
          title: Text(title),
          subtitle: Text(
            models.isNotEmpty ? '仅影响当前会话；只显示这台电脑提供的选项。' : '只显示这台电脑提供的选项。',
          ),
        ),
        if (models.isNotEmpty) ...[
          const Divider(),
          ...models.map(
            (model) => ListTile(
              key: ValueKey('model-choice-$model'),
              leading: const Icon(Icons.auto_awesome_outlined),
              title: Text(model),
              onTap: () => Navigator.pop(context, _SessionChoice(model: model)),
            ),
          ),
        ] else if (title == '临时换模型')
          const ListTile(enabled: false, title: Text('电脑尚未提供可切换模型')),
        if (efforts.isNotEmpty) ...[
          const Divider(),
          if (allowSkip)
            ListTile(
              key: const ValueKey('model-effort-skip'),
              leading: const Icon(Icons.skip_next_rounded),
              title: const Text('跳过，保留当前工作量'),
              onTap: () => Navigator.pop(context, const _SessionChoice()),
            ),
          ...efforts.map(
            (effort) => ListTile(
              key: ValueKey('effort-choice-$effort'),
              leading: const Icon(Icons.tune_rounded),
              title: Text(effort),
              onTap: () =>
                  Navigator.pop(context, _SessionChoice(effort: effort)),
            ),
          ),
        ] else if (title == '调整工作量')
          const ListTile(enabled: false, title: Text('电脑尚未提供工作量选项')),
      ],
    ),
  );
}

class _CompactChoice {
  const _CompactChoice({this.mode, this.focus});

  final String? mode;
  final String? focus;
}

class _CompactSheet extends StatefulWidget {
  const _CompactSheet({required this.modes});

  final List<String> modes;

  @override
  State<_CompactSheet> createState() => _CompactSheetState();
}

class _CompactSheetState extends State<_CompactSheet> {
  final TextEditingController _focus = TextEditingController();
  String? _mode;

  @override
  void dispose() {
    _focus.dispose();
    super.dispose();
  }

  bool get _acceptsFocus => _mode != 'shake' && _mode != 'snapcompact';

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.fromLTRB(16, 12, 16, bottomInset + 16),
        child: SingleChildScrollView(
          child: RadioGroup<String?>(
            groupValue: _mode,
            onChanged: (value) => setState(() => _mode = value),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '压缩当前会话上下文',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 5),
                const Text(
                  '压缩当前会话上下文供后续回答使用；具体保留内容由压缩方式和重点决定。',
                  style: TextStyle(color: Mocha.muted, fontSize: 12),
                ),
                const SizedBox(height: 10),
                RadioListTile<String?>(
                  contentPadding: EdgeInsets.zero,
                  value: null,
                  title: const Text('电脑默认方式'),
                  subtitle: const Text('使用当前会话的标准压缩行为'),
                ),
                for (final mode in widget.modes)
                  RadioListTile<String?>(
                    contentPadding: EdgeInsets.zero,
                    value: mode,
                    title: Text(_compactModeTitle(mode)),
                    subtitle: Text(mode),
                  ),
                if (widget.modes.isEmpty)
                  const Padding(
                    padding: EdgeInsets.only(left: 16, bottom: 8),
                    child: Text(
                      '当前电脑未提供额外压缩方式。',
                      style: TextStyle(color: Mocha.muted, fontSize: 12),
                    ),
                  ),
                if (_acceptsFocus)
                  TextField(
                    controller: _focus,
                    minLines: 1,
                    maxLines: 3,
                    textInputAction: TextInputAction.newline,
                    decoration: const InputDecoration(
                      labelText: '压缩重点（可选）',
                      hintText: '例如：保留当前 API 约定和待办事项',
                      border: OutlineInputBorder(),
                    ),
                  )
                else
                  const Padding(
                    padding: EdgeInsets.only(left: 16, bottom: 8),
                    child: Text(
                      '所选方式不接受压缩重点。',
                      style: TextStyle(color: Mocha.muted, fontSize: 12),
                    ),
                  ),
                const SizedBox(height: 12),
                Align(
                  alignment: Alignment.centerRight,
                  child: FilledButton(
                    onPressed: () {
                      Navigator.pop(
                        context,
                        _CompactChoice(
                          mode: _mode,
                          focus: _acceptsFocus ? _focus.text : null,
                        ),
                      );
                    },
                    child: const Text('开始压缩'),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

String _compactModeTitle(String mode) => switch (mode) {
  'remote' => '远程压缩',
  'snapcompact' => '快照压缩',
  'handoff' => '交接摘要',
  'spotlight' => '重点提炼',
  'shake' => '快速精简',
  'smolscan' => '快速扫描',
  'soft' => '柔和压缩',
  _ => mode,
};

class _RewindTargetsSheet extends StatelessWidget {
  const _RewindTargetsSheet({
    required this.points,
    required this.canSelect,
    required this.unavailableReason,
  });

  final List<RemoteRewindPoint> points;
  final bool canSelect;
  final String? unavailableReason;

  @override
  Widget build(BuildContext context) => SafeArea(
    child: Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 20),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('选择精确回退目标', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 4),
          const Text(
            '先核对目标预览和分支影响；不会自动改选其他节点。',
            style: TextStyle(color: Mocha.muted, fontSize: 12),
          ),
          if (unavailableReason != null) ...[
            const SizedBox(height: 8),
            Text(
              unavailableReason!,
              style: const TextStyle(color: Mocha.yellow, fontSize: 12),
            ),
          ],
          const SizedBox(height: 8),
          if (points.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 18),
              child: Text(
                '这条消息没有可验证的会话树目标，因此不能回退。',
                style: TextStyle(color: Mocha.muted),
              ),
            )
          else
            ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: (points.length * 82.0).clamp(82.0, 320.0),
              ),
              child: ListView(
                shrinkWrap: true,
                children: [
                  for (final point in points)
                    ListTile(
                      enabled: canSelect && point.navigable,
                      leading: Icon(
                        point.navigable
                            ? Icons.history_rounded
                            : Icons.lock_clock_outlined,
                        color: point.navigable ? Mocha.blue : Mocha.muted,
                      ),
                      title: Text(_rewindKindLabel(point.targetKind)),
                      subtitle: Text(
                        point.navigable
                            ? point.preview
                            : (point.reason ?? '此目标暂不可回退'),
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                      ),
                      onTap: canSelect && point.navigable
                          ? () => Navigator.pop(context, point)
                          : null,
                    ),
                ],
              ),
            ),
        ],
      ),
    ),
  );
}

String _rewindKindLabel(String kind) => switch (kind) {
  'user' => '用户输入',
  'assistant' => '助手回复',
  'tool' => '工具消息',
  'system' => '系统消息',
  'diff' => '变更内容',
  _ => '会话消息',
};

class _RewindTreeSheet extends StatefulWidget {
  const _RewindTreeSheet({required this.session, required this.onSelect});

  final SessionController session;
  final ValueChanged<RemoteRewindTreeNode> onSelect;

  @override
  State<_RewindTreeSheet> createState() => _RewindTreeSheetState();
}

class _RewindTreeSheetState extends State<_RewindTreeSheet> {
  final List<RemoteRewindTreePage> _pages = [];
  final Set<String> _requested = {};
  final Set<String> _received = {};
  String? _before;
  String? _error;
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    widget.session.addListener(_onSessionChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_loadPage());
    });
  }

  @override
  void dispose() {
    widget.session.removeListener(_onSessionChanged);
    super.dispose();
  }

  Future<void> _loadPage({String? before}) async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final operationId = await widget.session.loadRewindTree(before: before);
      _requested.add(operationId);
      final current = widget.session.operations
          .where((operation) => operation.operationId == operationId)
          .firstOrNull;
      if (current != null) _accept(current);
    } catch (error) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = '$error';
        });
      }
    }
  }

  void _onSessionChanged() {
    for (final operation in widget.session.operations) {
      if (_requested.contains(operation.operationId)) _accept(operation);
    }
  }

  void _accept(RemoteOperation operation) {
    if (_received.contains(operation.operationId)) return;
    if (operation.rewindTree != null) {
      _received.add(operation.operationId);
      setState(() {
        _pages.add(operation.rewindTree!);
        _before = operation.rewindTree!.before;
        _loading = false;
        _error = null;
      });
    } else if (operation.state == 'failed' || operation.state == 'cancelled') {
      _received.add(operation.operationId);
      setState(() {
        _loading = false;
        _error = operation.message ?? '无法载入会话树。';
      });
    }
  }

  List<RemoteRewindTreeNode> get _nodes {
    final byId = <String, RemoteRewindTreeNode>{};
    for (final page in _pages.reversed) {
      for (final node in page.nodes) {
        if (node.pointId.isNotEmpty) byId[node.pointId] = node;
      }
    }
    return byId.values.toList(growable: false);
  }

  int _depth(
    RemoteRewindTreeNode node,
    Map<String, RemoteRewindTreeNode> byId,
  ) {
    var depth = 0;
    var parent = node.parentPointId;
    final visited = <String>{node.pointId};
    while (parent != null && visited.add(parent) && depth < 6) {
      depth++;
      parent = byId[parent]?.parentPointId;
    }
    return depth;
  }

  @override
  Widget build(BuildContext context) {
    final nodes = _nodes;
    final byId = {for (final node in nodes) node.pointId: node};
    final canSelect =
        widget.session.loaded &&
        widget.session.canControl &&
        !widget.session.stale;
    final reason = !widget.session.loaded
        ? '会话尚未同步完成。'
        : widget.session.stale
        ? '会话正在同步，暂时无法回退。'
        : !widget.session.canControl
        ? '旁观模式；申请控制权后才能回退。'
        : null;
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 10, 14, 16),
        child: SizedBox(
          height: MediaQuery.sizeOf(context).height * .78,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('会话树回退', style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 4),
              const Text(
                '按会话树层级显示全部保留分支；点选后先确认具体落点。',
                style: TextStyle(color: Mocha.muted, fontSize: 12),
              ),
              if (reason != null) ...[
                const SizedBox(height: 6),
                Text(
                  reason,
                  style: const TextStyle(color: Mocha.yellow, fontSize: 12),
                ),
              ],
              const SizedBox(height: 8),
              Expanded(
                child: nodes.isEmpty
                    ? Center(
                        child: _loading
                            ? const CircularProgressIndicator()
                            : Text(
                                _error ?? '没有可回退的会话树节点。',
                                style: const TextStyle(color: Mocha.muted),
                              ),
                      )
                    : ListView.builder(
                        itemCount: nodes.length,
                        itemBuilder: (context, index) {
                          final node = nodes[index];
                          return ListTile(
                            dense: true,
                            contentPadding: EdgeInsets.only(
                              left: 8 + _depth(node, byId) * 12.0,
                              right: 8,
                            ),
                            enabled: canSelect && node.navigable,
                            leading: Icon(
                              node.navigable
                                  ? Icons.account_tree_outlined
                                  : Icons.lock_clock_outlined,
                              size: 18,
                              color: node.navigable ? Mocha.blue : Mocha.muted,
                            ),
                            title: Text(
                              node.label?.isNotEmpty == true
                                  ? node.label!
                                  : _rewindKindLabel(node.targetKind),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                            subtitle: Text(
                              node.navigable
                                  ? node.preview
                                  : (node.reason ?? '此节点暂不可回退'),
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            onTap: canSelect && node.navigable
                                ? () {
                                    final select = widget.onSelect;
                                    Navigator.pop(context);
                                    WidgetsBinding.instance
                                        .addPostFrameCallback((_) {
                                          select(node);
                                        });
                                  }
                                : null,
                          );
                        },
                      ),
              ),
              if (_error != null && nodes.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 5),
                  child: Text(
                    _error!,
                    style: const TextStyle(color: Mocha.red, fontSize: 12),
                  ),
                ),
              if (_before != null)
                Align(
                  alignment: Alignment.center,
                  child: TextButton.icon(
                    onPressed: _loading
                        ? null
                        : () => _loadPage(before: _before),
                    icon: _loading
                        ? const SizedBox.square(
                            dimension: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.history_rounded),
                    label: Text(_loading ? '正在载入…' : '载入更早节点'),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class _BtwSheet extends StatefulWidget {
  const _BtwSheet({
    required this.session,
    this.initialQuestion,
    this.onSubmitInitial,
  });

  final SessionController session;
  final String? initialQuestion;
  final Future<String> Function()? onSubmitInitial;

  @override
  State<_BtwSheet> createState() => _BtwSheetState();
}

class _BtwSheetState extends State<_BtwSheet> {
  final TextEditingController _question = TextEditingController();
  String? _followUpTopicId;
  String? _initialOperationId;
  String? _initialError;
  bool _initialInFlight = false;
  bool _sending = false;

  @override
  void initState() {
    super.initState();
    if (widget.initialQuestion != null) {
      _initialInFlight = true;
      _sending = true;
      unawaited(_completeInitialSubmit());
    }
  }

  @override
  void dispose() {
    _question.dispose();
    super.dispose();
  }

  String _topicTitle(RemoteBtwTopic topic) {
    final title = topic.title?.trim();
    if (title != null && title.isNotEmpty) return title;
    return topic.turns.firstOrNull?.question ?? '顺便问话题';
  }

  Future<void> _completeInitialSubmit() async {
    try {
      final operationId = await widget.onSubmitInitial!();
      final operation = widget.session.operations
          .where((item) => item.operationId == operationId)
          .firstOrNull;
      final topicId = operation?.result?['topicId'];
      if (topicId is! String || topicId.isEmpty) {
        throw StateError('顺便问已提交，但没有找到对应话题。');
      }
      if (!mounted) return;
      setState(() {
        _initialOperationId = operationId;
        _followUpTopicId = topicId;
        _initialError = null;
      });
    } catch (error) {
      if (mounted) setState(() => _initialError = '$error');
    } finally {
      _initialInFlight = false;
      _sending = false;
      if (mounted) setState(() {});
    }
  }

  void _retryInitial() {
    if (_initialInFlight || widget.onSubmitInitial == null) return;
    setState(() {
      _initialInFlight = true;
      _sending = true;
      _initialError = null;
    });
    unawaited(_completeInitialSubmit());
  }

  String _topicStatus(String status) => switch (status) {
    'running' => '正在运行',
    'complete' => '已完成',
    'cancelled' => '已取消',
    'error' => '失败',
    'interrupted' => '已中断',
    _ => status,
  };

  Future<void> _send() async {
    if (_sending) return;
    final question = _question.text.trim();
    if (question.isEmpty) return;
    setState(() => _sending = true);
    try {
      await widget.session.askBtw(question, topicId: _followUpTopicId);
      _question.clear();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text('$error')));
      }
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _cancel(String topicId) async {
    try {
      await widget.session.cancelBtw(topicId);
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text('$error')));
      }
    }
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: widget.session,
    builder: (context, _) {
      final topics = widget.session.btwTopics;
      final followUpTopic = topics
          .where((topic) => topic.topicId == _followUpTopicId)
          .firstOrNull;
      final latestOperation = widget.session.operations
          .where((operation) => operation.kind == 'btw')
          .lastOrNull;
      final canAct = widget.session.canControl && !widget.session.stale;
      final bottomInset = MediaQuery.viewInsetsOf(context).bottom;
      return SafeArea(
        child: Padding(
          padding: EdgeInsets.fromLTRB(16, 10, 16, bottomInset + 12),
          child: SizedBox(
            height:
                (MediaQuery.sizeOf(context).height - bottomInset - 24).clamp(
                  240.0,
                  600.0,
                ) *
                .85,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('顺便问', style: Theme.of(context).textTheme.titleLarge),
                const SizedBox(height: 4),
                const Text(
                  '独立只读话题；问题和回答不会加入主会话消息。',
                  style: TextStyle(color: Mocha.muted, fontSize: 12),
                ),
                const SizedBox(height: 10),
                if (latestOperation?.state == 'running')
                  const Padding(
                    padding: EdgeInsets.only(bottom: 8),
                    child: Text(
                      '顺便问正在处理；完成后会显示在独立话题中。',
                      style: TextStyle(color: Mocha.blue, fontSize: 12),
                    ),
                  )
                else if (latestOperation?.state == 'failed' ||
                    latestOperation?.state == 'cancelled')
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: Text(
                      latestOperation?.message ?? '顺便问操作失败。',
                      style: const TextStyle(color: Mocha.red, fontSize: 12),
                    ),
                  ),
                if (widget.initialQuestion != null &&
                    _initialOperationId == null)
                  Card(
                    color: Mocha.surface,
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '问：${widget.initialQuestion}',
                            style: const TextStyle(
                              color: Mocha.blue,
                              fontSize: 13,
                            ),
                          ),
                          const SizedBox(height: 5),
                          Text(
                            _initialError ??
                                (_initialInFlight ? '正在创建独立话题…' : '等待发送'),
                            style: TextStyle(
                              color: _initialError == null
                                  ? Mocha.muted
                                  : Mocha.red,
                              fontSize: 12,
                            ),
                          ),
                          if (_initialError != null)
                            Align(
                              alignment: Alignment.centerRight,
                              child: TextButton.icon(
                                onPressed: canAct && !_initialInFlight
                                    ? _retryInitial
                                    : null,
                                icon: const Icon(Icons.refresh_rounded),
                                label: const Text('重试'),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                Expanded(
                  child: topics.isEmpty
                      ? const Center(
                          child: Text(
                            '暂无顺便问历史',
                            style: TextStyle(color: Mocha.muted),
                          ),
                        )
                      : ListView(
                          children: [
                            for (final topic in topics)
                              Card(
                                color: Mocha.surface,
                                child: Column(
                                  children: [
                                    ListTile(
                                      selected:
                                          _followUpTopicId == topic.topicId,
                                      title: Text(_topicTitle(topic)),
                                      subtitle: Text(
                                        _topicStatus(topic.status),
                                      ),
                                      trailing: Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          if (topic.status == 'running')
                                            IconButton(
                                              tooltip: '取消此话题',
                                              onPressed: canAct
                                                  ? () => _cancel(topic.topicId)
                                                  : null,
                                              icon: const Icon(
                                                Icons.stop_circle_outlined,
                                                color: Mocha.red,
                                              ),
                                            ),
                                          IconButton(
                                            tooltip:
                                                _followUpTopicId ==
                                                    topic.topicId
                                                ? '取消选择话题'
                                                : '继续此话题',
                                            onPressed: () => setState(
                                              () => _followUpTopicId =
                                                  _followUpTopicId ==
                                                      topic.topicId
                                                  ? null
                                                  : topic.topicId,
                                            ),
                                            icon: Icon(
                                              _followUpTopicId == topic.topicId
                                                  ? Icons.check_circle
                                                  : Icons.reply_rounded,
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                    for (final turn in topic.turns)
                                      Padding(
                                        padding: const EdgeInsets.fromLTRB(
                                          14,
                                          0,
                                          14,
                                          12,
                                        ),
                                        child: Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.start,
                                          children: [
                                            Text(
                                              '问：${turn.question}',
                                              style: const TextStyle(
                                                color: Mocha.blue,
                                                fontSize: 12,
                                              ),
                                            ),
                                            const SizedBox(height: 3),
                                            if (turn.answer.isNotEmpty)
                                              _MessageMarkdown(
                                                text: turn.answer,
                                                subdued:
                                                    turn.status != 'complete',
                                              ),
                                            if (turn.error case final error?)
                                              Text(
                                                error,
                                                style: const TextStyle(
                                                  color: Mocha.red,
                                                  fontSize: 12,
                                                ),
                                              ),
                                          ],
                                        ),
                                      ),
                                  ],
                                ),
                              ),
                          ],
                        ),
                ),
                if (_followUpTopicId != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 5),
                    child: Text(
                      '继续：${followUpTopic == null ? '此话题' : _topicTitle(followUpTopic)}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(color: Mocha.blue, fontSize: 11),
                    ),
                  ),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Expanded(
                      child: TextField(
                        key: const ValueKey('btw-question'),
                        controller: _question,
                        minLines: 1,
                        maxLines: 3,
                        enabled: canAct && !_sending,
                        onChanged: (_) => setState(() {}),
                        decoration: InputDecoration(
                          hintText: _followUpTopicId == null
                              ? '输入独立问题'
                              : '继续追问此话题',
                          border: const OutlineInputBorder(),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    IconButton.filled(
                      tooltip: _followUpTopicId == null ? '提出问题' : '追问',
                      onPressed:
                          canAct &&
                              !_sending &&
                              _question.text.trim().isNotEmpty
                          ? _send
                          : null,
                      icon: _sending
                          ? const SizedBox.square(
                              dimension: 18,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Icon(Icons.send_rounded),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      );
    },
  );
}

class _Composer extends StatelessWidget {
  const _Composer({
    required this.controller,
    required this.focusNode,
    required this.fastModeActive,
    required this.keyboardOpen,
    required this.images,
    required this.phoneFiles,
    required this.projectFiles,
    required this.imagineModeEnabled,
    required this.busy,
    required this.inputReadOnly,
    required this.onAddAttachment,
    required this.onRemoveImage,
    required this.onRemovePhoneFile,
    required this.onRemoveProjectFile,
    required this.onSend,
    super.key,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final ValueListenable<bool> fastModeActive;
  final bool keyboardOpen;
  final List<_ImageAttachment> images;
  final List<_PhoneAttachment> phoneFiles;
  final List<String> projectFiles;
  final bool imagineModeEnabled;
  final bool busy;
  final bool inputReadOnly;
  final VoidCallback onAddAttachment;
  final ValueChanged<int> onRemoveImage;
  final ValueChanged<int> onRemovePhoneFile;
  final ValueChanged<String> onRemoveProjectFile;
  final VoidCallback onSend;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
    color: Mocha.base,
    child: ValueListenableBuilder<bool>(
      valueListenable: fastModeActive,
      builder: (context, active, child) => _ImagineComposerEdge(
        active: imagineModeEnabled,
        child: _FastComposerEdge(active: active, child: child!),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (images.isNotEmpty)
            SizedBox(
              height: 66,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: images.length,
                separatorBuilder: (_, _) => const SizedBox(width: 8),
                itemBuilder: (context, index) => Stack(
                  children: [
                    ClipRRect(
                      borderRadius: BorderRadius.circular(10),
                      child: images[index].previewBytes == null
                          ? Image.file(
                              File(images[index].file.path),
                              width: 60,
                              height: 60,
                              fit: BoxFit.cover,
                              cacheWidth: 160,
                              errorBuilder: (_, _, _) =>
                                  const _BrokenImagePreview(),
                            )
                          : Image.memory(
                              images[index].previewBytes!,
                              width: 60,
                              height: 60,
                              fit: BoxFit.cover,
                              cacheWidth: 160,
                              errorBuilder: (_, _, _) =>
                                  const _BrokenImagePreview(),
                            ),
                    ),
                    Positioned(
                      right: 0,
                      top: 0,
                      child: IconButton(
                        tooltip: '移除图片 ${index + 1}',
                        onPressed: busy ? null : () => onRemoveImage(index),
                        alignment: Alignment.topRight,
                        padding: const EdgeInsets.all(3),
                        icon: const CircleAvatar(
                          radius: 11,
                          backgroundColor: Mocha.mantle,
                          child: Icon(Icons.close, size: 14),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          if (phoneFiles.isNotEmpty)
            SizedBox(
              height: 46,
              child: ListView.separated(
                key: const ValueKey('composer-phone-files-list'),
                scrollDirection: Axis.horizontal,
                itemCount: phoneFiles.length,
                separatorBuilder: (_, _) => const SizedBox(width: 6),
                itemBuilder: (context, index) {
                  final file = phoneFiles[index];
                  return InputChip(
                    key: ValueKey('composer-phone-file-$index-${file.name}'),
                    avatar: const Icon(
                      Icons.insert_drive_file_outlined,
                      size: 17,
                      color: Mocha.blue,
                    ),
                    label: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 190),
                      child: Text(
                        file.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    onDeleted: busy ? null : () => onRemovePhoneFile(index),
                    deleteButtonTooltipMessage: '移除 ${file.name}',
                    backgroundColor: Mocha.surface,
                    side: const BorderSide(color: Mocha.overlay),
                    labelStyle: const TextStyle(
                      color: Mocha.text,
                      fontSize: 12,
                    ),
                  );
                },
              ),
            ),
          if (projectFiles.isNotEmpty)
            SizedBox(
              height: 46,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: projectFiles.length,
                separatorBuilder: (_, _) => const SizedBox(width: 6),
                itemBuilder: (context, index) {
                  final path = projectFiles[index];
                  return InputChip(
                    key: ValueKey('composer-project-file-$path'),
                    avatar: const Icon(
                      Icons.insert_drive_file_outlined,
                      size: 17,
                      color: Mocha.blue,
                    ),
                    label: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 190),
                      child: Text(
                        path,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    onDeleted: busy ? null : () => onRemoveProjectFile(path),
                    deleteButtonTooltipMessage: '移除 $path',
                    backgroundColor: Mocha.surface,
                    side: const BorderSide(color: Mocha.overlay),
                    labelStyle: const TextStyle(
                      color: Mocha.text,
                      fontSize: 12,
                    ),
                  );
                },
              ),
            ),
          ValueListenableBuilder<TextEditingValue>(
            valueListenable: controller,
            builder: (context, value, child) {
              final ready =
                  !busy &&
                  (value.text.trim().isNotEmpty ||
                      images.isNotEmpty ||
                      phoneFiles.isNotEmpty ||
                      projectFiles.isNotEmpty);
              return Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  Expanded(
                    child: Material(
                      color: Mocha.surface,
                      borderRadius: BorderRadius.circular(24),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.center,
                        children: [
                          IconButton(
                            key: const ValueKey('session-attachment-menu'),
                            tooltip: '添加附件',
                            onPressed: busy ? null : onAddAttachment,
                            icon: const Icon(
                              Icons.attach_file_rounded,
                              color: Mocha.muted,
                            ),
                          ),
                          Expanded(
                            child: TextField(
                              key: const ValueKey('session-composer'),
                              controller: controller,
                              focusNode: focusNode,
                              readOnly: inputReadOnly,
                              minLines: 1,
                              maxLines: keyboardOpen ? 3 : 5,
                              keyboardType: TextInputType.multiline,
                              textInputAction: TextInputAction.send,
                              onSubmitted: (_) {
                                if (ready) onSend();
                              },
                              textCapitalization: TextCapitalization.sentences,
                              style: const TextStyle(
                                color: Mocha.text,
                                fontSize: 16,
                                height: 1.4,
                              ),
                              decoration: const InputDecoration(
                                hintText: '消息',
                                hintStyle: TextStyle(color: Mocha.muted),
                                isDense: true,
                                filled: false,
                                enabledBorder: InputBorder.none,
                                focusedBorder: InputBorder.none,
                                contentPadding: EdgeInsets.symmetric(
                                  vertical: 13,
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Tooltip(
                    message: imagineModeEnabled ? '发送 · Imagine' : '发送',
                    child: FilledButton(
                      onPressed: ready ? onSend : null,
                      style: FilledButton.styleFrom(
                        minimumSize: const Size(48, 48),
                        padding: EdgeInsets.zero,
                        disabledBackgroundColor: Mocha.overlay,
                        disabledForegroundColor: Mocha.muted,
                      ),
                      child: busy
                          ? const SizedBox.square(
                              dimension: 20,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : imagineModeEnabled
                          ? const _ImagineSendGlyph()
                          : const Icon(Icons.send_rounded, size: 22),
                    ),
                  ),
                ],
              );
            },
          ),
        ],
      ),
    ),
  );
}

class _ImagineComposerEdge extends StatefulWidget {
  const _ImagineComposerEdge({required this.active, required this.child});

  final bool active;
  final Widget child;

  @override
  State<_ImagineComposerEdge> createState() => _ImagineComposerEdgeState();
}

class _ImagineComposerEdgeState extends State<_ImagineComposerEdge>
    with SingleTickerProviderStateMixin {
  late final AnimationController _sweep = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1150),
  );
  bool _reduceMotion = false;
  bool _sweeping = false;

  @override
  void initState() {
    super.initState();
    if (widget.active) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _startSweep());
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduceMotion = MediaQuery.maybeOf(context)?.disableAnimations ?? false;
    if (_reduceMotion) {
      _sweep.stop();
      _sweeping = false;
    }
  }

  @override
  void didUpdateWidget(covariant _ImagineComposerEdge oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active && !oldWidget.active) {
      _startSweep(rebuild: false);
    } else if (!widget.active && oldWidget.active) {
      _sweep.stop();
      _sweeping = false;
    }
  }

  void _startSweep({bool rebuild = true}) {
    if (!mounted || !widget.active || _reduceMotion) return;
    if (rebuild) {
      setState(() => _sweeping = true);
    } else {
      _sweeping = true;
    }
    _sweep.forward(from: 0).whenComplete(() {
      if (mounted) setState(() => _sweeping = false);
    });
  }

  @override
  void dispose() {
    _sweep.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _sweep,
    child: widget.child,
    builder: (context, child) => CustomPaint(
      key: const ValueKey('imagine-composer-edge'),
      foregroundPainter: _sweeping && !_reduceMotion
          ? _ImagineSweepPainter(_sweep.value)
          : null,
      child: child,
    ),
  );
}

class _ImagineSweepPainter extends CustomPainter {
  const _ImagineSweepPainter(this.progress);

  final double progress;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    final rect = Offset.zero & size;
    final radius = Radius.circular(
      (size.height * .48).clamp(16.0, 28.0).toDouble(),
    );
    final shader = SweepGradient(
      startAngle: -math.pi + progress * math.pi * 2,
      endAngle: math.pi + progress * math.pi * 2,
      colors: [
        Colors.transparent,
        Colors.transparent,
        const Color(0xffff7b8b),
        const Color(0xffffbf69),
        const Color(0xfff9f871),
        const Color(0xff71e7b7),
        const Color(0xff70c8ff),
        const Color(0xffc49bff),
        Colors.transparent,
        Colors.transparent,
      ],
      stops: const [0, .08, .24, .33, .42, .51, .60, .69, .82, 1],
    ).createShader(rect);
    canvas.drawRRect(
      RRect.fromRectAndRadius(rect.deflate(1), radius),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2
        ..shader = shader,
    );
  }

  @override
  bool shouldRepaint(covariant _ImagineSweepPainter oldDelegate) =>
      progress != oldDelegate.progress;
}

class _ImagineSendGlyph extends StatefulWidget {
  const _ImagineSendGlyph();

  @override
  State<_ImagineSendGlyph> createState() => _ImagineSendGlyphState();
}

class _ImagineSendGlyphState extends State<_ImagineSendGlyph>
    with SingleTickerProviderStateMixin {
  late final AnimationController _flow = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 3200),
  );
  bool _reduceMotion = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final reduceMotion =
        MediaQuery.maybeOf(context)?.disableAnimations ?? false;
    if (reduceMotion == _reduceMotion) return;
    _reduceMotion = reduceMotion;
    if (_reduceMotion) {
      _flow
        ..stop()
        ..value = .35;
    } else {
      _flow.repeat();
    }
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _reduceMotion = MediaQuery.maybeOf(context)?.disableAnimations ?? false;
      if (!_reduceMotion) _flow.repeat();
    });
  }

  @override
  void dispose() {
    _flow.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _flow,
    child: const Icon(Icons.send_rounded, size: 22, color: Colors.white),
    builder: (context, child) {
      final offset = _reduceMotion ? .35 : _flow.value;
      return ShaderMask(
        blendMode: BlendMode.srcIn,
        shaderCallback: (rect) => LinearGradient(
          begin: Alignment(-1 + offset * 1.6, -1),
          end: Alignment(offset * 1.6, 1),
          colors: const [Mocha.mauve, Mocha.blue, Mocha.teal, Mocha.mauve],
          stops: const [0, .36, .72, 1],
        ).createShader(rect),
        child: child,
      );
    },
  );
}

class _FastComposerEdge extends StatefulWidget {
  const _FastComposerEdge({required this.active, required this.child});

  final bool active;
  final Widget child;

  @override
  State<_FastComposerEdge> createState() => _FastComposerEdgeState();
}

class _FastComposerEdgeState extends State<_FastComposerEdge>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulse = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2200),
  );
  bool _reduceMotion = false;
  bool _readMotionPreference = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final reduceMotion =
        MediaQuery.maybeOf(context)?.disableAnimations ?? false;
    if (!_readMotionPreference || _reduceMotion != reduceMotion) {
      _readMotionPreference = true;
      _reduceMotion = reduceMotion;
      _syncAnimation();
    }
  }

  @override
  void didUpdateWidget(covariant _FastComposerEdge oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.active != widget.active) {
      _syncAnimation(activation: widget.active);
    }
  }

  void _syncAnimation({bool activation = false}) {
    if (!widget.active || _reduceMotion) {
      _pulse
        ..stop()
        ..value = 0;
      return;
    }
    if (!activation) {
      _pulse
        ..duration = const Duration(milliseconds: 2200)
        ..repeat(reverse: true);
      return;
    }
    _pulse.duration = const Duration(milliseconds: 420);
    _pulse.forward(from: 0).then((_) {
      if (!mounted || !widget.active || _reduceMotion) return;
      _pulse
        ..duration = const Duration(milliseconds: 2200)
        ..repeat(reverse: true);
    });
  }

  @override
  void dispose() {
    _pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.active) return widget.child;
    return AnimatedBuilder(
      animation: _pulse,
      child: widget.child,
      builder: (context, child) {
        final pulse = _reduceMotion ? 0.36 : _pulse.value;
        final edge = Mocha.yellow.withValues(
          alpha: _reduceMotion ? 0.34 : 0.16 + pulse * 0.38,
        );
        return DecoratedBox(
          key: const ValueKey('global-fast-composer-edge'),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(25),
            border: Border.all(color: edge, width: 1),
            boxShadow: [
              BoxShadow(
                color: edge.withValues(alpha: 0.38),
                blurRadius: _reduceMotion ? 7 : 3 + pulse * 6,
                spreadRadius: _reduceMotion ? 0 : pulse * 0.35,
              ),
            ],
          ),
          child: child,
        );
      },
    );
  }
}

class _ImageAttachment {
  const _ImageAttachment(this.file, this.mime, this.size, {this.previewBytes});
  final XFile file;
  final String mime;
  final int size;
  final Uint8List? previewBytes;
}

class _PhoneAttachment {
  const _PhoneAttachment(this.name, this.mime, this.bytes);

  final String name;
  final String mime;
  final Uint8List bytes;
  int get size => bytes.length;
}

class _BrokenImagePreview extends StatelessWidget {
  const _BrokenImagePreview();

  @override
  Widget build(BuildContext context) => const SizedBox.square(
    dimension: 60,
    child: Icon(Icons.broken_image_outlined, color: Mocha.muted),
  );
}

class _RewindComposerPlan {
  const _RewindComposerPlan.preserve([this.reason]) : block = null;
  const _RewindComposerPlan.restore(RemoteBlock value)
    : block = value,
      reason = null;

  final RemoteBlock? block;
  final String? reason;
  bool get restore => block != null;
}

class _RestoredComposerDraft {
  const _RestoredComposerDraft({required this.text, required this.images});

  final String text;
  final List<_ImageAttachment> images;
}

class _ComposerDraft {
  const _ComposerDraft({
    required this.text,
    required this.images,
    required this.phoneFiles,
    required this.projectFiles,
  });

  final TextEditingValue text;
  final List<_ImageAttachment> images;
  final List<_PhoneAttachment> phoneFiles;
  final List<String> projectFiles;
}

class _PendingComposerSend {
  const _PendingComposerSend({
    required this.sessionId,
    required this.text,
    required this.composerRevision,
  });

  final String sessionId;
  final TextEditingValue text;
  final int composerRevision;
}

String _projectFileReference(String path) {
  final literalPath = './$path';
  if (literalPath.contains('"')) return "@'$literalPath'";
  return '@"$literalPath"';
}

String? _imageMime(XFile image) {
  final providedMime = image.mimeType;
  if (providedMime != null && providedMime.startsWith('image/')) {
    return providedMime;
  }
  final lower = image.name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'image/tiff';
  if (lower.endsWith('.heic') || lower.endsWith('.heif')) return 'image/heic';
  if (lower.endsWith('.avif')) return 'image/avif';
  return null;
}

String _blockState(String state) => switch (state) {
  'running' => '运行中',
  'done' => '已完成',
  'error' => '失败',
  _ => state,
};

String? _quickBtwQuestion(String input) {
  final trimmed = input.trimLeft();
  if (trimmed.length < 2 || !trimmed.startsWith('?') || trimmed[1] == '?') {
    return null;
  }
  final question = trimmed.substring(1).trim();
  return question.isEmpty ? null : question;
}

String _imageOnlyBtwQuestion(int imageCount) =>
    List.generate(imageCount, (index) => '<IMG id="${index + 1}"/>').join();

String _formatBytes(int count) {
  if (count < 1024) return '$count B';
  if (count < 1024 * 1024) return '${(count / 1024).toStringAsFixed(0)} KiB';
  return '${(count / (1024 * 1024)).toStringAsFixed(1)} MiB';
}

String _grantExpiry(int? expiresAt) {
  if (expiresAt == null) return ' · 有效至会话结束';
  final seconds = ((expiresAt - DateTime.now().millisecondsSinceEpoch) / 1000)
      .ceil();
  if (seconds <= 0) return ' · 即将失效';
  if (seconds < 60) return ' · 剩余 $seconds 秒';
  final minutes = (seconds / 60).ceil();
  return ' · 剩余 $minutes 分钟';
}
