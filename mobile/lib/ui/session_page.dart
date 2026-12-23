import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';
import 'package:flutter_highlight/flutter_highlight.dart';
import 'package:flutter_highlight/themes/dracula.dart';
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
  late final SessionController _session;
  final TextEditingController _composer = TextEditingController();
  final ScrollController _scroll = ScrollController();
  final ImagePicker _picker = ImagePicker();
  final List<_ImageAttachment> _images = [];
  String? _transferProgress;
  bool _sending = false;
  int _observedBlocks = -1;
  bool _wasNearLatest = true;
  double? _historyOffset;
  double? _historyExtent;

  @override
  void initState() {
    super.initState();
    _session = SessionController(
      app: widget.app,
      instance: widget.instance,
      sessionId: widget.initialSessionId,
    )..addListener(_onSessionChanged);
    _scroll.addListener(_onScroll);
    unawaited(_session.start());
  }

  void _onScroll() {
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    _wasNearLatest = position.extentAfter < 100;
    if (position.pixels < 80 && _session.hasOlder && !_session.loadingOlder) {
      _historyOffset = position.pixels;
      _historyExtent = position.maxScrollExtent;
      unawaited(_session.loadOlder());
    }
  }

  void _onSessionChanged() {
    if (!mounted) return;
    final count = _session.blocks.length;
    final firstSnapshot = _observedBlocks == -1 && _session.loaded;
    final newBlocks = count > _observedBlocks && _observedBlocks >= 0;
    _observedBlocks = count;
    setState(() {});
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) return;
      if (_historyOffset != null && _historyExtent != null && newBlocks) {
        final delta = _scroll.position.maxScrollExtent - _historyExtent!;
        _scroll.jumpTo(
          (_historyOffset! + delta).clamp(0, _scroll.position.maxScrollExtent),
        );
        _historyOffset = null;
        _historyExtent = null;
      } else if (firstSnapshot || (_wasNearLatest && newBlocks)) {
        _scroll.animateTo(
          _scroll.position.maxScrollExtent,
          duration: const Duration(milliseconds: 220),
          curve: Curves.easeOut,
        );
      }
    });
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
    if (_images.length >= 32) {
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
    if (options == null) return;
    try {
      final image = await _picker.pickImage(source: options);
      if (image == null) return;
      final size = await image.length();
      if (size <= 0 || size > ImageTransferClient.maxImageBytes) {
        _message('图片必须大于 0 且不超过 32 MiB；原图不会被压缩');
        return;
      }
      final totalSize =
          _images.fold<int>(0, (total, item) => total + item.size) + size;
      if (totalSize > 64 * 1024 * 1024) {
        _message('单次操作图片总量不能超过 64 MiB');
        return;
      }
      final mime = _imageMime(image);
      if (mime == null || !mime.startsWith('image/')) {
        _message('无法识别所选图片格式');
        return;
      }
      setState(() => _images.add(_ImageAttachment(image, mime, size)));
    } catch (_) {
      _message('无法读取所选图片');
    }
  }

  Future<void> _send(String kind) async {
    if (_sending) return;
    final text = _composer.text.trim();
    if (text.isEmpty && _images.isEmpty) return;
    final client = widget.app.client;
    if (client == null || !client.isOpen) {
      _message('连接已断开，图片没有上传');
      return;
    }
    final targetSession = _session.sessionId;
    final transferClient = ImageTransferClient(client);
    final transferIds = <String>[];
    setState(() => _sending = true);
    try {
      for (var index = 0; index < _images.length; index++) {
        final image = _images[index];
        final uploaded = await transferClient.upload(
          instanceId: widget.instance.instanceId,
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
      await _session.sendAction({
        'kind': kind,
        'text': text,
        if (transferIds.isNotEmpty)
          'images': transferIds
              .map((transferId) => {'transferId': transferId})
              .toList(),
      }, imageTransferIds: transferIds);
      _composer.clear();
      setState(() {
        _images.clear();
        _transferProgress = null;
      });
      _scrollToLatest();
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

  Future<void> _openAttachment(String id) async {
    try {
      final data = await _session.fetchAttachment(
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
                ClipRRect(
                  borderRadius: BorderRadius.circular(12),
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

  Future<void> _openAgentHub() async {
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Mocha.base,
      builder: (_) => _AgentHubSheet(session: _session),
    );
  }

  Future<void> _selectModelOrEffort() async {
    final models = _session.models;
    final efforts = _session.efforts;
    final choice = await showModalBottomSheet<_SessionChoice>(
      context: context,
      backgroundColor: Mocha.surface,
      builder: (_) => _ModelEffortSheet(models: models, efforts: efforts),
    );
    if (choice == null) return;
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
    _scroll.animateTo(
      _scroll.position.maxScrollExtent,
      duration: const Duration(milliseconds: 220),
      curve: Curves.easeOut,
    );
  }

  void _message(String value) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(value)));
  }

  @override
  Widget build(BuildContext context) {
    final status = _session.status ?? widget.instance.status;
    final isWorking = status.state == InstanceState.working;
    return Scaffold(
      appBar: AppBar(
        titleSpacing: 4,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              status.title.isEmpty ? 'OMP 会话' : status.title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.titleSmall,
            ),
            Text(
              '${widget.instance.ownerName} · ${widget.instance.computerLabel}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.labelSmall
                  ?.copyWith(color: Mocha.muted),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: 'Agent Hub、TODO 与 Goal',
            onPressed: _openAgentHub,
            icon: const Icon(Icons.account_tree_outlined),
          ),
          IconButton(
            tooltip: _session.optionsRefreshing ? '正在刷新模型选项' : '模型、工作量或新会话',
            onPressed:
                _session.canControl &&
                    !_session.stale &&
                    !_session.optionsRefreshing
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
      body: Column(
        children: [
          _StatusBand(
            status: status,
            rights: _session.rights,
            stale: _session.stale,
            onRevoke: _revokeGrant,
          ),
          if (_session.stale && _session.loaded)
            const _SessionNotice(
              icon: Icons.sync_problem_rounded,
              color: Mocha.yellow,
              text: '连接中断或事件序号不连续；正在重新同步。控制已停用。',
            ),
          if (_session.controlRequests.isNotEmpty && _session.isOwner)
            ..._session.controlRequests.map(
              (request) => _ControlRequestCard(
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
            AskCard(
              ask: ask,
              canAnswer: _session.canControl && !_session.stale,
              onSubmit: _answerAsk,
            ),
          Expanded(
            child: _session.loaded
                ? _buildBlocks()
                : _session.error != null
                ? _SessionNotice(
                    icon: Icons.cloud_off_rounded,
                    color: Mocha.red,
                    text: _session.error!,
                  )
                : const Center(child: CircularProgressIndicator()),
          ),
          if (_session.actionStates.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 4, 14, 6),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  _session.actionStates.values.last,
                  style: const TextStyle(color: Mocha.muted, fontSize: 12),
                ),
              ),
            ),
          if (!_session.canControl || !_session.loaded || _session.stale)
            _readOnlyBar()
          else
            _Composer(
              controller: _composer,
              images: _images,
              transferProgress: _transferProgress,
              busy: _sending,
              onAddImage: _selectImage,
              onRemoveImage: (index) => setState(() => _images.removeAt(index)),
              onSend: () => _send(isWorking ? 'steer' : 'send'),
              onQueue: () => _send('queue'),
              onInterrupt: isWorking ? _interrupt : null,
              working: isWorking,
            ),
        ],
      ),
    );
  }

  Widget _buildBlocks() {
    final blocks = _session.blocks;
    if (blocks.isEmpty) {
      return const Center(
        child: Text('此会话暂无可见消息', style: TextStyle(color: Mocha.muted)),
      );
    }
    return Stack(
      children: [
        ListView.builder(
          controller: _scroll,
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 24),
          itemCount: blocks.length + (_session.hasOlder ? 1 : 0),
          itemBuilder: (context, index) {
            if (_session.hasOlder && index == 0) {
              return Padding(
                padding: const EdgeInsets.only(bottom: 10),
                child: Center(
                  child: _session.loadingOlder
                      ? const CircularProgressIndicator()
                      : TextButton.icon(
                          onPressed: _session.loadOlder,
                          icon: const Icon(Icons.history_rounded),
                          label: const Text('加载更早的消息'),
                        ),
                ),
              );
            }
            final blockIndex = index - (_session.hasOlder ? 1 : 0);
            return Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: _BlockCard(
                block: blocks[blockIndex],
                onAttachment: _openAttachment,
              ),
            );
          },
        ),
        if (!_wasNearLatest)
          Positioned(
            right: 12,
            bottom: 10,
            child: FloatingActionButton.small(
              heroTag: 'jump_latest',
              tooltip: '跳到最新',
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
      return SafeArea(
        top: false,
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
          decoration: const BoxDecoration(
            color: Mocha.surface,
            border: Border(top: BorderSide(color: Mocha.overlay)),
          ),
          child: FilledButton.icon(
            onPressed: _session.controlRequestPending ? null : _requestControl,
            icon: Icon(
              _session.controlRequestPending
                  ? Icons.hourglass_top_rounded
                  : Icons.lock_open_rounded,
            ),
            label: Text(_session.controlRequestPending ? '等待批准' : '申请控制权'),
          ),
        ),
      );
    }
    return const SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.fromLTRB(16, 10, 16, 12),
        child: Text(
          '正在连接实时会话…',
          textAlign: TextAlign.center,
          style: TextStyle(color: Mocha.muted),
        ),
      ),
    );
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

class _StatusBand extends StatelessWidget {
  const _StatusBand({
    required this.status,
    required this.rights,
    required this.stale,
    required this.onRevoke,
  });

  final InstanceStatus status;
  final Rights? rights;
  final bool stale;
  final VoidCallback onRevoke;

  @override
  Widget build(BuildContext context) {
    final stateColor = stale
        ? Mocha.yellow
        : switch (status.state) {
            InstanceState.working => Mocha.blue,
            InstanceState.waiting => Mocha.yellow,
            InstanceState.idle => Mocha.green,
          };
    final contextPercent =
        status.contextLimit == null || status.contextLimit! == 0
        ? null
        : ((status.contextUsed ?? 0) / status.contextLimit!).clamp(0, 1);
    final grant = rights?.grant;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(16, 10, 16, 11),
      decoration: const BoxDecoration(
        color: Mocha.mantle,
        border: Border(bottom: BorderSide(color: Mocha.overlay)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                stale ? Icons.sync_problem_rounded : Icons.circle,
                size: 10,
                color: stateColor,
              ),
              const SizedBox(width: 7),
              Text(
                stale ? '正在同步' : _instanceState(status.state),
                style: TextStyle(
                  color: stateColor,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const Spacer(),
              if (status.model != null)
                Text(
                  status.model!,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: Mocha.muted, fontSize: 12),
                ),
              if (status.effort != null) ...[
                const SizedBox(width: 8),
                Text(
                  status.effort!,
                  style: const TextStyle(color: Mocha.muted, fontSize: 12),
                ),
              ],
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              if (contextPercent != null) ...[
                Expanded(
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(10),
                    child: LinearProgressIndicator(
                      minHeight: 4,
                      value: contextPercent.toDouble(),
                      backgroundColor: Mocha.overlay,
                      color: Mocha.mauve,
                    ),
                  ),
                ),
                const SizedBox(width: 9),
                Text(
                  '${_compact(status.contextUsed ?? 0)} / ${_compact(status.contextLimit!)}',
                  style: const TextStyle(color: Mocha.muted, fontSize: 11),
                ),
              ] else
                const Expanded(
                  child: Text(
                    '会话实时状态',
                    style: TextStyle(color: Mocha.muted, fontSize: 12),
                  ),
                ),
              const SizedBox(width: 10),
              if (status.tokenRate != null)
                Text(
                  '${status.tokenRate!.toStringAsFixed(1)} tok/s',
                  style: const TextStyle(color: Mocha.teal, fontSize: 11),
                ),
            ],
          ),
          if (grant != null) ...[
            const SizedBox(height: 8),
            Row(
              children: [
                Icon(
                  rights?.mode == RightsMode.owner
                      ? Icons.person_add_alt_1_rounded
                      : Icons.verified_user_rounded,
                  size: 15,
                  color: Mocha.mauve,
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    rights?.mode == RightsMode.owner
                        ? '${grant.name} 正在控制此会话${_grantExpiry(grant.expiresAt)}'
                        : '你已获得控制权${_grantExpiry(grant.expiresAt)}',
                    style: const TextStyle(color: Mocha.mauve, fontSize: 12),
                  ),
                ),
                if (rights?.mode == RightsMode.owner)
                  TextButton(
                    onPressed: onRevoke,
                    style: TextButton.styleFrom(
                      visualDensity: VisualDensity.compact,
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                    ),
                    child: const Text('收回'),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }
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

class _BlockCard extends StatelessWidget {
  const _BlockCard({required this.block, required this.onAttachment});

  final RemoteBlock block;
  final Future<void> Function(String id) onAttachment;

  @override
  Widget build(BuildContext context) {
    final isUser = block.kind == 'user';
    final isTool = block.kind == 'tool';
    final color = switch (block.kind) {
      'user' => Mocha.blue,
      'assistant' => Mocha.mauve,
      'diff' => Mocha.teal,
      'system' => Mocha.muted,
      _ => Mocha.yellow,
    };
    final header =
        block.title ??
        switch (block.kind) {
          'user' => block.sender ?? '你',
          'assistant' => 'OMP',
          'diff' => '变更',
          'system' => '系统',
          _ => '工具',
        };

    final body = Padding(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 13),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                isUser
                    ? Icons.person_outline
                    : isTool
                    ? Icons.terminal_rounded
                    : Icons.auto_awesome_outlined,
                size: 16,
                color: color,
              ),
              const SizedBox(width: 7),
              Expanded(
                child: Text(
                  header,
                  style: TextStyle(color: color, fontWeight: FontWeight.w600),
                ),
              ),
              if (block.state != null)
                _StatePill(text: _blockState(block.state!), color: color),
            ],
          ),
          if (block.text.isNotEmpty) ...[
            const SizedBox(height: 9),
            if (block.kind == 'diff')
              _DiffContent(text: block.text)
            else
              _MessageMarkdown(text: block.text),
          ],
          if (block.attachments?.isNotEmpty == true) ...[
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              children: block.attachments!
                  .map(
                    (attachment) => ActionChip(
                      avatar: const Icon(Icons.image_outlined, size: 18),
                      label: Text(attachment.name ?? '查看图片'),
                      onPressed: () => onAttachment(attachment.attachmentId),
                    ),
                  )
                  .toList(),
            ),
          ],
        ],
      ),
    );
    return Card(
      color: isUser ? const Color(0xff29334a) : Mocha.surface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(
          color: isUser ? Mocha.blue.withValues(alpha: .28) : Mocha.overlay,
        ),
      ),
      child: isTool
          ? ExpansionTile(
              tilePadding: const EdgeInsets.symmetric(horizontal: 14),
              childrenPadding: EdgeInsets.zero,
              title: Row(
                children: [
                  Icon(Icons.terminal_rounded, size: 16, color: color),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      header,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (block.state != null)
                    _StatePill(text: _blockState(block.state!), color: color),
                ],
              ),
              children: [
                const Divider(height: 1),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: _MessageMarkdown(text: block.text),
                ),
                if (block.attachments?.isNotEmpty == true)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
                    child: Wrap(
                      spacing: 8,
                      children: block.attachments!
                          .map(
                            (attachment) => ActionChip(
                              avatar: const Icon(
                                Icons.image_outlined,
                                size: 18,
                              ),
                              label: Text(attachment.name ?? '查看截图'),
                              onPressed: () =>
                                  onAttachment(attachment.attachmentId),
                            ),
                          )
                          .toList(),
                    ),
                  ),
              ],
            )
          : body,
    );
  }
}

class _DiffContent extends StatelessWidget {
  const _DiffContent({required this.text});
  final String text;

  @override
  Widget build(BuildContext context) {
    final lines = text.split('\n');
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: Mocha.mantle,
        borderRadius: BorderRadius.circular(10),
      ),
      padding: const EdgeInsets.all(12),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: SelectableText.rich(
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
            style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
          ),
        ),
      ),
    );
  }
}

class _MessageMarkdown extends StatelessWidget {
  const _MessageMarkdown({required this.text});
  final String text;

  @override
  Widget build(BuildContext context) => MarkdownBody(
    data: text,
    selectable: true,
    builders: {'pre': _PreformattedBuilder()},
    styleSheet: MarkdownStyleSheet(
      a: const TextStyle(color: Mocha.blue),
      p: const TextStyle(color: Mocha.text, height: 1.43, fontSize: 14),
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
        fontSize: 12,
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
    return ClipRRect(
      borderRadius: BorderRadius.circular(10),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: HighlightView(
          source,
          language: language,
          theme: {
            ...draculaTheme,
            'root': const TextStyle(
              color: Mocha.text,
              backgroundColor: Mocha.mantle,
              fontFamily: 'monospace',
              fontSize: 12,
            ),
          },
          padding: const EdgeInsets.all(12),
          textStyle: const TextStyle(fontFamily: 'monospace', fontSize: 12),
        ),
      ),
    );
  }

  String _nodeText(md.Node node) {
    if (node is md.Text) return node.text;
    if (node is md.Element) {
      return node.children?.map(_nodeText).join() ?? '';
    }
    return '';
  }
}

class _StatePill extends StatelessWidget {
  const _StatePill({required this.text, required this.color});
  final String text;
  final Color color;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
    decoration: BoxDecoration(
      color: color.withValues(alpha: .13),
      borderRadius: BorderRadius.circular(99),
    ),
    child: Text(text, style: TextStyle(color: color, fontSize: 11)),
  );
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
    required this.images,
    required this.transferProgress,
    required this.busy,
    required this.onAddImage,
    required this.onRemoveImage,
    required this.onSend,
    required this.onQueue,
    required this.onInterrupt,
    required this.working,
  });

  final TextEditingController controller;
  final List<_ImageAttachment> images;
  final String? transferProgress;
  final bool busy;
  final VoidCallback onAddImage;
  final ValueChanged<int> onRemoveImage;
  final VoidCallback onSend;
  final VoidCallback onQueue;
  final VoidCallback? onInterrupt;
  final bool working;

  @override
  Widget build(BuildContext context) => SafeArea(
    top: false,
    child: Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 11),
      decoration: const BoxDecoration(
        color: Mocha.surface,
        border: Border(top: BorderSide(color: Mocha.overlay)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (images.isNotEmpty)
            SizedBox(
              height: 78,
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
                        width: 76,
                        height: 76,
                        fit: BoxFit.cover,
                        cacheWidth: 160,
                      ),
                    ),
                    Positioned(
                      right: 2,
                      top: 2,
                      child: InkWell(
                        onTap: busy ? null : () => onRemoveImage(index),
                        child: const CircleAvatar(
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
          if (transferProgress case final progress?)
            Align(
              alignment: Alignment.centerLeft,
              child: Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Text(
                  progress,
                  style: const TextStyle(color: Mocha.muted, fontSize: 12),
                ),
              ),
            ),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              IconButton(
                tooltip: '添加原图（最多 32 MiB/张，单次 64 MiB）',
                onPressed: busy ? null : onAddImage,
                icon: const Icon(Icons.add_photo_alternate_outlined),
              ),
              Expanded(
                child: TextField(
                  controller: controller,
                  minLines: 1,
                  maxLines: 5,
                  textCapitalization: TextCapitalization.sentences,
                  decoration: const InputDecoration(
                    hintText: '给 OMP 一条指令…',
                    isDense: true,
                    contentPadding: EdgeInsets.symmetric(
                      horizontal: 13,
                      vertical: 12,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              FilledButton(
                onPressed: busy ? null : onSend,
                style: FilledButton.styleFrom(
                  minimumSize: const Size(58, 46),
                  padding: const EdgeInsets.symmetric(horizontal: 11),
                ),
                child: Text(working ? '插话' : '发送'),
              ),
            ],
          ),
          const SizedBox(height: 7),
          Row(
            children: [
              if (working && !busy)
                TextButton.icon(
                  onPressed: onInterrupt,
                  icon: const Icon(Icons.stop_circle_outlined, size: 18),
                  label: const Text('停止'),
                  style: TextButton.styleFrom(foregroundColor: Mocha.red),
                ),
              TextButton.icon(
                onPressed: busy ? null : onQueue,
                icon: const Icon(Icons.playlist_add_rounded, size: 18),
                label: const Text('排队发送'),
                style: TextButton.styleFrom(foregroundColor: Mocha.muted),
              ),
              const Spacer(),
              const Text(
                '仅在此会话获得批准后生效',
                style: TextStyle(color: Mocha.muted, fontSize: 11),
              ),
            ],
          ),
        ],
      ),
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
