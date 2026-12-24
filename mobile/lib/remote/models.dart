import 'dart:convert';

typedef JsonMap = Map<String, Object?>;

JsonMap asJsonMap(Object? value) {
  if (value is Map<String, Object?>) return value;
  if (value is Map) return value.map((key, value) => MapEntry('$key', value));
  return const {};
}

String _string(JsonMap json, String key, [String fallback = '']) =>
    json[key] is String ? json[key]! as String : fallback;

int _int(JsonMap json, String key, [int fallback = 0]) =>
    json[key] is num ? (json[key]! as num).toInt() : fallback;

double? _double(JsonMap json, String key) =>
    json[key] is num ? (json[key]! as num).toDouble() : null;

bool _bool(JsonMap json, String key, [bool fallback = false]) =>
    json[key] is bool ? json[key]! as bool : fallback;

List<JsonMap> _maps(Object? value) =>
    value is List ? value.map(asJsonMap).toList(growable: false) : const [];

enum InstanceState { working, waiting, idle }

enum RightsMode { owner, read, control }

class InstanceStatus {
  const InstanceStatus({
    required this.sessionId,
    required this.project,
    required this.title,
    required this.state,
    this.model,
    this.effort,
    this.elapsedMs,
    this.contextUsed,
    this.contextLimit,
    this.tokenRate,
    this.steeringTarget,
    this.subagentCount,
    this.gitBranch,
    this.inputTokens,
    this.outputTokens,
    this.cacheRead,
    this.cacheWrite,
    this.timeSpentMs,
    this.cost,
  });

  final String sessionId;
  final String project;
  final String title;
  final InstanceState state;
  final String? model;
  final String? effort;
  final int? elapsedMs;
  final int? contextUsed;
  final int? contextLimit;
  final double? tokenRate;
  final String? steeringTarget;
  final int? subagentCount;
  final String? gitBranch;
  final int? inputTokens;
  final int? outputTokens;
  final int? cacheRead;
  final int? cacheWrite;
  final int? timeSpentMs;
  final double? cost;

  factory InstanceStatus.fromJson(JsonMap json) => InstanceStatus(
    sessionId: _string(json, 'sessionId'),
    project: _string(json, 'project'),
    title: _string(json, 'title'),
    state: InstanceState.values.firstWhere(
      (value) => value.name == json['state'],
      orElse: () => InstanceState.idle,
    ),
    model: json['model'] as String?,
    effort: json['effort'] as String?,
    elapsedMs: json['elapsedMs'] as int?,
    contextUsed: json['contextUsed'] as int?,
    contextLimit: json['contextLimit'] as int?,
    tokenRate: _double(json, 'tokenRate'),
    steeringTarget: switch (json['steeringTarget']) {
      'steer' => 'steer',
      'aside' => 'aside',
      _ => null,
    },
    subagentCount: json['subagentCount'] as int?,
    gitBranch: json['gitBranch'] as String?,
    inputTokens: json['inputTokens'] is num
        ? (json['inputTokens']! as num).toInt()
        : null,
    outputTokens: json['outputTokens'] is num
        ? (json['outputTokens']! as num).toInt()
        : null,
    cacheRead: json['cacheRead'] is num
        ? (json['cacheRead']! as num).toInt()
        : null,
    cacheWrite: json['cacheWrite'] is num
        ? (json['cacheWrite']! as num).toInt()
        : null,
    timeSpentMs: json['timeSpentMs'] is num
        ? (json['timeSpentMs']! as num).toInt()
        : null,
    cost: _double(json, 'cost'),
  );

  JsonMap toJson() => {
    'sessionId': sessionId,
    'project': project,
    'title': title,
    'state': state.name,
    if (model != null) 'model': model,
    if (effort != null) 'effort': effort,
    if (elapsedMs != null) 'elapsedMs': elapsedMs,
    if (contextUsed != null) 'contextUsed': contextUsed,
    if (contextLimit != null) 'contextLimit': contextLimit,
    if (tokenRate != null) 'tokenRate': tokenRate,
    if (steeringTarget != null) 'steeringTarget': steeringTarget,
    if (subagentCount != null) 'subagentCount': subagentCount,
    if (gitBranch != null) 'gitBranch': gitBranch,
    if (inputTokens != null) 'inputTokens': inputTokens,
    if (outputTokens != null) 'outputTokens': outputTokens,
    if (cacheRead != null) 'cacheRead': cacheRead,
    if (cacheWrite != null) 'cacheWrite': cacheWrite,
    if (timeSpentMs != null) 'timeSpentMs': timeSpentMs,
    if (cost != null) 'cost': cost,
  };
}

class RemoteInstance {
  const RemoteInstance({
    required this.instanceId,
    required this.computerId,
    required this.computerLabel,
    required this.ownerId,
    required this.ownerName,
    required this.online,
    required this.status,
  });

  final String instanceId;
  final String computerId;
  final String computerLabel;
  final String ownerId;
  final String ownerName;
  final bool online;
  final InstanceStatus status;

  factory RemoteInstance.fromJson(JsonMap json) => RemoteInstance(
    instanceId: _string(json, 'instanceId'),
    computerId: _string(json, 'computerId'),
    computerLabel: _string(json, 'computerLabel'),
    ownerId: _string(json, 'ownerId'),
    ownerName: _string(json, 'ownerName'),
    online: _bool(json, 'online'),
    status: InstanceStatus.fromJson(asJsonMap(json['status'])),
  );
}

class Grant {
  const Grant({
    required this.grantId,
    required this.deviceId,
    required this.name,
    this.expiresAt,
  });

  final String grantId;
  final String deviceId;
  final String name;
  final int? expiresAt;

  factory Grant.fromJson(JsonMap json) => Grant(
    grantId: _string(json, 'grantId'),
    deviceId: _string(json, 'deviceId'),
    name: _string(json, 'name'),
    expiresAt: json['expiresAt'] as int?,
  );
}

class Rights {
  const Rights({required this.mode, this.grant});

  final RightsMode mode;
  final Grant? grant;

  bool get canControl => mode != RightsMode.read;

  factory Rights.fromJson(JsonMap json) {
    final mode = RightsMode.values.firstWhere(
      (value) => value.name == json['mode'],
      orElse: () => RightsMode.read,
    );
    final grant = json['grant'] is Map
        ? Grant.fromJson(asJsonMap(json['grant']))
        : null;
    return Rights(mode: mode, grant: mode == RightsMode.read ? null : grant);
  }
}

class RemoteBlock {
  const RemoteBlock({
    required this.blockId,
    required this.kind,
    required this.text,
    this.title,
    this.summary,
    this.state,
    this.sender,
    this.attachments,
  });

  final String blockId;
  final String kind;
  final String text;
  final String? title;
  final String? summary;
  final String? state;
  final String? sender;
  final List<RemoteAttachment>? attachments;

  factory RemoteBlock.fromJson(JsonMap json) => RemoteBlock(
    blockId: _string(json, 'blockId'),
    kind: _string(json, 'kind'),
    text: _string(json, 'text'),
    title: json['title'] as String?,
    summary: json['summary'] as String?,
    state: json['state'] as String?,
    sender: json['sender'] as String?,
    attachments: json['attachments'] is List
        ? _maps(json['attachments'])
              .map(RemoteAttachment.fromJson)
              .toList(growable: false)
        : null,
  );
}

class RemoteAttachment {
  const RemoteAttachment({
    required this.attachmentId,
    required this.mime,
    required this.size,
    this.name,
  });

  final String attachmentId;
  final String mime;
  final int size;
  final String? name;

  factory RemoteAttachment.fromJson(JsonMap json) => RemoteAttachment(
    attachmentId: _string(json, 'attachmentId'),
    mime: _string(json, 'mime'),
    size: _int(json, 'size'),
    name: json['name'] as String?,
  );
}

class AskChoice {
  const AskChoice({required this.value, required this.label});
  final String value;
  final String label;

  factory AskChoice.fromJson(JsonMap json) =>
      AskChoice(value: _string(json, 'value'), label: _string(json, 'label'));
}

class AskQuestion {
  const AskQuestion({
    required this.id,
    required this.label,
    required this.kind,
    required this.choices,
    this.defaultValue,
    this.required = false,
    this.allowOther = false,
    this.inputType = 'text',
    this.placeholder,
    this.multiline = false,
    this.min,
    this.max,
    this.minLength,
    this.maxLength,
    this.pattern,
  });

  final String id;
  final String label;
  final String kind;
  final List<AskChoice> choices;
  final Object? defaultValue;
  final bool required;
  final bool allowOther;
  final String inputType;
  final String? placeholder;
  final bool multiline;
  final num? min;
  final num? max;
  final int? minLength;
  final int? maxLength;
  final String? pattern;

  factory AskQuestion.fromJson(JsonMap json) {
    final kind = _string(json, 'kind');
    final choices = _maps(json['choices']).map(AskChoice.fromJson).toList();
    final choiceValues = <String>{};
    for (final choice in choices) {
      choiceValues.add(choice.value);
    }

    final rawDefault = json['default'];
    final Object? defaultValue;
    if (kind == 'text') {
      defaultValue = rawDefault is String ? rawDefault : null;
    } else if (kind == 'single') {
      defaultValue = rawDefault is String && choiceValues.contains(rawDefault)
          ? rawDefault
          : null;
    } else if (kind == 'multiple') {
      defaultValue = rawDefault is List
          ? rawDefault
                .whereType<String>()
                .where(choiceValues.contains)
                .toSet()
                .toList()
          : const <String>[];
    } else {
      defaultValue = null;
    }

    return AskQuestion(
      id: _string(json, 'id'),
      label: _string(json, 'label'),
      kind: kind,
      choices: choices,
      defaultValue: defaultValue,
      required: _bool(json, 'required'),
      allowOther: _bool(json, 'allowOther'),
      inputType: json['inputType'] is String
          ? json['inputType']! as String
          : 'text',
      placeholder: json['placeholder'] is String
          ? json['placeholder']! as String
          : null,
      multiline: _bool(json, 'multiline'),
      min: json['min'] is num && (json['min']! as num).isFinite
          ? json['min']! as num
          : null,
      max: json['max'] is num && (json['max']! as num).isFinite
          ? json['max']! as num
          : null,
      minLength:
          json['minLength'] is int &&
              (json['minLength']! as int) >= 0 &&
              (json['minLength']! as int) <= 9007199254740991
          ? json['minLength']! as int
          : null,
      maxLength:
          json['maxLength'] is int &&
              (json['maxLength']! as int) >= 0 &&
              (json['maxLength']! as int) <= 9007199254740991
          ? json['maxLength']! as int
          : null,
      pattern: json['pattern'] is String ? json['pattern']! as String : null,
    );
  }
}

class RemoteAsk {
  const RemoteAsk({
    required this.askId,
    required this.questions,
    this.title,
    this.unsupported = false,
  });

  final String askId;
  final String? title;
  final List<AskQuestion> questions;
  final bool unsupported;

  factory RemoteAsk.fromJson(JsonMap json) {
    const inputTypes = {
      'text',
      'search',
      'tel',
      'email',
      'url',
      'number',
      'range',
    };
    final rawQuestions = json['questions'];
    final questionJson = _maps(rawQuestions);
    final questions = questionJson.map(AskQuestion.fromJson).toList();
    final questionIds = <String>{};
    var invalidQuestion =
        _string(json, 'askId').isEmpty ||
        rawQuestions is! List ||
        questionJson.length != rawQuestions.length;
    for (var index = 0; index < questions.length; index++) {
      final question = questions[index];
      final raw = questionJson[index];
      if (!const {'text', 'single', 'multiple'}.contains(question.kind) ||
          question.id.isEmpty ||
          !questionIds.add(question.id)) {
        invalidQuestion = true;
        continue;
      }
      if ((raw.containsKey('required') && raw['required'] is! bool) ||
          (raw['choices'] is List &&
              !(raw['choices'] as List).every(
                (choice) =>
                    choice is Map &&
                    asJsonMap(choice)['value'] is String &&
                    asJsonMap(choice)['label'] is String,
              ))) {
        invalidQuestion = true;
      }
      if (raw.containsKey('default')) {
        final value = raw['default'];
        final validDefault = switch (question.kind) {
          'text' => value is String,
          'single' =>
            value is String &&
                question.choices.any((choice) => choice.value == value),
          'multiple' =>
            value is List &&
                value.every(
                  (choice) =>
                      choice is String &&
                      question.choices.any((item) => item.value == choice),
                ) &&
                value.toSet().length == value.length,
          _ => false,
        };
        if (!validDefault) invalidQuestion = true;
      }
      final values = question.choices.map((choice) => choice.value).toSet();
      if (values.length != question.choices.length) invalidQuestion = true;
      if (question.kind == 'text') {
        final inputType = raw['inputType'] ?? 'text';
        if (inputType is! String || !inputTypes.contains(inputType)) {
          invalidQuestion = true;
        }
        if (raw.containsKey('choices') || raw.containsKey('allowOther')) {
          invalidQuestion = true;
        }
        if ((question.min != null || question.max != null) &&
            inputType != 'number' &&
            inputType != 'range') {
          invalidQuestion = true;
        }
        if ((raw['min'] != null && question.min == null) ||
            (raw['max'] != null && question.max == null) ||
            (raw['minLength'] != null && question.minLength == null) ||
            (raw['maxLength'] != null && question.maxLength == null) ||
            (raw['placeholder'] != null && question.placeholder == null) ||
            (raw['pattern'] != null && question.pattern == null) ||
            (raw['multiline'] != null && raw['multiline'] is! bool)) {
          invalidQuestion = true;
        }
        if (question.min != null &&
            question.max != null &&
            question.min! > question.max!) {
          invalidQuestion = true;
        }
        if (question.minLength != null &&
            question.maxLength != null &&
            question.minLength! > question.maxLength!) {
          invalidQuestion = true;
        }
        if (question.multiline && inputType != 'text') {
          invalidQuestion = true;
        }
      } else {
        if (raw.containsKey('inputType') ||
            raw.containsKey('placeholder') ||
            raw.containsKey('multiline') ||
            raw.containsKey('min') ||
            raw.containsKey('max') ||
            raw.containsKey('minLength') ||
            raw.containsKey('maxLength') ||
            raw.containsKey('pattern') ||
            (raw['allowOther'] != null && raw['allowOther'] is! bool)) {
          invalidQuestion = true;
        }
        if (raw['choices'] is! List ||
            (question.choices.isEmpty && !question.allowOther)) {
          invalidQuestion = true;
        }
      }
    }
    return RemoteAsk(
      askId: _string(json, 'askId'),
      title: json['title'] is String ? json['title']! as String : null,
      questions: questions,
      unsupported: _bool(json, 'unsupported') || invalidQuestion,
    );
  }
}

class RemoteAgent {
  const RemoteAgent({
    required this.id,
    required this.title,
    required this.status,
    this.result,
    this.activity,
  });
  final String id;
  final String title;
  final String status;
  final String? result;
  final String? activity;

  factory RemoteAgent.fromJson(JsonMap json) => RemoteAgent(
    id: _string(json, 'id'),
    title: _string(json, 'title'),
    status: _string(json, 'status'),
    result: json['result'] as String?,
    activity: json['activity'] as String?,
  );
}

class RemoteTodo {
  const RemoteTodo({
    required this.id,
    required this.text,
    required this.status,
    this.phase,
  });
  final String id;
  final String text;
  final String status;
  final String? phase;

  bool get closed => status == 'completed' || status == 'abandoned';

  factory RemoteTodo.fromJson(JsonMap json) => RemoteTodo(
    id: _string(json, 'id'),
    text: _string(json, 'text'),
    status: _string(json, 'status'),
    phase: json['phase'] as String?,
  );
}

class RemoteGoal {
  const RemoteGoal({required this.text, required this.status});
  final String text;
  final String status;

  factory RemoteGoal.fromJson(JsonMap json) =>
      RemoteGoal(text: _string(json, 'text'), status: _string(json, 'status'));
}

class RemoteRewindPoint {
  const RemoteRewindPoint({
    required this.blockId,
    required this.pointId,
    required this.preview,
    required this.targetKind,
    required this.navigable,
    this.contentKinds = const [],
    this.reason,
  });

  final String blockId;
  final String pointId;
  final String preview;
  final String targetKind;
  final bool navigable;
  final List<String> contentKinds;
  final String? reason;

  factory RemoteRewindPoint.fromJson(JsonMap json) => RemoteRewindPoint(
    blockId: _string(json, 'blockId'),
    pointId: _string(json, 'pointId'),
    preview: _string(json, 'preview'),
    targetKind: _string(json, 'targetKind'),
    navigable: _bool(json, 'navigable'),
    contentKinds: (json['contentKinds'] as List? ?? const [])
        .whereType<String>()
        .toList(growable: false),
    reason: json['reason'] is String ? json['reason']! as String : null,
  );
}

class RemoteBtwTurn {
  const RemoteBtwTurn({
    required this.question,
    required this.answer,
    required this.status,
    this.error,
  });

  final String question;
  final String answer;
  final String status;
  final String? error;

  factory RemoteBtwTurn.fromJson(JsonMap json) => RemoteBtwTurn(
    question: _string(json, 'question'),
    answer: _string(json, 'answer'),
    status: _string(json, 'status'),
    error: json['error'] is String ? json['error']! as String : null,
  );
}

class RemoteBtwTopic {
  const RemoteBtwTopic({
    required this.topicId,
    required this.title,
    required this.status,
    required this.turns,
  });

  final String topicId;
  final String? title;
  final String status;
  final List<RemoteBtwTurn> turns;

  factory RemoteBtwTopic.fromJson(JsonMap json) => RemoteBtwTopic(
    topicId: _string(json, 'topicId'),
    title: json['title'] is String ? json['title']! as String : null,
    status: _string(json, 'status'),
    turns: _maps(json['turns']).map(RemoteBtwTurn.fromJson).toList(),
  );
}

class RemoteOperation {
  const RemoteOperation({
    required this.operationId,
    required this.kind,
    required this.state,
    this.message,
    this.code,
    this.result,
    this.rewindTree,
    this.actorName,
  });

  final String operationId;
  final String kind;
  final String state;
  final String? message;
  final String? code;
  final JsonMap? result;
  final RemoteRewindTreePage? rewindTree;
  final String? actorName;

  factory RemoteOperation.fromJson(JsonMap json) {
    final result = json['result'] is Map ? asJsonMap(json['result']) : null;
    final actor = json['actor'] is Map ? asJsonMap(json['actor']) : const {};
    return RemoteOperation(
      operationId: _string(json, 'operationId'),
      kind: _string(json, 'kind'),
      state: _string(json, 'state'),
      message: json['message'] is String ? json['message']! as String : null,
      code: json['code'] is String ? json['code']! as String : null,
      result: result,
      rewindTree: result?['tree'] is Map
          ? RemoteRewindTreePage.fromJson(asJsonMap(result!['tree']))
          : null,
      actorName: actor['name'] is String ? actor['name']! as String : null,
    );
  }
}

class RemoteRewindTreeNode {
  const RemoteRewindTreeNode({
    required this.pointId,
    required this.preview,
    required this.targetKind,
    required this.navigable,
    this.parentPointId,
    this.label,
    this.contentKinds = const [],
    this.reason,
  });

  final String pointId;
  final String? parentPointId;
  final String? label;
  final String preview;
  final String targetKind;
  final List<String> contentKinds;
  final bool navigable;
  final String? reason;

  factory RemoteRewindTreeNode.fromJson(JsonMap json) => RemoteRewindTreeNode(
    pointId: _string(json, 'pointId'),
    parentPointId: json['parentPointId'] is String
        ? json['parentPointId']! as String
        : null,
    label: json['label'] is String ? json['label']! as String : null,
    preview: _string(json, 'preview'),
    targetKind: _string(json, 'targetKind'),
    contentKinds: (json['contentKinds'] as List? ?? const [])
        .whereType<String>()
        .toList(growable: false),
    navigable: _bool(json, 'navigable'),
    reason: json['reason'] is String ? json['reason']! as String : null,
  );
}

class RemoteRewindTreePage {
  const RemoteRewindTreePage({required this.nodes, this.before});

  final List<RemoteRewindTreeNode> nodes;
  final String? before;

  factory RemoteRewindTreePage.fromJson(JsonMap json) => RemoteRewindTreePage(
    nodes: _maps(json['nodes']).map(RemoteRewindTreeNode.fromJson).toList(),
    before: json['before'] is String ? json['before']! as String : null,
  );
}

class RemoteTransientEvent {
  const RemoteTransientEvent({
    required this.id,
    required this.kind,
    required this.direction,
    required this.text,
    required this.originLabel,
    required this.recipientLabel,
    required this.createdAt,
    required this.expiresAt,
  });

  final String id;
  final String kind;
  final String direction;
  final String text;
  final String originLabel;
  final String recipientLabel;
  final int createdAt;
  final int expiresAt;

  factory RemoteTransientEvent.fromJson(JsonMap json) => RemoteTransientEvent(
    id: _string(json, 'id'),
    kind: _string(json, 'kind'),
    direction: _string(json, 'direction'),
    text: _string(json, 'text'),
    originLabel: _string(json, 'originLabel'),
    recipientLabel: _string(json, 'recipientLabel'),
    createdAt: _int(json, 'createdAt'),
    expiresAt: _int(json, 'expiresAt'),
  );
}

class ControlRequest {
  const ControlRequest({
    required this.requestId,
    required this.deviceId,
    required this.name,
    required this.action,
    required this.expiresAt,
  });

  final String requestId;
  final String deviceId;
  final String name;
  final String action;
  final int expiresAt;

  factory ControlRequest.fromJson(JsonMap json) => ControlRequest(
    requestId: _string(json, 'requestId'),
    deviceId: _string(json, 'deviceId'),
    name: _string(json, 'name'),
    action: _string(json, 'action'),
    expiresAt: _int(json, 'expiresAt'),
  );
}

class RemoteSnapshot {
  const RemoteSnapshot({
    required this.sessionId,
    required this.seq,
    required this.blocks,
    required this.rights,
    required this.status,
    required this.agents,
    required this.todos,
    required this.models,
    required this.efforts,
    required this.controlRequests,
    this.before,
    this.ask,
    this.goal,
    this.rewindPoints = const [],
    this.btwTopics = const [],
    this.operations = const [],
    this.compactModes = const [],
    this.branchSummaryEnabled,
    this.transients = const [],
    this.branchRevision,
  });

  final String sessionId;
  final int seq;
  final List<RemoteBlock> blocks;
  final Rights rights;
  final InstanceStatus status;
  final List<RemoteAgent> agents;
  final List<RemoteTodo> todos;
  final List<String> models;
  final List<String> efforts;
  final List<ControlRequest> controlRequests;
  final String? before;
  final RemoteAsk? ask;
  final RemoteGoal? goal;
  final List<RemoteRewindPoint> rewindPoints;
  final List<RemoteBtwTopic> btwTopics;
  final List<RemoteOperation> operations;
  final List<String> compactModes;
  final bool? branchSummaryEnabled;
  final List<RemoteTransientEvent> transients;
  final int? branchRevision;

  factory RemoteSnapshot.fromJson(JsonMap json) => RemoteSnapshot(
    sessionId: _string(json, 'sessionId'),
    seq: _int(json, 'seq'),
    blocks: _maps(json['blocks']).map(RemoteBlock.fromJson).toList(),
    rights: Rights.fromJson(asJsonMap(json['rights'])),
    status: InstanceStatus.fromJson(asJsonMap(json['status'])),
    agents: _maps(json['agents']).map(RemoteAgent.fromJson).toList(),
    todos: _maps(json['todos']).map(RemoteTodo.fromJson).toList(),
    models: (json['models'] as List? ?? const []).whereType<String>().toList(),
    efforts: (json['efforts'] as List? ?? const [])
        .whereType<String>()
        .toList(),
    controlRequests: _maps(json['controlRequests'])
        .map(ControlRequest.fromJson)
        .toList(),
    before: json['before'] as String?,
    ask: json['ask'] is Map ? RemoteAsk.fromJson(asJsonMap(json['ask'])) : null,
    goal: json['goal'] is Map
        ? RemoteGoal.fromJson(asJsonMap(json['goal']))
        : null,
    rewindPoints: _maps(json['rewindPoints'])
        .map(RemoteRewindPoint.fromJson)
        .toList(),
    btwTopics: _maps(json['btwTopics']).map(RemoteBtwTopic.fromJson).toList(),
    operations: _maps(json['operations'])
        .map(RemoteOperation.fromJson)
        .toList(),
    compactModes: (json['compactModes'] as List? ?? const [])
        .whereType<String>()
        .toList(growable: false),
    branchSummaryEnabled: json['branchSummaryEnabled'] is bool
        ? json['branchSummaryEnabled']! as bool
        : null,
    transients: _maps(json['transients'])
        .map(RemoteTransientEvent.fromJson)
        .toList(growable: false),
    branchRevision: json['branchRevision'] is num
        ? (json['branchRevision']! as num).toInt()
        : null,
  );
}

class RemoteNotification {
  const RemoteNotification({
    required this.kind,
    required this.instanceId,
    required this.sessionId,
    required this.at,
    this.requestId,
  });

  final String kind;
  final String instanceId;
  final String sessionId;
  final int at;
  final String? requestId;

  static RemoteNotification? tryParse(Object? input) {
    if (input is! String) return null;
    try {
      final decoded = jsonDecode(input);
      if (decoded is! Map) return null;
      final json = asJsonMap(decoded);
      if (json['v'] != 1 ||
          json['type'] != 'notification' ||
          json.keys.any(
            (key) => !const {
              'v',
              'type',
              'kind',
              'instanceId',
              'sessionId',
              'requestId',
              'at',
            }.contains(key),
          ) ||
          !const {
            'complete',
            'ask',
            'control_request',
            'control_decision',
          }.contains(json['kind']) ||
          json['instanceId'] is! String ||
          json['sessionId'] is! String ||
          (json.containsKey('requestId') && json['requestId'] is! String) ||
          json['at'] is! int) {
        return null;
      }
      return RemoteNotification(
        kind: json['kind']! as String,
        instanceId: json['instanceId']! as String,
        sessionId: json['sessionId']! as String,
        at: json['at']! as int,
        requestId: json['requestId'] as String?,
      );
    } on FormatException {
      return null;
    }
  }
}
