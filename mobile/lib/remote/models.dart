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

class GitStatus {
  const GitStatus({
    required this.staged,
    required this.unstaged,
    required this.untracked,
  });

  final int staged;
  final int unstaged;
  final int untracked;

  bool get isDirty => staged > 0 || unstaged > 0 || untracked > 0;

  factory GitStatus.fromJson(JsonMap json) => GitStatus(
    staged: _int(json, 'staged'),
    unstaged: _int(json, 'unstaged'),
    untracked: _int(json, 'untracked'),
  );

  JsonMap toJson() => {
    'staged': staged,
    'unstaged': unstaged,
    'untracked': untracked,
  };
}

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
    this.gitStatus,
    this.inputTokens,
    this.outputTokens,
    this.cacheRead,
    this.cacheWrite,
    this.sessionTokens,
    this.subagentTokens,
    this.timeSpentMs,
    this.cost,
    this.sessionCost,
    this.modelDialRate,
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
  final GitStatus? gitStatus;
  final int? inputTokens;
  final int? outputTokens;
  final int? cacheRead;
  final int? cacheWrite;
  final int? sessionTokens;
  final int? subagentTokens;
  final int? timeSpentMs;
  final double? cost;
  final double? sessionCost;
  final double? modelDialRate;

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
    gitStatus: json['gitStatus'] is Map
        ? GitStatus.fromJson(asJsonMap(json['gitStatus']))
        : null,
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
    sessionTokens: json['sessionTokens'] is num
        ? (json['sessionTokens']! as num).toInt()
        : null,
    subagentTokens: json['subagentTokens'] is num
        ? (json['subagentTokens']! as num).toInt()
        : null,
    timeSpentMs: json['timeSpentMs'] is num
        ? (json['timeSpentMs']! as num).toInt()
        : null,
    cost: _double(json, 'cost'),
    sessionCost: _double(json, 'sessionCost'),
    modelDialRate: _double(json, 'modelDialRate'),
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
    if (gitStatus != null) 'gitStatus': gitStatus!.toJson(),
    if (inputTokens != null) 'inputTokens': inputTokens,
    if (outputTokens != null) 'outputTokens': outputTokens,
    if (cacheRead != null) 'cacheRead': cacheRead,
    if (cacheWrite != null) 'cacheWrite': cacheWrite,
    if (sessionTokens != null) 'sessionTokens': sessionTokens,
    if (subagentTokens != null) 'subagentTokens': subagentTokens,
    if (timeSpentMs != null) 'timeSpentMs': timeSpentMs,
    if (cost != null) 'cost': cost,
    if (sessionCost != null) 'sessionCost': sessionCost,
    if (modelDialRate != null) 'modelDialRate': modelDialRate,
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

class LauncherProject {
  const LauncherProject({
    required this.projectId,
    required this.label,
    this.models = const [],
    this.effortsByModel = const {},
  });

  final String projectId;
  final String label;
  final List<String> models;
  final Map<String, List<String>> effortsByModel;

  factory LauncherProject.fromJson(JsonMap json) {
    final efforts = asJsonMap(json['effortsByModel']);
    return LauncherProject(
      projectId: _string(json, 'projectId'),
      label: _string(json, 'label'),
      models: (json['models'] as List? ?? const []).whereType<String>().toList(
        growable: false,
      ),
      effortsByModel: {
        for (final entry in efforts.entries)
          if (entry.value is List)
            entry.key: (entry.value! as List).whereType<String>().toList(),
      },
    );
  }
}

class LauncherPresence {
  const LauncherPresence({
    required this.computerId,
    required this.label,
    required this.ownerId,
    required this.ownerName,
    required this.projects,
    this.directoryMode = 'restricted',
  });

  final String computerId;
  final String label;
  final String ownerId;
  final String ownerName;
  final List<LauncherProject> projects;
  final String directoryMode;

  factory LauncherPresence.fromJson(JsonMap json) {
    return LauncherPresence(
      computerId: _string(json, 'computerId'),
      label: _string(json, 'label', 'OMP 电脑'),
      ownerId: _string(json, 'ownerId'),
      ownerName: _string(json, 'ownerName'),
      directoryMode: json['directoryMode'] == 'owner' ? 'owner' : 'restricted',
      projects: _maps(json['projects'])
          .map(LauncherProject.fromJson)
          .where((project) => project.projectId.isNotEmpty)
          .toList(growable: false),
    );
  }
}

class LaunchDirectoryEntry {
  const LaunchDirectoryEntry({
    required this.name,
    required this.path,
    required this.isDirectory,
  });

  final String name;
  final String path;
  final bool isDirectory;

  factory LaunchDirectoryEntry.fromJson(JsonMap json) => LaunchDirectoryEntry(
    name: _string(json, 'name'),
    path: _string(json, 'path'),
    isDirectory: _bool(json, 'isDirectory'),
  );
}

class LaunchDirectoryResult {
  const LaunchDirectoryResult({
    required this.requestId,
    required this.computerId,
    required this.action,
    required this.state,
    this.path,
    this.entries = const [],
    this.directoryId,
    this.startingDirectories,
    this.offset,
    this.hasMore,
    this.models = const [],
    this.effortsByModel = const {},
    this.message,
  });

  final String requestId;
  final String computerId;
  final String action;
  final String state;
  final String? path;
  final List<LaunchDirectoryEntry> entries;
  final String? directoryId;
  final List<String>? startingDirectories;
  final int? offset;
  final bool? hasMore;
  final List<String> models;
  final Map<String, List<String>> effortsByModel;
  final String? message;

  factory LaunchDirectoryResult.fromJson(JsonMap json) {
    final efforts = asJsonMap(json['effortsByModel']);
    return LaunchDirectoryResult(
      requestId: _string(json, 'requestId'),
      computerId: _string(json, 'computerId'),
      action: _string(json, 'action'),
      state: _string(json, 'state'),
      path: json['path'] as String?,
      entries: _maps(json['entries'])
          .map(LaunchDirectoryEntry.fromJson)
          .toList(growable: false),
      directoryId: json['directoryId'] as String?,
      startingDirectories: json.containsKey('startingDirectories')
          ? (json['startingDirectories'] as List? ?? const [])
                .whereType<String>()
                .toList(growable: false)
          : null,
      offset: json['offset'] is num ? (json['offset']! as num).toInt() : null,
      hasMore: json['hasMore'] as bool?,
      models: (json['models'] as List? ?? const []).whereType<String>().toList(
        growable: false,
      ),
      effortsByModel: {
        for (final entry in efforts.entries)
          if (entry.value is List)
            entry.key: (entry.value! as List).whereType<String>().toList(),
      },
      message: json['message'] as String?,
    );
  }
}

class RemoteLaunchRequest {
  const RemoteLaunchRequest({
    required this.requestId,
    required this.computerId,
    required this.projectId,
    required this.ownerId,
    required this.state,
    this.projectLabel,
    this.directoryId,
    this.computerLabel,
    this.model,
    this.effort,
    this.expiresAt,
    this.sessionId,
    this.instanceId,
    this.message,
    this.requesterIdentityId,
    this.requesterDeviceId,
    this.requesterName,
    this.decision,
  });

  final String requestId;
  final String computerId;
  final String projectId;
  final String ownerId;
  final String state;
  final String? projectLabel;
  final String? directoryId;
  final String? computerLabel;
  final String? model;
  final String? effort;
  final int? expiresAt;
  final String? sessionId;
  final String? instanceId;
  final String? message;
  final String? requesterIdentityId;
  final String? requesterDeviceId;
  final String? requesterName;
  final String? decision;

  bool get isPending => const {
    'pending',
    'sending',
    'checking',
    'deciding',
    'starting',
  }.contains(state);
  bool get isExpired =>
      expiresAt != null && expiresAt! <= DateTime.now().millisecondsSinceEpoch;
  bool canDecide(String identityId) =>
      state == 'pending' &&
      expiresAt != null &&
      !isExpired &&
      ownerId.isNotEmpty &&
      ownerId == identityId &&
      requesterIdentityId != null &&
      requesterIdentityId != ownerId;

  RemoteLaunchRequest copyWith({
    String? ownerId,
    String? computerLabel,
    String? state,
    String? projectLabel,
    String? directoryId,
    String? sessionId,
    String? instanceId,
    String? message,
    String? decision,
    bool clearMessage = false,
  }) => RemoteLaunchRequest(
    requestId: requestId,
    computerId: computerId,
    projectId: projectId,
    ownerId: ownerId ?? this.ownerId,
    state: state ?? this.state,
    computerLabel: computerLabel ?? this.computerLabel,
    projectLabel: projectLabel ?? this.projectLabel,
    directoryId: directoryId ?? this.directoryId,
    model: model,
    effort: effort,
    expiresAt: expiresAt,
    sessionId: sessionId ?? this.sessionId,
    instanceId: instanceId ?? this.instanceId,
    message: clearMessage ? null : message ?? this.message,
    requesterIdentityId: requesterIdentityId,
    requesterDeviceId: requesterDeviceId,
    requesterName: requesterName,
    decision: decision ?? this.decision,
  );
}

class Grant {
  const Grant({
    required this.grantId,
    required this.deviceId,
    required this.name,
    this.expiresAt,
    this.source,
  });

  final String grantId;
  final String deviceId;
  final String name;
  final int? expiresAt;
  final String? source;

  factory Grant.fromJson(JsonMap json) => Grant(
    grantId: _string(json, 'grantId'),
    deviceId: _string(json, 'deviceId'),
    name: _string(json, 'name'),
    expiresAt: json['expiresAt'] as int?,
    source: json['source'] == 'open' ? 'open' : null,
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
    this.intent,
    this.summary,
    this.state,
    this.sender,
    this.senderIdentityId,
    this.editableText,
    this.editableTextPrefix,
    this.textBytes,
    this.editableTextBytes,
    this.textLengthBytes,
    this.editableTextLengthBytes,
    this.attachmentsTruncated = false,
    this.attachments,
  });

  final String blockId;
  final String kind;
  final String text;
  final String? title;
  final String? intent;
  final String? summary;
  final String? state;
  final String? sender;
  final String? senderIdentityId;
  final String? editableText;
  final String? editableTextPrefix;
  final int? textBytes;
  final int? editableTextBytes;
  final int? textLengthBytes;
  final int? editableTextLengthBytes;
  final bool attachmentsTruncated;
  final List<RemoteAttachment>? attachments;

  factory RemoteBlock.fromJson(JsonMap json) {
    final editableTextBytes = json['editableTextBytes'] is num
        ? (json['editableTextBytes']! as num).toInt()
        : null;
    final text = _string(json, 'text');
    final editableTextValue = json['editableText'] as String?;
    return RemoteBlock(
      blockId: _string(json, 'blockId'),
      kind: _string(json, 'kind'),
      text: text,
      title: json['title'] as String?,
      intent: json['intent'] as String?,
      summary: json['summary'] as String?,
      state: json['state'] as String?,
      sender: json['sender'] as String?,
      senderIdentityId: json['senderIdentityId'] as String?,
      editableText: editableTextBytes == null ? editableTextValue : null,
      editableTextPrefix: editableTextBytes == null ? null : editableTextValue,
      textBytes: json['textBytes'] is num
          ? (json['textBytes']! as num).toInt()
          : null,
      editableTextBytes: editableTextBytes,
      textLengthBytes: utf8.encode(text).length,
      editableTextLengthBytes: editableTextValue == null
          ? null
          : utf8.encode(editableTextValue).length,
      attachmentsTruncated: json['attachmentsTruncated'] == true,
      attachments: json['attachments'] is List
          ? _maps(json['attachments'])
                .map(RemoteAttachment.fromJson)
                .toList(growable: false)
          : null,
    );
  }

  RemoteBlock withText(String value, {int? totalBytes, int? valueBytes}) =>
      RemoteBlock(
        blockId: blockId,
        kind: kind,
        text: value,
        title: title,
        intent: intent,
        summary: summary,
        state: state,
        sender: sender,
        senderIdentityId: senderIdentityId,
        editableText: editableText,
        editableTextPrefix: editableTextPrefix,
        textBytes: totalBytes,
        editableTextBytes: editableTextBytes,
        textLengthBytes: valueBytes ?? utf8.encode(value).length,
        editableTextLengthBytes: editableTextLengthBytes,
        attachmentsTruncated: attachmentsTruncated,
        attachments: attachments,
      );

  RemoteBlock withEditableText(
    String value, {
    int? totalBytes,
    int? valueBytes,
  }) => RemoteBlock(
    blockId: blockId,
    kind: kind,
    text: text,
    title: title,
    intent: intent,
    summary: summary,
    state: state,
    sender: sender,
    senderIdentityId: senderIdentityId,
    editableText: totalBytes == null ? value : null,
    editableTextPrefix: totalBytes == null ? null : value,
    textBytes: textBytes,
    editableTextBytes: totalBytes,
    textLengthBytes: textLengthBytes,
    editableTextLengthBytes: valueBytes ?? utf8.encode(value).length,
    attachmentsTruncated: attachmentsTruncated,
    attachments: attachments,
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
    this.name,
    this.role,
    this.model,
    this.effort,
    this.tool,
    this.intent,
  });
  final String id;
  final String title;
  final String status;
  final String? result;
  final String? activity;
  final String? name;
  final String? role;
  final String? model;
  final String? effort;
  final String? tool;
  final String? intent;
  String get displayName {
    final value = name?.trim();
    if (value != null && value.isNotEmpty) return value;
    final identifier = id.trim();
    return identifier.isNotEmpty ? identifier : title;
  }

  String? get displayRole {
    final value = role?.trim();
    final shown = value != null && value.isNotEmpty ? value : title.trim();
    return shown.isEmpty || shown == displayName ? null : shown;
  }

  String? get modelLabel {
    final value = model?.trim();
    if (value == null || value.isEmpty) return null;
    final level = effort?.trim();
    return level == null ||
            level.isEmpty ||
            level == "off" ||
            level == "inherit"
        ? value
        : "$value · $level";
  }

  String? get currentWork {
    if (status != "running") return null;
    final currentTool = tool?.trim();
    final currentIntent = intent?.trim();
    if (currentTool != null && currentTool.isNotEmpty) {
      return currentIntent == null || currentIntent.isEmpty
          ? currentTool
          : "$currentTool · $currentIntent";
    }
    if (currentIntent != null && currentIntent.isNotEmpty) return currentIntent;
    final currentActivity = activity?.trim();
    return currentActivity == null || currentActivity.isEmpty
        ? null
        : currentActivity;
  }

  factory RemoteAgent.fromJson(JsonMap json) => RemoteAgent(
    id: _string(json, "id"),
    title: _string(json, "title"),
    status: _string(json, "status"),
    result: json["result"] is String ? json["result"]! as String : null,
    activity: json["activity"] is String ? json["activity"]! as String : null,
    name: json["name"] is String ? json["name"]! as String : null,
    role: json["role"] is String ? json["role"]! as String : null,
    model: json["model"] is String ? json["model"]! as String : null,
    effort: json["effort"] is String ? json["effort"]! as String : null,
    tool: json["tool"] is String ? json["tool"]! as String : null,
    intent: json["intent"] is String ? json["intent"]! as String : null,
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
  const RemoteGoal({
    required this.text,
    required this.status,
    this.tokensUsed = 0,
    this.tokenBudget,
    this.timeUsedSeconds = 0,
  });

  final String text;
  final String status;
  final int tokensUsed;
  final int? tokenBudget;
  final int timeUsedSeconds;

  factory RemoteGoal.fromJson(JsonMap json) => RemoteGoal(
    text: _string(json, 'text'),
    status: _string(json, 'status'),
    tokensUsed: _int(json, 'tokensUsed').clamp(0, 1 << 53).toInt(),
    tokenBudget: json['tokenBudget'] is num
        ? (json['tokenBudget']! as num).toInt().clamp(0, 1 << 53).toInt()
        : null,
    timeUsedSeconds: _int(json, 'timeUsedSeconds').clamp(0, 1 << 53).toInt(),
  );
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

class RemoteQueuedMessages {
  const RemoteQueuedMessages({
    this.steering = const [],
    this.followUp = const [],
    this.liveSteered = 0,
  });

  final List<String> steering;
  final List<String> followUp;
  final int liveSteered;

  bool get isEmpty => steering.isEmpty && followUp.isEmpty;

  factory RemoteQueuedMessages.fromJson(JsonMap json) {
    final steering = (json['steering'] as List? ?? const [])
        .whereType<String>()
        .toList(growable: false);
    return RemoteQueuedMessages(
      steering: steering,
      followUp: (json['followUp'] as List? ?? const [])
          .whereType<String>()
          .toList(growable: false),
      liveSteered: _int(json, 'liveSteered').clamp(0, steering.length).toInt(),
    );
  }
}

class RemoteResumeSession {
  const RemoteResumeSession({
    required this.id,
    required this.modifiedAt,
    this.title,
    this.preview,
  });

  final String id;
  final int modifiedAt;
  final String? title;
  final String? preview;

  factory RemoteResumeSession.fromJson(JsonMap json) => RemoteResumeSession(
    id: _string(json, 'id'),
    modifiedAt: _int(json, 'modifiedAt'),
    title: json['title'] is String ? json['title']! as String : null,
    preview: json['preview'] is String ? json['preview']! as String : null,
  );
}

class RemoteProjectFile {
  const RemoteProjectFile({required this.name, required this.directory});

  final String name;
  final bool directory;

  factory RemoteProjectFile.fromJson(JsonMap json) => RemoteProjectFile(
    name: _string(json, 'name'),
    directory: _bool(json, 'directory'),
  );
}

class RemoteProjectFilesPage {
  const RemoteProjectFilesPage({
    required this.path,
    required this.entries,
    this.nextCursor,
  });

  final String path;
  final List<RemoteProjectFile> entries;
  final String? nextCursor;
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
    this.controlOpen = false,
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
    this.queuedMessages = const RemoteQueuedMessages(),
    this.promptPreset = 'default',
    this.promptPresets = const ['default'],
    this.fastModeActive = false,
    this.globalFastModeEnabled = false,
    this.imagineModeEnabled,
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
  final bool controlOpen;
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
  final RemoteQueuedMessages queuedMessages;
  final String promptPreset;
  final List<String> promptPresets;
  final bool fastModeActive;
  final bool globalFastModeEnabled;
  final bool? imagineModeEnabled;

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
    controlOpen: _bool(json, 'controlOpen'),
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
    queuedMessages: json['queuedMessages'] is Map
        ? RemoteQueuedMessages.fromJson(asJsonMap(json['queuedMessages']))
        : const RemoteQueuedMessages(),
    promptPreset: json['promptPreset'] is String
        ? json['promptPreset']! as String
        : 'default',
    promptPresets: (json['promptPresets'] as List? ?? const ['default'])
        .whereType<String>()
        .toList(growable: false),
    fastModeActive: _bool(json, 'fastModeActive'),
    globalFastModeEnabled: _bool(json, 'globalFastModeEnabled'),
    imagineModeEnabled: json['imagineModeEnabled'] is bool
        ? json['imagineModeEnabled']! as bool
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
    this.computerId,
    this.computerLabel,
    this.projectId,
    this.projectLabel,
    this.model,
    this.effort,
    this.expiresAt,
    this.ownerId,
    this.requesterIdentityId,
    this.requesterDeviceId,
    this.requesterName,
  });

  final String kind;
  final String instanceId;
  final String sessionId;
  final int at;
  final String? requestId;
  final String? computerId;
  final String? computerLabel;
  final String? projectId;
  final String? projectLabel;
  final String? model;
  final String? effort;
  final int? expiresAt;
  final String? ownerId;
  final String? requesterIdentityId;
  final String? requesterDeviceId;
  final String? requesterName;

  factory RemoteNotification.fromLaunchPending(
    JsonMap json, {
    String? computerLabel,
    String? projectLabel,
    String? ownerId,
    String? requesterName,
  }) {
    final requester = asJsonMap(json['requester']);
    final computerId = _string(json, 'computerId');
    return RemoteNotification(
      kind: 'launch_request',
      instanceId: computerId,
      sessionId: '',
      requestId: _string(json, 'requestId'),
      at: DateTime.now().millisecondsSinceEpoch,
      computerId: computerId,
      computerLabel: computerLabel,
      projectId: _string(json, 'projectId'),
      projectLabel: projectLabel,
      model: json['model'] as String?,
      effort: json['effort'] as String?,
      expiresAt: json['expiresAt'] is num
          ? (json['expiresAt']! as num).toInt()
          : null,
      ownerId: ownerId,
      requesterIdentityId: requester['identityId'] as String?,
      requesterDeviceId: requester['deviceId'] as String?,
      requesterName:
          requesterName ??
          (requester['name'] is String ? requester['name']! as String : null),
    );
  }

  JsonMap toJson() => {
    'v': 1,
    'type': 'notification',
    'kind': kind,
    'instanceId': instanceId,
    'sessionId': sessionId,
    if (requestId != null) 'requestId': requestId,
    'at': at,
    if (computerId != null) 'computerId': computerId,
    if (computerLabel != null) 'computerLabel': computerLabel,
    if (projectId != null) 'projectId': projectId,
    if (projectLabel != null) 'projectLabel': projectLabel,
    if (model != null) 'model': model,
    if (effort != null) 'effort': effort,
    if (expiresAt != null) 'expiresAt': expiresAt,
    if (ownerId != null) 'ownerId': ownerId,
    if (requesterIdentityId != null) 'requesterIdentityId': requesterIdentityId,
    if (requesterDeviceId != null) 'requesterDeviceId': requesterDeviceId,
    if (requesterName != null) 'requesterName': requesterName,
  };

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
              'computerId',
              'computerLabel',
              'projectId',
              'projectLabel',
              'model',
              'effort',
              'expiresAt',
              'ownerId',
              'requesterIdentityId',
              'requesterDeviceId',
              'requesterName',
            }.contains(key),
          ) ||
          !const {
            'complete',
            'ask',
            'control_request',
            'control_decision',
            'launch_request',
          }.contains(json['kind']) ||
          json['instanceId'] is! String ||
          json['sessionId'] is! String ||
          (json.containsKey('requestId') && json['requestId'] is! String) ||
          (json.containsKey('computerId') && json['computerId'] is! String) ||
          (json.containsKey('computerLabel') &&
              json['computerLabel'] is! String) ||
          (json.containsKey('projectId') && json['projectId'] is! String) ||
          (json.containsKey('projectLabel') &&
              json['projectLabel'] is! String) ||
          (json.containsKey('model') && json['model'] is! String) ||
          (json.containsKey('effort') && json['effort'] is! String) ||
          (json.containsKey('expiresAt') && json['expiresAt'] is! int) ||
          (json.containsKey('ownerId') && json['ownerId'] is! String) ||
          (json.containsKey('requesterIdentityId') &&
              json['requesterIdentityId'] is! String) ||
          (json.containsKey('requesterDeviceId') &&
              json['requesterDeviceId'] is! String) ||
          (json.containsKey('requesterName') &&
              json['requesterName'] is! String) ||
          json['at'] is! int) {
        return null;
      }
      return RemoteNotification(
        kind: json['kind']! as String,
        instanceId: json['instanceId']! as String,
        sessionId: json['sessionId']! as String,
        at: json['at']! as int,
        requestId: json['requestId'] as String?,
        computerId: json['computerId'] as String?,
        computerLabel: json['computerLabel'] as String?,
        projectId: json['projectId'] as String?,
        projectLabel: json['projectLabel'] as String?,
        model: json['model'] as String?,
        effort: json['effort'] as String?,
        expiresAt: json['expiresAt'] as int?,
        ownerId: json['ownerId'] as String?,
        requesterIdentityId: json['requesterIdentityId'] as String?,
        requesterDeviceId: json['requesterDeviceId'] as String?,
        requesterName: json['requesterName'] as String?,
      );
    } on FormatException {
      return null;
    }
  }
}
