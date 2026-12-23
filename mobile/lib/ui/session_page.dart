import 'dart:async';
import 'dart:collection';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_highlight/flutter_highlight.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:image_picker/image_picker.dart';
import 'package:markdown/markdown.dart' as md;

import '../remote/app_state.dart';
import '../remote/image_transfers.dart';
import '../remote/models.dart';
import '../remote/session_controller.dart';
import 'ask_card.dart';
import 'theme.dart';

class SessionPage extends StatefulWidget {
  const SessionPage({
    required this.app,
    required this.instance,
    required this.initialSessionId,
    super.key,
  });

  final RemoteAppState app;
  final RemoteInstance instance;
  final String initialSessionId;

  @override
  State<SessionPage> createState() => _SessionPageState();
}

class _SessionPageState extends State<SessionPage> {
  static const int _maxImages = 32;
  static const int _maxTotalImageBytes = 64 * 1024 * 1024;

  late final SessionController _session;
  final TextEditingController _composer = TextEditingController();
  final ScrollController _scroll = ScrollController(keepScrollOffset: false);
  final ImagePicker _picker = ImagePicker();
  final List<_ImageAttachment> _images = [];
  final LinkedHashMap<String, ImageDownload> _attachmentCache =
      LinkedHashMap<String, ImageDownload>();
  final Map<String, Future<ImageDownload>> _attachmentLoads = {};
  String? _transferProgress;
  int _cachedAttachmentBytes = 0;
  bool _sending = false;
  late String _sessionId;
  String? _firstBlock;
  bool _userDragging = false;
  bool _followLatest = true;

  @override
  void initState() {
    super.initState();
    _sessionId = widget.initialSessionId;
    _session = SessionController(
      app: widget.app,
      instance: widget.instance,
      sessionId: widget.initialSessionId,
    )..addListener(_onSessionChanged);
    _scroll.addListener(_onScroll);
    unawaited(_session.start());
  }

  void _onScroll() {
    final position = _scroll.position;
    final nearLatest = position.extentAfter < 48;
    if (_followLatest != nearLatest) {
      setState(() => _followLatest = nearLatest);
    }
    if (!nearLatest && position.extentBefore < 64 && !_session.stale) {
      unawaited(_session.loadOlder());
    }
  }

  // Covers replacement of a streaming block, lazy sliver extent corrections,
  // keyboard insets and composer growth, not just a change in message count.
  bool _onMetrics(ScrollMetricsNotification event) {
    if (event.depth != 0) return false;
    if (_followLatest) {
      if (!_userDragging) _scrollToLatest();
    } else if (event.metrics.extentAfter == 0) {
      setState(() => _followLatest = true);
    }
    return false;
  }

  void _onToolExpansion(bool expanded) {
    // Expanding a result is a reading action. Don't scroll past its start.
    if (expanded && _followLatest && _scroll.position.maxScrollExtent > 0) {
      setState(() => _followLatest = false);
    }
  }

  void _onSessionChanged() {
    if (!mounted) return;
    if (_sessionId != _session.sessionId) {
      _sessionId = _session.sessionId;
      _firstBlock = null;
      _followLatest = true;
      _attachmentCache.clear();
      _attachmentLoads.clear();
      _cachedAttachmentBytes = 0;
      _composer.clear();
      _images.clear();
    }
    setState(() {});
  }

  @override
  void dispose() {
    _session
      ..removeListener(_onSessionChanged)
      ..dispose();
    _composer.dispose();
    _scroll
      ..removeListener(_onScroll)
      ..dispose();
    super.dispose();
  }

  Future<void> _selectImage() async {
    final target = _sessionId;
    if (_images.length >= _maxImages) {
      _message('单次操作最多添加 32 张图片');
      return;
    }
    final options = await showModalBottomSheet<ImageSource>(
      context: context,
      backgroundColor: Mocha.surface,
      builder: (context) => SafeArea(
        child: Wrap(
          children: [
            ListTile(
              leading: const Icon(Icons.photo_library_outlined),
              title: const Text('从相册选择'),
              onTap: () => Navigator.pop(context, ImageSource.gallery),
            ),
            ListTile(
              leading: const Icon(Icons.camera_alt_outlined),
              title: const Text('拍摄照片'),
              onTap: () => Navigator.pop(context, ImageSource.camera),
            ),
          ],
        ),
      ),
    );
    if (!mounted || options == null || target != _sessionId) return;
    try {
      final remaining = _maxImages - _images.length;
      if (remaining <= 0) {
        _message('单次操作最多添加 32 张图片');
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
        setState(() => _images.addAll(additions));
      }
      final feedback = <String>[
        if (images.length > remaining) '最多还能添加 $remaining 张图片，超出部分已忽略',
        if (unreadable > 0) '$unreadable 张图片无法读取',
        if (invalidSize > 0) '$invalidSize 张图片必须大于 0 且不超过 32 MiB',
        if (invalidFormat > 0) '$invalidFormat 张图片格式无法识别',
        if (totalSizeExceeded > 0) '图片总量不能超过 64 MiB，$totalSizeExceeded 张图片未添加',
      ];
      if (feedback.isNotEmpty) {
        _message('${feedback.join('；')}；原图不会被压缩');
      }
    } catch (_) {
      if (mounted && target == _sessionId) _message('无法读取所选图片');
    }
  }

  Future<void> _send(String kind) async {
    if (_sending) return;
    final text = _composer.text.trim();
    if (text.isEmpty && _images.isEmpty) return;
    final client = widget.app.client;
    if (client == null || !client.isOpen) {
      _message('连接已断开，消息没有发送');
      return;
    }
    final targetSession = _session.sessionId;
    final instanceId = widget.instance.instanceId;
    final transferClient = ImageTransferClient(client);
    final transferIds = <String>[];
    setState(() => _sending = true);
    try {
      for (var index = 0; index < _images.length; index++) {
        final image = _images[index];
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
                  '上传图片 ${index + 1}/${_images.length} · ${_formatBytes(complete)} / ${_formatBytes(total)}',
            );
          },
        );
        transferIds.add(uploaded.transferId);
      }
      if (!mounted || _sessionId != targetSession) {
        throw StateError('会话已切换，消息没有发送');
      }
      if (_transferProgress != null) setState(() => _transferProgress = null);
      await _session.sendAction({
        'kind': kind,
        'text': text,
        if (transferIds.isNotEmpty)
          'images': transferIds
              .map((transferId) => {'transferId': transferId})
              .toList(),
      }, imageTransferIds: transferIds);
      if (!mounted || _sessionId != targetSession) return;
      _composer.clear();
      setState(() {
        _images.clear();
        _transferProgress = null;
      });
      _scrollToLatest();
    } catch (error) {
      for (final transferId in transferIds) {
        await transferClient.cancel(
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
    late final Future<ImageDownload> load;
    load = _session
        .fetchAttachment(id)
        .then((data) {
          if (mounted &&
              _session.sessionId == targetSession &&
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

  Future<void> _openAttachment(String id, [ImageDownload? loaded]) async {
    try {
      final data =
          loaded ??
          await _session.fetchAttachment(
            id,
            onProgress: (complete, total) {
              if (!mounted) return;
              setState(
                () => _transferProgress =
                    '下载图片 · ${_formatBytes(complete)} / ${_formatBytes(total)}',
              );
            },
          );
      if (!mounted) return;
      await showDialog<void>(
        context: context,
        builder: (context) => Dialog(
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Flexible(
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(12),
                    child: InteractiveViewer(
                      child: Image.memory(
                        data.bytes,
                        fit: BoxFit.contain,
                        cacheWidth: 1200,
                        errorBuilder: (_, _, _) => const Padding(
                          padding: EdgeInsets.all(24),
                          child: Text('无法解码此图片附件'),
                        ),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                TextButton(
                  onPressed: () => Navigator.pop(context),
                  child: const Text('关闭'),
                ),
              ],
            ),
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

  Future<void> _openAgentHub() async {
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Mocha.base,
      builder: (_) => _AgentHubSheet(session: _session),
    );
  }

  Future<void> _selectModelOrEffort() async {
    final target = _sessionId;
    final models = _session.models;
    final efforts = _session.efforts;
    final choice = await showModalBottomSheet<_SessionChoice>(
      context: context,
      backgroundColor: Mocha.surface,
      builder: (_) => _ModelEffortSheet(models: models, efforts: efforts),
    );
    if (!mounted || choice == null || target != _sessionId) return;
    try {
      if (choice.model != null) {
        await _session.sendAction({'kind': 'model', 'model': choice.model});
      } else if (choice.effort != null) {
        await _session.sendAction({'kind': 'effort', 'effort': choice.effort});
      } else if (choice.newSession) {
        await _session.sendAction({'kind': 'new_session'});
      }
    } catch (error) {
      _message('$error');
    }
  }

  void _scrollToLatest() {
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    if (position.extentAfter > 0) position.jumpTo(position.maxScrollExtent);
  }

  void _message(String value) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(value)));
  }

  @override
  Widget build(BuildContext context) {
    final status = _session.status ?? widget.instance.status;
    final isWorking = status.state == InstanceState.working;
    final canAct = _session.loaded && _session.canControl && !_session.stale;
    final action = _transferProgress ?? _session.actionStates.values.lastOrNull;
    return Scaffold(
      backgroundColor: Mocha.mantle,
      appBar: AppBar(
        leadingWidth: 48,
        titleSpacing: 0,
        scrolledUnderElevation: 0,
        title: Tooltip(
          message:
              '${status.title}\n${widget.instance.ownerName} · ${widget.instance.computerLabel}',
          child: _SessionTitle(
            instance: widget.instance,
            status: status,
            syncing: !_session.loaded || _session.stale,
          ),
        ),
        actions: [
          IconButton(
            tooltip: 'Agent Hub、TODO 与 Goal',
            onPressed: _openAgentHub,
            icon: const Icon(Icons.account_tree_outlined),
          ),
          IconButton(
            tooltip: _session.optionsRefreshing ? '正在刷新模型选项' : '模型、工作量或新会话',
            onPressed: canAct && !_session.optionsRefreshing
                ? _selectModelOrEffort
                : null,
            icon: _session.optionsRefreshing
                ? const SizedBox.square(
                    dimension: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.tune_rounded),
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
              )
            else if (_session.rights?.grant case final grant?)
              _GrantBar(
                grant: grant,
                onRevoke: _session.isOwner ? _revokeGrant : null,
              ),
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
                    style: const TextStyle(color: Mocha.muted, fontSize: 12),
                  ),
                ),
              ),
            if (_session.loaded)
              _StatusBand(
                status: status,
                onInterrupt: isWorking && canAct ? _interrupt : null,
              ),
            if (!canAct)
              _readOnlyBar()
            else
              _Composer(
                controller: _composer,
                keyboardOpen: MediaQuery.viewInsetsOf(context).bottom > 0,
                images: _images,
                busy: _sending,
                onAddImage: _selectImage,
                onRemoveImage: (index) =>
                    setState(() => _images.removeAt(index)),
                onSend: () => _send(isWorking ? 'steer' : 'send'),
                onQueue: () => _send('queue'),
                working: isWorking,
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildBlocks(InstanceStatus status) {
    final blocks = _session.blocks;
    final requests = _session.controlRequests;
    if (blocks.isEmpty &&
        _session.ask == null &&
        requests.isEmpty &&
        !_session.hasOlder) {
      return const Center(
        child: Text('此会话暂无可见消息', style: TextStyle(color: Mocha.muted)),
      );
    }
    // The first snapshot block stays at offset zero. Loading history grows
    // the list up from it, while streamed replies grow down.
    var split = blocks.indexWhere((block) => block.blockId == _firstBlock);
    if (split < 0) {
      split = 0;
      _firstBlock = blocks.firstOrNull?.blockId;
    }
    const center = ValueKey('live');
    Widget message(int index) => _ChatMessage(
      key: ValueKey(blocks[index].blockId),
      block: blocks[index],
      // Don't shrink the anchor's top margin or remove its sender when
      // the last message of an older page is by the same speaker.
      previous: index > 0 && index != split ? blocks[index - 1] : null,
      next: index + 1 < blocks.length ? blocks[index + 1] : null,
      onAttachment: _openAttachment,
      loadAttachment: _loadAttachment,
      onToolExpansion: _onToolExpansion,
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
                if (_session.hasOlder)
                  SliverToBoxAdapter(
                    child: Center(
                      child: _session.loadingOlder
                          ? const Padding(
                              padding: EdgeInsets.all(12),
                              child: SizedBox.square(
                                dimension: 22,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              ),
                            )
                          : TextButton.icon(
                              onPressed: _session.stale
                                  ? null
                                  : _session.loadOlder,
                              icon: const Icon(Icons.history_rounded),
                              label: const Text('加载更早的消息'),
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

  Widget _readOnlyBar() {
    if (_session.loaded &&
        _session.rights?.mode == RightsMode.read &&
        !_session.stale) {
      return ColoredBox(
        color: Mocha.base,
        child: Row(
          children: [
            const SizedBox(width: 14),
            const Icon(Icons.visibility_outlined, size: 18, color: Mocha.muted),
            const SizedBox(width: 7),
            const Expanded(
              child: Text('旁观模式', style: TextStyle(color: Mocha.muted)),
            ),
            TextButton(
              onPressed: _session.controlRequestPending
                  ? null
                  : _requestControl,
              child: Text(_session.controlRequestPending ? '等待批准' : '申请控制权'),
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

class _SessionTitle extends StatelessWidget {
  const _SessionTitle({
    required this.instance,
    required this.status,
    required this.syncing,
  });
  final RemoteInstance instance;
  final InstanceStatus status;
  final bool syncing;

  @override
  Widget build(BuildContext context) {
    final stateColor = syncing
        ? Mocha.yellow
        : switch (status.state) {
            InstanceState.working => Mocha.blue,
            InstanceState.waiting => Mocha.yellow,
            InstanceState.idle => Mocha.green,
          };
    final owner = instance.ownerName.trim();
    return Row(
      children: [
        Stack(
          children: [
            CircleAvatar(
              radius: 19,
              backgroundColor: Mocha.mauve,
              foregroundColor: Mocha.mantle,
              child: Text(
                owner.isEmpty ? 'O' : owner.characters.first.toUpperCase(),
                style: const TextStyle(
                  fontWeight: FontWeight.w700,
                  fontSize: 17,
                ),
              ),
            ),
            Positioned(
              bottom: 0,
              right: 0,
              child: Container(
                width: 12,
                height: 12,
                decoration: BoxDecoration(
                  color: stateColor,
                  shape: BoxShape.circle,
                  border: Border.all(color: Mocha.base, width: 2),
                ),
              ),
            ),
          ],
        ),
        const SizedBox(width: 9),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                status.title.isEmpty ? 'OMP 会话' : status.title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                ),
              ),
              Text.rich(
                TextSpan(
                  children: [
                    TextSpan(
                      text: syncing ? '正在同步' : _instanceState(status.state),
                      style: TextStyle(color: stateColor),
                    ),
                    TextSpan(text: '  ·  $owner / ${instance.computerLabel}'),
                  ],
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(color: Mocha.muted, fontSize: 12),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _StatusBand extends StatelessWidget {
  const _StatusBand({required this.status, required this.onInterrupt});
  final InstanceStatus status;
  final VoidCallback? onInterrupt;

  @override
  Widget build(BuildContext context) {
    final model = [status.model, status.effort].nonNulls.join(' · ');
    final used = status.contextUsed;
    final limit = status.contextLimit;
    final rate = status.tokenRate;
    if (model.isEmpty && used == null && rate == null && onInterrupt == null) {
      return const SizedBox.shrink();
    }
    return DefaultTextStyle.merge(
      style: const TextStyle(color: Mocha.muted, fontSize: 12),
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      child: Container(
        color: Mocha.base,
        constraints: const BoxConstraints(minHeight: 31),
        padding: const EdgeInsets.symmetric(horizontal: 10),
        child: Row(
          children: [
            Expanded(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    if (model.isNotEmpty) Text(model),
                    if (used != null) ...[
                      if (model.isNotEmpty) const SizedBox(width: 10),
                      const Icon(
                        Icons.data_usage_rounded,
                        color: Mocha.mauve,
                        size: 14,
                        semanticLabel: '上下文',
                      ),
                      const SizedBox(width: 4),
                      Tooltip(
                        message: limit == null
                            ? '上下文：$used'
                            : '上下文：$used / $limit',
                        child: Text(
                          limit != null && limit > 0
                              ? '${(used * 100 / limit).round()}%'
                              : _compact(used),
                        ),
                      ),
                    ],
                    if (rate != null) ...[
                      const SizedBox(width: 8),
                      Text(
                        '${rate.toStringAsFixed(1)} tok/s',
                        style: const TextStyle(color: Mocha.teal),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            if (onInterrupt != null)
              TextButton.icon(
                onPressed: onInterrupt,
                icon: const Icon(Icons.stop_circle_outlined, size: 17),
                label: const Text('停止'),
                style: TextButton.styleFrom(
                  foregroundColor: Mocha.red,
                  visualDensity: VisualDensity.compact,
                  padding: const EdgeInsets.only(left: 10),
                ),
              ),
          ],
        ),
      ),
    );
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
            onRevoke != null
                ? '${grant.name} 正在控制此会话${_grantExpiry(grant.expiresAt)}'
                : '你已获得控制权${_grantExpiry(grant.expiresAt)}',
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
    required this.previous,
    required this.next,
    required this.onAttachment,
    required this.loadAttachment,
    required this.onToolExpansion,
  });

  final RemoteBlock block;
  final RemoteBlock? previous;
  final RemoteBlock? next;
  final Future<void> Function(String id, [ImageDownload? loaded]) onAttachment;
  final Future<ImageDownload> Function(String id) loadAttachment;
  final ValueChanged<bool> onToolExpansion;

  bool _sameSpeaker(RemoteBlock? other) =>
      (block.kind == 'assistant' || block.kind == 'user') &&
      other?.kind == block.kind &&
      other?.sender == block.sender;

  @override
  Widget build(BuildContext context) {
    final isUser = block.kind == 'user';
    final isTool = block.kind == 'tool';
    final system = block.kind == 'system';
    final diff = block.kind == 'diff';
    final grouped = _sameSpeaker(previous);
    final header = [
      if (!grouped) ?block.sender,
      if (!isTool && block.title != block.sender) ?block.title,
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
        if (block.text.isNotEmpty)
          if (diff)
            _CodePanel(source: block.text, language: 'diff')
          else
            _MessageMarkdown(text: block.text, subdued: system),
        for (final file in block.attachments ?? const <RemoteAttachment>[])
          _AttachmentPreview(
            key: ValueKey('attachment-${file.attachmentId}'),
            attachment: file,
            load: () => loadAttachment(file.attachmentId),
            onOpen: (image) => onAttachment(file.attachmentId, image),
          ),
        if (!isTool && block.state != null && block.state != 'done')
          _MessageState(
            state: block.state!,
            assistant: block.kind == 'assistant',
          ),
      ],
    );
    if (isTool) {
      return ExpansionTile(
        key: PageStorageKey(block.blockId),
        onExpansionChanged: onToolExpansion,
        tilePadding: const EdgeInsets.symmetric(horizontal: 18),
        childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
        expandedAlignment: Alignment.centerLeft,
        shape: const Border(),
        collapsedShape: const Border(),
        dense: true,
        iconColor: Mocha.blue,
        collapsedIconColor: Mocha.muted,
        title: Row(
          children: [
            const Icon(Icons.terminal_rounded, size: 17, color: Mocha.muted),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                block.title ?? '工具',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13, color: Mocha.muted),
              ),
            ),
            if (block.state != null) _MessageState(state: block.state!),
          ],
        ),
        // Nested code scrollers mustn't read the tile's saved boolean as
        // a scroll offset when an expanded result comes back into view.
        children: [
          KeyedSubtree(key: const PageStorageKey('result'), child: body),
        ],
      );
    }

    const round = Radius.circular(18);
    const joint = Radius.circular(5);
    final top = grouped ? joint : round;
    final bottom = _sameSpeaker(next) ? joint : const Radius.circular(3);
    return Padding(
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
            maxWidth: (MediaQuery.sizeOf(context).width * .84).clamp(0, 560),
          ),
          child: Semantics(
            container: true,
            label: isUser
                ? '用户'
                : system
                ? '系统'
                : 'OMP',
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 9),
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
  }
}

class _AttachmentPreview extends StatefulWidget {
  const _AttachmentPreview({
    super.key,
    required this.attachment,
    required this.load,
    required this.onOpen,
  });

  final RemoteAttachment attachment;
  final Future<ImageDownload> Function() load;
  final Future<void> Function(ImageDownload image) onOpen;

  @override
  State<_AttachmentPreview> createState() => _AttachmentPreviewState();
}

class _AttachmentPreviewState extends State<_AttachmentPreview> {
  ImageDownload? _image;
  Object? _error;
  bool _loading = false;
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

  @override
  void dispose() {
    _scrollPosition?.removeListener(_onScroll);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final attachment = widget.attachment;
    final name = attachment.name?.trim();
    return Semantics(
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
                      errorBuilder: (_, _, _) => const Center(
                        child: Icon(
                          Icons.broken_image_outlined,
                          color: Mocha.muted,
                          size: 32,
                        ),
                      ),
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
                              child: CircularProgressIndicator(strokeWidth: 2),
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
    );
  }
}

class _CodePanel extends StatelessWidget {
  const _CodePanel({required this.source, required this.language});
  final String source;
  final String? language;

  @override
  Widget build(BuildContext context) {
    final diff = language == 'diff' || language == 'patch';
    final text = source.endsWith('\n')
        ? source.substring(0, source.length - 1)
        : source;
    return Container(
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
                onPressed: () => Clipboard.setData(ClipboardData(text: source)),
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
                  ? _DiffContent(text: text)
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
                        fontSize: 13,
                        height: 1.45,
                      ),
                    ),
            ),
          ),
        ],
      ),
    );
  }
}

class _DiffContent extends StatelessWidget {
  const _DiffContent({required this.text});
  final String text;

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
          fontSize: 13,
          height: 1.45,
        ),
      ),
    );
  }
}

class _MessageMarkdown extends StatelessWidget {
  const _MessageMarkdown({required this.text, this.subdued = false});
  final String text;
  final bool subdued;

  @override
  Widget build(BuildContext context) => MarkdownBody(
    data: text,
    selectable: true,
    // The Markdown package's default toolbar expects the SDK's old
    // MaterialLocalizations. Use the app's material_ui toolbar instead.
    contextMenuBuilder: (_, state) =>
        AdaptiveTextSelectionToolbar.editableText(editableTextState: state),
    imageBuilder: (_, title, alt) => Text(alt ?? title ?? '图片'),
    builders: {'pre': _PreformattedBuilder()},
    styleSheet: MarkdownStyleSheet(
      a: const TextStyle(color: Mocha.blue),
      p: TextStyle(
        color: subdued ? Mocha.muted : Mocha.text,
        height: 1.45,
        fontSize: subdued ? 13 : 16,
      ),
      h1: const TextStyle(color: Mocha.text, fontSize: 22),
      h2: const TextStyle(color: Mocha.text, fontSize: 19),
      h3: const TextStyle(color: Mocha.text, fontSize: 17),
      h4: const TextStyle(color: Mocha.text, fontSize: 16),
      h5: const TextStyle(color: Mocha.text, fontSize: 15),
      h6: const TextStyle(color: Mocha.text, fontSize: 14),
      em: const TextStyle(fontStyle: FontStyle.italic),
      strong: const TextStyle(fontWeight: FontWeight.bold),
      del: const TextStyle(decoration: TextDecoration.lineThrough),
      code: const TextStyle(
        color: Mocha.peach,
        fontFamily: 'monospace',
        fontSize: 14,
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
    ),
  );
}

class _PreformattedBuilder extends MarkdownElementBuilder {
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
    return _CodePanel(source: source, language: language);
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
  const _AgentHubSheet({required this.session});
  final SessionController session;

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
                    : Column(
                        children: session.todos
                            .map(
                              (item) => ListTile(
                                dense: true,
                                contentPadding: EdgeInsets.zero,
                                leading: Icon(
                                  item.status == 'completed'
                                      ? Icons.check_circle
                                      : Icons.circle_outlined,
                                  size: 19,
                                  color: item.status == 'completed'
                                      ? Mocha.green
                                      : Mocha.muted,
                                ),
                                title: Text(item.text),
                                subtitle: Text(item.status),
                              ),
                            )
                            .toList(),
                      ),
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
                                tilePadding: EdgeInsets.zero,
                                title: Text(agent.title),
                                subtitle: Text(agent.status),
                                children: [
                                  if (agent.result case final result?)
                                    Padding(
                                      padding: const EdgeInsets.only(
                                        bottom: 12,
                                      ),
                                      child: _MessageMarkdown(text: result),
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
  const _SessionChoice({this.model, this.effort, this.newSession = false});
  final String? model;
  final String? effort;
  final bool newSession;
}

class _ModelEffortSheet extends StatelessWidget {
  const _ModelEffortSheet({required this.models, required this.efforts});
  final List<String> models;
  final List<String> efforts;

  @override
  Widget build(BuildContext context) => SafeArea(
    child: ListView(
      shrinkWrap: true,
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 20),
      children: [
        const ListTile(title: Text('会话操作'), subtitle: Text('只显示当前实例提供的可用选项')),
        ListTile(
          leading: const Icon(Icons.add_comment_outlined),
          title: const Text('在当前项目新建会话'),
          onTap: () =>
              Navigator.pop(context, const _SessionChoice(newSession: true)),
        ),
        if (models.isNotEmpty) ...[
          const Divider(),
          const ListTile(title: Text('切换模型')),
          ...models.map(
            (model) => ListTile(
              leading: const Icon(Icons.auto_awesome_outlined),
              title: Text(model),
              onTap: () => Navigator.pop(context, _SessionChoice(model: model)),
            ),
          ),
        ],
        if (efforts.isNotEmpty) ...[
          const Divider(),
          const ListTile(title: Text('工作量')),
          ...efforts.map(
            (effort) => ListTile(
              leading: const Icon(Icons.tune_rounded),
              title: Text(effort),
              onTap: () =>
                  Navigator.pop(context, _SessionChoice(effort: effort)),
            ),
          ),
        ],
      ],
    ),
  );
}

class _Composer extends StatelessWidget {
  const _Composer({
    required this.controller,
    required this.keyboardOpen,
    required this.images,
    required this.busy,
    required this.onAddImage,
    required this.onRemoveImage,
    required this.onSend,
    required this.onQueue,
    required this.working,
  });

  final TextEditingController controller;
  final bool keyboardOpen;
  final List<_ImageAttachment> images;
  final bool busy;
  final VoidCallback onAddImage;
  final ValueChanged<int> onRemoveImage;
  final VoidCallback onSend;
  final VoidCallback onQueue;
  final bool working;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
    color: Mocha.base,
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
                    child: Image.file(
                      File(images[index].file.path),
                      width: 60,
                      height: 60,
                      fit: BoxFit.cover,
                      cacheWidth: 160,
                      errorBuilder: (_, _, _) => const SizedBox.square(
                        dimension: 60,
                        child: Icon(
                          Icons.broken_image_outlined,
                          color: Mocha.muted,
                        ),
                      ),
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
        ValueListenableBuilder<TextEditingValue>(
          valueListenable: controller,
          builder: (context, value, child) {
            final ready =
                !busy && (value.text.trim().isNotEmpty || images.isNotEmpty);
            return Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Expanded(
                  child: Material(
                    color: Mocha.surface,
                    borderRadius: BorderRadius.circular(24),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: [
                        IconButton(
                          tooltip: '添加原图（最多 32 MiB/张，单次 64 MiB）',
                          onPressed: busy ? null : onAddImage,
                          icon: const Icon(
                            Icons.attach_file_rounded,
                            color: Mocha.muted,
                          ),
                        ),
                        Expanded(
                          child: TextField(
                            controller: controller,
                            readOnly: busy,
                            minLines: 1,
                            maxLines: keyboardOpen ? 3 : 5,
                            keyboardType: TextInputType.multiline,
                            textInputAction: TextInputAction.newline,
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
                        IconButton(
                          tooltip: '排队发送',
                          onPressed: ready ? onQueue : null,
                          icon: const Icon(Icons.playlist_add_rounded),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Tooltip(
                  message: working ? '插话' : '发送',
                  child: FilledButton(
                    onPressed: ready ? onSend : null,
                    style: FilledButton.styleFrom(
                      minimumSize: const Size(48, 48),
                      padding: EdgeInsets.symmetric(
                        horizontal: working ? 13 : 0,
                      ),
                      disabledBackgroundColor: Mocha.overlay,
                      disabledForegroundColor: Mocha.muted,
                    ),
                    child: busy
                        ? const SizedBox.square(
                            dimension: 20,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : working
                        ? const Text('插话')
                        : const Icon(Icons.send_rounded, size: 22),
                  ),
                ),
              ],
            );
          },
        ),
      ],
    ),
  );
}

class _ImageAttachment {
  const _ImageAttachment(this.file, this.mime, this.size);
  final XFile file;
  final String mime;
  final int size;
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

String _instanceState(InstanceState state) => switch (state) {
  InstanceState.working => '工作中',
  InstanceState.waiting => '等待回答',
  InstanceState.idle => '空闲',
};

String _blockState(String state) => switch (state) {
  'running' => '运行中',
  'done' => '已完成',
  'error' => '失败',
  _ => state,
};

String _compact(int count) {
  if (count >= 1000000) return '${(count / 1000000).toStringAsFixed(1)}M';
  if (count >= 1000) return '${(count / 1000).toStringAsFixed(1)}k';
  return '$count';
}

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
