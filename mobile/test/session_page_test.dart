import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:cross_file/cross_file.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:omp_remote/remote/app_state.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';
import 'package:omp_remote/save_image.dart';
import 'package:omp_remote/ui/session_page.dart';
import 'package:omp_remote/ui/theme.dart';

const instance = RemoteInstance(
  instanceId: 'instance',
  computerId: 'computer',
  computerLabel: '工作站',
  ownerId: 'owner',
  ownerName: '小林',
  online: true,
  status: InstanceStatus(
    sessionId: 'session',
    project: '/project',
    title: '移动端消息同步',
    state: InstanceState.idle,
  ),
);

RemoteInstance instanceWithOwnerName(String ownerName) => RemoteInstance(
  instanceId: instance.instanceId,
  computerId: instance.computerId,
  computerLabel: instance.computerLabel,
  ownerId: instance.ownerId,
  ownerName: ownerName,
  online: instance.online,
  status: instance.status,
);

class ChatApp extends RemoteAppState {
  ChatApp({
    Set<String> failingAttachments = const {},
    Set<String> invalidAttachments = const {},
  }) {
    _client = chatClient;
    chatClient.failingAttachments.addAll(failingAttachments);
    chatClient.invalidAttachments.addAll(invalidAttachments);
  }

  final ChatClient chatClient = ChatClient();
  final _connections = StreamController<RemoteClient?>.broadcast(sync: true);
  RemoteClient? _client;

  @override
  RemoteClient? get client => _client;

  @override
  Stream<RemoteClient?> get connectionEvents => _connections.stream;

  void setClient(RemoteClient? next) {
    _client = next;
    notifyListeners();
    _connections.add(next);
  }

  @override
  void dispose() {
    unawaited(_connections.close());
    super.dispose();
  }
}

class ChatClient extends Fake implements RemoteClient {
  final _frames = StreamController<JsonMap>.broadcast(sync: true);
  final actions = <JsonMap>[];
  final actionSessions = <String>[];
  final requests = <String, String>{};
  final routeRequests = <JsonMap>[];
  final projectFileRequests = <JsonMap>[];
  final projectFileEntries = <String, List<JsonMap>>{};
  final projectFileCursors = <String, String>{};
  final attachmentRequests = <String>[];
  final fileDownloadRequests = <JsonMap>[];
  final imageBegins = <JsonMap>[];
  final fileBegins = <JsonMap>[];
  final fileChunks = <JsonMap>[];
  final fileCancels = <String>[];
  final historyRequests = <JsonMap>[];
  final blockTextResponses = <String, String>{};
  final resumeSessions = <JsonMap>[];
  final resumeSessionPages = <String, JsonMap>{};
  final blockTextRequests = <JsonMap>[];
  final _btwTopics = <JsonMap>[];
  var _nextTransferId = 0;
  var _sequence = 1;
  bool autoLoadRewindTree = false;
  bool rejectRewindAction = false;
  bool failRewindOperation = false;
  bool rejectControlOpen = false;
  bool rejectNextMessage = false;
  bool deferMessageAcknowledgement = false;
  bool failNextHistoryRequest = false;
  bool autoCreateBtwTopic = false;
  bool rejectBtwAction = false;
  int? failFileBeginAt;
  int? failFileChunkAt;
  int subscribeCount = 0;
  final Set<String> failingAttachments = {};
  final Set<String> invalidAttachments = {};
  int branchRevision = 1;
  final List<String> eventOrder = [];
  String? actionId;
  void Function(JsonMap action, String sessionId)? onAction;
  Completer<void>? sending;
  Completer<void>? imageUploading;
  bool online = true;
  bool rejectCloseInstance = false;
  bool deferCloseInstanceAcknowledgement = false;

  @override
  bool get isOpen => online;
  @override
  Stream<JsonMap> get frames => _frames.stream;
  @override
  Future<String> subscribe(
    String instanceId,
    String sessionId, {
    int? afterSeq,
    List<String> recoverActionIds = const [],
    String? id,
  }) async {
    subscribeCount++;
    return 'subscribe';
  }

  @override
  Future<void> unsubscribe(String instanceId) async {}
  @override
  Future<String> sendAction(
    String instanceId,
    String sessionId,
    JsonMap action, {
    String? id,
  }) async {
    actions.add(action);
    actionSessions.add(sessionId);
    actionId = id;
    await sending?.future;
    onAction?.call(action, sessionId);
    if (action['kind'] == 'btw' &&
        (action['operation'] == 'ask' || action['operation'] == 'follow_up') &&
        (autoCreateBtwTopic || rejectBtwAction)) {
      final accepted = !rejectBtwAction;
      deliver({
        'type': 'ack',
        'id': id,
        'accepted': accepted,
        if (!accepted) 'message': '桌面拒绝了此操作',
      });
      if (accepted) {
        final topicId =
            action['topicId'] as String? ?? 'topic-${action['operationId']}';
        final turn = <String, Object?>{
          'question': action['question'],
          'answer': '',
          'status': 'running',
        };
        final topicIndex = _btwTopics.indexWhere(
          (topic) => topic['topicId'] == topicId,
        );
        if (topicIndex < 0) {
          _btwTopics.add({
            'topicId': topicId,
            'title': action['question'],
            'status': 'running',
            'turns': [turn],
          });
        } else {
          final topic = _btwTopics[topicIndex];
          _btwTopics[topicIndex] = {
            ...topic,
            'status': 'running',
            'turns': [...(topic['turns'] as List), turn],
          };
        }
        _sequence++;
        deliver({
          'type': 'delta',
          'seq': _sequence,
          'operations': [
            {
              'operationId': action['operationId'],
              'kind': 'btw',
              'state': 'running',
              'result': {'topicId': topicId},
            },
          ],
          'btwTopics': _btwTopics,
        });
      }
    }
    if (const ['goal', 'model', 'effort'].contains(action['kind'])) {
      deliver({'type': 'ack', 'id': id, 'accepted': true, 'message': '已接受'});
    }
    if (action['kind'] == 'rewind' &&
        action['operation'] == 'tree' &&
        autoLoadRewindTree) {
      deliver({'type': 'ack', 'id': id, 'accepted': true, 'message': '已接受'});
      _sequence++;
      deliver({
        'type': 'delta',
        'seq': _sequence,
        'operations': [
          {
            'operationId': action['operationId'],
            'kind': 'rewind',
            'state': 'complete',
            'result': {
              'tree': {
                'nodes': [
                  {
                    'pointId': 'tree-user-1',
                    'label': '用户输入',
                    'preview': '请检查这个 API。',
                    'targetKind': 'user',
                    'contentKinds': ['text'],
                    'navigable': true,
                  },
                ],
              },
            },
          },
        ],
      });
    }
    if (action['kind'] == 'rewind' && action['operation'] == 'select') {
      eventOrder.add('rewind action');
      deliver({
        'type': 'ack',
        'id': id,
        'accepted': !rejectRewindAction,
        if (rejectRewindAction) 'message': '桌面拒绝了此回退',
      });
      if (!rejectRewindAction) {
        _sequence++;
        final failed = failRewindOperation;
        deliver({
          'type': 'delta',
          'seq': _sequence,
          'operations': [
            {
              'operationId': action['operationId'],
              'kind': 'rewind',
              'state': failed ? 'failed' : 'complete',
              if (failed) 'message': '桌面回退失败',
            },
          ],
        });
        if (!failed) {
          branchRevision++;
          _sequence++;
          deliver({
            'type': 'snapshot',
            'seq': _sequence,
            'branchRevision': branchRevision,
            'blocks': const [],
            'status': instance.status.toJson(),
            'rights': {'mode': 'owner'},
            'rewindPoints': const [],
            'operations': [
              {
                'operationId': action['operationId'],
                'kind': 'rewind',
                'state': 'complete',
              },
            ],
          });
        }
      }
    }
    if (action['kind'] == 'prompt_preset') {
      deliver({'type': 'ack', 'id': id, 'accepted': true, 'message': '已接受'});
    }
    if (action['kind'] == 'global_fast') {
      deliver({'type': 'ack', 'id': id, 'accepted': true, 'message': '已接受'});
    }
    if (action['kind'] == 'close_instance' &&
        !deferCloseInstanceAcknowledgement) {
      deliver({
        'type': 'ack',
        'id': id,
        'accepted': !rejectCloseInstance,
        if (rejectCloseInstance) 'message': '桌面拒绝了此操作',
      });
    }
    if (action['kind'] == 'set_imagine') {
      deliver({'type': 'ack', 'id': id, 'accepted': true, 'message': '已接受'});
    }
    if (action['kind'] == 'send' || action['kind'] == 'steer') {
      final rejected = rejectNextMessage;
      rejectNextMessage = false;
      if (!deferMessageAcknowledgement) {
        deliver({
          'type': 'ack',
          'id': id,
          'accepted': !rejected,
          if (rejected) 'message': '桌面拒绝了此消息',
        });
      }
    }
    return id!;
  }

  @override
  Future<String> sendRequest(
    String instanceId,
    String type,
    String sessionId, {
    String? id,
    JsonMap fields = const {},
  }) async {
    requests[type] = id ?? type;
    if (type == 'history') {
      historyRequests.add({'id': id, 'sessionId': sessionId, ...fields});
      if (failNextHistoryRequest) {
        failNextHistoryRequest = false;
        throw StateError('history request failed');
      }
    }
    return id ?? type;
  }

  @override
  Future<JsonMap> requestRoute(
    String instanceId,
    String type,
    String sessionId, {
    JsonMap fields = const {},
  }) async {
    routeRequests.add({'type': type, 'sessionId': sessionId, ...fields});
    switch (type) {
      case 'control_open':
        if (rejectControlOpen) {
          return {
            'type': 'error',
            'code': 'unsupported',
            'message': '当前桌面版本不支持开放会话控制。',
          };
        }
        return {'type': 'ack', 'accepted': true};
      case 'project_files':
        projectFileRequests.add(fields);
        final path = fields['path']! as String;
        return {
          'type': 'project_files_result',
          'sessionId': sessionId,
          'path': path,
          'entries': projectFileEntries[path] ?? const [],
          'nextCursor': ?projectFileCursors[path],
        };
      case 'resume_sessions':
        return resumeSessionPages[fields['cursor'] as String? ?? ''] ??
            {
              'type': 'resume_sessions',
              'sessionId': sessionId,
              'sessions': resumeSessions,
            };
      case 'resume_session':
        final targetSessionId = fields['targetSessionId']! as String;
        deliver({
          'type': 'snapshot',
          'sessionId': targetSessionId,
          'seq': 1,
          'blocks': [
            {
              'blockId': 'resumed-block',
              'kind': 'assistant',
              'text': '恢复后的会话内容',
            },
          ],
          'rights': {'mode': 'owner'},
          'status': {...instance.status.toJson(), 'sessionId': targetSessionId},
          'agents': const [],
          'todos': const [],
        });
        return {'type': 'ack', 'accepted': true};
      case 'file_download':
        fileDownloadRequests.add(fields);
        final path = fields['path']! as String;
        final bytes = Uint8List.fromList([0, 128, 255]);
        return {
          'type': 'file_download_chunk',
          'sessionId': sessionId,
          'path': path,
          'name': path.split('/').last,
          'mime': 'application/octet-stream',
          'size': bytes.length,
          'version': 'synthetic-file-version',
          'offset': fields['offset'],
          'data': base64Encode(bytes),
        };
      case 'block_text':
        final blockId = fields['blockId']! as String;
        final field = fields['field']! as String;
        blockTextRequests.add(fields);
        final text = blockTextResponses['$blockId\u0000$field']!;
        final bytes = utf8.encode(text);
        final offset = fields['offset']! as int;
        var end = offset + (fields['limit']! as int);
        if (end > bytes.length) end = bytes.length;
        while (end < bytes.length && (bytes[end] & 0xc0) == 0x80) {
          end--;
        }
        return {
          'type': 'block_text',
          'sessionId': sessionId,
          'blockId': blockId,
          'field': field,
          'offset': offset,
          'totalBytes': bytes.length,
          'text': utf8.decode(bytes.sublist(offset, end)),
        };
      case 'attachment':
        final attachmentId = fields['attachmentId']! as String;
        eventOrder.add('attachment:$attachmentId');
        attachmentRequests.add(attachmentId);
        if (failingAttachments.contains(attachmentId)) {
          throw StateError('原始图片当前不可下载');
        }
        final bytes = invalidAttachments.contains(attachmentId)
            ? <int>[137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]
            : base64Decode(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGM48B8AAoIBwJygbjkAAAAASUVORK5CYII=',
              );
        return {
          'type': 'attachment_chunk',
          'sessionId': sessionId,
          'attachmentId': attachmentId,
          'mime': 'image/png',
          'size': bytes.length,
          'offset': fields['offset'],
          'data': base64Encode(bytes),
        };
      case 'image_begin':
        imageBegins.add(fields);
        await imageUploading?.future;
        final transferId = 'transfer-${_nextTransferId++}';
        return {
          'type': 'image_upload',
          'sessionId': sessionId,
          'transferId': transferId,
          'nextOffset': 0,
        };
      case 'image_chunk':
        final bytes = base64Decode(fields['data']! as String);
        return {
          'type': 'image_upload',
          'sessionId': sessionId,
          'transferId': fields['transferId'],
          'nextOffset': (fields['offset']! as int) + bytes.length,
        };
      case 'image_cancel':
        return {'type': 'ack'};
      case 'file_begin':
        fileBegins.add(fields);
        if (fileBegins.length == failFileBeginAt) {
          return {'type': 'error', 'message': '文件暂存已满'};
        }
        final transferId = 'transfer-${_nextTransferId++}';
        return {
          'type': 'file_upload',
          'sessionId': sessionId,
          'transferId': transferId,
          'nextOffset': 0,
        };
      case 'file_chunk':
        fileChunks.add(fields);
        if (fileChunks.length == failFileChunkAt) {
          return {'type': 'error', 'message': '文件分块失败'};
        }
        final bytes = base64Decode(fields['data']! as String);
        return {
          'type': 'file_upload',
          'sessionId': sessionId,
          'transferId': fields['transferId'],
          'nextOffset': (fields['offset']! as int) + bytes.length,
        };
      case 'file_cancel':
        fileCancels.add(fields['transferId']! as String);
        return {'type': 'ack'};
      default:
        throw StateError('Unexpected route: $type');
    }
  }

  void deliver(JsonMap payload, {String? instanceId}) {
    if ((payload['type'] == 'delta' || payload['type'] == 'snapshot') &&
        payload['seq'] is int) {
      _sequence = payload['seq']! as int;
    }
    _frames.add({
      'type': 'delivery',
      'instanceId': instanceId ?? instance.instanceId,
      'payload': {'sessionId': instance.status.sessionId, ...payload},
    });
  }

  void removeInstance() {
    _frames.add({'type': 'instance_remove', 'instanceId': instance.instanceId});
  }
}

final class MemoryPlatformFile extends PlatformFile {
  MemoryPlatformFile._(this.name, this.bytes, this._xFile)
    : uri = Uri(scheme: 'memory', path: '/picked/$name');

  factory MemoryPlatformFile(String name, List<int> bytes) {
    final data = Uint8List.fromList(bytes);
    return MemoryPlatformFile._(name, data, XFile.fromData(data, name: name));
  }

  @override
  final String name;
  final Uint8List bytes;
  final XFile _xFile;

  @override
  final Uri uri;

  @override
  XFile get xFile => _xFile;

  @override
  int? lengthSync() => bytes.length;

  @override
  Future<int?> length() async => bytes.length;

  @override
  Future<Uint8List> readAsBytes() async => bytes;

  @override
  Stream<Uint8List> readAsByteStream() => Stream.value(bytes);
}

class MemoryFilePicker extends FilePickerPlatform {
  MemoryFilePicker(this.results);

  final List<List<PlatformFile>> results;
  final requests = <JsonMap>[];

  @override
  Future<List<PlatformFile>> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    FileType type = FileType.any,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileLoading,
    int compressionQuality = 0,
    AndroidOptions androidOptions = const AndroidOptions(),
    DarwinOptions darwinOptions = const DarwinOptions(),
    WindowsOptions windowsOptions = const WindowsOptions(),
    LinuxOptions linuxOptions = const LinuxOptions(),
    WebOptions webOptions = const WebOptions(),
  }) async {
    requests.add({'dialogTitle': dialogTitle, 'type': type.name});
    return results.removeAt(0);
  }
}

class SavingFilePicker extends FilePickerPlatform {
  String? savedName;
  String? savedMime;
  Uint8List? savedBytes;

  @override
  Future<Uri?> saveFile({
    required String fileName,
    required Uint8List bytes,
    required String mimeType,
    String? dialogTitle,
    String? initialDirectory,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileSaving,
    DarwinOptions darwinOptions = const DarwinOptions(),
    WindowsOptions windowsOptions = const WindowsOptions(),
    LinuxOptions linuxOptions = const LinuxOptions(),
    WebOptions webOptions = const WebOptions(),
  }) async {
    savedName = fileName;
    savedMime = mimeType;
    savedBytes = Uint8List.fromList(bytes);
    return Uri.file('/synthetic-downloads/$fileName');
  }
}

class DeferredFilePicker extends FilePickerPlatform {
  final pending = <Completer<List<PlatformFile>>>[];

  @override
  Future<List<PlatformFile>> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    FileType type = FileType.any,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileLoading,
    int compressionQuality = 0,
    AndroidOptions androidOptions = const AndroidOptions(),
    DarwinOptions darwinOptions = const DarwinOptions(),
    WindowsOptions windowsOptions = const WindowsOptions(),
    LinuxOptions linuxOptions = const LinuxOptions(),
    WebOptions webOptions = const WebOptions(),
  }) {
    final result = Completer<List<PlatformFile>>();
    pending.add(result);
    return result.future;
  }
}

Future<ChatClient> openChat(
  WidgetTester tester,
  List<JsonMap> blocks, {
  Size size = const Size(390, 844),
  double devicePixelRatio = 1,
  FakeViewPadding viewPadding = const FakeViewPadding(),
  FakeViewPadding viewInsets = const FakeViewPadding(),
  Key? captureKey,
  JsonMap snapshot = const {},
  List<JsonMap> agents = const [],
  String identityId = 'owner',
  String displayName = '',
  RemoteInstance? displayedInstance,
  Set<String> failingAttachments = const {},
  Set<String> invalidAttachments = const {},
  Map<String, String> blockTextResponses = const {},
  bool disableAnimations = false,
  Widget? home,
  void Function(ChatApp app)? onAppCreated,
}) async {
  tester.view.devicePixelRatio = devicePixelRatio;
  tester.view.physicalSize = size;
  tester.view.viewPadding = viewPadding;
  tester.view.viewInsets = viewInsets;
  addTearDown(tester.view.reset);
  final app = ChatApp(
    failingAttachments: failingAttachments,
    invalidAttachments: invalidAttachments,
  );
  onAppCreated?.call(app);
  app.chatClient.blockTextResponses.addAll(blockTextResponses);
  app.identityId = identityId;
  app.displayName = displayName;
  addTearDown(app.dispose);
  final appWidget = MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: buildRemoteTheme(),
    locale: const Locale('zh', 'CN'),
    supportedLocales: const [Locale('zh', 'CN')],
    localizationsDelegates: GlobalMaterialLocalizations.delegates,
    home: home ?? const SizedBox.shrink(),
    initialRoute: '/session',
    routes: {
      '/session': (context) {
        final page = SessionPage(
          app: app,
          instance: displayedInstance ?? instance,
          initialSessionId: (displayedInstance ?? instance).status.sessionId,
        );
        if (!disableAnimations) return page;
        return MediaQuery(
          data: MediaQuery.of(context).copyWith(disableAnimations: true),
          child: page,
        );
      },
    },
  );
  await tester.pumpWidget(
    captureKey == null
        ? appWidget
        : RepaintBoundary(key: captureKey, child: appWidget),
  );
  await tester.pump();
  app.chatClient.deliver({
    'type': 'snapshot',
    'seq': 1,
    'blocks': blocks,
    'rights': {'mode': 'owner'},
    'status': instance.status.toJson(),
    'agents': agents,
    ...snapshot,
  });
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
  return app.chatClient;
}

Future<void> tapSessionCommand(WidgetTester tester, String action) async {
  await tester.tap(find.byTooltip('更多会话操作'));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(ValueKey('session-command-$action')));
  await tester.pumpAndSettle();
}

Future<void> openAttachmentSelection(WidgetTester tester, String choice) async {
  await tester.tap(find.byTooltip('添加附件'));
  await tester.pumpAndSettle();
  await tester.tap(find.text(choice));
  await tester.pumpAndSettle();
}

JsonMap message(int id, String text, {String kind = 'assistant'}) => {
  'blockId': '$id',
  'text': text,
  'kind': kind,
};

JsonMap agent(
  String id, {
  String title = 'experimenter',
  String status = 'running',
  String? result,
  String? name,
  String? role,
  String? model,
  String? effort,
  String? tool,
  String? intent,
  String? activity,
}) => {
  'id': id,
  'title': title,
  'status': status,
  'result': ?result,
  'name': ?name,
  'role': ?role,
  'model': ?model,
  'effort': ?effort,
  'tool': ?tool,
  'intent': ?intent,
  'activity': ?activity,
};

void main() {
  setUpAll(() async {
    final fontLoader = FontLoader('OmpTitle')
      ..addFont(rootBundle.load('assets/fonts/OmpTitle.ttf'));
    await fontLoader.load();
  });

  testWidgets('copies the complete assistant reply source to the clipboard', (
    tester,
  ) async {
    const reply =
        '## 结论\n\n保留 **完整 Markdown** 与中文。\n\n'
        '```dart\nvoid main() {\n  print("你好");\n}\n```\n\n最后一行';
    final copiedTexts = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copiedTexts.add((call.arguments as Map)['text'] as String);
      }
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    final client = await openChat(
      tester,
      [
        message(1, '不应复制的用户消息', kind: 'user'),
        {
          'blockId': 'assistant-reply',
          'kind': 'assistant',
          'text': '## 结论\n\n保留 **完整',
          'textBytes': utf8.encode(reply).length,
        },
        {'blockId': 'tool-detail', 'kind': 'tool', 'text': '内部工具输出'},
      ],
      blockTextResponses: {'assistant-reply\u0000text': reply},
    );

    expect(find.text('复制回复'), findsOneWidget);
    expect(find.text('不应复制的用户消息'), findsOneWidget);
    expect(find.text('内部工具输出'), findsNothing);
    await tester.ensureVisible(find.text('复制回复'));
    await tester.tap(find.text('复制回复'));
    await tester.pumpAndSettle();

    expect(
      client.blockTextRequests.any(
        (request) =>
            request['blockId'] == 'assistant-reply' &&
            request['field'] == 'text',
      ),
      isTrue,
    );
    expect(copiedTexts, [reply]);
    expect(find.text('已复制整条回复'), findsOneWidget);
  });

  testWidgets(
    'loading older history is tappable, reports failures, retries and preserves the visible row',
    (tester) async {
      final client = await openChat(
        tester,
        [message(1, '当前可见消息')],
        snapshot: {'before': 'older-cursor', 'branchRevision': 1},
      );
      client.failNextHistoryRequest = true;
      final scrollable = find.byType(CustomScrollView);
      await tester.drag(scrollable, const Offset(0, 180));
      await tester.pumpAndSettle();
      final currentMessage = find.text('当前可见消息');
      expect(currentMessage, findsOneWidget);
      expect(find.text('无法载入更早的消息，请重试。'), findsOneWidget);
      expect(find.text('重试加载更早的消息'), findsOneWidget);
      expect(client.historyRequests, hasLength(1));
      expect(client.historyRequests.single['before'], 'older-cursor');
      final topBefore = tester.getTopLeft(currentMessage).dy;

      await tester.tap(
        find.ancestor(
          of: find.text('重试加载更早的消息'),
          matching: find.byType(TextButton),
        ),
      );
      await tester.pump();
      expect(client.historyRequests, hasLength(2));
      final retryId = client.historyRequests.last['id']! as String;
      client.deliver({
        'type': 'history',
        'id': retryId,
        'sessionId': 'session',
        'branchRevision': 1,
        'blocks': [message(0, '更早的一条消息')],
        'before': null,
      });
      await tester.pump();

      expect(find.text('更早的一条消息'), findsOneWidget);
      expect(find.text('重试加载更早的消息'), findsNothing);
      expect(
        (tester.getTopLeft(currentMessage).dy - topBefore).abs(),
        lessThan(2),
      );
    },
  );

  testWidgets(
    'late history responses cannot cross branch or session switches',
    (tester) async {
      final client = await openChat(
        tester,
        [message(1, '原分支消息')],
        snapshot: {'before': 'old-cursor', 'branchRevision': 1},
      );
      final scrollable = find.byType(CustomScrollView);
      await tester.drag(scrollable, const Offset(0, 180));
      await tester.pump();
      expect(client.historyRequests, hasLength(1));
      final oldRequestId = client.historyRequests.single['id']! as String;

      client.deliver({
        'type': 'snapshot',
        'seq': 2,
        'branchRevision': 2,
        'before': 'new-cursor',
        'blocks': [message(2, '切换后的分支消息')],
        'rights': {'mode': 'owner'},
        'status': instance.status.toJson(),
      });
      await tester.pump();
      client.deliver({
        'type': 'history',
        'id': oldRequestId,
        'sessionId': 'session',
        'branchRevision': 1,
        'blocks': [message(0, '不应进入新分支的旧消息')],
        'before': null,
      });
      await tester.pump();
      expect(find.text('切换后的分支消息'), findsOneWidget);
      expect(find.text('不应进入新分支的旧消息'), findsNothing);

      await tester.drag(scrollable, const Offset(0, 180));
      await tester.pumpAndSettle();
      if (client.historyRequests.length == 1) {
        final button = find.ancestor(
          of: find.text('加载更早的消息'),
          matching: find.byType(TextButton),
        );
        await tester.ensureVisible(button);
        await tester.pump();
        if (client.historyRequests.length == 1) {
          await tester.tap(button);
          await tester.pump();
        }
      }
      expect(client.historyRequests, hasLength(2));
      expect(client.historyRequests.last['before'], 'new-cursor');
      final branchRequestId = client.historyRequests.last['id']! as String;
      client.deliver({
        'type': 'snapshot',
        'sessionId': 'next-session',
        'seq': 1,
        'branchRevision': 1,
        'before': 'next-cursor',
        'blocks': [message(3, '切换会话后的消息')],
        'rights': {'mode': 'owner'},
        'status': {...instance.status.toJson(), 'sessionId': 'next-session'},
      });
      await tester.pump();
      client.deliver({
        'type': 'history',
        'id': branchRequestId,
        'sessionId': 'session',
        'branchRevision': 2,
        'blocks': [message(0, '不应进入新会话的历史')],
        'before': null,
      });
      await tester.pump();
      expect(find.text('切换会话后的消息'), findsOneWidget);
      expect(find.text('不应进入新会话的历史'), findsNothing);
    },
  );

  testWidgets(
    'empty history page surfaces feedback without retrying in a loop',
    (tester) async {
      final client = await openChat(
        tester,
        [message(1, '当前消息')],
        snapshot: {'before': 'same-cursor', 'branchRevision': 1},
      );
      await tester.drag(find.byType(CustomScrollView), const Offset(0, 180));
      await tester.pump();
      final requestId = client.historyRequests.single['id']! as String;
      client.deliver({
        'type': 'history',
        'id': requestId,
        'sessionId': 'session',
        'branchRevision': 1,
        'blocks': const [],
        'before': 'same-cursor',
      });
      await tester.pump();
      await tester.pump();

      expect(find.text('桌面没有返回新的历史消息；可以重试。'), findsOneWidget);
      expect(find.text('重试加载更早的消息'), findsOneWidget);
      expect(client.historyRequests, hasLength(1));
    },
  );

  testWidgets(
    'reconnect continues before retained history and keeps its rewind points',
    (tester) async {
      final client = await openChat(
        tester,
        [message(1, '已有消息')],
        snapshot: {'before': 'snapshot-cursor', 'branchRevision': 1},
      );
      final scrollable = find.byType(CustomScrollView);
      await tester.drag(scrollable, const Offset(0, 180));
      await tester.pump();
      final initialRequestId = client.historyRequests.single['id']! as String;
      client.deliver({
        'type': 'history',
        'id': initialRequestId,
        'sessionId': 'session',
        'branchRevision': 1,
        'blocks': [message(0, '保留的历史消息')],
        'rewindPoints': [
          {
            'blockId': '0',
            'pointId': 'history-point',
            'preview': '历史回退目标',
            'targetKind': 'assistant',
            'navigable': true,
          },
        ],
        'before': 'history-cursor',
      });
      await tester.pump();

      client.deliver({
        'type': 'snapshot',
        'seq': 2,
        'branchRevision': 1,
        'before': 'new-snapshot-cursor',
        'blocks': [message(1, '已有消息'), message(2, '快照中的新消息')],
        'rights': {'mode': 'owner'},
        'status': instance.status.toJson(),
        'rewindPoints': const [],
      });
      await tester.pump();

      await tester.drag(scrollable, const Offset(0, 700));
      await tester.pump();
      expect(client.historyRequests, hasLength(2));
      expect(client.historyRequests.last['before'], 'history-cursor');
      client.deliver({
        'type': 'history',
        'id': client.historyRequests.last['id'],
        'sessionId': 'session',
        'branchRevision': 1,
        'blocks': [message(-1, '更早一页')],
        'before': null,
      });
      await tester.pump();

      final archive = find.text('保留的历史消息');
      await Scrollable.ensureVisible(tester.element(archive), alignment: 0.5);
      await tester.longPress(archive);
      await tester.pumpAndSettle();
      expect(find.text('回退到这里'), findsOneWidget);
      await tester.tap(find.text('回退到这里'));
      await tester.pumpAndSettle();
      expect(find.text('历史回退目标'), findsOneWidget);
    },
  );

  testWidgets(
    'non-overlapping snapshot discards exhausted history and uses its fresh cursor',
    (tester) async {
      final client = await openChat(
        tester,
        [message(1, '旧会话尾部')],
        snapshot: {'before': 'initial-cursor', 'branchRevision': 1},
      );
      final scrollable = find.byType(CustomScrollView);
      await tester.drag(scrollable, const Offset(0, 180));
      await tester.pump();
      final requestId = client.historyRequests.single['id']! as String;
      client.deliver({
        'type': 'history',
        'id': requestId,
        'sessionId': 'session',
        'branchRevision': 1,
        'blocks': [message(0, '已读完的历史页')],
        'rewindPoints': [
          {
            'blockId': '0',
            'pointId': 'exhausted-point',
            'preview': '已结束分支中的回退点',
            'targetKind': 'assistant',
            'navigable': true,
          },
        ],
        'before': null,
      });
      await tester.pump();

      client.deliver({
        'type': 'snapshot',
        'seq': 2,
        'branchRevision': 1,
        'before': 'fresh-cursor',
        'blocks': [message(9, '清理后的新历史窗口')],
        'rights': {'mode': 'owner'},
        'status': instance.status.toJson(),
        'rewindPoints': const [],
      });
      await tester.pump();
      expect(find.text('已读完的历史页'), findsNothing);
      expect(find.text('清理后的新历史窗口'), findsOneWidget);

      await tester.drag(scrollable, const Offset(0, 180));
      await tester.pumpAndSettle();
      if (client.historyRequests.length == 1) {
        final button = find.ancestor(
          of: find.text('加载更早的消息'),
          matching: find.byType(TextButton),
        );
        await tester.ensureVisible(button);
        await tester.pump();
        if (client.historyRequests.length == 1) {
          await tester.tap(button);
          await tester.pump();
        }
      }
      expect(client.historyRequests, hasLength(2));
      expect(client.historyRequests.last['before'], 'fresh-cursor');
    },
  );

  testWidgets(
    'same-session reconnect preserves a multi-screen reading position; page recreation starts at latest',
    (tester) async {
      final blocks = List<JsonMap>.generate(
        24,
        (index) => message(index, 'row-$index ${'这一行用于占据消息空间。' * 8}'),
      );
      ChatApp? app;
      final client = await openChat(
        tester,
        blocks,
        snapshot: {'before': 'older-cursor', 'branchRevision': 1},
        onAppCreated: (created) => app = created,
      );
      final scrollable = find.byType(CustomScrollView);
      final scroll = tester.widget<CustomScrollView>(scrollable).controller!;
      final latestOffset = scroll.position.pixels;
      await tester.drag(scrollable, const Offset(0, 240));
      await tester.pump();
      expect(scroll.position.pixels, lessThan(latestOffset));

      final viewport = tester.getRect(scrollable);
      String? visibleRow;
      double visibleTop = 0;
      for (var index = 0; index < blocks.length; index++) {
        final finder = find.textContaining('row-$index ');
        if (finder.evaluate().isEmpty) continue;
        final rect = tester.getRect(finder.first);
        if (rect.overlaps(viewport)) {
          visibleRow = 'row-$index ';
          visibleTop = rect.top - viewport.top;
          break;
        }
      }
      expect(visibleRow, isNotNull);
      final readingOffset = scroll.position.pixels;

      expect(app!._connections.hasListener, isTrue);
      final subscribesBeforeReconnect = client.subscribeCount;
      app!.setClient(null);
      await tester.pumpAndSettle();
      app!.setClient(client);
      await tester.runAsync(() async {
        await Future<void>.delayed(Duration.zero);
        await Future<void>.delayed(Duration.zero);
      });
      await tester.pump();
      expect(client.subscribeCount, greaterThan(subscribesBeforeReconnect));
      client.deliver({
        'type': 'snapshot',
        'seq': 1,
        'branchRevision': 1,
        'before': 'older-cursor',
        'blocks': blocks,
        'rights': {'mode': 'owner'},
        'status': instance.status.toJson(),
        'agents': const [],
        'todos': const [],
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pump();

      expect((scroll.position.pixels - readingOffset).abs(), lessThan(2));
      final preservedFinder = find.textContaining(visibleRow!);
      expect(preservedFinder, findsWidgets);
      final currentViewport = tester.getRect(scrollable);
      expect(
        (tester.getRect(preservedFinder.first).top -
                currentViewport.top -
                visibleTop)
            .abs(),
        lessThan(2),
      );

      final subscriptionsBeforeRecreation = client.subscribeCount;
      Navigator.of(tester.element(find.byType(SessionPage)))
          .pushReplacementNamed('/session');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 600));
      await tester.runAsync(() async {
        await Future<void>.delayed(Duration.zero);
        await Future<void>.delayed(Duration.zero);
      });
      await tester.pump();
      expect(find.byType(SessionPage), findsOneWidget);
      expect(client.subscribeCount, greaterThan(subscriptionsBeforeRecreation));
      expect(find.textContaining('row-23 '), findsNothing);
      client.deliver({
        'type': 'snapshot',
        'seq': 1,
        'branchRevision': 1,
        'before': 'older-cursor',
        'blocks': blocks,
        'rights': {'mode': 'owner'},
        'status': instance.status.toJson(),
        'agents': const [],
        'todos': const [],
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pump();
      final latest = find.textContaining('row-23 ');
      expect(latest, findsWidgets);
      expect(
        tester.getRect(latest.first).overlaps(tester.getRect(scrollable)),
        isTrue,
      );
      final recreatedScroll = tester
          .widget<CustomScrollView>(find.byType(CustomScrollView))
          .controller!;
      expect(recreatedScroll.position.extentAfter, lessThan(48));
    },
  );

  testWidgets('command sheet searches Imagine and waits for real host state', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {'imagineModeEnabled': false},
    );

    final composer = find.byKey(const ValueKey('session-composer'));
    await tester.enterText(composer, '保留中的手机草稿');
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    final search = find.byKey(const ValueKey('session-command-search'));
    expect(tester.widget<TextField>(search).autofocus, isFalse);
    await tester.enterText(search, 'ima');
    expect(find.text('想象模式 · 关闭'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('session-command-set_imagine')));
    await tester.pumpAndSettle();

    expect(client.actions.last, {'kind': 'set_imagine', 'enabled': true});
    expect(client.actions.where((action) => action['kind'] == 'send'), isEmpty);
    expect(tester.widget<TextField>(composer).controller!.text, '保留中的手机草稿');
    expect(find.byTooltip('发送'), findsOneWidget);
    expect(find.byTooltip('发送 · Imagine'), findsNothing);

    await tester.tap(composer);
    await tester.pump();
    final editable = find.descendant(
      of: composer,
      matching: find.byType(EditableText),
    );
    final editableState = tester.state<EditableTextState>(editable);
    final focusNode = tester.widget<EditableText>(editable).focusNode;
    expect(focusNode.hasFocus, isTrue);

    client.deliver({'type': 'delta', 'seq': 2, 'imagineModeEnabled': true});
    await tester.pump();
    expect(find.byTooltip('发送 · Imagine'), findsOneWidget);
    expect(tester.state<EditableTextState>(editable), same(editableState));
    expect(focusNode.hasFocus, isTrue);
    expect(
      tester
          .widget<CustomPaint>(
            find.byKey(const ValueKey('imagine-composer-edge')),
          )
          .foregroundPainter,
      isNotNull,
    );
    await tester.pump(const Duration(milliseconds: 1300));
    await tester.pump();
    expect(
      tester
          .widget<CustomPaint>(
            find.byKey(const ValueKey('imagine-composer-edge')),
          )
          .foregroundPainter,
      isNull,
    );

    client.deliver({
      'type': 'snapshot',
      'seq': 1,
      'blocks': const [],
      'rights': {'mode': 'owner'},
      'status': instance.status.toJson(),
      'imagineModeEnabled': true,
    });
    await tester.pump();
    expect(
      tester
          .widget<CustomPaint>(
            find.byKey(const ValueKey('imagine-composer-edge')),
          )
          .foregroundPainter,
      isNull,
    );
    expect(tester.state<EditableTextState>(editable), same(editableState));
    expect(focusNode.hasFocus, isTrue);

    client.deliver({'type': 'delta', 'seq': 2, 'imagineModeEnabled': false});
    await tester.pump();
    expect(find.byTooltip('发送'), findsOneWidget);
    expect(find.byTooltip('发送 · Imagine'), findsNothing);
  });

  testWidgets('older hosts retain existing actions without Imagine support', (
    tester,
  ) async {
    await openChat(tester, []);
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();

    expect(find.text('临时换模型'), findsOneWidget);
    expect(find.text('提示词预设 · default'), findsOneWidget);
    expect(find.text('想象模式'), findsNothing);
    expect(find.text('关闭实例'), findsNothing);
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/tree',
    );
    await tester.pump();
    expect(find.text('回退到会话树节点'), findsOneWidget);
  });

  testWidgets(
    'quick ? creates an independent BTW topic instead of a chat turn',
    (tester) async {
      final client = await openChat(tester, [], disableAnimations: true);
      client.autoCreateBtwTopic = true;
      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '  ? 请解释这段代码  ');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();

      expect(client.actions, hasLength(1));
      expect(client.actions.single['kind'], 'btw');
      expect(client.actions.single['operation'], 'ask');
      expect(client.actions.single['question'], '请解释这段代码');
      expect(
        client.actions.where((action) => action['kind'] == 'send'),
        isEmpty,
      );
      expect(find.text('继续：请解释这段代码'), findsOneWidget);
      expect(tester.widget<TextField>(composer).controller!.text, '');
    },
  );

  testWidgets('a rejected quick BTW keeps its question for an explicit retry', (
    tester,
  ) async {
    final client = await openChat(tester, [], disableAnimations: true);
    client
      ..autoCreateBtwTopic = true
      ..rejectBtwAction = true;
    final composer = find.byKey(const ValueKey('session-composer'));
    await tester.enterText(composer, '? 保留这个问题');
    await tester.pump();
    await tester.tap(find.byTooltip('发送'));
    await tester.pumpAndSettle();

    expect(client.actions, hasLength(1));
    expect(client.actions.single['question'], '保留这个问题');
    expect(tester.widget<TextField>(composer).controller!.text, '? 保留这个问题');
    expect(find.text('桌面拒绝了此操作'), findsOneWidget);

    client.rejectBtwAction = false;
    await tester.tap(find.text('重试'));
    await tester.pumpAndSettle();
    expect(client.actions, hasLength(2));
    expect(client.actions.last['operation'], 'ask');
    expect(client.actions.last['question'], '保留这个问题');
    expect(tester.widget<TextField>(composer).controller!.text, '');
  });

  testWidgets(
    'quick BTW uploads selected images with its independent question',
    (tester) async {
      final directory = (await tester.runAsync(
        () => Directory.systemTemp.createTemp('omp-remote-btw-image-'),
      ))!;
      addTearDown(
        () async => tester.runAsync(() => directory.delete(recursive: true)),
      );
      final file = File('${directory.path}/picked.png');
      await tester.runAsync(
        () => file.writeAsBytes(
          base64Decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZpUAAAAASUVORK5CYII=',
          ),
        ),
      );
      const pickerChannel = MethodChannel('plugins.flutter.io/image_picker');
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        pickerChannel,
        (call) async => call.method == 'pickMultiImage'
            ? [file.path]
            : throw StateError('Unexpected picker call: ${call.method}'),
      );
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          pickerChannel,
          null,
        ),
      );

      final client = await openChat(tester, [], disableAnimations: true);
      client.autoCreateBtwTopic = true;
      await openAttachmentSelection(tester, '从相册选择');
      for (
        var attempt = 0;
        attempt < 20 && find.byTooltip('移除图片 1').evaluate().isEmpty;
        attempt++
      ) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 50)),
        );
        await tester.pump();
      }
      expect(find.byTooltip('移除图片 1'), findsOneWidget);

      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '? 看看这张图');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      for (var attempt = 0; attempt < 20 && client.actions.isEmpty; attempt++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 50)),
        );
        await tester.pump();
      }
      await tester.pumpAndSettle();

      expect(client.imageBegins, hasLength(1));
      expect(client.actions.single['kind'], 'btw');
      expect(client.actions.single['question'], '看看这张图');
      expect(client.actions.single['images'], [
        {'transferId': 'transfer-0'},
      ]);
      expect(find.byTooltip('移除图片 1'), findsNothing);
      expect(tester.widget<TextField>(composer).controller!.text, '');
    },
  );

  testWidgets('BTW command opens history and supports follow-up and cancel', (
    tester,
  ) async {
    final existingTopic = {
      'topicId': 'topic-a',
      'title': '独立检查',
      'status': 'complete',
      'turns': [
        {'question': '只读检查配置', 'answer': '配置正常', 'status': 'complete'},
      ],
    };
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'btwTopics': [existingTopic],
      },
      disableAnimations: true,
    );
    client._btwTopics.add({
      ...existingTopic,
      'turns': [...(existingTopic['turns']! as List)],
    });
    client.autoCreateBtwTopic = true;

    await tapSessionCommand(tester, 'btw');
    expect(client.actions, [
      {'kind': 'btw', 'operation': 'history'},
    ]);
    expect(find.text('独立检查'), findsOneWidget);
    expect(find.text('配置正常'), findsOneWidget);

    await tester.tap(find.byTooltip('继续此话题'));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('btw-question')),
      '再检查一下边界',
    );
    await tester.pump();
    await tester.tap(find.byTooltip('追问'));
    await tester.pumpAndSettle();

    expect(client.actions.last['operation'], 'follow_up');
    expect(client.actions.last['topicId'], 'topic-a');
    expect(client.actions.last['question'], '再检查一下边界');

    await tester.tap(find.byTooltip('取消此话题'));
    await tester.pumpAndSettle();
    expect(client.actions.last['kind'], 'btw');
    expect(client.actions.last['operation'], 'cancel');
    expect(client.actions.last['operationId'], isA<String>());
    expect(client.actions.last['topicId'], 'topic-a');
  });

  testWidgets('legacy aside status does not reroute ordinary messages to BTW', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'status': {
          ...instance.status.toJson(),
          'state': 'working',
          'steeringTarget': 'aside',
        },
      },
      disableAnimations: true,
    );
    final composer = find.byKey(const ValueKey('session-composer'));
    await tester.enterText(composer, '/help');
    await tester.pump();
    await tester.tap(find.byTooltip('发送'));
    await tester.pumpAndSettle();
    expect(client.actions, [
      {'kind': 'steer', 'text': '/help'},
    ]);

    await tester.enterText(composer, '顺便查一下');
    await tester.pump();
    await tester.tap(find.byTooltip('发送'));
    await tester.pumpAndSettle();
    expect(client.actions.last, {'kind': 'steer', 'text': '顺便查一下'});
  });

  testWidgets(
    'explicit quick BTW with phone and project files preserves both drafts',
    (tester) async {
      final previousPicker = FilePickerPlatform.instance;
      FilePickerPlatform.instance = MemoryFilePicker([
        [MemoryPlatformFile('notes.txt', utf8.encode('文件内容'))],
      ]);
      addTearDown(() => FilePickerPlatform.instance = previousPicker);
      final client = await openChat(tester, [], disableAnimations: true);
      client.projectFileEntries[''] = [
        {'name': 'README.md', 'directory': false},
      ];

      await openAttachmentSelection(tester, '上传本地文件');
      await openAttachmentSelection(tester, '引用电脑项目文件');
      await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
      await tester.pump();
      await tester.tap(find.text('完成 · 1'));
      await tester.pumpAndSettle();

      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '? 请查看这些文件');
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();

      expect(client.actions, isEmpty);
      expect(client.fileBegins, isEmpty);
      expect(find.text('顺便问暂不支持手机文件或项目文件；草稿已保留。'), findsOneWidget);
      expect(tester.widget<TextField>(composer).controller!.text, '? 请查看这些文件');
      expect(
        find.byKey(const ValueKey('composer-phone-file-0-notes.txt')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('composer-project-file-README.md')),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'legacy aside status sends attached phone and project files through steer',
    (tester) async {
      final previousPicker = FilePickerPlatform.instance;
      FilePickerPlatform.instance = MemoryFilePicker([
        [MemoryPlatformFile('notes.txt', utf8.encode('文件内容'))],
      ]);
      addTearDown(() => FilePickerPlatform.instance = previousPicker);
      final client = await openChat(
        tester,
        [],
        snapshot: {
          'status': {
            ...instance.status.toJson(),
            'state': 'working',
            'steeringTarget': 'aside',
          },
        },
        disableAnimations: true,
      );
      client.projectFileEntries[''] = [
        {'name': 'README.md', 'directory': false},
      ];

      await openAttachmentSelection(tester, '上传本地文件');
      await openAttachmentSelection(tester, '引用电脑项目文件');
      await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
      await tester.pump();
      await tester.tap(find.text('完成 · 1'));
      await tester.pumpAndSettle();
      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '顺便查一下');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();

      expect(client.fileBegins, hasLength(1));
      expect(client.actions.single, {
        'kind': 'steer',
        'text': '顺便查一下 @"./README.md"',
        'files': [
          {'transferId': 'transfer-0'},
        ],
      });
    },
  );

  testWidgets(
    'one attachment menu remains vertically centered with multiline composer and send',
    (tester) async {
      await openChat(tester, [], size: const Size(390, 844));
      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '第一行\n第二行\n第三行');
      await tester.pump();

      expect(find.byTooltip('添加附件'), findsOneWidget);
      expect(find.byTooltip('添加项目文件'), findsNothing);
      expect(
        find.byKey(const ValueKey('session-attachment-menu')),
        findsOneWidget,
      );
      final textRect = tester.getRect(composer);
      final attachmentRect = tester.getRect(find.byTooltip('添加附件'));
      final sendButton = find.descendant(
        of: find.byTooltip('发送'),
        matching: find.byType(FilledButton),
      );
      final sendRect = tester.getRect(sendButton);
      expect(attachmentRect.center.dy, closeTo(textRect.center.dy, 1));
      expect(sendRect.center.dy, closeTo(textRect.center.dy, 1));
    },
  );

  testWidgets('attachment menu directly lists all four sources', (
    tester,
  ) async {
    await openChat(tester, [], disableAnimations: true);
    await tester.tap(find.byTooltip('添加附件'));
    await tester.pumpAndSettle();

    expect(find.text('从相册选择'), findsOneWidget);
    expect(find.text('拍摄照片'), findsOneWidget);
    expect(find.text('引用电脑项目文件'), findsOneWidget);
    expect(find.text('上传本地文件'), findsOneWidget);
    expect(find.text('发送时保存到电脑所有者的 ~/Downloads'), findsOneWidget);
    expect(find.text('只引用当前项目中的文件，不上传'), findsOneWidget);
    expect(find.text('添加图片或拍摄'), findsNothing);
  });

  testWidgets('non-owner upload copy does not claim the owner Downloads path', (
    tester,
  ) async {
    await openChat(
      tester,
      [],
      identityId: 'guest',
      snapshot: {
        'rights': {'mode': 'control'},
      },
      disableAnimations: true,
    );
    await tester.tap(find.byTooltip('添加附件'));
    await tester.pumpAndSettle();

    expect(find.text('上传本地文件'), findsOneWidget);
    expect(find.text('发送时作为会话附件上传到电脑'), findsOneWidget);
    expect(find.text('发送时保存到电脑所有者的 ~/Downloads'), findsNothing);
  });

  testWidgets('open command sheet updates Imagine state from desktop deltas', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {'imagineModeEnabled': false},
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    expect(find.text('想象模式 · 关闭'), findsOneWidget);

    client.deliver({'type': 'delta', 'seq': 2, 'imagineModeEnabled': true});
    await tester.pump();
    expect(find.text('想象模式 · 开启'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('session-command-set_imagine')));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();
    expect(client.actions.last, {'kind': 'set_imagine', 'enabled': false});
  });

  testWidgets('goal status shows desktop usage and budget details', (
    tester,
  ) async {
    await openChat(
      tester,
      [],
      snapshot: {
        'goal': {
          'text': '完成远程菜单',
          'status': 'budget-limited',
          'tokensUsed': 900,
          'tokenBudget': 1000,
          'timeUsedSeconds': 125,
        },
      },
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/goal show',
    );
    await tester.pump();
    expect(
      find.byKey(const ValueKey('session-command-goal_status')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('session-command-goal_status')));
    await tester.pumpAndSettle();

    expect(find.text('目标状态 · 预算已用尽'), findsOneWidget);
    expect(find.textContaining('900 / 1000 tokens'), findsOneWidget);
    expect(find.textContaining('2分5秒'), findsOneWidget);
  });

  testWidgets('Goal is one root command with an in-panel submenu and back', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'goal': {'text': '完成任务', 'status': 'active'},
      },
      disableAnimations: true,
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('session-command-goal_menu')),
      findsOneWidget,
    );
    expect(find.text('目标状态'), findsNothing);
    expect(find.text('暂停目标'), findsNothing);
    expect(find.text('恢复目标'), findsNothing);
    expect(find.text('删除目标'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('session-command-goal_menu')));
    await tester.pumpAndSettle();
    expect(find.text('目标管理'), findsOneWidget);
    expect(find.text('目标状态'), findsOneWidget);
    expect(find.text('删除目标'), findsOneWidget);
    await tester.tap(find.byTooltip('返回会话命令'));
    await tester.pumpAndSettle();
    expect(find.text('会话命令'), findsOneWidget);
    expect(find.text('删除目标'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('session-command-goal_menu')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('session-command-goal_drop')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('goal-drop-confirm')));
    await tester.pumpAndSettle();
    expect(client.actions.single, {
      'kind': 'goal',
      'op': 'drop',
      'confirmed': true,
    });
  });

  testWidgets('goal pause and resume follow the live status from the desktop', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'goal': {'text': '完成任务', 'status': 'active'},
      },
      disableAnimations: true,
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/goal pause',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('session-command-goal_pause')));
    await tester.pumpAndSettle();
    expect(client.actions.single, {'kind': 'goal', 'op': 'pause'});

    client.deliver({
      'type': 'delta',
      'seq': 2,
      'goal': {'text': '完成任务', 'status': 'paused'},
    });
    await tester.pump();
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/goal resume',
    );
    await tester.pump();
    expect(
      find.byKey(const ValueKey('session-command-goal_resume')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('session-command-goal_resume')));
    await tester.pumpAndSettle();
    expect(client.actions.last, {'kind': 'goal', 'op': 'resume'});
  });

  testWidgets(
    'setting a goal uses a typed action and keeps slash-leading objective text',
    (tester) async {
      final client = await openChat(tester, [], disableAnimations: true);
      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('session-command-search')),
        '/goal set',
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('session-command-goal_set')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('goal-objective-input')),
        '/goal drop',
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('goal-objective-submit')));
      await tester.pumpAndSettle();

      expect(client.actions.last, {
        'kind': 'goal',
        'op': 'set',
        'objective': '/goal drop',
      });
      expect(
        client.actions.where((action) => action['kind'] == 'send'),
        isEmpty,
      );
    },
  );

  testWidgets('searching /goal drop asks for confirmation before sending', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'goal': {'text': '完成任务', 'status': 'active'},
      },
      disableAnimations: true,
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/goal drop',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('session-command-goal_drop')));
    await tester.pumpAndSettle();
    expect(find.text('删除目标？'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(client.actions, isEmpty);

    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/goal drop',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('session-command-goal_drop')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('goal-drop-confirm')));
    await tester.pumpAndSettle();
    expect(client.actions.single, {
      'kind': 'goal',
      'op': 'drop',
      'confirmed': true,
    });
  });

  testWidgets(
    'owner confirms closing the exact instance with active-work warning',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {
          'status': {
            ...instance.status.toJson(),
            'state': 'working',
            'subagentCount': 2,
          },
          'canCloseInstance': true,
        },
        home: const Scaffold(body: Center(child: Text('实例列表'))),
      );
      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('session-command-search')),
        '关闭实例',
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('session-command-close_instance')),
      );
      await tester.pumpAndSettle();

      expect(find.text('关闭实例？'), findsOneWidget);
      expect(find.textContaining('目标：移动端消息同步'), findsOneWidget);
      expect(find.textContaining('项目：/project'), findsOneWidget);
      expect(find.textContaining('实例 ID：instance'), findsOneWidget);
      expect(find.textContaining('当前任务及其子 Agent 会立即中止'), findsOneWidget);
      expect(client.actions, isEmpty);

      await tester.tap(find.byKey(const ValueKey('close-instance-confirm')));
      await tester.pumpAndSettle();
      expect(client.actions, [
        {'kind': 'close_instance'},
      ]);
      expect(client.actionSessions, ['session']);
      expect(find.text('实例列表'), findsOneWidget);
    },
  );

  testWidgets('canceling the close confirmation sends no action', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {'canCloseInstance': true},
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/exit',
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('session-command-close_instance')),
      findsOneWidget,
    );
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/quit',
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('session-command-close_instance')),
      findsOneWidget,
    );
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '关闭实例',
    );
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(const ValueKey('session-command-close_instance')),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const ValueKey('close-instance-cancel')));
    await tester.pumpAndSettle();
    expect(client.actions, isEmpty);
  });

  testWidgets('rejected close leaves the session route open', (tester) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {'canCloseInstance': true},
      home: const Scaffold(body: Center(child: Text('实例列表'))),
    );
    client.rejectCloseInstance = true;
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '关闭实例',
    );
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(const ValueKey('session-command-close_instance')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('close-instance-confirm')));
    await tester.pumpAndSettle();

    expect(client.actions.single, {'kind': 'close_instance'});
    expect(find.text('实例列表'), findsNothing);
    expect(find.byTooltip('更多会话操作'), findsOneWidget);
  });

  testWidgets(
    'accepted close does not pop a route opened while its acknowledgement is pending',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {'canCloseInstance': true},
        home: const Scaffold(body: Center(child: Text('实例列表'))),
      );
      client.deferCloseInstanceAcknowledgement = true;
      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('session-command-search')),
        '关闭实例',
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('session-command-close_instance')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('close-instance-confirm')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      final sessionContext = tester.element(find.byTooltip('更多会话操作'));
      Navigator.of(sessionContext).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => const Scaffold(body: Center(child: Text('其他页面'))),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      client.deliver({'type': 'ack', 'id': client.actionId, 'accepted': true});
      await tester.pumpAndSettle();

      expect(find.text('其他页面'), findsOneWidget);
      expect(find.text('实例列表'), findsNothing);
    },
  );

  testWidgets(
    'pending close blocks navigation until its ACK and then returns to instances',
    (tester) async {
      late ChatApp app;
      final client = await openChat(
        tester,
        [],
        snapshot: {'canCloseInstance': true},
        home: const Scaffold(body: Center(child: Text('实例列表'))),
        onAppCreated: (value) {
          app = value;
        },
      );
      client.deferCloseInstanceAcknowledgement = true;
      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('session-command-search')),
        '关闭实例',
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('session-command-close_instance')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('close-instance-confirm')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(client.actions, [
        {'kind': 'close_instance'},
      ]);
      expect(SessionPage.hasPendingInstanceClose(app), isTrue);
      expect(find.text('正在关闭实例'), findsOneWidget);
      final progressContext = tester.element(find.text('正在关闭实例'));
      await Navigator.of(progressContext).maybePop();
      await tester.pump();
      expect(find.text('正在关闭实例'), findsOneWidget);

      client.deliver({'type': 'ack', 'id': client.actionId, 'accepted': true});
      await tester.pumpAndSettle();
      expect(SessionPage.hasPendingInstanceClose(app), isFalse);
      expect(find.text('实例列表'), findsOneWidget);
      expect(find.byTooltip('更多会话操作'), findsNothing);
    },
  );

  testWidgets(
    'command sheet closes instead of retargeting a switched session',
    (tester) async {
      final client = await openChat(tester, []);
      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      expect(find.text('临时换模型'), findsOneWidget);

      client.deliver({
        'type': 'snapshot',
        'sessionId': 'session-b',
        'seq': 1,
        'blocks': const [],
        'rights': {'mode': 'owner'},
        'status': {...instance.status.toJson(), 'sessionId': 'session-b'},
      });
      await tester.pumpAndSettle();
      expect(find.text('临时换模型'), findsNothing);
      expect(client.actions, isEmpty);
    },
  );

  testWidgets('collaborators never get owner-only command items', (
    tester,
  ) async {
    await openChat(
      tester,
      [],
      identityId: 'collaborator',
      snapshot: {
        'rights': {'mode': 'control'},
        'canCloseInstance': true,
        'imagineModeEnabled': true,
      },
      disableAnimations: true,
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    expect(find.textContaining('想象模式'), findsNothing);
    expect(find.text('临时换模型'), findsOneWidget);
    expect(find.text('关闭实例'), findsNothing);
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/resume',
    );
    expect(find.text('恢复会话'), findsNothing);
  });

  testWidgets(
    'project picker multi-selects across folders and sends quoted references only',
    (tester) async {
      final client = await openChat(tester, [], disableAnimations: true);
      client.projectFileEntries.addAll({
        '': [
          {'name': '..', 'directory': true},
          {'name': 'README.md', 'directory': false},
          {'name': 'src', 'directory': true},
          {'name': 'notes "draft".md', 'directory': false},
          {'name': "both ' and \" quotes.md", 'directory': false},
          {'name': '../escape', 'directory': false},
          {'name': 'nested/not-a-single-entry', 'directory': false},
        ],
        '..': [
          {'name': 'outside notes.md', 'directory': false},
        ],
        'src': [
          {'name': 'main.dart', 'directory': false},
          {'name': 'nested', 'directory': true},
        ],
        'src/nested': [
          {'name': 'widget test.dart', 'directory': false},
        ],
      });

      await openAttachmentSelection(tester, '引用电脑项目文件');
      expect(client.projectFileRequests.first['path'], '');
      await tester.tap(find.byKey(const ValueKey('project-file-..')));
      await tester.pumpAndSettle();
      expect(client.projectFileRequests[1]['path'], '..');
      await tester.tap(
        find.byKey(const ValueKey('project-file-../outside notes.md')),
      );
      await tester.pump();
      await tester.tap(find.text('项目根目录'));
      await tester.pumpAndSettle();
      expect(client.projectFileRequests[2]['path'], '');
      expect(
        find.byKey(const ValueKey('project-file-../escape')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('project-file-nested/not-a-single-entry')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey("project-file-both ' and \" quotes.md")),
        findsNothing,
      );

      await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
      await tester.pump();
      await tester.tap(
        find.byKey(const ValueKey('project-file-notes "draft".md')),
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('project-file-src')));
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('project-file-src/main.dart')),
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('project-file-src/nested')));
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('project-file-src/nested/widget test.dart')),
      );
      await tester.pump();
      await tester.tap(find.textContaining('完成'));
      await tester.pumpAndSettle();

      expect(find.byTooltip('发送'), findsOneWidget);
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();

      expect(client.actions.last, {
        'kind': 'send',
        'text':
            '@"./../outside notes.md" @"./README.md" '
            '@\'./notes "draft".md\' @"./src/main.dart" '
            '@"./src/nested/widget test.dart"',
      });
      expect(client.imageBegins, isEmpty);
      expect(
        client.projectFileRequests.map((request) => request['path']).toList(),
        ['', '..', '', 'src', 'src/nested'],
      );

      client.deliver({
        'type': 'delta',
        'seq': 2,
        'status': {...instance.status.toJson(), 'state': 'working'},
      });
      await tester.pump();
      await openAttachmentSelection(tester, '引用电脑项目文件');
      await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
      await tester.pump();
      await tester.tap(find.text('完成 · 1'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('移除 README.md'), findsOneWidget);
      await tester.tap(find.byTooltip('移除 README.md'));
      await tester.pump();
      expect(
        tester
            .widget<FilledButton>(
              find.descendant(
                of: find.byTooltip('发送'),
                matching: find.byType(FilledButton),
              ),
            )
            .onPressed,
        isNull,
      );

      await openAttachmentSelection(tester, '引用电脑项目文件');
      await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
      await tester.pump();
      await tester.tap(find.text('完成 · 1'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();
      expect(client.actions.last, {'kind': 'steer', 'text': '@"./README.md"'});
    },
  );

  testWidgets('controlled collaborators cannot browse above the project root', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      identityId: 'collaborator',
      snapshot: {
        'rights': {'mode': 'control'},
      },
      disableAnimations: true,
    );
    client.projectFileEntries[''] = [
      {'name': '..', 'directory': true},
      {'name': 'README.md', 'directory': false},
    ];

    expect(find.byTooltip('添加附件'), findsOneWidget);
    expect(find.byTooltip('添加项目文件'), findsNothing);
    await openAttachmentSelection(tester, '引用电脑项目文件');
    expect(find.byKey(const ValueKey('project-file-..')), findsNothing);
    expect(client.projectFileRequests.map((request) => request['path']), ['']);

    await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
    await tester.pump();
    await tester.tap(find.text('完成 · 1'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('发送'));
    await tester.pumpAndSettle();
    expect(client.actions.last, {'kind': 'send', 'text': '@"./README.md"'});
  });

  testWidgets('read-only sessions do not offer attachment or send controls', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'rights': {'mode': 'read'},
      },
      disableAnimations: true,
    );

    expect(find.byKey(const ValueKey('session-composer')), findsNothing);
    expect(find.byTooltip('添加附件'), findsNothing);
    expect(find.byTooltip('发送'), findsNothing);
    expect(client.actions, isEmpty);
  });

  testWidgets('phone files retain bytes and upload before send and steer', (
    tester,
  ) async {
    final previousPicker = FilePickerPlatform.instance;
    final largeBytes = List<int>.filled(128 * 1024 + 1, 0x42);
    final picker = MemoryFilePicker([
      [
        MemoryPlatformFile('notes.txt', utf8.encode('移动端文件内容')),
        MemoryPlatformFile('payload.unknown', [0, 1, 2, 255]),
        MemoryPlatformFile('large.bin', largeBytes),
        MemoryPlatformFile(
          '/private/device/keep.json',
          utf8.encode('{"ok":true}'),
        ),
      ],
      [MemoryPlatformFile('empty.txt', const [])],
    ]);
    FilePickerPlatform.instance = picker;
    addTearDown(() => FilePickerPlatform.instance = previousPicker);
    final client = await openChat(tester, [], disableAnimations: true);

    expect(find.byTooltip('添加附件'), findsOneWidget);
    expect(find.byTooltip('添加项目文件'), findsNothing);
    await openAttachmentSelection(tester, '上传本地文件');
    expect(
      find.byKey(const ValueKey('composer-phone-file-0-notes.txt')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('composer-phone-file-1-payload.unknown')),
      findsOneWidget,
    );
    expect(client.fileBegins, isEmpty);

    final composer = find.byKey(const ValueKey('session-composer'));
    await tester.enterText(composer, '请查看这些文件');
    await tester.tap(find.byTooltip('发送'));
    await tester.pumpAndSettle();
    expect(client.fileBegins, [
      {
        'mime': 'text/plain',
        'name': 'notes.txt',
        'size': utf8.encode('移动端文件内容').length,
      },
      {
        'mime': 'application/octet-stream',
        'name': 'payload.unknown',
        'size': 4,
      },
      {
        'mime': 'application/octet-stream',
        'name': 'large.bin',
        'size': largeBytes.length,
      },
      {
        'mime': 'application/json',
        'name': 'keep.json',
        'size': utf8.encode('{"ok":true}').length,
      },
    ]);
    expect(
      client.fileChunks.map((chunk) => base64Decode(chunk['data']! as String)),
      [
        utf8.encode('移动端文件内容'),
        [0, 1, 2, 255],
        largeBytes.sublist(0, 128 * 1024),
        largeBytes.sublist(128 * 1024),
        utf8.encode('{"ok":true}'),
      ],
    );
    expect(client.actions.single, {
      'kind': 'send',
      'text': '请查看这些文件',
      'files': [
        {'transferId': 'transfer-0'},
        {'transferId': 'transfer-1'},
        {'transferId': 'transfer-2'},
        {'transferId': 'transfer-3'},
      ],
    });
    expect(tester.testTextInput.isVisible, isFalse);

    client.deliver({
      'type': 'delta',
      'seq': 2,
      'status': {...instance.status.toJson(), 'state': 'working'},
    });
    await tester.pump();
    await openAttachmentSelection(tester, '上传本地文件');
    expect(
      find.byKey(const ValueKey('composer-phone-file-0-empty.txt')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('session-composer')));
    await tester.pump();
    expect(tester.testTextInput.isVisible, isTrue);
    await tester.tap(find.byTooltip('发送'));
    await tester.pumpAndSettle();
    expect(client.actions.last, {
      'kind': 'steer',
      'text': '',
      'files': [
        {'transferId': 'transfer-4'},
      ],
    });
    expect(client.fileBegins.last, {
      'mime': 'text/plain',
      'name': 'empty.txt',
      'size': 0,
    });
    expect(tester.testTextInput.isVisible, isFalse);
    expect(
      client.fileChunks
          .map((chunk) => base64Decode(chunk['data']! as String).length)
          .toList(),
      [
        utf8.encode('移动端文件内容').length,
        4,
        128 * 1024,
        1,
        utf8.encode('{"ok":true}').length,
      ],
    );
    expect(picker.requests, [
      {'dialogTitle': '选择要上传的文件', 'type': 'any'},
      {'dialogTitle': '选择要上传的文件', 'type': 'any'},
    ]);
  });

  testWidgets(
    'concurrent attachment selection is serialized without losing the draft',
    (tester) async {
      final previousPicker = FilePickerPlatform.instance;
      final picker = DeferredFilePicker();
      FilePickerPlatform.instance = picker;
      addTearDown(() => FilePickerPlatform.instance = previousPicker);
      final client = await openChat(tester, [], disableAnimations: true);
      final composer = find.byKey(const ValueKey('session-composer'));

      await tester.enterText(composer, '保留中的消息草稿');
      await tester.tap(find.byTooltip('添加附件'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('上传本地文件'));
      await tester.pump();
      expect(picker.pending, hasLength(1));

      await tester.tap(find.byTooltip('添加附件'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('上传本地文件'));
      await tester.pump();
      expect(picker.pending, hasLength(1));
      expect(find.text('附件选择正在进行，请稍后再试。'), findsOneWidget);

      picker.pending.single.complete(
        List.generate(
          32,
          (index) => MemoryPlatformFile('file-$index.txt', [index]),
        ),
      );
      await tester.pumpAndSettle();

      expect(tester.widget<TextField>(composer).controller!.text, '保留中的消息草稿');
      expect(
        find.byKey(const ValueKey('composer-phone-file-0-file-0.txt')),
        findsOneWidget,
      );
      ScaffoldMessenger.of(tester.element(find.byType(SessionPage)))
          .hideCurrentSnackBar();
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();
      expect(client.fileBegins, hasLength(32));
      expect((client.actions.single['files']! as List), hasLength(32));
      expect(client.actions.single['text'], '保留中的消息草稿');
    },
  );

  for (final failurePoint in ['file_begin', 'file_chunk']) {
    testWidgets(
      'partial $failurePoint failure cancels every staged phone file',
      (tester) async {
        final previousPicker = FilePickerPlatform.instance;
        FilePickerPlatform.instance = MemoryFilePicker([
          [
            MemoryPlatformFile('first.txt', utf8.encode('first')),
            MemoryPlatformFile('second.txt', utf8.encode('second')),
          ],
        ]);
        addTearDown(() => FilePickerPlatform.instance = previousPicker);
        final client = await openChat(tester, [], disableAnimations: true);
        if (failurePoint == 'file_begin') {
          client.failFileBeginAt = 2;
        } else {
          client.failFileChunkAt = 2;
        }

        await openAttachmentSelection(tester, '上传本地文件');
        final composer = find.byKey(const ValueKey('session-composer'));
        await tester.enterText(composer, '发送前的正文');
        await tester.tap(find.byTooltip('发送'));
        await tester.pumpAndSettle();

        expect(client.actions, isEmpty);
        expect(client.fileBegins, hasLength(2));
        expect(client.fileCancels, contains('transfer-0'));
        if (failurePoint == 'file_chunk') {
          expect(client.fileCancels, contains('transfer-1'));
        }
        expect(tester.widget<TextField>(composer).controller!.text, '发送前的正文');
        expect(
          find.byKey(const ValueKey('composer-phone-file-0-first.txt')),
          findsOneWidget,
        );
        expect(
          find.byKey(const ValueKey('composer-phone-file-1-second.txt')),
          findsOneWidget,
        );
      },
    );
  }

  testWidgets(
    'successful send clears only submitted phone files and preserves newer text',
    (tester) async {
      final previousPicker = FilePickerPlatform.instance;
      FilePickerPlatform.instance = MemoryFilePicker([
        [MemoryPlatformFile('submitted.txt', utf8.encode('attachment'))],
      ]);
      addTearDown(() => FilePickerPlatform.instance = previousPicker);
      final client = await openChat(tester, [], disableAnimations: true);
      await openAttachmentSelection(tester, '上传本地文件');

      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '正在发送');
      client.sending = Completer<void>();
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      expect(client.actions, hasLength(1));

      await tester.enterText(composer, '下一条草稿');
      await tester.pump();
      client.sending!.complete();
      client.sending = null;
      await tester.pumpAndSettle();

      expect(tester.widget<TextField>(composer).controller!.text, '下一条草稿');
      expect(
        find.byKey(const ValueKey('composer-phone-file-0-submitted.txt')),
        findsNothing,
      );
      expect(client.fileBegins, hasLength(1));

      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();
      expect(client.actions.last, {'kind': 'send', 'text': '下一条草稿'});
      expect(client.fileBegins, hasLength(1));
    },
  );

  testWidgets(
    'upper-right searchable /resume selects a saved session and clears the old transcript',
    (tester) async {
      final client = await openChat(tester, [
        {'blockId': 'old-session-block', 'kind': 'assistant', 'text': '原会话消息'},
      ], disableAnimations: true);
      client.resumeSessionPages
        ..[''] = {
          'type': 'resume_sessions',
          'sessionId': 'session',
          'sessions': [
            {
              'id': 'older-session',
              'modifiedAt': DateTime(2026, 12, 27).millisecondsSinceEpoch,
              'title': '其他会话',
              'preview': '旧任务',
            },
          ],
          'nextCursor': '1',
        }
        ..['1'] = {
          'type': 'resume_sessions',
          'sessionId': 'session',
          'sessions': [
            {
              'id': 'saved-session',
              'modifiedAt': DateTime(2026, 12, 28, 10).millisecondsSinceEpoch,
              'title': '设计评审',
              'preview': '查找独立会话恢复流程',
            },
          ],
        };

      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('session-command-search')),
        '/resume',
      );
      await tester.pump();
      expect(
        find.byKey(const ValueKey('session-command-resume')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const ValueKey('session-command-resume')));
      await tester.pumpAndSettle();
      expect(find.text('恢复会话'), findsOneWidget);
      await tester.enterText(
        find.byKey(const ValueKey('resume-session-search')),
        '独立会话恢复',
      );
      await tester.pump();
      await tester.tap(
        find.byKey(const ValueKey('resume-session-saved-session')),
      );
      await tester.pumpAndSettle();

      expect(
        client.routeRequests
            .where((request) => request['type'] == 'resume_sessions')
            .length,
        2,
      );
      expect(client.routeRequests.last['type'], 'resume_session');
      expect(
        client.routeRequests
            .where((request) => request['type'] == 'resume_sessions')
            .every((request) => !request.containsKey('path')),
        isTrue,
      );
      expect(find.text('原会话消息'), findsNothing);
      expect(find.text('恢复后的会话内容'), findsOneWidget);

      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '对恢复的会话继续提问');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();
      expect(client.actions.last, {'kind': 'send', 'text': '对恢复的会话继续提问'});
      expect(client.actionSessions.last, 'saved-session');
    },
  );

  testWidgets(
    'project picker keeps its selection on offline and permission changes',
    (tester) async {
      final client = await openChat(tester, [], disableAnimations: true);
      client.projectFileEntries[''] = [
        {'name': 'README.md', 'directory': false},
      ];
      client.online = false;
      await openAttachmentSelection(tester, '引用电脑项目文件');
      expect(find.textContaining('连接已断开'), findsOneWidget);
      await tester.tap(find.byTooltip('关闭'));
      await tester.pumpAndSettle();
      expect(find.text('添加项目文件'), findsNothing);

      client.online = true;
      await openAttachmentSelection(tester, '引用电脑项目文件');
      client.deliver({
        'type': 'rights',
        'rights': {'mode': 'read'},
      });
      await tester.pumpAndSettle();
      final fileItem = tester.widget<ListTile>(
        find.byKey(const ValueKey('project-file-README.md')),
      );
      expect(fileItem.enabled, isFalse);
      expect(find.text('会话权限或同步状态已变化；当前只保留已选项目文件。'), findsOneWidget);
    },
  );

  testWidgets(
    'project picker closes without carrying a path into a new session',
    (tester) async {
      final client = await openChat(tester, [], disableAnimations: true);
      client.projectFileEntries[''] = [
        {'name': 'README.md', 'directory': false},
      ];
      await openAttachmentSelection(tester, '引用电脑项目文件');
      await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
      await tester.pump();
      expect(find.text('完成 · 1'), findsOneWidget);

      client.deliver({
        'type': 'snapshot',
        'sessionId': 'session-b',
        'seq': 1,
        'blocks': const [],
        'rights': {'mode': 'owner'},
        'status': {...instance.status.toJson(), 'sessionId': 'session-b'},
      });
      await tester.pumpAndSettle();
      expect(find.text('选择项目文件'), findsNothing);
      expect(
        find.byKey(const ValueKey('composer-project-file-README.md')),
        findsNothing,
      );
      expect(client.actions, isEmpty);
    },
  );

  testWidgets('project picker stays within the keyboard-safe viewport', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      size: const Size(390, 640),
      viewInsets: const FakeViewPadding(bottom: 300),
      disableAnimations: true,
    );
    client.projectFileEntries[''] = [
      {'name': 'README.md', 'directory': false},
    ];
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    expect(find.text('会话命令'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();

    await openAttachmentSelection(tester, '引用电脑项目文件');
    expect(find.text('选择项目文件'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'send rejection preserves selected files while text stays editable and sends once',
    (tester) async {
      final client = await openChat(tester, [], disableAnimations: true);
      client.projectFileEntries[''] = [
        {'name': 'README.md', 'directory': false},
      ];
      await openAttachmentSelection(tester, '引用电脑项目文件');
      await tester.tap(find.byKey(const ValueKey('project-file-README.md')));
      await tester.pump();
      await tester.tap(find.text('完成 · 1'));
      await tester.pumpAndSettle();

      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '发送中的草稿');
      client.sending = Completer<void>();
      client.rejectNextMessage = true;
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      expect(tester.widget<TextField>(composer).readOnly, isFalse);
      await tester.enterText(composer, '等待期间编辑的新草稿');
      await tester.pump();
      expect(
        tester
            .widget<FilledButton>(
              find.descendant(
                of: find.byTooltip('发送'),
                matching: find.byType(FilledButton),
              ),
            )
            .onPressed,
        isNull,
      );
      expect(
        client.actions.where((action) => action['kind'] == 'send'),
        hasLength(1),
      );

      client.sending!.complete();
      client.sending = null;
      await tester.pumpAndSettle();
      expect(
        client.actions.where((action) => action['kind'] == 'send'),
        hasLength(1),
      );
      expect(tester.widget<TextField>(composer).controller!.text, '等待期间编辑的新草稿');
      expect(
        find.byKey(const ValueKey('composer-project-file-README.md')),
        findsOneWidget,
      );
      expect(tester.testTextInput.isVisible, isTrue);
    },
  );

  testWidgets(
    'late receipts clear only the exact unchanged submitted composer draft',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        disableAnimations: true,
        onAppCreated: (app) =>
            app.chatClient.deferMessageAcknowledgement = true,
      );
      await tester.pumpAndSettle();
      final composer = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composer, '已经提交的消息');
      await tester.pump();
      expect(
        tester
            .widget<FilledButton>(
              find.descendant(
                of: find.byTooltip('发送'),
                matching: find.byType(FilledButton),
              ),
            )
            .onPressed,
        isNotNull,
      );
      await tester.tap(find.byTooltip('发送'));
      for (var frame = 0; frame < 5 && client.actionId == null; frame++) {
        await tester.pump();
      }
      expect(client.actions, hasLength(1));
      final actionId = client.actionId!;

      await tester.pump(const Duration(seconds: 21));
      await tester.pump();
      expect(tester.widget<TextField>(composer).controller!.text, '已经提交的消息');
      expect(find.text('操作结果未知；没有重试，请到桌面确认'), findsOneWidget);
      expect(find.textContaining('电脑未确认此消息发送'), findsNothing);

      await tester.enterText(composer, '用户后来编辑的新草稿');
      await tester.pump();
      client.deliver({
        'type': 'ack',
        'id': actionId,
        'accepted': true,
        'message': '已接受',
      });
      await tester.pump();

      expect(tester.widget<TextField>(composer).controller!.text, '用户后来编辑的新草稿');
      expect(find.text('操作结果未知；没有重试，请到桌面确认'), findsNothing);
      expect(client.actions, hasLength(1));

      await tester.tap(find.byTooltip('发送'));
      for (var frame = 0; frame < 5 && client.actions.length < 2; frame++) {
        await tester.pump();
      }
      expect(client.actions, hasLength(2));
      final nextActionId = client.actionId!;
      await tester.pump(const Duration(seconds: 21));
      await tester.pump();
      expect(tester.widget<TextField>(composer).controller!.text, '用户后来编辑的新草稿');
      client.deliver({
        'type': 'ack',
        'id': nextActionId,
        'accepted': true,
        'message': '已接受',
      });
      await tester.pump();
      expect(tester.widget<TextField>(composer).controller!.text, isEmpty);
      expect(find.text('操作结果未知；没有重试，请到桌面确认'), findsNothing);
      expect(client.actions, hasLength(2));
    },
  );

  testWidgets(
    'effective Fast snapshot and idle deltas animate the composer; /globalfast toggles the global setting',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {'fastModeActive': false, 'globalFastModeEnabled': false},
      );
      const edgeKey = ValueKey('global-fast-composer-edge');
      expect(find.byKey(edgeKey), findsNothing);

      client.deliver({
        'type': 'delta',
        'seq': 2,
        'fastModeActive': true,
        'globalFastModeEnabled': true,
      });
      await tester.pump();
      expect(find.byKey(edgeKey), findsOneWidget);
      final edge = tester.widget<DecoratedBox>(find.byKey(edgeKey));
      final firstColor = (edge.decoration as BoxDecoration).border!.top.color;
      await tester.pump(const Duration(milliseconds: 140));
      final nextColor =
          (tester.widget<DecoratedBox>(find.byKey(edgeKey)).decoration
                  as BoxDecoration)
              .border!
              .top
              .color;
      expect(nextColor, isNot(firstColor));

      client.deliver({
        'type': 'delta',
        'seq': 3,
        'fastModeActive': false,
        'globalFastModeEnabled': true,
      });
      await tester.pump();
      expect(find.byKey(edgeKey), findsNothing);
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        '/globalfast toggle',
      );
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      await tester.pump();
      expect(client.actions.last, {'kind': 'global_fast'});

      client.deliver({
        'type': 'delta',
        'seq': 4,
        'fastModeActive': false,
        'globalFastModeEnabled': false,
      });
      await tester.pump();
      expect(find.byKey(edgeKey), findsNothing);
    },
  );

  testWidgets('Fast edge stays static when reduced motion is enabled', (
    tester,
  ) async {
    await openChat(
      tester,
      [],
      disableAnimations: true,
      snapshot: {'fastModeActive': true, 'globalFastModeEnabled': true},
    );
    const edgeKey = ValueKey('global-fast-composer-edge');
    expect(find.byKey(edgeKey), findsOneWidget);
    final initial =
        (tester.widget<DecoratedBox>(find.byKey(edgeKey)).decoration
                as BoxDecoration)
            .border!
            .top
            .color;
    await tester.pump(const Duration(seconds: 3));
    final later =
        (tester.widget<DecoratedBox>(find.byKey(edgeKey)).decoration
                as BoxDecoration)
            .border!
            .top
            .color;
    expect(later, initial);
  });

  testWidgets('Fast edge resets when the subscribed session changes', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {'fastModeActive': true, 'globalFastModeEnabled': true},
    );
    const edgeKey = ValueKey('global-fast-composer-edge');
    expect(find.byKey(edgeKey), findsOneWidget);
    client.deliver({
      'type': 'snapshot',
      'seq': 2,
      'sessionId': 'session-b',
      'status': {...instance.status.toJson(), 'sessionId': 'session-b'},
      'blocks': const [],
      'rights': {'mode': 'owner'},
    });
    await tester.pump();
    expect(find.byKey(edgeKey), findsNothing);
  });

  testWidgets('session-control guests cannot use /globalfast', (tester) async {
    final client = await openChat(
      tester,
      [],
      identityId: 'guest',
      snapshot: {
        'rights': {'mode': 'control'},
      },
    );
    final composer = find.byKey(const ValueKey('session-composer'));
    await tester.enterText(composer, '/globalfast on');
    await tester.pump();
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();
    expect(client.actions, isEmpty);
    expect(find.text('只有电脑所有者可以更改 Global Fast'), findsOneWidget);
    expect(
      tester.widget<TextField>(composer).controller!.text,
      '/globalfast on',
    );
  });

  testWidgets(
    'queued messages stay visible until transcript delivery, then clear without duplication or session leakage',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {
          'queuedMessages': {
            'steering': ['排队中的请求'],
            'followUp': ['回复后再发送'],
            'liveSteered': 1,
          },
        },
      );
      expect(find.text('排队消息'), findsOneWidget);
      expect(find.text('排队中的请求'), findsOneWidget);
      expect(find.text('回复后再发送'), findsOneWidget);
      expect(find.text('已接入当前回复'), findsOneWidget);

      client.deliver({
        'type': 'delta',
        'seq': 2,
        'queuedMessages': {
          'steering': ['排队中的请求'],
          'followUp': [],
          'liveSteered': 1,
        },
      });
      await tester.pump();
      expect(find.text('回复后再发送'), findsNothing);

      client.deliver({
        'type': 'snapshot',
        'seq': 3,
        'blocks': [message(1, '排队中的请求', kind: 'user')],
        'queuedMessages': {'steering': [], 'followUp': [], 'liveSteered': 0},
        'rights': {'mode': 'owner'},
        'status': instance.status.toJson(),
      });
      await tester.pump();
      expect(find.text('排队消息'), findsNothing);
      expect(find.text('排队中的请求'), findsOneWidget);

      client.deliver({
        'type': 'snapshot',
        'sessionId': 'session-b',
        'seq': 1,
        'blocks': const [],
        'rights': {'mode': 'owner'},
        'status': {...instance.status.toJson(), 'sessionId': 'session-b'},
      });
      await tester.pump();
      expect(find.text('排队消息'), findsNothing);
      expect(find.text('排队中的请求'), findsNothing);
    },
  );

  testWidgets('top-right menu switches the active session prompt preset', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'promptPreset': 'default',
        'promptPresets': ['default', 'creative'],
      },
    );

    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('提示词预设 · default'));
    await tester.pumpAndSettle();
    expect(find.text('切换提示词预设'), findsOneWidget);
    expect(find.text('default'), findsOneWidget);
    expect(find.text('creative'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('prompt-preset-creative')));
    await tester.pumpAndSettle();

    expect(client.actions.last, {
      'kind': 'prompt_preset',
      'preset': 'creative',
    });
    client.deliver({'type': 'delta', 'seq': 2, 'promptPreset': 'creative'});
    await tester.pump();
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    expect(find.text('提示词预设 · creative'), findsOneWidget);
  });

  testWidgets(
    'model selection offers the new model effort as an optional step',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {
          'models': ['provider/model-a', 'provider/model-b'],
          'efforts': ['low'],
          'status': {
            ...instance.status.toJson(),
            'model': 'provider/model-a',
            'effort': 'low',
          },
        },
        disableAnimations: true,
      );
      client.onAction = (action, sessionId) {
        if (action['kind'] != 'model') return;
        client.deliver({
          'type': 'delta',
          'seq': 2,
          'status': {
            ...instance.status.toJson(),
            'sessionId': sessionId,
            'model': action['model'],
            'effort': 'low',
          },
          'efforts': ['medium', 'high'],
        });
      };

      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('session-command-search')),
        '/model',
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('session-command-model')));
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('model-choice-provider/model-b')),
      );
      await tester.pumpAndSettle();

      expect(find.text('选择可选工作量'), findsOneWidget);
      expect(find.byKey(const ValueKey('model-effort-skip')), findsOneWidget);
      expect(find.byKey(const ValueKey('effort-choice-high')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('effort-choice-high')));
      await tester.pumpAndSettle();

      expect(client.actions, [
        {'kind': 'model', 'model': 'provider/model-b'},
        {'kind': 'effort', 'effort': 'high'},
      ]);
    },
  );

  testWidgets(
    'composer text and selection survive leaving and reopening a session',
    (tester) async {
      final client = await openChat(tester, []);
      final app = tester.widget<SessionPage>(find.byType(SessionPage)).app;
      final composer = tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!;
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        '你好草稿',
      );
      composer.selection = const TextSelection.collapsed(offset: 2);
      await tester.pump();

      client.deliver({
        'type': 'snapshot',
        'seq': 2,
        'sessionId': 'session-b',
        'status': {...instance.status.toJson(), 'sessionId': 'session-b'},
        'blocks': const [],
        'rights': {'mode': 'owner'},
      });
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        '',
      );
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        '另一会话草稿',
      );
      final secondComposer = tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!;
      secondComposer.selection = const TextSelection.collapsed(offset: 3);
      await tester.pump();

      client.deliver({
        'type': 'snapshot',
        'seq': 3,
        'sessionId': 'session',
        'status': instance.status.toJson(),
        'blocks': const [],
        'rights': {'mode': 'owner'},
      });
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .value,
        const TextEditingValue(
          text: '你好草稿',
          selection: TextSelection.collapsed(offset: 2),
        ),
      );
      client.deliver({
        'type': 'snapshot',
        'seq': 4,
        'sessionId': 'session-b',
        'status': {...instance.status.toJson(), 'sessionId': 'session-b'},
        'blocks': const [],
        'rights': {'mode': 'owner'},
      });
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .value,
        const TextEditingValue(
          text: '另一会话草稿',
          selection: TextSelection.collapsed(offset: 3),
        ),
      );
      client.deliver({
        'type': 'snapshot',
        'seq': 5,
        'sessionId': 'session',
        'status': instance.status.toJson(),
        'blocks': const [],
        'rights': {'mode': 'owner'},
      });
      await tester.pumpAndSettle();

      final navigator = tester.state<NavigatorState>(
        find.byType(Navigator).first,
      );
      unawaited(
        navigator.pushReplacement<void, void>(
          MaterialPageRoute<void>(builder: (_) => const SizedBox.shrink()),
        ),
      );
      await tester.pumpAndSettle();
      unawaited(
        navigator.push<void>(
          MaterialPageRoute<void>(
            builder: (_) => SessionPage(
              app: app,
              instance: instance,
              initialSessionId: 'session',
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      client.deliver({
        'type': 'snapshot',
        'seq': 6,
        'sessionId': 'session',
        'status': instance.status.toJson(),
        'blocks': const [],
        'rights': {'mode': 'owner'},
      });
      await tester.pumpAndSettle();

      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .value,
        const TextEditingValue(
          text: '你好草稿',
          selection: TextSelection.collapsed(offset: 2),
        ),
      );
    },
  );

  testWidgets('drafts are isolated by account and instance', (tester) async {
    final client = await openChat(tester, []);
    final app = tester.widget<SessionPage>(find.byType(SessionPage)).app;
    const secondInstance = RemoteInstance(
      instanceId: 'other-instance',
      computerId: 'other-computer',
      computerLabel: '另一台电脑',
      ownerId: 'owner',
      ownerName: '小林',
      online: true,
      status: InstanceStatus(
        sessionId: 'session',
        project: '/other-project',
        title: '另一项目',
        state: InstanceState.idle,
      ),
    );
    var seq = 1;

    Future<void> reopen({
      required String identityId,
      required RemoteInstance pageInstance,
    }) async {
      app.identityId = identityId;
      final navigator = tester.state<NavigatorState>(
        find.byType(Navigator).first,
      );
      unawaited(
        navigator.pushReplacement<void, void>(
          MaterialPageRoute<void>(builder: (_) => const SizedBox.shrink()),
        ),
      );
      await tester.pumpAndSettle();
      unawaited(
        navigator.push<void>(
          MaterialPageRoute<void>(
            builder: (_) => SessionPage(
              app: app,
              instance: pageInstance,
              initialSessionId: 'session',
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      client.deliver({
        'type': 'snapshot',
        'seq': ++seq,
        'sessionId': 'session',
        'status': pageInstance.status.toJson(),
        'blocks': const [],
        'rights': {'mode': 'owner'},
      }, instanceId: pageInstance.instanceId);
      await tester.pumpAndSettle();
    }

    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '甲账号草稿',
    );
    await reopen(identityId: 'other-account', pageInstance: instance);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '',
    );
    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '乙账号草稿',
    );
    await reopen(identityId: 'other-account', pageInstance: secondInstance);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '',
    );
    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '乙账号另一设备草稿',
    );
    await reopen(identityId: 'other-account', pageInstance: instance);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '乙账号草稿',
    );
    await reopen(identityId: 'owner', pageInstance: instance);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '甲账号草稿',
    );
  });

  testWidgets(
    'successful send clears unchanged text and failure preserves it',
    (tester) async {
      final client = await openChat(tester, []);
      final composerFinder = find.byKey(const ValueKey('session-composer'));
      await tester.enterText(composerFinder, '发送成功后清空');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();
      expect(client.actions.single['text'], '发送成功后清空');
      expect(tester.widget<TextField>(composerFinder).controller!.text, '');
      expect(tester.testTextInput.isVisible, isFalse);

      client.sending = Completer<void>();
      await tester.enterText(composerFinder, '先发出的内容');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      final unrelatedFocus = FocusNode();
      final unrelatedController = TextEditingController();
      final unrelatedInput = OverlayEntry(
        builder: (_) => Positioned(
          top: 16,
          right: 16,
          width: 220,
          child: Material(
            child: TextField(
              key: const ValueKey('unrelated-input'),
              controller: unrelatedController,
              focusNode: unrelatedFocus,
            ),
          ),
        ),
      );
      Overlay.of(tester.element(composerFinder)).insert(unrelatedInput);
      await tester.pump();
      await tester.enterText(
        find.byKey(const ValueKey('unrelated-input')),
        '延迟期间的新输入',
      );
      client.sending!.complete();
      await tester.pumpAndSettle();
      expect(unrelatedController.text, '延迟期间的新输入');
      expect(unrelatedFocus.hasFocus, isTrue);
      expect(tester.testTextInput.isVisible, isTrue);
      unrelatedInput.remove();
      unrelatedFocus.dispose();
      unrelatedController.dispose();
      await tester.pump();

      client.sending = Completer<void>();
      final composer = tester.widget<TextField>(composerFinder).controller!;
      await tester.enterText(composerFinder, '只移动光标后仍应清空');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      composer.selection = const TextSelection.collapsed(offset: 2);
      client.sending!.complete();
      await tester.pumpAndSettle();
      expect(composer.text, '');
      expect(tester.testTextInput.isVisible, isFalse);

      client.sending = Completer<void>();
      await tester.enterText(composerFinder, '失败时保留');
      await tester.pump();
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      client.sending!.completeError(StateError('模拟发送失败'));
      await tester.pumpAndSettle();
      expect(composer.text, '失败时保留');
      expect(find.textContaining('模拟发送失败'), findsOneWidget);
      expect(tester.testTextInput.isVisible, isTrue);
    },
  );

  testWidgets(
    'consecutive remote user messages show only their own usernames and hide old sender cards',
    (tester) async {
      await openChat(tester, [
        {...message(0, '系统状态已同步', kind: 'system'), 'sender': 'system-monitor'},
        {
          ...message(1, '第一位用户的消息', kind: 'user'),
          'sender': 'alice',
          'title': 'User',
        },
        {
          ...message(
            2,
            'Remote ask requested by alice (device phone)',
            kind: 'system',
          ),
          'sender': 'alice',
        },
        {
          ...message(3, '第二位用户的消息', kind: 'user'),
          'sender': 'bob',
          'title': 'User',
        },
        {
          ...message(
            4,
            'Remote new session requested by bob (device tablet)',
            kind: 'system',
          ),
          'sender': 'bob',
        },
      ]);

      expect(find.text('系统状态已同步'), findsOneWidget);
      expect(find.text('system-monitor'), findsOneWidget);
      expect(find.text('alice'), findsOneWidget);
      expect(find.text('bob'), findsOneWidget);
      expect(find.text('第一位用户的消息'), findsOneWidget);
      expect(find.text('第二位用户的消息'), findsOneWidget);
      expect(find.text('alice · User'), findsNothing);
      expect(find.text('bob · User'), findsNothing);
      expect(
        find.text('Remote ask requested by alice (device phone)'),
        findsNothing,
      );
      expect(
        find.text('Remote new session requested by bob (device tablet)'),
        findsNothing,
      );
      expect(
        tester.getTopLeft(find.text('alice')).dy,
        lessThan(tester.getTopLeft(find.text('第一位用户的消息')).dy),
      );
      expect(
        tester.getTopLeft(find.text('bob')).dy,
        lessThan(tester.getTopLeft(find.text('第二位用户的消息')).dy),
      );
      expect(
        tester.getBottomLeft(find.text('第二位用户的消息')).dy,
        lessThan(tester.getBottomLeft(find.byType(CustomScrollView)).dy),
      );
    },
  );

  testWidgets(
    'local user messages show the displayed computer owner, not the viewer',
    (tester) async {
      await openChat(
        tester,
        [
          {...message(0, '桌面输入一', kind: 'user'), 'title': 'User'},
          {...message(1, '桌面输入二', kind: 'user'), 'title': 'User'},
          {
            ...message(2, '远程输入', kind: 'user'),
            'sender': 'remote-guest',
            'title': 'User',
          },
        ],
        identityId: 'viewer',
        displayName: '旁观者',
        displayedInstance: instanceWithOwnerName('小林'),
      );

      expect(find.text('小林'), findsNWidgets(2));
      expect(find.text('remote-guest'), findsOneWidget);
      expect(find.text('旁观者'), findsNothing);
      expect(find.text('User'), findsNothing);
      expect(find.text('桌面输入一'), findsOneWidget);
      expect(find.text('桌面输入二'), findsOneWidget);
      expect(find.text('远程输入'), findsOneWidget);
    },
  );

  testWidgets('local user without a known owner stays unlabeled', (
    tester,
  ) async {
    await openChat(
      tester,
      [
        {...message(0, '桌面输入', kind: 'user'), 'title': 'User'},
      ],
      identityId: 'viewer',
      displayName: '旁观者',
      displayedInstance: instanceWithOwnerName('  '),
    );

    expect(find.text('桌面输入'), findsOneWidget);
    expect(find.text('小林'), findsNothing);
    expect(find.text('旁观者'), findsNothing);
    expect(find.text('User'), findsNothing);
  });

  testWidgets(
    'Markdown uses bundled Nerd glyphs without replacing emoji, CJK, or code',
    (tester) async {
      const monitor = '\u{f0379}';
      const keycapOne = '1\u{fe0f}\u{20e3}';
      const sample =
          '**$monitor cryptocho · 来自手机**\n\n中文 😀 $keycapOne `const answer = 42;`';
      await openChat(tester, [message(0, sample)], size: const Size(640, 844));

      EditableText markdownText(bool Function(EditableText) predicate) {
        final finder = find.byWidgetPredicate(
          (widget) => widget is EditableText && predicate(widget),
        );
        expect(finder, findsOneWidget);
        return tester.widget<EditableText>(finder);
      }

      RenderEditable renderEditable(EditableText widget) {
        RenderEditable? found;
        void visit(RenderObject renderObject) {
          if (renderObject is RenderEditable) {
            found = renderObject;
            return;
          }
          renderObject.visitChildren((child) {
            if (found == null) visit(child);
          });
        }

        visit(tester.renderObject<RenderObject>(find.byWidget(widget)));
        return found!;
      }

      bool hasFallbackFor(EditableText widget, String value) {
        bool visit(InlineSpan? span, TextStyle? parentStyle) {
          if (span is! TextSpan) return false;
          final style = parentStyle?.merge(span.style) ?? span.style;
          if (span.text?.contains(value) == true &&
              style?.fontFamilyFallback?.contains('OmpTitle') == true) {
            return true;
          }
          return span.children?.any((child) => visit(child, style)) ?? false;
        }

        return visit(renderEditable(widget).text, widget.style);
      }

      final symbolText = markdownText(
        (widget) => widget.controller.text.contains('$monitor cryptocho'),
      );
      expect(hasFallbackFor(symbolText, monitor), isTrue);
      expect(symbolText.style.fontFamily, isNot('OmpTitle'));
      final ordinaryText = markdownText(
        (widget) => widget.controller.text.startsWith('中文'),
      );
      expect(ordinaryText.controller.text, contains('😀 $keycapOne'));
      expect(ordinaryText.controller.text, contains('const answer = 42;'));
      expect(ordinaryText.style.fontFamily, isNot('OmpTitle'));
      expect(hasFallbackFor(ordinaryText, '中文'), isTrue);
      expect(hasFallbackFor(ordinaryText, keycapOne), isTrue);
      expect(hasFallbackFor(ordinaryText, 'const answer = 42;'), isTrue);
      bool hasMonospaceCode(InlineSpan? span) {
        if (span is! TextSpan) return false;
        if (span.text?.contains('const answer = 42;') == true &&
            span.style?.fontFamily == 'monospace') {
          return true;
        }
        return span.children?.any(hasMonospaceCode) ?? false;
      }

      expect(hasMonospaceCode(renderEditable(ordinaryText).text), isTrue);
      await tester.pumpAndSettle();
    },
  );

  testWidgets(
    'long assistant text hydrates into one complete Markdown message',
    (tester) async {
      final fullText = '**开头**\n\n${'中' * 2731}\n\n**结尾标记**';
      final bytes = utf8.encode(fullText);
      var prefixEnd = 8 * 1024;
      while (prefixEnd < bytes.length && (bytes[prefixEnd] & 0xc0) == 0x80) {
        prefixEnd--;
      }
      final prefix = utf8.decode(bytes.sublist(0, prefixEnd));
      final client = await openChat(
        tester,
        [
          {
            'blockId': 'long-assistant',
            'kind': 'assistant',
            'text': prefix,
            'textBytes': bytes.length,
          },
        ],
        blockTextResponses: {'long-assistant\u0000text': fullText},
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      final rendered = find.byWidgetPredicate(
        (widget) =>
            widget is EditableText && widget.controller.text.contains('中中中'),
      );
      expect(rendered, findsOneWidget);
      expect(tester.widget<EditableText>(rendered).controller.text, '中' * 2731);
      expect(
        find.byWidgetPredicate(
          (widget) =>
              widget is EditableText && widget.controller.text.contains('结尾标记'),
        ),
        findsOneWidget,
      );
      expect(find.textContaining('[output truncated]'), findsNothing);
      expect(client.blockTextRequests, hasLength(1));
      expect(client.blockTextRequests.single['blockId'], 'long-assistant');
    },
  );

  testWidgets('failed full text loading stays visible and can be retried', (
    tester,
  ) async {
    const prefix = '已收到的正文';
    const fullText = '$prefix\n\n续取成功后的结尾';
    final client = await openChat(tester, [
      {...message(1, prefix), 'textBytes': utf8.encode(fullText).length},
    ]);
    await tester.pumpAndSettle();
    final retry = find.text('完整正文加载失败 · 重试');
    expect(retry, findsOneWidget);
    expect(find.text(prefix), findsOneWidget);
    expect(find.text('续取成功后的结尾'), findsNothing);

    client.blockTextResponses['1\u0000text'] = fullText;
    await tester.tap(retry);
    await tester.pumpAndSettle();
    expect(retry, findsNothing);
    expect(find.text('续取成功后的结尾'), findsOneWidget);
    expect(client.blockTextRequests, hasLength(2));
  });

  testWidgets('Chinese markdown text matches conversation colors', (
    tester,
  ) async {
    await openChat(tester, [
      message(0, '普通正文\n\n> 引用正文\n\n| 字段 | 说明 |\n| --- | --- |\n| 状态 | 已完成 |'),
    ]);

    EditableText renderedText(String text) {
      final finder = find.byWidgetPredicate(
        (widget) => widget is EditableText && widget.controller.text == text,
      );
      expect(finder, findsOneWidget);
      return tester.widget<EditableText>(finder);
    }

    final paragraph = renderedText('普通正文');
    final quote = renderedText('引用正文');
    final header = renderedText('字段');
    final cell = renderedText('状态');
    expect(paragraph.style.color, Mocha.text);
    expect(quote.style.color, Mocha.text);
    expect(header.style.color, Mocha.text);
    expect(header.style.fontWeight, FontWeight.w600);
    expect(cell.style.color, Mocha.text);
  });

  testWidgets('Markdown list markers match conversation colors', (
    tester,
  ) async {
    await openChat(tester, [
      message(0, '- 无序条目\n\n1. 有序条目\n\n- [ ] 待处理\n- [x] 已完成'),
    ]);

    void expectTextMarkers(String marker, int count, Color color) {
      final markers = find.byWidgetPredicate(
        (widget) => widget is Text && widget.data == marker,
      );
      expect(markers, findsNWidgets(count));
      for (final element in markers.evaluate()) {
        expect((element.widget as Text).style?.color, color);
      }
    }

    void expectCheckboxes(IconData icon, int count, Color color) {
      final checkboxes = find.byWidgetPredicate(
        (widget) =>
            widget is Icon && widget.icon == icon && widget.color == color,
      );
      expect(checkboxes, findsNWidgets(count));
    }

    expectTextMarkers('•', 1, Mocha.text);
    expectTextMarkers('1.', 1, Mocha.text);
    expectCheckboxes(Icons.check_box_outline_blank, 1, Mocha.text);
    expectCheckboxes(Icons.check_box, 1, Mocha.text);
  });

  testWidgets('subdued Markdown list markers use muted color', (tester) async {
    await openChat(tester, [
      message(0, '- 系统无序条目\n\n1. 系统有序条目\n\n  - 系统嵌套条目', kind: 'system'),
    ]);

    void expectTextMarkers(String marker, int count) {
      final markers = find.byWidgetPredicate(
        (widget) => widget is Text && widget.data == marker,
      );
      expect(markers, findsNWidgets(count));
      for (final element in markers.evaluate()) {
        expect((element.widget as Text).style?.color, Mocha.muted);
      }
    }

    expectTextMarkers('•', 2);
    expectTextMarkers('1.', 1);
  });

  testWidgets('Agent Hub renders selectable markdown in the root overlay', (
    tester,
  ) async {
    final result =
        '''
**普通结果段落**，用于确认文字可见。

${List.filled(18, '这是一段较长的合成结果，用于检查 Agent Hub 内容滚动。').join()}

尾部标记。

```dart
const answer = 42;
```
''';
    await openChat(
      tester,
      const [],
      size: const Size(1080, 2400),
      devicePixelRatio: 3,
      agents: [agent('long-result', result: result)],
    );

    await tester.tap(find.byTooltip('Agent Hub、TODO 与 Goal'));
    await tester.pumpAndSettle();
    expect(find.text('Agent Hub'), findsOneWidget);
    await tester.tap(find.text('long-result'));
    await tester.pumpAndSettle();

    expect(find.textContaining('普通结果段落'), findsOneWidget);
    expect(find.text('dart'), findsOneWidget);
    await tester.ensureVisible(find.textContaining('尾部标记'));
    await tester.pumpAndSettle();
    expect(find.textContaining('尾部标记'), findsOneWidget);

    await tester.ensureVisible(find.textContaining('普通结果段落'));
    await tester.pumpAndSettle();
    await tester.longPress(find.textContaining('普通结果段落'));
    await tester.pumpAndSettle();
    expect(find.text('复制'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'empty agent results stay empty and error results remain readable',
    (tester) async {
      await openChat(
        tester,
        const [],
        agents: [
          agent('empty-result', title: 'empty', result: ''),
          agent(
            'failed-result',
            title: 'failed',
            status: 'error',
            result: '**失败结果可见**',
          ),
        ],
      );

      await tester.tap(find.byTooltip('Agent Hub、TODO 与 Goal'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('empty-result'));
      await tester.pumpAndSettle();
      expect(find.text('失败结果可见'), findsNothing);
      expect(tester.takeException(), isNull);

      await tester.tap(find.text('failed-result'));
      await tester.pumpAndSettle();
      expect(find.text('失败结果可见'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('running-subagent strip opens its agent expanded in Agent Hub', (
    tester,
  ) async {
    await openChat(
      tester,
      const [],
      agents: [
        agent('active-result', title: 'running-agent', result: '当前正在生成的合成结果。'),
      ],
    );

    await tester.tap(find.text('1 个子 Agent 正在运行'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('active-result'));
    await tester.pumpAndSettle();

    expect(find.text('Agent Hub'), findsOneWidget);
    expect(find.text('当前正在生成的合成结果。'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'Agent Hub shows unique names, model effort and current tool intent',
    (tester) async {
      await openChat(
        tester,
        const [],
        size: const Size(320, 800),
        agents: [
          agent(
            'task-name-1',
            title: 'task',
            name: 'task-name-1',
            role: 'task',
            model: 'sonnet',
            effort: 'high',
            tool: 'read',
            intent: '读取中文配置并核对设置',
          ),
          agent(
            'task-name-2',
            title: 'task',
            name: 'task-name-2',
            role: 'task',
            model: 'sonnet',
            effort: 'low',
            tool: 'grep',
            intent: '搜索窄屏布局',
          ),
          agent(
            'task-name-3',
            title: 'task',
            status: 'idle',
            tool: 'task',
            intent: '旧工具工作不应继续显示',
          ),
        ],
      );

      await tester.tap(find.byTooltip('Agent Hub、TODO 与 Goal'));
      await tester.pumpAndSettle();

      expect(find.text('task-name-1'), findsOneWidget);
      expect(find.text('task-name-2'), findsOneWidget);
      expect(find.text('task-name-3'), findsOneWidget);
      expect(find.textContaining('类型：task'), findsNWidgets(3));
      expect(find.textContaining('sonnet · high'), findsOneWidget);
      expect(find.textContaining('read · 读取中文配置并核对设置'), findsOneWidget);
      expect(find.textContaining('旧工具工作不应继续显示'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets('tool activity distinguishes completion, timeout, and running', (
    tester,
  ) async {
    JsonMap tool(int id, String title, String state) => {
      ...message(id, '', kind: 'tool'),
      'title': title,
      'state': state,
      'summary': title == 'todo' ? '更新进度' : '等待子任务',
    };
    final client = await openChat(
      tester,
      [
        tool(1, 'todo', 'running'),
        tool(2, 'wait', 'running'),
        tool(3, 'wait', 'timeout'),
      ],
      snapshot: {
        'status': {...instance.status.toJson(), 'state': 'working'},
      },
    );
    expect(find.byType(CircularProgressIndicator), findsNWidgets(2));
    client.deliver({
      'type': 'delta',
      'seq': 2,
      'blocks': [tool(1, 'todo', 'done')],
    });
    await tester.pump();
    expect(find.bySemanticsLabel('todo，已完成，更新进度'), findsOneWidget);
    expect(find.bySemanticsLabel('wait，运行中，等待子任务'), findsOneWidget);
    expect(find.bySemanticsLabel('wait，已超时，等待子任务'), findsOneWidget);
    expect(find.byIcon(Icons.close_rounded), findsOneWidget);
    expect(find.byIcon(Icons.check_rounded), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    expect(find.text('TODO'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'read and wait result rows keep their output across deltas and restored snapshots',
    (tester) async {
      JsonMap tool(
        String id, {
        String? title,
        required String state,
        required String summary,
      }) => {
        'blockId': id,
        'kind': 'tool',
        'text': 'formatted history text',
        'title': ?title,
        'state': state,
        'summary': summary,
      };

      final read = tool(
        'read-result',
        title: 'read',
        state: 'done',
        summary: '读取完成：文件内容可见。',
      );
      final unnamedRead = tool(
        'unnamed-read-result',
        state: 'done',
        summary: '未命名结果：仍有有效读取内容。',
      );
      final wait = tool(
        'wait-result',
        title: 'wait',
        state: 'running',
        summary: '等待工作台提交回执。',
      );
      final client = await openChat(tester, [read, unnamedRead, wait]);

      expect(find.text('读取完成：文件内容可见。'), findsOneWidget);
      expect(find.text('未命名结果：仍有有效读取内容。'), findsOneWidget);
      expect(find.text('等待工作台提交回执。'), findsOneWidget);
      expect(find.text('工具'), findsOneWidget);

      client.deliver({
        'type': 'delta',
        'seq': 2,
        'blocks': [
          tool(
            'wait-result',
            title: 'wait',
            state: 'done',
            summary: '等待结束：工作台已提交回执。',
          ),
        ],
      });
      await tester.pump();
      expect(find.text('等待工作台已提交回执。'), findsNothing);
      expect(find.text('等待结束：工作台已提交回执。'), findsOneWidget);
      expect(find.bySemanticsLabel('wait，已完成，等待结束：工作台已提交回执。'), findsOneWidget);

      client.deliver({
        'type': 'snapshot',
        'seq': 3,
        'blocks': [read, unnamedRead, wait],
        'status': instance.status.toJson(),
        'rights': {'mode': 'owner'},
      });
      await tester.pump();
      expect(find.text('读取完成：文件内容可见。'), findsOneWidget);
      expect(find.text('未命名结果：仍有有效读取内容。'), findsOneWidget);
      expect(find.text('等待工作台提交回执。'), findsOneWidget);
      expect(find.text('等待结束：工作台已提交回执。'), findsNothing);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('session TODO shows live phases, resets on clear and switch', (
    tester,
  ) async {
    JsonMap item(int id, String phase, String status) => {
      'id': '$id',
      'phase': phase,
      'text': '事项 $id',
      'status': status,
    };
    final tasks = [
      item(1, '清理', 'completed'),
      item(2, '清理', 'abandoned'),
      item(3, '验证', 'pending'),
      item(4, '验证', 'in_progress'),
    ];
    final client = await openChat(
      tester,
      [message(1, '开始检查')],
      agents: [agent('active')],
      snapshot: {'todos': tasks},
    );
    final title = find.text('TODO');
    expect(
      tester.getTopLeft(title).dy,
      lessThan(tester.getTopLeft(find.text('1 个子 Agent 正在运行')).dy),
    );
    expect(find.text('2/4'), findsOneWidget);
    expect(find.text('事项 4'), findsOneWidget);
    expect(find.text('事项 3'), findsNothing);
    await tester.tap(title);
    await tester.pump();
    for (final label in ['清理', '2/2', '验证', '0/2', '事项 1', '事项 3']) {
      expect(find.text(label), findsOneWidget);
    }
    for (final label in ['已完成', '已放弃', '待办', '进行中']) {
      expect(find.bySemanticsLabel(RegExp(label)), findsOneWidget);
    }
    client.deliver({
      'type': 'delta',
      'seq': 2,
      'todos': [...tasks.take(3), item(4, '验证', 'completed')],
    });
    await tester.pump();
    expect(find.text('3/4'), findsOneWidget);
    expect(find.text('1/2'), findsOneWidget);
    await tester.tap(title);
    await tester.pump();
    expect(find.text('事项 3'), findsOneWidget);
    expect(find.text('事项 4'), findsNothing);
    await tester.tap(title);
    await tester.pump();
    client.deliver({'type': 'delta', 'seq': 3, 'todos': []});
    await tester.pump();
    expect(title, findsNothing);
    client.deliver({'type': 'delta', 'seq': 4, 'todos': tasks});
    await tester.pump();
    expect(find.text('清理'), findsNothing);
    await tester.tap(title);
    await tester.pump();
    client.deliver({
      'type': 'snapshot',
      'sessionId': 'next',
      'seq': 1,
      'status': {...instance.status.toJson(), 'sessionId': 'next'},
      'rights': {'mode': 'owner'},
      'todos': [
        {'id': '1', 'text': '旧版: 保留原文', 'status': 'pending'},
        {'id': '2', 'text': '下一项', 'status': 'pending'},
      ],
    });
    client.deliver({'type': 'delta', 'seq': 2, 'todos': tasks});
    await tester.pump();
    expect(find.text('清理'), findsNothing);
    expect(find.text('旧版: 保留原文'), findsOneWidget);
    expect(find.text('下一项'), findsNothing);
    await tester.tap(title);
    await tester.pump();
    expect(find.text('下一项'), findsOneWidget);
  });

  testWidgets('long TODO scrolls independently and leaves room for typing', (
    tester,
  ) async {
    final label = '在窄屏验证输入法与中文换行' * 6;
    await openChat(
      tester,
      [message(1, '最新消息')],
      size: const Size(320, 640),
      agents: [for (var i = 0; i < 5; i++) agent('$i', title: '子任务 $i')],
      snapshot: {
        'status': {...instance.status.toJson(), 'model': '示例模型'},
        'todos': [
          for (var i = 0; i < 40; i++)
            {
              'id': '$i',
              'phase': label,
              'text': '$i $label',
              'status': 'pending',
            },
        ],
      },
    );
    final title = find.text('TODO');
    final agents = find.text('5 个子 Agent 正在运行');
    await tester.tap(title);
    await tester.pump();
    await tester.drag(find.text('0 $label'), const Offset(0, -1000));
    await tester.pumpAndSettle();
    expect(find.text('39 $label').hitTestable(), findsOneWidget);
    await tester.tap(agents);
    await tester.pumpAndSettle();
    expect(find.text('0').hitTestable(), findsOneWidget);
    expect(find.text('最新消息').hitTestable(), findsOneWidget);
    final composer = find.byKey(const ValueKey('session-composer'));
    await tester.enterText(composer, '输入草稿\n第二行\n第三行');
    tester.view.viewInsets = const FakeViewPadding(bottom: 280);
    await tester.pumpAndSettle();
    expect(find.text('0 $label'), findsOneWidget);
    expect(find.text('0'), findsNothing);
    expect(find.text('最新消息').hitTestable(), findsOneWidget);
    await tester.enterText(composer, '保留草稿');
    await tester.tap(title);
    await tester.pumpAndSettle();
    expect(find.text(label).hitTestable(), findsOneWidget);
    await tester.tap(agents);
    await tester.pumpAndSettle();
    expect(find.text(label), findsNothing);
    expect(find.text('0').hitTestable(), findsOneWidget);
    expect(find.text('保留草稿'), findsOneWidget);
    expect(tester.getBottomLeft(composer).dy, lessThanOrEqualTo(360));
    expect(tester.takeException(), isNull);
  });

  testWidgets('streamed assistant and tool blocks keep their mixed order', (
    tester,
  ) async {
    final client = await openChat(tester, [
      {
        'blockId': 'assistant-part-1',
        'kind': 'assistant',
        'sender': 'assistant',
        'text': '序首片段',
      },
      {
        'blockId': 'tool-stable',
        'kind': 'tool',
        'title': 'task',
        'state': 'running',
        'text': '',
      },
    ]);
    client.deliver({
      'type': 'delta',
      'seq': 2,
      'blocks': [
        {
          'blockId': 'tool-stable',
          'kind': 'tool',
          'title': 'task',
          'state': 'done',
          'text': '合成工具结果',
        },
        {
          'blockId': 'assistant-part-2',
          'kind': 'assistant',
          'sender': 'assistant',
          'text': '序尾片段',
        },
      ],
    });
    await tester.pumpAndSettle();

    final firstY = tester.getTopLeft(find.text('序首片段')).dy;
    final toolY = tester.getTopLeft(find.text('task')).dy;
    final lastY = tester.getTopLeft(find.text('序尾片段')).dy;
    expect(firstY, lessThan(toolY));
    expect(toolY, lessThan(lastY));
    expect(tester.takeException(), isNull);
  });

  testWidgets('a long tool run keeps prose, failures and live calls in order', (
    tester,
  ) async {
    JsonMap call(int index, String state) => {
      ...message(index, '任务结果 $index', kind: 'tool'),
      'title': 'read',
      if (index != 1) 'state': state,
      'intent': '读取 src/任务$index.ts',
      'summary': '旧输出摘要 $index',
    };
    final client = await openChat(
      tester,
      [
        message(0, '开始核对队列'),
        for (var i = 1; i <= 14; i++)
          call(i, switch (i) {
            2 => 'error',
            5 => 'running',
            _ => 'done',
          }),
        message(15, '我再检查一次。'),
        call(16, 'done'),
      ],
      snapshot: {
        'rewindPoints': [
          for (final index in [1, 2])
            {
              'blockId': '$index',
              'pointId': 'point-$index',
              'preview': '第 $index 次调用',
              'targetKind': 'tool',
              'navigable': true,
            },
        ],
      },
    );
    expect(find.text('14 次工具调用'), findsOneWidget);
    expect(find.text('再显示 9 条'), findsOneWidget);
    expect(find.text('读取 src/任务1.ts'), findsNothing);
    expect(find.textContaining('任务结果'), findsNothing);
    expect(find.bySemanticsLabel('read，失败，读取 src/任务2.ts'), findsOneWidget);
    expect(find.bySemanticsLabel('read，运行中，读取 src/任务5.ts'), findsOneWidget);
    final order = [
      '开始核对队列',
      for (final i in [2, 5, 12, 13, 14]) '读取 src/任务$i.ts',
      '我再检查一次。',
      '读取 src/任务16.ts',
    ].map((text) => tester.getTopLeft(find.text(text)).dy).toList();
    expect(order, orderedEquals([...order]..sort()));

    await tester.tap(find.text('读取 src/任务5.ts'));
    await tester.pump();
    expect(find.text('任务结果 5'), findsNothing);
    expect(find.text('旧输出摘要 5'), findsNothing);
    client.deliver({
      'type': 'delta',
      'seq': 2,
      'blocks': [call(5, 'done')],
    });
    await tester.pumpAndSettle();
    expect(find.text('任务结果 5'), findsNothing);
    expect(find.byTooltip('跳到最新'), findsNothing);
    await tester.tap(find.text('再显示 10 条'));
    await tester.pumpAndSettle();
    expect(find.text('收起'), findsOneWidget);
    await tester.longPress(find.text('读取 src/任务1.ts'));
    await tester.pumpAndSettle();
    expect(find.text('第 1 次调用'), findsOneWidget);
    expect(find.text('第 2 次调用'), findsNothing);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    await tester.tap(find.text('读取 src/任务1.ts'));
    await tester.pumpAndSettle();
    expect(find.text('任务结果 1'), findsNothing);
    await tester.tap(find.text('收起'));
    await tester.pumpAndSettle();
    expect(find.text('读取 src/任务1.ts'), findsNothing);
    expect(find.text('读取 src/任务2.ts'), findsOneWidget);
  });

  testWidgets(
    'tool intents are visible by default and tapping rows never reveals output',
    (tester) async {
      const calls = [
        (title: 'read', intent: '检查项目配置文件'),
        (title: 'bash', intent: '运行指定测试'),
        (title: 'eval', intent: '解析工具返回结果'),
        (title: 'task', intent: '等待后台任务完成'),
        (title: 'custom', intent: '确认页面显示内容'),
      ];
      await openChat(tester, [
        for (var index = 0; index < calls.length; index++)
          {
            ...message(index, '未格式化的工具输出 ${calls[index].title}', kind: 'tool'),
            'title': calls[index].title,
            'intent': calls[index].intent,
            'summary': '旧输出摘要 ${calls[index].title}',
            'state': 'done',
          },
      ], size: const Size(320, 640));

      expect(find.text(calls.last.intent).hitTestable(), findsOneWidget);
      expect(find.textContaining('未格式化的工具输出'), findsNothing);
      expect(find.textContaining('旧输出摘要'), findsNothing);
      expect(find.textContaining('输出'), findsNothing);
      expect(find.text('查看详情'), findsNothing);
      expect(find.byIcon(Icons.keyboard_arrow_right), findsNothing);

      for (final call in calls) {
        await tester.ensureVisible(find.text(call.title));
        await tester.tap(find.text(call.title));
        await tester.pumpAndSettle();
        expect(find.textContaining('未格式化的工具输出'), findsNothing);
        expect(find.textContaining('旧输出摘要'), findsNothing);
        expect(find.text('查看详情'), findsNothing);
      }
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('clears stale session content when the instance goes offline', (
    tester,
  ) async {
    final client = await openChat(tester, [message(1, '旧会话内容必须移除')]);
    expect(find.text('旧会话内容必须移除'), findsOneWidget);

    client.removeInstance();
    await tester.pumpAndSettle();

    expect(find.text('旧会话内容必须移除'), findsNothing);
    expect(find.text('实例已离线'), findsOneWidget);
    expect(find.text('返回实例列表'), findsOneWidget);
  });

  testWidgets(
    'gallery multi-select appends to the draft and sends all images together',
    (tester) async {
      final directory = (await tester.runAsync(
        () => Directory.systemTemp.createTemp('omp-remote-picked-images-'),
      ))!;
      addTearDown(() async {
        await tester.runAsync(() => directory.delete(recursive: true));
      });
      final png = base64Decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZpUAAAAASUVORK5CYII=',
      );
      Future<String> writeImage(String name) async {
        final file = File('${directory.path}/$name.png');
        await tester.runAsync(() => file.writeAsBytes(png));
        return file.path;
      }

      final paths = [
        await writeImage('existing'),
        await writeImage('selected-one'),
        await writeImage('selected-two'),
      ];
      final picks = <List<String>>[
        [paths[0]],
        [paths[1], paths[2]],
      ];
      final calls = <MethodCall>[];
      const pickerChannel = MethodChannel('plugins.flutter.io/image_picker');
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        pickerChannel,
        (call) async {
          calls.add(call);
          if (call.method != 'pickMultiImage') {
            throw StateError('Unexpected image picker call: ${call.method}');
          }
          return picks.removeAt(0);
        },
      );
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          pickerChannel,
          null,
        ),
      );

      final client = await openChat(tester, []);
      Future<void> pickFromGallery() async {
        await openAttachmentSelection(tester, '从相册选择');
        for (var attempt = 0; attempt < 4; attempt++) {
          await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 50)),
          );
          await tester.pump();
        }
      }

      await pickFromGallery();
      expect(find.byTooltip('移除图片 1'), findsOneWidget);
      await pickFromGallery();
      expect(find.byTooltip('移除图片 1'), findsOneWidget);
      expect(find.byTooltip('移除图片 2'), findsOneWidget);
      expect(find.byTooltip('移除图片 3'), findsOneWidget);
      expect(calls.map((call) => call.arguments['limit']), [32, 31]);

      await tester.tap(find.byKey(const ValueKey('session-composer')));
      await tester.pump();
      expect(tester.testTextInput.isVisible, isTrue);
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      for (var attempt = 0; attempt < 20 && client.actions.isEmpty; attempt++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 50)),
        );
        await tester.pump();
      }

      expect(client.imageBegins.map((begin) => begin['name']), [
        '手机图片 1',
        '手机图片 2',
        '手机图片 3',
      ]);
      expect(client.actions, [
        {
          'kind': 'send',
          'text': '',
          'images': [
            {'transferId': 'transfer-0'},
            {'transferId': 'transfer-1'},
            {'transferId': 'transfer-2'},
          ],
        },
      ]);
      client.deliver({'type': 'ack', 'id': client.actionId, 'accepted': true});
      await tester.pumpAndSettle();
      expect(tester.testTextInput.isVisible, isFalse);
    },
  );

  testWidgets('short turns hug their own side and related bubbles stay close', (
    tester,
  ) async {
    await openChat(tester, [
      message(0, '准备好了'),
      message(1, '继续', kind: 'user'),
      message(2, '别忘了截图', kind: 'user'),
      message(3, '## assistant\n\n原文标题'),
    ]);
    final reply = tester.getRect(find.text('准备好了'));
    final outgoing = tester.getRect(find.text('继续'));
    final grouped = tester.getRect(find.text('别忘了截图'));
    expect(reply.right, lessThan(outgoing.left));
    expect(grouped.right, closeTo(outgoing.right, 1));
    expect(
      grouped.top - outgoing.bottom,
      lessThan(outgoing.top - reply.bottom),
    );
    expect(find.text('assistant'), findsOneWidget);
    await tester.longPress(find.text('准备好了'));
    await tester.pump();
    expect(
      tester
          .widget<EditableText>(find.text('准备好了'))
          .controller
          .selection
          .isCollapsed,
      isFalse,
    );
  });

  testWidgets(
    'tool rows do not reveal output; image attachments remain accessible',
    (tester) async {
      final client = await openChat(tester, [
        for (var i = 2; i <= 18; i++) message(i, '消息 $i'),
        {
          ...message(
            0,
            '```dart\nfinal x = 1;\n```\n\n${'结果\n\n' * 24}',
            kind: 'tool',
          ),
          'title': 'read',
          'attachments': [
            {
              'attachmentId': 'collapsed-tool-image',
              'name': '折叠工具截图.png',
              'mime': 'image/png',
              'size': 68,
            },
          ],
        },
        {
          ...message(1, '', kind: 'user'),
          'attachments': [
            {
              'attachmentId': 'image',
              'name': '界面截图.png',
              'mime': 'image/png',
              'size': 4096,
            },
          ],
        },
      ], size: const Size(320, 640));
      await tester.pumpAndSettle();
      expect(find.byTooltip('复制代码'), findsNothing);
      expect(find.text('折叠工具截图.png').hitTestable(), findsOneWidget);
      expect(find.text('界面截图.png').hitTestable(), findsOneWidget);
      expect(
        client.attachmentRequests,
        containsAll(['collapsed-tool-image', 'image']),
      );
      await tester.tap(find.text('read'));
      await tester.pumpAndSettle();
      expect(find.textContaining('结果'), findsNothing);
      expect(find.byTooltip('复制代码'), findsNothing);
      await tester.tap(find.text('折叠工具截图.png'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('关闭图片'), findsOneWidget);
      await tester.tap(find.byTooltip('关闭图片'));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('tool images stay visible when an old run is folded', (
    tester,
  ) async {
    final client = await openChat(tester, [
      for (var index = 0; index < 8; index++)
        {
          ...message(index, 'private tool output $index', kind: 'tool'),
          'title': index == 1 ? 'read' : 'grep',
          'state': 'done',
          if (index == 1)
            'attachments': [
              {'attachmentId': 'read-image-1', 'mime': 'image/png', 'size': 68},
              {'attachmentId': 'read-image-2', 'mime': 'image/png', 'size': 68},
            ],
        },
    ], size: const Size(360, 720));
    await tester.pumpAndSettle();

    expect(find.text('private tool output 1'), findsNothing);
    expect(find.text('read'), findsOneWidget);
    expect(find.text('查看图片'), findsNWidgets(2));
    expect(
      client.attachmentRequests,
      containsAll(['read-image-1', 'read-image-2']),
    );

    await tester.tap(find.text('查看图片').first);
    await tester.pumpAndSettle();
    expect(find.byTooltip('关闭图片'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'a 20:9 image opens full screen, zooms and pans, and closes with back',
    (tester) async {
      const screenSize = Size(432, 960);
      final savedImages = <List<int>>[];
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        saveImageChannel,
        (call) async {
          expect(call.method, 'saveImage');
          savedImages.add(
            List<int>.from(
              (call.arguments as Map<Object?, Object?>)['bytes']! as List,
            ),
          );
          return null;
        },
      );
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          saveImageChannel,
          null,
        ),
      );
      final client = await openChat(
        tester,
        [],
        size: screenSize,
        viewPadding: const FakeViewPadding(top: 24, bottom: 24),
      );
      client.deliver({
        'type': 'delta',
        'seq': 2,
        'blocks': [
          {
            ...message(1, '这张图', kind: 'user'),
            'attachments': [
              {
                'attachmentId': 'image',
                'name': '手机截图.png',
                'mime': 'image/png',
                'size': 68,
              },
            ],
          },
        ],
      });
      await tester.pump();
      await tester.pumpAndSettle();

      final thumbnail = find.byType(Image);
      expect(thumbnail, findsOneWidget);
      final provider = tester.widget<Image>(thumbnail).image;
      expect(provider, isA<ResizeImage>());
      expect((provider as ResizeImage).imageProvider, isA<MemoryImage>());
      expect(client.attachmentRequests, ['image']);

      await tester.tap(thumbnail);
      await tester.pumpAndSettle();
      expect(find.byTooltip('关闭图片'), findsOneWidget);
      expect(
        tester.getRect(find.byTooltip('关闭图片')).top,
        greaterThanOrEqualTo(24),
      );
      expect(find.byType(Image), findsOneWidget);
      expect(client.attachmentRequests, ['image']);
      expect(tester.getSize(find.byType(Scaffold).last), screenSize);
      final viewer = find.byType(InteractiveViewer);
      expect(viewer, findsOneWidget);
      final fullImage = tester.widget<Image>(find.byType(Image).last);
      expect(fullImage.fit, BoxFit.contain);
      final pixels = find.descendant(
        of: viewer,
        matching: find.byType(RawImage),
      );
      for (
        var frame = 0;
        frame < 100 && tester.widget<RawImage>(pixels).image == null;
        frame++
      ) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)),
        );
        await tester.pump();
      }
      expect(tester.widget<RawImage>(pixels).image, isNotNull);
      await tester.longPress(viewer);
      await tester.pumpAndSettle();
      expect(find.text('保存到手机'), findsOneWidget);
      expect(
        tester.getRect(find.text('保存到手机')).bottom,
        lessThanOrEqualTo(screenSize.height - 16),
      );
      await tester.tap(find.text('保存到手机'));
      await tester.pumpAndSettle();
      expect(find.text('图片已保存到手机'), findsOneWidget);
      expect(savedImages, hasLength(1));

      final viewerRect = tester.getRect(viewer);
      final center = viewerRect.center;
      final firstFinger = await tester.startGesture(
        center - const Offset(30, 0),
        pointer: 11,
      );
      final secondFinger = await tester.startGesture(
        center + const Offset(30, 0),
        pointer: 12,
      );
      await tester.pump();
      await firstFinger.moveTo(center - const Offset(70, 0));
      await secondFinger.moveTo(center + const Offset(70, 0));
      await tester.pump();
      await firstFinger.up();
      await secondFinger.up();
      await tester.pumpAndSettle();

      final transformFinder = find.descendant(
        of: viewer,
        matching: find.byType(Transform),
      );
      expect(
        tester.widget<Transform>(transformFinder).transform.getMaxScaleOnAxis(),
        greaterThan(1),
      );
      final beforePan = tester
          .widget<Transform>(transformFinder)
          .transform
          .storage[12];
      await tester.drag(viewer, const Offset(60, 30));
      await tester.pumpAndSettle();
      final afterPan = tester
          .widget<Transform>(transformFinder)
          .transform
          .storage[12];
      expect(afterPan, isNot(beforePan));

      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.byTooltip('关闭图片'), findsNothing);
      await tester.longPress(find.byType(Image).first);
      await tester.pumpAndSettle();
      expect(find.text('保存到手机'), findsOneWidget);
      expect(find.text('回退到这里'), findsOneWidget);
      expect(find.byTooltip('关闭图片'), findsNothing);
      await tester.tap(find.text('保存到手机'));
      await tester.pumpAndSettle();
      expect(find.text('图片已保存到手机'), findsOneWidget);
      expect(savedImages, hasLength(2));

      await tester.tap(find.byType(Image).first);
      await tester.pumpAndSettle();
      expect(find.byTooltip('关闭图片'), findsOneWidget);
      expect(client.attachmentRequests, ['image']);
      await tester.tap(find.byTooltip('关闭图片'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('关闭图片'), findsNothing);
    },
  );

  testWidgets('image save errors are shown to the user', (tester) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      saveImageChannel,
      (call) async => throw StateError('储存空间不足'),
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        saveImageChannel,
        null,
      ),
    );
    await openChat(tester, [
      {
        ...message(1, '', kind: 'user'),
        'attachments': [
          {'attachmentId': 'image', 'mime': 'image/png', 'size': 68},
        ],
      },
    ]);
    await tester.pumpAndSettle();

    await tester.longPress(find.byType(Image));
    await tester.pumpAndSettle();
    expect(find.text('保存到手机'), findsOneWidget);
    await tester.tap(find.text('保存到手机'));
    await tester.pumpAndSettle();
    expect(find.textContaining('保存失败：'), findsOneWidget);
  });

  testWidgets('thumbnail decode failure evicts bytes before retry', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [
        {
          ...message(1, '', kind: 'user'),
          'attachments': [
            {
              'attachmentId': 'invalid-image',
              'name': 'invalid.png',
              'mime': 'image/png',
              'size': 3,
            },
          ],
        },
      ],
      invalidAttachments: {'invalid-image'},
    );
    await tester.pumpAndSettle();
    expect(client.attachmentRequests, ['invalid-image']);
    expect(find.byIcon(Icons.refresh_rounded), findsOneWidget);

    client.invalidAttachments.remove('invalid-image');
    await tester.tap(find.byIcon(Icons.refresh_rounded));
    await tester.pumpAndSettle();
    expect(client.attachmentRequests, ['invalid-image', 'invalid-image']);
    expect(find.byTooltip('关闭图片'), findsOneWidget);
    await tester.tap(find.byTooltip('关闭图片'));
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.refresh_rounded), findsNothing);
    expect(find.byType(Image), findsOneWidget);
  });

  testWidgets('history image previews only load lazy sliver children', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [
        for (var index = 0; index < 60; index++)
          {
            ...message(index, '历史图片 $index', kind: 'user'),
            'attachments': [
              {
                'attachmentId': 'history-image-$index',
                'name': '$index.png',
                'mime': 'image/png',
                'size': 68,
              },
            ],
          },
      ],
      snapshot: {'before': 'page'},
    );
    await tester.pumpAndSettle();

    expect(client.attachmentRequests, isNotEmpty);
    expect(client.attachmentRequests.length, lessThan(60));
    expect(client.attachmentRequests, contains('history-image-59'));
  });

  testWidgets(
    'streaming, history prepends and jump-to-latest respect the reading position',
    (tester) async {
      final client = await openChat(
        tester,
        [for (var index = 0; index <= 45; index++) message(index, '消息 $index')],
        size: const Size(320, 640),
        snapshot: {'before': 'page'},
      );
      await tester.enterText(find.byType(TextField), '刚刚发送图片');
      tester.view.viewInsets = const FakeViewPadding(bottom: 260);
      await tester.pumpAndSettle();
      final view = find.byType(CustomScrollView);
      final position = tester
          .widget<CustomScrollView>(view)
          .controller!
          .position;
      final last = find.byKey(const ValueKey('45'));
      expect(
        tester.getBottomLeft(last).dy,
        closeTo(tester.getBottomLeft(view).dy, 12),
      );
      client.deliver({
        'type': 'delta',
        'seq': 2,
        'blocks': [message(45, '新增一行\n\n' * 8)],
      });
      await tester.pumpAndSettle();
      expect(
        tester.getBottomLeft(last).dy,
        closeTo(tester.getBottomLeft(view).dy, 12),
      );
      await tester.drag(
        find.textContaining('新增一行').hitTestable().first,
        const Offset(0, 260),
      );
      await tester.pumpAndSettle();
      expect(find.byTooltip('跳到最新'), findsOneWidget);

      position.jumpTo(8);
      await tester.pump();
      final anchor = find.byKey(const ValueKey('3'));
      final before = tester.getTopLeft(anchor).dy;
      client.deliver({
        'type': 'delta',
        'seq': 3,
        'blocks': [message(45, '内容仍在增长\n\n' * 20), message(46, '最新')],
      });
      await tester.pump();
      expect(tester.getTopLeft(anchor).dy, closeTo(before, 1));
      client.deliver({
        'type': 'history',
        'id': client.requests['history']!,
        'blocks': [
          for (var index = -20; index < 0; index++)
            message(index, '更早的消息\n\n' * 3),
        ],
      });
      await tester.pumpAndSettle();
      expect(position.minScrollExtent, lessThan(-300));
      expect(tester.getTopLeft(anchor).dy, closeTo(before, 1));
      await tester.tap(find.byTooltip('跳到最新'));
      await tester.pumpAndSettle();
      expect(
        tester.getBottomLeft(find.byKey(const ValueKey('46'))).dy,
        closeTo(tester.getBottomLeft(view).dy, 12),
      );
      expect(find.byTooltip('跳到最新'), findsNothing);
    },
  );

  testWidgets(
    'a live update does not pull an active downward drag back to latest',
    (tester) async {
      final client = await openChat(tester, [
        for (var index = 0; index < 45; index++) message(index, '消息 $index'),
        {...message(45, '消息 45'), 'sender': 'Agent'},
      ]);
      await tester.pumpAndSettle();

      final view = find.byType(CustomScrollView);
      final position = tester
          .widget<CustomScrollView>(view)
          .controller!
          .position;
      final gesture = await tester.startGesture(
        tester.getCenter(find.text('Agent')),
        kind: PointerDeviceKind.touch,
      );
      await gesture.moveBy(
        const Offset(0, 100),
        timeStamp: const Duration(milliseconds: 50),
      );
      await tester.pump();
      await gesture.moveBy(
        const Offset(0, -76),
        timeStamp: const Duration(milliseconds: 100),
      );
      final readingPosition = position.pixels;
      final previousMax = position.maxScrollExtent;
      expect(readingPosition, lessThan(previousMax));
      expect(position.extentAfter, lessThan(48));

      client.deliver({
        'type': 'delta',
        'seq': 2,
        'blocks': [message(45, '新的流式输出\n\n' * 18)],
      });
      await tester.pumpAndSettle();

      expect(position.maxScrollExtent, greaterThan(previousMax + 48));
      expect(position.pixels, closeTo(readingPosition, 1));
      await gesture.moveBy(
        const Offset(0, 20),
        timeStamp: const Duration(milliseconds: 150),
      );
      await tester.pump();
      await gesture.up();
      await tester.pumpAndSettle();
      expect(position.pixels, lessThan(position.maxScrollExtent - 48));
      expect(find.byTooltip('跳到最新'), findsOneWidget);
    },
  );

  testWidgets(
    'downward touch drags from selectable Markdown reach older pages and keep the anchor',
    (tester) async {
      final client = await openChat(
        tester,
        [for (var index = 0; index <= 45; index++) message(index, '消息 $index')],
        snapshot: {'before': 'page'},
      );
      await tester.pumpAndSettle();

      final view = find.byType(CustomScrollView);
      final latest = find.text('消息 45');
      final startingPixels = tester
          .widget<CustomScrollView>(view)
          .controller!
          .position
          .pixels;
      await tester.drag(latest, const Offset(0, 280));
      await tester.pumpAndSettle();
      final position = tester
          .widget<CustomScrollView>(view)
          .controller!
          .position;
      expect(position.pixels, lessThan(startingPixels));
      expect(find.byTooltip('跳到最新'), findsOneWidget);

      final bubble = find.bySemanticsLabel('OMP').hitTestable().last;
      final bubbleRect = tester.getRect(bubble);
      await tester.dragFrom(
        Offset(bubbleRect.left + 3, bubbleRect.top + 3),
        const Offset(0, 180),
      );
      await tester.pumpAndSettle();

      final scrollRect = tester.getRect(view);
      for (
        var index = 0;
        index < 16 && !client.requests.containsKey('history');
        index++
      ) {
        await tester.dragFrom(
          Offset(scrollRect.center.dx, scrollRect.center.dy),
          const Offset(0, 360),
        );
        if (client.requests.containsKey('history')) {
          await tester.pump();
        } else {
          await tester.pumpAndSettle();
        }
      }
      expect(client.requests, contains('history'));
      final anchor = find.byKey(const ValueKey('0'));
      final anchorTop = tester.getTopLeft(anchor).dy;
      client.deliver({
        'type': 'history',
        'id': client.requests['history']!,
        'blocks': [
          for (var index = -20; index < 0; index++) message(index, '更早 $index'),
        ],
      });
      await tester.pumpAndSettle();

      expect(tester.getTopLeft(anchor).dy, closeTo(anchorTop, 3));
      await tester.tap(find.byTooltip('跳到最新'));
      await tester.pumpAndSettle();
      expect(
        tester.getBottomLeft(find.byKey(const ValueKey('45'))).dy,
        closeTo(tester.getBottomLeft(view).dy, 12),
      );
    },
  );

  testWidgets(
    'narrow keyboard layout keeps the current reply and send controls reachable',
    (tester) async {
      final client = await openChat(
        tester,
        [for (var i = 0; i < 12; i++) message(i, '消息 $i')],
        size: const Size(320, 640),
        snapshot: {
          'status': {
            ...instance.status.toJson(),
            'state': 'working',
            'model': 'very-long-model-name-with-a-provider',
            'title': '一段很长的中文标题' * 8,
            'effort': 'high',
            'contextUsed': 32768,
            'contextLimit': 128000,
            'tokenRate': 128.9,
          },
        },
      );
      await tester.enterText(find.byType(TextField), '先看看\n这一行');
      expect(find.byTooltip('发送'), findsOneWidget);
      expect(find.byTooltip('插话'), findsNothing);
      expect(find.byTooltip('排队发送'), findsNothing);
      tester.view.viewInsets = const FakeViewPadding(bottom: 260);
      await tester.pumpAndSettle();
      expect(
        tester.getBottomLeft(find.byType(TextField)).dy,
        lessThanOrEqualTo(380),
      );
      expect(
        tester.getBottomLeft(find.byKey(const ValueKey('11'))).dy,
        closeTo(tester.getBottomLeft(find.byType(CustomScrollView)).dy, 12),
      );
      client.sending = Completer<void>();
      client.rejectNextMessage = true;
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      expect(client.actions.single, {'kind': 'steer', 'text': '先看看\n这一行'});
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      client.sending!.complete();
      await tester.pumpAndSettle();
      expect(find.text('桌面拒绝了此消息'), findsOneWidget);
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        '先看看\n这一行',
      );
      await tester.tap(find.text('停止'));
      await tester.pump();
      ScaffoldMessenger.of(tester.element(find.byType(Scaffold)))
          .hideCurrentSnackBar();
      await tester.pump();
      client.deliver({
        'type': 'delta',
        'seq': 2,
        'status': instance.status.toJson(),
      });
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), '现在发送');
      await tester.pump();
      await tester.ensureVisible(find.byTooltip('发送'));
      await tester.tap(find.byTooltip('发送'));
      await tester.pump();
      expect(client.actions.map((item) => item['kind']), [
        'steer',
        'interrupt',
        'send',
      ]);
    },
  );

  testWidgets('owners can open and close the current session control', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [message(0, '当前会话')],
      snapshot: {'controlOpen': false},
    );

    expect(find.text('开放会话'), findsNothing);
    expect(find.text('对方申请控制权时需要你批准'), findsNothing);

    await tapSessionCommand(tester, 'open_control');
    expect(client.routeRequests.single, {
      'type': 'control_open',
      'sessionId': 'session',
      'open': true,
    });
    expect(find.text('停止开放'), findsNothing);
    expect(find.text('对方可直接接手此会话'), findsNothing);

    client.deliver({'type': 'control_state', 'open': false});
    await tester.pump();
    await tapSessionCommand(tester, 'open_control');
    expect(client.routeRequests.last['open'], true);
    await tapSessionCommand(tester, 'close_control');
    expect(client.routeRequests.last, {
      'type': 'control_open',
      'sessionId': 'session',
      'open': false,
    });
    expect(find.text('开放会话'), findsNothing);
    expect(find.text('停止开放'), findsNothing);
    expect(find.text('对方申请控制权时需要你批准'), findsNothing);
  });

  testWidgets(
    'owners can still revoke a manual grant while control is closed',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {
          'controlOpen': false,
          'rights': {
            'mode': 'owner',
            'grant': {
              'grantId': 'manual-grant',
              'deviceId': 'phone',
              'name': '小林',
            },
          },
        },
      );

      expect(find.text('开放会话'), findsNothing);
      expect(find.text('对方申请控制权时需要你批准'), findsNothing);
      expect(find.textContaining('小林 正在控制此会话'), findsOneWidget);
      await tester.tap(find.text('收回'));
      await tester.pump();
      expect(client.requests, contains('control_revoke'));
    },
  );

  testWidgets('an old desktop open-state error preserves manual control', (
    tester,
  ) async {
    final client = await openChat(tester, []);
    client.rejectControlOpen = true;

    expect(find.text('开放会话'), findsNothing);
    await tapSessionCommand(tester, 'open_control');

    expect(find.text('当前桌面版本不支持开放会话控制。'), findsOneWidget);
    expect(find.text('对方申请控制权时需要你批准'), findsNothing);
    expect(find.text('停止开放'), findsNothing);
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    final openCommand = find.byKey(
      const ValueKey('session-command-open_control'),
    );
    expect(tester.widget<ListTile>(openCommand).enabled, isTrue);
    expect(find.text('对方申请控制权时需要你批准'), findsOneWidget);
  });

  testWidgets('open state is untrusted until a resync snapshot confirms it', (
    tester,
  ) async {
    final client = await openChat(tester, [], snapshot: {'controlOpen': true});

    expect(find.text('停止开放'), findsNothing);
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<ListTile>(
            find.byKey(const ValueKey('session-command-close_control')),
          )
          .enabled,
      isTrue,
    );
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();

    client.deliver({'type': 'delta', 'seq': 3});
    await tester.pump();
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    final syncingCommand = find.byKey(
      const ValueKey('session-command-open_control'),
    );
    expect(tester.widget<ListTile>(syncingCommand).enabled, isFalse);
    expect(find.text('开放状态正在同步'), findsOneWidget);
    expect(client.routeRequests, isEmpty);
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();

    client.deliver({
      'type': 'snapshot',
      'seq': 4,
      'blocks': [],
      'rights': {'mode': 'owner'},
      'controlOpen': false,
      'status': instance.status.toJson(),
    });
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    final syncedCommand = find.byKey(
      const ValueKey('session-command-open_control'),
    );
    expect(tester.widget<ListTile>(syncedCommand).enabled, isTrue);
    expect(find.text('对方申请控制权时需要你批准'), findsOneWidget);
    expect(find.text('停止开放'), findsNothing);
  });

  testWidgets('non-owners do not see open or stop commands in the menu', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      identityId: 'watcher',
      snapshot: {
        'rights': {'mode': 'read'},
        'controlOpen': true,
      },
    );

    expect(find.text('停止开放'), findsNothing);
    expect(find.text('所有者已开放此会话'), findsOneWidget);
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('session-command-open_control')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey('session-command-close_control')),
      findsNothing,
    );
    expect(client.routeRequests, isEmpty);
  });

  testWidgets(
    'legacy subscribe without an open-state snapshot keeps manual requests available',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {
          'rights': {'mode': 'read'},
          'controlOpen': true,
        },
      );

      client.deliver({'type': 'delta', 'seq': 3});
      await tester.pump();
      client.deliver({
        'type': 'subscribed',
        'seq': 3,
        'rights': {'mode': 'read'},
      });
      await tester.pumpAndSettle();

      expect(find.text('旁观模式'), findsOneWidget);
      expect(find.text('申请控制权'), findsOneWidget);
      await tester.tap(find.text('申请控制权'));
      await tester.pump();
      expect(client.requests, contains('control_request'));
      expect(find.text('等待批准'), findsOneWidget);
    },
  );

  testWidgets(
    'watchers can take over an open session and closed sessions keep approval',
    (tester) async {
      final client = await openChat(
        tester,
        [],
        snapshot: {
          'rights': {'mode': 'read'},
          'controlOpen': true,
        },
      );

      expect(find.text('所有者已开放此会话'), findsOneWidget);
      await tester.tap(find.text('接手'));
      await tester.pump();
      expect(client.requests, contains('control_request'));
      client.deliver({
        'type': 'rights',
        'rights': {
          'mode': 'control',
          'grant': {
            'grantId': 'open-grant',
            'deviceId': 'phone',
            'name': '小林',
            'source': 'open',
          },
        },
      });
      await tester.pumpAndSettle();
      expect(find.text('你通过开放会话获得控制权'), findsOneWidget);
      await tester.tap(find.byTooltip('更多会话操作'));
      await tester.pumpAndSettle();
      final newSessionItem = find.ancestor(
        of: find.text('在当前项目新建会话'),
        matching: find.byType(ListTile),
      );
      expect(newSessionItem, findsOneWidget);
      expect((tester.widget(newSessionItem) as ListTile).enabled, isFalse);
      expect(find.text('开放模式仅限当前会话'), findsOneWidget);

      client.deliver({
        'type': 'rights',
        'rights': {'mode': 'read'},
      });
      client.deliver({'type': 'control_state', 'open': false});
      await tester.pumpAndSettle();
      expect(find.text('申请控制权'), findsOneWidget);
      expect(find.text('接手'), findsNothing);
    },
  );

  testWidgets(
    'watchers request control, then answer Ask without losing access to the transcript',
    (tester) async {
      final client = await openChat(
        tester,
        [message(0, '确认一个选项')],
        size: const Size(320, 480),
        snapshot: {
          'rights': {'mode': 'read'},
          'ask': {
            'askId': 'ask-1',
            'questions': [
              {'id': 'note', 'kind': 'text', 'label': '备注', 'required': true},
            ],
          },
        },
      );
      expect(find.byTooltip('发送'), findsNothing);
      expect(find.text('提交回答'), findsNothing);
      await tester.tap(find.text('申请控制权'));
      await tester.pump();
      expect(client.requests, contains('control_request'));
      client.deliver({
        'type': 'rights',
        'rights': {
          'mode': 'control',
          'grant': {'grantId': 'grant', 'deviceId': 'phone', 'name': '小林'},
        },
      });
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextFormField), '继续');
      await tester.tap(find.text('提交回答'));
      await tester.pump();
      expect(client.actions.single, {
        'kind': 'ask',
        'askId': 'ask-1',
        'answers': {'note': '继续'},
      });
      client.deliver({'type': 'delta', 'seq': 2, 'ask': null});
      await tester.pump();
      expect(find.text('提交回答'), findsNothing);
      expect(find.byTooltip('发送'), findsOneWidget);
      client.deliver({'type': 'delta', 'seq': 4});
      await tester.pump();
      expect(find.byTooltip('发送'), findsNothing);
      expect(find.text('申请控制权'), findsNothing);
    },
  );

  testWidgets(
    'long Ask text and choices wrap and remain answerable on a narrow session',
    (tester) async {
      const askTitle = '确认是否从远端项目移除已经过期的旧版构建自动化工作流';
      const question = '现在是否要从远端项目移除已经过期的旧版构建自动化工作流？';
      const submitChoice = '只提交并推送已暂存的配置文件删除，保留其他暂存内容';
      const keepChoice = '保留现状，暂不提交这项配置删除';
      final client = await openChat(
        tester,
        [message(0, '请回答这个 Ask')],
        snapshot: {
          'ask': {
            'askId': 'ask-long-narrow',
            'title': askTitle,
            'questions': [
              {
                'id': 'decision',
                'kind': 'single',
                'label': question,
                'required': true,
                'choices': [
                  {'value': 'submit', 'label': submitChoice},
                  {'value': 'keep', 'label': keepChoice},
                ],
              },
            ],
          },
        },
      );

      void expectWrappedText(String value) {
        final finder = find.text(value);
        expect(finder, findsOneWidget, reason: value);
        final paragraph = tester.renderObject<RenderParagraph>(finder);
        final boxes = paragraph.getBoxesForSelection(
          TextSelection(baseOffset: 0, extentOffset: value.length),
        );
        expect(
          boxes.any((box) => (box.top - boxes.first.top).abs() > 8),
          isTrue,
          reason: '"$value" should wrap instead of being clipped',
        );
        expect(paragraph.didExceedMaxLines, isFalse, reason: value);
      }

      expectWrappedText(askTitle);
      expectWrappedText(question);
      final dropdown = find.byType(DropdownButtonFormField<int>);
      await tester.ensureVisible(dropdown);
      await tester.tap(dropdown);
      await tester.pumpAndSettle();
      expectWrappedText(submitChoice);
      await tester.tap(find.text(submitChoice));
      await tester.pumpAndSettle();
      expectWrappedText(submitChoice);
      expectWrappedText(question);

      final submit = find.text('提交回答');
      await tester.ensureVisible(submit);
      await tester.tap(submit);
      await tester.pumpAndSettle();
      expect(client.actions.single, {
        'kind': 'ask',
        'askId': 'ask-long-narrow',
        'answers': {'decision': 'submit'},
      });
    },
  );

  testWidgets('working session sends slash-prefixed input through steer', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [],
      snapshot: {
        'status': {...instance.status.toJson(), 'state': 'working'},
      },
    );

    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '/help',
    );
    await tester.pump();
    await tester.tap(find.byTooltip('发送'));
    await tester.pump();

    expect(client.actions, [
      {'kind': 'steer', 'text': '/help'},
    ]);
  });

  testWidgets(
    'bare, escaped, doubled and fullwidth question marks remain ordinary messages',
    (tester) async {
      final client = await openChat(tester, []);
      for (final draft in ['?', '??保留前缀', '？全角前缀', r'\?转义']) {
        await tester.enterText(find.byType(TextField).first, draft);
        await tester.pump();
        await tester.tap(find.byTooltip('发送'));
        await tester.pumpAndSettle();
      }

      expect(client.actions, [
        {'kind': 'send', 'text': '?'},
        {'kind': 'send', 'text': '??保留前缀'},
        {'kind': 'send', 'text': '？全角前缀'},
        {'kind': 'send', 'text': r'\?转义'},
      ]);
    },
  );

  testWidgets('the selected-text toolbar puts rewind beside copy', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [message(0, '用户可选正文')],
      snapshot: {
        'rewindPoints': [
          {
            'blockId': '0',
            'pointId': 'point-user',
            'preview': '用户可选正文',
            'targetKind': 'assistant',
            'navigable': true,
          },
        ],
      },
    );

    await tester.longPress(find.text('用户可选正文'));
    await tester.pumpAndSettle();
    expect(find.text('复制'), findsOneWidget);
    expect(find.text('复制链接'), findsNothing);
    expect(find.text('回退到这里'), findsOneWidget);
    await tester.tap(find.text('回退到这里'));
    await tester.pumpAndSettle();
    expect(find.text('选择精确回退目标'), findsOneWidget);
    expect(find.text('用户可选正文'), findsWidgets);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(client.actions, isEmpty);
  });

  testWidgets('long press on a wrapped Markdown link copies its exact href', (
    tester,
  ) async {
    const label = '下载 BibiLabo Windows x64 客户端（103.6 MiB）';
    const firstHref = 'https://example.org/path?x=1&y=2#download';
    const secondHref = 'https://example.org/other?x=3&y=4#again';
    final text = '**[$label]($firstHref)** · **[$label]($secondHref)**';
    final copied = <String>[];
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copied.add((call.arguments as Map)['text']! as String);
      }
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    await openChat(tester, [message(0, text)]);
    final editableFinder = find.byWidgetPredicate(
      (widget) =>
          widget is EditableText && widget.controller.text == '$label · $label',
    );
    expect(editableFinder, findsOneWidget);
    RenderEditable? render;
    void visit(RenderObject object) {
      if (object is RenderEditable) {
        render = object;
        return;
      }
      object.visitChildren((child) {
        if (render == null) visit(child);
      });
    }

    visit(tester.renderObject<RenderObject>(editableFinder));
    final linkBoxes = render!.getBoxesForSelection(
      TextSelection(baseOffset: 0, extentOffset: label.length),
    );
    expect(
      linkBoxes.length,
      greaterThan(1),
      reason: 'the first bold link must wrap to multiple rendered lines',
    );
    final secondLine = linkBoxes[1];
    final longPressPoint = render!.localToGlobal(
      Offset(
        (secondLine.left + secondLine.right) / 2,
        (secondLine.top + secondLine.bottom) / 2,
      ),
    );
    await tester.longPressAt(longPressPoint);
    await tester.pumpAndSettle();

    expect(find.text('复制链接'), findsOneWidget);
    expect(find.text('复制'), findsOneWidget);
    expect(find.text('回退到这里'), findsOneWidget);
    await tester.tap(find.text('复制链接'));
    await tester.pumpAndSettle();
    expect(copied, [firstHref]);
    expect(copied, isNot(contains(secondHref)));
  });

  testWidgets(
    'long press on a sandbox link downloads its decoded Chinese path',
    (tester) async {
      final previousPicker = FilePickerPlatform.instance;
      final picker = SavingFilePicker();
      FilePickerPlatform.instance = picker;
      addTearDown(() => FilePickerPlatform.instance = previousPicker);
      final client = await openChat(tester, [
        message(0, '[会议原文](sandbox:/synthetic-omp-downloads/新录音-会议%20原文.txt)'),
      ]);

      await tester.longPress(find.text('会议原文'));
      await tester.pumpAndSettle();

      expect(find.text('复制链接'), findsOneWidget);
      expect(find.text('下载文件'), findsOneWidget);
      await tester.tap(find.text('下载文件'));
      await tester.pumpAndSettle();
      expect(
        client.fileDownloadRequests.single['path'],
        '/synthetic-omp-downloads/新录音-会议 原文.txt',
      );
      expect(picker.savedName, '新录音-会议 原文.txt');
      expect(picker.savedMime, 'application/octet-stream');
      expect(picker.savedBytes, [0, 128, 255]);
    },
  );

  testWidgets(
    'long press on a local Markdown image downloads the source file',
    (tester) async {
      final previousPicker = FilePickerPlatform.instance;
      final picker = SavingFilePicker();
      FilePickerPlatform.instance = picker;
      addTearDown(() => FilePickerPlatform.instance = previousPicker);
      final client = await openChat(tester, [
        message(0, '![会议附件](sandbox:/synthetic-omp-downloads/会议附件.pdf)'),
      ]);

      await tester.longPress(find.text('会议附件'));
      await tester.pumpAndSettle();

      expect(
        client.fileDownloadRequests.single['path'],
        '/synthetic-omp-downloads/会议附件.pdf',
      );
      expect(picker.savedName, '会议附件.pdf');
      expect(picker.savedBytes, [0, 128, 255]);
    },
  );

  testWidgets(
    'long press on a word in an inline file path resolves the whole path',
    (tester) async {
      final previousPicker = FilePickerPlatform.instance;
      final picker = SavingFilePicker();
      FilePickerPlatform.instance = picker;
      addTearDown(() => FilePickerPlatform.instance = previousPicker);
      final path = '/synthetic-omp-downloads/会议记录.txt';
      final client = await openChat(tester, [message(0, '`$path`')]);
      final reference = find.byWidgetPredicate(
        (widget) => widget is EditableText && widget.controller.text == path,
      );

      await tester.longPress(reference);
      await tester.pumpAndSettle();
      expect(find.text('下载文件'), findsOneWidget);
      await tester.tap(find.text('下载文件'));
      await tester.pumpAndSettle();

      expect(client.fileDownloadRequests.single['path'], path);
      expect(picker.savedName, '会议记录.txt');
    },
  );

  testWidgets('collaborators can copy but cannot download host file links', (
    tester,
  ) async {
    await openChat(
      tester,
      [message(0, '[会议原文](sandbox:/synthetic-omp-downloads/会议原文.txt)')],
      identityId: 'guest',
      snapshot: {
        'rights': {'mode': 'read'},
      },
    );

    await tester.longPress(find.text('会议原文'));
    await tester.pumpAndSettle();

    expect(find.text('复制链接'), findsOneWidget);
    expect(find.text('下载文件'), findsNothing);
  });

  testWidgets(
    'identical link paragraphs and nested bold preserve the selected href',
    (tester) async {
      const secondHref = 'https://example.org/second?x=1&y=2#download';
      final copied = <String>[];
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') {
          copied.add((call.arguments as Map)['text']! as String);
        }
        return null;
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
      );
      final client = await openChat(tester, [
        message(
          0,
          '**[Download](https://example.org/first)**\n\n'
          '[**Download**]($secondHref)',
        ),
      ]);
      client.deliver({
        'type': 'delta',
        'seq': 2,
        'blocks': [message(1, '后续回复')],
      });
      await tester.pumpAndSettle();
      final paragraphs = find.byWidgetPredicate(
        (widget) =>
            widget is EditableText && widget.controller.text == 'Download',
      );
      expect(paragraphs, findsNWidgets(2));

      await tester.longPress(paragraphs.last);
      await tester.pumpAndSettle();
      expect(find.text('复制链接'), findsOneWidget);
      expect(find.text('复制'), findsOneWidget);
      expect(find.text('回退到这里'), findsOneWidget);
      await tester.tap(find.text('复制链接'));
      await tester.pumpAndSettle();
      expect(copied, [secondHref]);
    },
  );

  testWidgets('full tree picker loads and selects an exact point', (
    tester,
  ) async {
    final client = await openChat(tester, []);
    client.autoLoadRewindTree = true;
    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '保留树回退前的手机草稿',
    );
    await tester.tap(find.byTooltip('更多会话操作'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('session-command-search')),
      '/tree',
    );
    await tester.pump();
    await tester.tap(find.text('回退到会话树节点'));
    await tester.pumpAndSettle();
    expect(find.text('请检查这个 API。'), findsOneWidget);
    await tester.tap(find.text('请检查这个 API。'));
    await tester.pumpAndSettle();
    expect(find.text('确认回退到此会话树节点？'), findsOneWidget);
    expect(find.textContaining('未同步到手机'), findsOneWidget);
    await tester.tap(find.text('确认回退'));
    await tester.pumpAndSettle();
    expect(
      client.actions.any((action) {
        final payload = action['kind'] == 'rewind' ? action : const {};
        return payload['operation'] == 'select' &&
            payload['pointId'] == 'tree-user-1' &&
            !payload.containsKey('blockId');
      }),
      isTrue,
    );
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '保留树回退前的手机草稿',
    );
  });

  testWidgets(
    'user, assistant, system and diff text expose a visible rewind selection action',
    (tester) async {
      final previousPlatform = debugDefaultTargetPlatformOverride;
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      addTearDown(() => debugDefaultTargetPlatformOverride = previousPlatform);
      final cases = [
        (id: 'user-1', kind: 'user', text: '用户提交的正文'),
        (id: 'assistant-1', kind: 'assistant', text: '助手回复的正文'),
        (id: 'system-1', kind: 'system', text: '系统提示正文'),
        (id: 'diff-1', kind: 'diff', text: '+新增一行'),
      ];
      await openChat(
        tester,
        [
          for (var index = 0; index < cases.length; index++)
            {
              ...message(index, cases[index].text, kind: cases[index].kind),
              'blockId': cases[index].id,
            },
        ],
        snapshot: {
          'rewindPoints': [
            for (final item in cases)
              {
                'blockId': item.id,
                'pointId': 'point-${item.id}',
                'preview': item.text,
                'targetKind': item.kind,
                'navigable': true,
              },
          ],
        },
      );

      for (final item in cases) {
        final text = find.text(item.text);
        await tester.ensureVisible(text);
        await tester.longPress(text);
        await tester.pumpAndSettle();
        expect(find.text('回退到这里'), findsOneWidget, reason: item.kind);

        await tester.tap(find.text('回退到这里'));
        await tester.pumpAndSettle();
        expect(find.text('选择精确回退目标'), findsOneWidget);
        expect(find.text(item.text), findsWidgets);
        await tester.binding.handlePopRoute();
        await tester.pumpAndSettle();
      }
    },
  );

  testWidgets(
    'user rewind confirms the exact target, busy interruption and branch summary',
    (tester) async {
      final previousPlatform = debugDefaultTargetPlatformOverride;
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      addTearDown(() => debugDefaultTargetPlatformOverride = previousPlatform);
      final client = await openChat(
        tester,
        [message(0, '回退后的用户输入', kind: 'user')],
        snapshot: {
          'status': {...instance.status.toJson(), 'state': 'working'},
          'branchSummaryEnabled': true,
          'rewindPoints': [
            {
              'blockId': '0',
              'pointId': 'user-point',
              'preview': '回退后的用户输入',
              'targetKind': 'user',
              'contentKinds': ['text', 'image'],
              'navigable': true,
            },
          ],
        },
      );

      await tester.longPress(find.text('回退后的用户输入'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('回退到这里'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('回退后的用户输入').last);
      await tester.pumpAndSettle();

      expect(find.textContaining('无法恢复的内容'), findsOneWidget);
      expect(find.textContaining('保留当前草稿'), findsOneWidget);
      expect(find.textContaining('先停止当前任务'), findsOneWidget);
      expect(find.text('为新落点分支生成摘要'), findsOneWidget);
      await tester.tap(find.text('确认回退'));
      await tester.pumpAndSettle();

      expect(client.actions, hasLength(1));
      final action = client.actions.single;
      expect(action['kind'], 'rewind');
      expect(action['operation'], 'select');
      expect(action['blockId'], '0');
      expect(action['pointId'], 'user-point');
      expect(action['confirmed'], isTrue);
      expect(action['summarize'], isFalse);
    },
  );

  testWidgets(
    'rewind restores exact own user text and ordered original images without sending',
    (tester) async {
      const imageBytes =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZpUAAAAASUVORK5CYII=';
      final imageSize = base64Decode(imageBytes).length;
      final client = await openChat(
        tester,
        [
          {
            ...message(9, '较早用户输入'),
            'blockId': 'older-user',
            'kind': 'user',
            'senderIdentityId': 'owner',
            'editableText': '不应恢复这条',
          },
          {
            ...message(0, '展示预览'),
            'blockId': 'own-user',
            'kind': 'user',
            'sender': '同一账号',
            'senderIdentityId': 'owner',
            'editableText': '  原始文字\n保留空白  ',
            'attachments': [
              {
                'attachmentId': 'image-first',
                'mime': 'image/png',
                'size': imageSize,
              },
              {
                'attachmentId': 'image-second',
                'mime': 'image/png',
                'size': imageSize,
              },
            ],
          },
        ],
        snapshot: {
          'rewindPoints': [
            {
              'blockId': 'older-user',
              'pointId': 'older-user-point',
              'preview': '较早用户输入',
              'targetKind': 'user',
              'contentKinds': ['text'],
              'navigable': true,
            },
            {
              'blockId': 'own-user',
              'pointId': 'own-user-point',
              'preview': '展示预览',
              'targetKind': 'user',
              'contentKinds': ['text', 'image'],
              'navigable': true,
            },
          ],
        },
      );
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        '当前草稿',
      );

      await tester.longPress(find.text('展示预览'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('回退到这里'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('展示预览').last);
      await tester.pumpAndSettle();
      expect(find.text('将替换当前草稿；取消或失败时保留。'), findsOneWidget);
      await tester.tap(find.text('确认回退'));
      await tester.pumpAndSettle();

      final composer = tester.widget<TextField>(
        find.byKey(const ValueKey('session-composer')),
      );
      expect(composer.controller!.text, '  原始文字\n保留空白  ');
      expect(find.byTooltip('移除图片 1'), findsOneWidget);
      expect(find.byTooltip('移除图片 2'), findsOneWidget);
      expect(client.attachmentRequests, ['image-first', 'image-second']);
      expect(
        client.eventOrder.indexOf('attachment:image-second'),
        lessThan(client.eventOrder.indexOf('rewind action')),
      );
      expect(client.actions, hasLength(1));
      expect(client.actions.single['kind'], 'rewind');
      expect(asJsonMap(client.actions.single)['blockId'], 'own-user');
    },
  );

  testWidgets('long user rewind waits for the exact full composer text', (
    tester,
  ) async {
    final displayText = 'long input\n${'中' * 3000}';
    final editableText = '  $displayText  ';
    String prefix(String value) {
      final bytes = utf8.encode(value);
      var end = 8 * 1024;
      while (end < bytes.length && (bytes[end] & 0xc0) == 0x80) {
        end--;
      }
      return utf8.decode(bytes.sublist(0, end));
    }

    final displayBytes = utf8.encode(displayText);
    final editableBytes = utf8.encode(editableText);
    final client = await openChat(
      tester,
      [
        {
          'blockId': 'long-user',
          'kind': 'user',
          'senderIdentityId': 'owner',
          'text': prefix(displayText),
          'textBytes': displayBytes.length,
          'editableTextBytes': editableBytes.length,
        },
      ],
      snapshot: {
        'rewindPoints': [
          {
            'blockId': 'long-user',
            'pointId': 'long-user-point',
            'preview': 'long user input',
            'targetKind': 'user',
            'contentKinds': ['text'],
            'navigable': true,
          },
        ],
      },
      blockTextResponses: {
        'long-user\u0000text': displayText,
        'long-user\u0000editableText': editableText,
      },
    );

    final longMessage = find.textContaining('long input');
    await tester.ensureVisible(longMessage);
    await tester.pumpAndSettle();
    final messageRect = tester.getRect(longMessage);
    await tester.longPressAt(
      Offset(messageRect.left + 20, messageRect.top.clamp(20.0, 780.0)),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('回退到这里'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('long user input').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('确认回退'));
    await tester.pumpAndSettle();

    final composer = tester.widget<TextField>(
      find.byKey(const ValueKey('session-composer')),
    );
    expect(composer.controller!.text, editableText);
    expect(client.blockTextRequests, hasLength(2));
    expect(
      client.blockTextRequests.map((request) => request['field']).toSet(),
      {'text', 'editableText'},
    );
    expect(
      client.blockTextRequests.every(
        (request) => request['blockId'] == 'long-user',
      ),
      isTrue,
    );
    expect(client.actions.single['blockId'], 'long-user');
  });

  testWidgets(
    'image-only rewind can edit/remove the restored images and resend them',
    (tester) async {
      const imageBytes =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZpUAAAAASUVORK5CYII=';
      final imageSize = base64Decode(imageBytes).length;
      final client = await openChat(
        tester,
        [
          {
            ...message(0, ''),
            'blockId': 'image-only-user',
            'kind': 'user',
            'senderIdentityId': 'owner',
            'editableText': '',
            'attachments': [
              {
                'attachmentId': 'image-only-first',
                'mime': 'image/png',
                'size': imageSize,
              },
              {
                'attachmentId': 'image-only-second',
                'mime': 'image/png',
                'size': imageSize,
              },
            ],
          },
        ],
        snapshot: {
          'rewindPoints': [
            {
              'blockId': 'image-only-user',
              'pointId': 'image-only-point',
              'preview': '[Image attachment]',
              'targetKind': 'user',
              'contentKinds': ['image'],
              'navigable': true,
            },
          ],
        },
      );

      final imageTarget = find.byKey(
        const ValueKey('attachment-image-only-first'),
      );
      expect(imageTarget, findsOneWidget);
      await tester.ensureVisible(imageTarget);
      await tester.longPress(imageTarget);
      await tester.pumpAndSettle();
      expect(find.text('回退到这里'), findsOneWidget);
      await tester.tap(find.text('回退到这里'));
      await tester.pumpAndSettle();
      expect(find.text('选择精确回退目标'), findsOneWidget);
      await tester.tap(find.text('[Image attachment]').last);
      await tester.pumpAndSettle();
      expect(find.text('确认回退到这里？'), findsOneWidget);
      await tester.tap(find.text('确认回退'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        '',
      );
      expect(find.byTooltip('移除图片 1'), findsOneWidget);
      expect(find.byTooltip('移除图片 2'), findsOneWidget);
      expect(client.actions, hasLength(1));
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        '图片说明',
      );
      await tester.tap(find.byTooltip('移除图片 1'));
      await tester.pump();
      expect(find.byTooltip('移除图片 2'), findsNothing);
      await tester.tap(find.byTooltip('发送'));
      await tester.pumpAndSettle();
      expect(client.actions, hasLength(2));
      expect(client.actions.last['kind'], 'send');
      expect(client.actions.last['text'], '图片说明');
      expect((client.actions.last['images'] as List), hasLength(1));
      expect(client.imageBegins.single['name'], '手机图片 1');
    },
  );

  testWidgets('desktop-entered user messages restore for the computer owner', (
    tester,
  ) async {
    await openChat(
      tester,
      [
        {
          ...message(0, '桌面输入预览'),
          'blockId': 'desktop-user',
          'kind': 'user',
          'editableText': '桌面上输入的原文',
        },
      ],
      snapshot: {
        'rewindPoints': [
          {
            'blockId': 'desktop-user',
            'pointId': 'desktop-user-point',
            'preview': '桌面输入预览',
            'targetKind': 'user',
            'contentKinds': ['text'],
            'navigable': true,
          },
        ],
      },
    );
    await tester.longPress(find.text('桌面输入预览'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('回退到这里'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('桌面输入预览').last);
    await tester.pumpAndSettle();
    expect(find.textContaining('原文和图片将放回输入框'), findsOneWidget);
    await tester.tap(find.text('确认回退'));
    await tester.pumpAndSettle();

    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '桌面上输入的原文',
    );
  });

  testWidgets('cancelling rewind confirmation preserves the unsent draft', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [
        {
          ...message(0, '用户输入'),
          'blockId': 'user-target',
          'kind': 'user',
          'senderIdentityId': 'owner',
          'editableText': 'original text',
        },
      ],
      snapshot: {
        'rewindPoints': [
          {
            'blockId': 'user-target',
            'pointId': 'user-point',
            'preview': '用户输入',
            'targetKind': 'user',
            'contentKinds': ['text'],
            'navigable': true,
          },
        ],
      },
    );
    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '未发送草稿',
    );
    await tester.longPress(find.text('用户输入'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('回退到这里'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('用户输入').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();

    expect(client.actions, isEmpty);
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '未发送草稿',
    );
  });

  testWidgets(
    'unavailable source image is reported before rewind and can be cancelled',
    (tester) async {
      final client = await openChat(
        tester,
        [
          {
            ...message(0, '包含原图的输入'),
            'blockId': 'image-user',
            'kind': 'user',
            'senderIdentityId': 'owner',
            'editableText': '这条输入有图片',
            'attachments': [
              {
                'attachmentId': 'unavailable-image',
                'mime': 'image/png',
                'size': 68,
              },
            ],
          },
        ],
        snapshot: {
          'rewindPoints': [
            {
              'blockId': 'image-user',
              'pointId': 'image-user-point',
              'preview': '包含原图的输入',
              'targetKind': 'user',
              'contentKinds': ['text', 'image'],
              'navigable': true,
            },
          ],
        },
        failingAttachments: {'unavailable-image'},
      );
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        '要保留的草稿',
      );
      await tester.longPress(find.text('包含原图的输入'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('回退到这里'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('包含原图的输入').last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认回退'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      expect(find.text('无法准备原始输入'), findsOneWidget);
      expect(client.actions, isEmpty);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(client.actions, isEmpty);
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        '要保留的草稿',
      );
    },
  );

  testWidgets('rejected or failed rewind keeps the current draft unchanged', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [
        {
          ...message(0, '目标输入'),
          'blockId': 'user-target',
          'kind': 'user',
          'senderIdentityId': 'owner',
          'editableText': 'restored text',
        },
      ],
      snapshot: {
        'rewindPoints': [
          {
            'blockId': 'user-target',
            'pointId': 'user-point',
            'preview': '目标输入',
            'targetKind': 'user',
            'contentKinds': ['text'],
            'navigable': true,
          },
        ],
      },
    );
    client.failRewindOperation = true;
    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '失败时保留的草稿',
    );
    await tester.longPress(find.text('目标输入'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('回退到这里'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('目标输入').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('确认回退'));
    await tester.pumpAndSettle();

    expect(client.actions, hasLength(1));
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '失败时保留的草稿',
    );
    expect(find.textContaining('桌面回退失败'), findsOneWidget);
  });

  testWidgets('same-name other identity never replaces this phone draft', (
    tester,
  ) async {
    final client = await openChat(
      tester,
      [
        {
          ...message(0, '他人发送'),
          'blockId': 'other-user',
          'kind': 'user',
          'sender': '同名账号',
          'senderIdentityId': 'other-identity',
          'editableText': 'other person input',
        },
      ],
      snapshot: {
        'rewindPoints': [
          {
            'blockId': 'other-user',
            'pointId': 'other-user-point',
            'preview': '他人发送',
            'targetKind': 'user',
            'contentKinds': ['text'],
            'navigable': true,
          },
        ],
      },
      displayName: '同名账号',
    );
    await tester.enterText(
      find.byKey(const ValueKey('session-composer')),
      '我的未发送草稿',
    );
    await tester.longPress(find.text('他人发送'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('回退到这里'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('他人发送').last);
    await tester.pumpAndSettle();
    expect(find.textContaining('这条消息来自其他用户'), findsOneWidget);
    await tester.tap(find.text('确认回退'));
    await tester.pumpAndSettle();
    expect(client.actions, hasLength(1));
    expect(
      tester
          .widget<TextField>(find.byKey(const ValueKey('session-composer')))
          .controller!
          .text,
      '我的未发送草稿',
    );
  });

  testWidgets(
    'legacy remote sender without identity keeps original rewind behavior',
    (tester) async {
      final client = await openChat(
        tester,
        [
          {
            ...message(0, '旧远程输入'),
            'blockId': 'legacy-user',
            'kind': 'user',
            'sender': '同名账号',
            'editableText': '可能是旧设备发来的内容',
          },
        ],
        snapshot: {
          'rewindPoints': [
            {
              'blockId': 'legacy-user',
              'pointId': 'legacy-user-point',
              'preview': '旧远程输入',
              'targetKind': 'user',
              'contentKinds': ['text'],
              'navigable': true,
            },
          ],
        },
        displayName: '同名账号',
      );
      await tester.enterText(
        find.byKey(const ValueKey('session-composer')),
        '旧消息回退时保留此草稿',
      );
      await tester.longPress(find.text('旧远程输入'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('回退到这里'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('旧远程输入').last);
      await tester.pumpAndSettle();
      expect(find.textContaining('没有可验证的发送身份'), findsOneWidget);
      await tester.tap(find.text('确认回退'));
      await tester.pumpAndSettle();

      expect(client.actions, hasLength(1));
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('session-composer')))
            .controller!
            .text,
        '旧消息回退时保留此草稿',
      );
    },
  );

  testWidgets('tool row long press keeps exact rewind targets available', (
    tester,
  ) async {
    final previousPlatform = debugDefaultTargetPlatformOverride;
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() => debugDefaultTargetPlatformOverride = previousPlatform);
    final tool = {
      ...message(0, '未格式化的工具输出不应显示', kind: 'tool'),
      'title': '读取配置',
      'intent': '读取项目配置并保留中文说明',
    };
    await openChat(
      tester,
      [tool],
      snapshot: {
        'rewindPoints': [
          {
            'blockId': '0',
            'pointId': 'tool-call',
            'preview': '读取配置工具调用',
            'targetKind': 'tool',
            'navigable': true,
          },
          {
            'blockId': '0',
            'pointId': 'tool-result',
            'preview': '读取配置完成：保留了中文说明。',
            'targetKind': 'tool',
            'navigable': true,
          },
        ],
      },
    );

    await tester.longPress(find.text('读取配置'));
    await tester.pumpAndSettle();
    expect(find.text('选择精确回退目标'), findsOneWidget);
    expect(find.text('读取配置工具调用'), findsOneWidget);
    expect(find.text('读取配置完成：保留了中文说明。'), findsOneWidget);
    expect(find.text('未格式化的工具输出不应显示'), findsNothing);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('读取项目配置并保留中文说明'), findsOneWidget);
    expect(find.text('未格式化的工具输出不应显示'), findsNothing);
  });

  testWidgets(
    'read-only message rewind sheet explains the missing control grant',
    (tester) async {
      final client = await openChat(
        tester,
        [message(0, '旁观可选正文')],
        snapshot: {
          'rights': {'mode': 'read'},
          'rewindPoints': [
            {
              'blockId': '0',
              'pointId': 'read-point',
              'preview': '旁观可选正文',
              'targetKind': 'assistant',
              'navigable': true,
            },
          ],
        },
      );
      final previousPlatform = debugDefaultTargetPlatformOverride;
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      addTearDown(() => debugDefaultTargetPlatformOverride = previousPlatform);

      await tester.longPress(find.text('旁观可选正文'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('回退到这里'));
      await tester.pumpAndSettle();
      expect(find.text('旁观模式；申请控制权后才能回退。'), findsOneWidget);
      expect(
        tester.widget<ListTile>(find.byType(ListTile).last).enabled,
        isFalse,
      );
      expect(client.actions, isEmpty);
    },
  );
}
