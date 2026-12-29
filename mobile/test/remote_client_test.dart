import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/models.dart';
import 'package:omp_remote/remote/remote_client.dart';

// A self-signed loopback-only fixture; never use this key for an app release.
void main() {
  test(
    'authenticates over test-CA WSS and returns activation credential',
    () async {
      final certificate = File('test/fixtures/loopback.crt.pem')
          .readAsStringSync();
      final key = File('test/fixtures/loopback.key.pem').readAsStringSync();
      final serverContext = SecurityContext()
        ..useCertificateChainBytes(utf8.encode(certificate))
        ..usePrivateKeyBytes(utf8.encode(key));
      final clientContext = SecurityContext()
        ..setTrustedCertificatesBytes(utf8.encode(certificate));
      final server = await HttpServer.bindSecure(
        InternetAddress.loopbackIPv4,
        0,
        serverContext,
      );
      final incoming = StreamController<JsonMap>.broadcast();
      final sockets = <WebSocket>[];
      final subscription = server.listen((request) async {
        final socket = await WebSocketTransformer.upgrade(request);
        sockets.add(socket);
        socket.listen((raw) {
          final frame = Map<String, Object?>.from(jsonDecode(raw) as Map);
          incoming.add(frame);
          switch (frame['type']) {
            case 'activate':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'activated',
                  'id': frame['id'],
                  'credential': 'test-device-credential',
                  'identityId': 'identity-a',
                  'name': 'Alice',
                  'deviceId': 'device-a',
                  'kind': 'phone',
                  'label': 'test phone',
                }),
              );
            case 'auth':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'authenticated',
                  'id': frame['id'],
                  'connectionId': 'connection-a',
                  'identityId': 'identity-a',
                  'name': 'Alice',
                  'deviceId': 'device-a',
                  'kind': 'phone',
                  'label': 'test phone',
                }),
              );
            case 'instances_get':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'instances',
                  'id': frame['id'],
                  'instances': [],
                }),
              );
            case 'launchers_get':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'launchers',
                  'id': frame['id'],
                  'launchers': [
                    {
                      'computerId': 'computer-a',
                      'label': 'Alice desktop',
                      'ownerId': 'identity-a',
                      'ownerName': 'Alice',
                      'directoryMode': 'owner',
                      'projects': [
                        {
                          'projectId': 'opaque-project',
                          'label': '/work/a',
                          'models': ['openai-codex/gpt-6-luna'],
                          'effortsByModel': {
                            'openai-codex/gpt-6-luna': ['medium'],
                          },
                        },
                      ],
                    },
                  ],
                }),
              );
            case 'launch_directory_request':
              final action = frame['action'] as String;
              final path = frame['path'] as String?;
              final offset = frame['offset'] as int? ?? 0;
              final directoryPath = path ?? '/home/Alice';
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'launch_directory_result',
                  'requestId': frame['id'],
                  'computerId': frame['computerId'],
                  'action': action,
                  'state': 'ok',
                  if (action == 'list') ...{
                    'path': directoryPath,
                    'offset': offset,
                    'hasMore': offset == 0,
                    if (path == null)
                      'startingDirectories': [
                        '/home/Alice',
                        '/home/Alice/other',
                      ],
                    'entries': offset == 0
                        ? List.generate(
                            100,
                            (index) => {
                              'name': '目录 ${index + 1}',
                              'path': '$directoryPath/目录 ${index + 1}',
                              'isDirectory': true,
                            },
                          )
                        : [
                            {
                              'name': '目录 101',
                              'path': '$directoryPath/目录 101',
                              'isDirectory': true,
                            },
                          ],
                  },
                  if (action == 'mkdir') 'path': '$path/${frame['name']}',
                  if (action == 'select') ...{
                    'path': path,
                    'directoryId': 'opaque-directory-token',
                    'models': ['openai-codex/gpt-6-luna'],
                    'effortsByModel': {
                      'openai-codex/gpt-6-luna': ['medium'],
                    },
                  },
                }),
              );
            case 'send':
              final payload = asJsonMap(frame['payload']);
              if (payload['type'] == 'report') {
                if (payload['range'] == '1h') {
                  socket.add(
                    jsonEncode({
                      'v': 1,
                      'type': 'error',
                      'id': payload['id'],
                      'code': 'invalid_range',
                      'message': '此范围不可用',
                    }),
                  );
                } else {
                  final dashboard = payload['report'] == 'dashboard';
                  final throughput = payload['report'] == 'throughput';
                  socket.add(
                    jsonEncode({
                      'v': 1,
                      'type': 'delivery',
                      'instanceId': frame['instanceId'],
                      'payload': {
                        'type': 'report',
                        'id': payload['id'],
                        'instanceId': payload['computerId'] == 'wrong-computer'
                            ? 'other-instance'
                            : frame['instanceId'],
                        'report': payload['report'],
                        'data': dashboard
                            ? {
                                'range': payload['range'] ?? '24h',
                                'period': {
                                  'from': 1000,
                                  'through': 2000,
                                  'currentDay': '2026-12-24',
                                },
                                'summary': {
                                  'requests': 4,
                                  'successfulRequests': 3,
                                  'failedRequests': 1,
                                  'errorRate': 0.25,
                                  'inputTokens': 20,
                                  'outputTokens': 10,
                                  'cacheReadTokens': 2,
                                  'cacheWriteTokens': 1,
                                  'cacheRate': 0.1,
                                  'cacheSavings': 0.02,
                                  'costAvailable': true,
                                  'apiEquivalentCost': 0.03,
                                  'unpricedRequests': 1,
                                  'activeTimeMs': 1200,
                                  'avgDurationMs': 300,
                                  'avgTtftMs': 50,
                                  'avgTokensPerSecond': 10,
                                  'costBreakdown': {
                                    'input': 0.01,
                                    'output': 0.015,
                                    'cacheRead': 0.002,
                                    'cacheWrite': 0.003,
                                  },
                                },
                                'series': [],
                                'models': [],
                                'providers': [],
                                'attribution': [],
                                'costSeries': [],
                                'supportsThroughput': true,
                              }
                            : throughput
                            ? {
                                'sampledAt': 1798560000000,
                                'windowSeconds': 10,
                                'inputTokensPerSecond': 12450.5,
                                'outputTokensPerSecond': 87.25,
                              }
                            : {
                                'snapshotAt': 1234,
                                'snapshotSource': 'history',
                                if (payload['refresh'] == true)
                                  'checkedAt': 5678,
                                'providers': [],
                                'activity': {
                                  'from': '2026-01-01',
                                  'through': '2026-12-31',
                                  'costAvailable': false,
                                  'totalRequests': 4,
                                  'totalTokens': 30,
                                  'totalCost': 0,
                                  'daily': [],
                                },
                              },
                      },
                    }),
                  );
                }
              } else if (payload['type'] == 'control_open') {
                socket.add(
                  jsonEncode({
                    'v': 1,
                    'type': 'delivery',
                    'instanceId': frame['instanceId'],
                    'payload': {
                      'type': 'ack',
                      'id': payload['id'],
                      'accepted': true,
                    },
                  }),
                );
              } else if (payload['type'] == 'quota_reset') {
                socket.add(
                  jsonEncode({
                    'v': 1,
                    'type': 'delivery',
                    'instanceId': frame['instanceId'],
                    'payload': payload['action'] == 'list'
                        ? {
                            'type': 'quota_reset',
                            'id': payload['id'],
                            'instanceId': frame['instanceId'],
                            'action': 'list',
                            'options': [
                              {
                                'selectionId': 'opaque-selection',
                                'provider': 'openai-codex',
                                'providerLabel': 'OpenAI Codex',
                                'label': 'active account',
                                'availableCount': 2,
                                'redeemableCount': 1,
                                'active': true,
                              },
                            ],
                          }
                        : {
                            'type': 'quota_reset',
                            'id': payload['id'],
                            'instanceId': frame['instanceId'],
                            'action': 'redeem',
                            'ok': true,
                            'code': 'reset',
                          },
                  }),
                );
              }
            case 'pair_confirm':
              socket.add(
                jsonEncode({
                  'v': 1,
                  'type': 'paired',
                  'id': frame['id'],
                  'computer': {
                    'computerId': 'computer-a',
                    'label': 'Alice desktop',
                    'enabled': true,
                  },
                  'ownerId': 'identity-a',
                  'ownerName': 'Alice',
                }),
              );
          }
        });
      });

      final httpClient = HttpClient(context: clientContext);
      final client = await RemoteClient.connect(
        Uri.parse('wss://127.0.0.1:${server.port}/v1'),
        httpClient: httpClient,
      );
      addTearDown(() async {
        await client.close();
        await incoming.close();
        for (final socket in sockets) {
          await socket.close();
        }
        await subscription.cancel();
        await server.close(force: true);
        httpClient.close(force: true);
      });

      final activation = await client.activateAndAuthenticate(
        code: 'test-only-code',
        name: 'Alice',
        label: 'test phone',
      );
      expect(activation.credential, 'test-device-credential');
      expect(activation.response['type'], 'authenticated');
      expect(activation.response['identityId'], 'identity-a');
      expect(activation.response['deviceId'], 'device-a');

      final instances = await client.getInstances();
      expect(instances['type'], 'instances');
      expect(instances['instances'], isEmpty);
      final launchers = await client.getLaunchers();
      expect(launchers['type'], 'launchers');
      expect(
        asJsonMap((launchers['launchers'] as List).first)['computerId'],
        'computer-a',
      );
      expect(
        asJsonMap((launchers['launchers'] as List).first)['directoryMode'],
        'owner',
      );
      expect(
        asJsonMap((launchers['launchers'] as List).first)
            .containsKey('startingDirectories'),
        isFalse,
      );

      final launchRequestFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_request',
      );
      final launchRequestId = client.requestLaunch(
        computerId: 'computer-a',
        projectId: 'opaque-project',
        model: 'openai-codex/gpt-6-luna',
        effort: 'medium',
      );
      final launchRequest = await launchRequestFrame;
      expect(launchRequest['id'], launchRequestId);
      expect(launchRequest['computerId'], 'computer-a');
      expect(launchRequest['projectId'], 'opaque-project');
      expect(launchRequest['model'], 'openai-codex/gpt-6-luna');
      expect(launchRequest['effort'], 'medium');
      expect(launchRequest.containsKey('path'), isFalse);

      final initialDirectoryFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_directory_request',
      );
      final initialDirectoryResult = client.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'list',
      );
      final initialDirectoryRequest = await initialDirectoryFrame;
      expect(initialDirectoryRequest['action'], 'list');
      expect(initialDirectoryRequest.containsKey('path'), isFalse);
      final initialDirectory = await initialDirectoryResult;
      expect(initialDirectory.path, '/home/Alice');
      expect(initialDirectory.offset, 0);
      expect(initialDirectory.hasMore, isTrue);
      expect(initialDirectory.entries, hasLength(100));
      expect(initialDirectory.startingDirectories, [
        '/home/Alice',
        '/home/Alice/other',
      ]);

      final absoluteListFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_directory_request',
      );
      final absoluteListResult = client.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'list',
        path: '/home/Alice/项目 中文',
        offset: 100,
      );
      final absoluteListRequest = await absoluteListFrame;
      expect(absoluteListRequest['path'], '/home/Alice/项目 中文');
      expect(absoluteListRequest['offset'], 100);
      final absoluteList = await absoluteListResult;
      expect(absoluteList.path, '/home/Alice/项目 中文');
      expect(absoluteList.entries.single.name, '目录 101');
      expect(absoluteList.hasMore, isFalse);
      expect(absoluteList.startingDirectories, isNull);

      final mkdirFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_directory_request',
      );
      final mkdirResult = client.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'mkdir',
        path: '/home/Alice',
        name: '新文件夹',
      );
      final mkdirRequest = await mkdirFrame;
      expect(mkdirRequest['path'], '/home/Alice');
      expect(mkdirRequest['name'], '新文件夹');
      expect((await mkdirResult).path, '/home/Alice/新文件夹');

      final selectFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_directory_request',
      );
      final selectResult = client.requestLaunchDirectory(
        computerId: 'computer-a',
        action: 'select',
        path: '/home/Alice/项目 中文',
      );
      final selectRequest = await selectFrame;
      expect(selectRequest['path'], '/home/Alice/项目 中文');
      final selectedDirectory = await selectResult;
      expect(selectedDirectory.directoryId, 'opaque-directory-token');
      expect(selectedDirectory.models, ['openai-codex/gpt-6-luna']);
      expect(selectedDirectory.effortsByModel['openai-codex/gpt-6-luna'], [
        'medium',
      ]);

      final directoryLaunchFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_request',
      );
      final directoryLaunchId = client.requestLaunch(
        computerId: 'computer-a',
        directoryId: selectedDirectory.directoryId,
        model: 'openai-codex/gpt-6-luna',
        effort: 'medium',
      );
      final directoryLaunch = await directoryLaunchFrame;
      expect(directoryLaunch['id'], directoryLaunchId);
      expect(directoryLaunch['directoryId'], 'opaque-directory-token');
      expect(directoryLaunch.containsKey('projectId'), isFalse);
      expect(directoryLaunch.containsKey('path'), isFalse);

      final launchCheckFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_check',
      );
      final checkId = client.checkLaunchRequest(launchRequestId);
      final launchCheck = await launchCheckFrame;
      expect(launchCheck['id'], checkId);
      expect(launchCheck['requestId'], launchRequestId);

      final launchDecisionFrame = incoming.stream.firstWhere(
        (frame) => frame['type'] == 'launch_decide',
      );
      client.decideLaunch(requestId: launchRequestId, decision: 'allow');
      final launchDecision = await launchDecisionFrame;
      expect(launchDecision['id'], launchRequestId);
      expect(launchDecision['requestId'], launchRequestId);
      expect(launchDecision['decision'], 'allow');

      final actionFrame = incoming.stream.firstWhere((frame) {
        final payload = asJsonMap(frame['payload']);
        return frame['type'] == 'send' && payload['type'] == 'action';
      });
      final actionId = await client.sendAction('instance-a', 'session-a', {
        'kind': 'queue',
        'text': '请继续',
      });
      final sent = await actionFrame;
      expect(sent['v'], 1);
      expect(sent['instanceId'], 'instance-a');
      expect(asJsonMap(sent['payload'])['id'], actionId);
      expect(asJsonMap(sent['payload'])['action'], {
        'kind': 'queue',
        'text': '请继续',
      });

      final openFrame = incoming.stream.firstWhere((frame) {
        final payload = asJsonMap(frame['payload']);
        return frame['type'] == 'send' && payload['type'] == 'control_open';
      });
      final openAck = client.requestRoute(
        'instance-a',
        'control_open',
        'session-a',
        fields: {'open': true},
      );
      final openRequest = await openFrame;
      final openPayload = asJsonMap(openRequest['payload']);
      expect(openRequest['instanceId'], 'instance-a');
      expect(openPayload['sessionId'], 'session-a');
      expect(openPayload['open'], isTrue);
      expect((await openAck)['accepted'], isTrue);

      final usageFrame = incoming.stream.firstWhere(
        (frame) =>
            frame['type'] == 'send' &&
            asJsonMap(frame['payload'])['report'] == 'usage',
      );
      final usage = await client.fetchUsage('computer-a', 'instance-a');
      final usageRequest = asJsonMap((await usageFrame)['payload']);
      expect(usageRequest['type'], 'report');
      expect(usageRequest['computerId'], 'computer-a');
      expect(usageRequest['instanceId'], 'instance-a');
      expect(usageRequest.containsKey('sessionId'), isFalse);
      expect(usageRequest.containsKey('refresh'), isFalse);
      expect(usage.activity.totalRequests, 4);
      expect(usage.activity.costAvailable, isFalse);
      expect(usage.snapshotSource, 'history');

      final refreshedUsageFrame = incoming.stream.firstWhere(
        (frame) =>
            frame['type'] == 'send' &&
            asJsonMap(frame['payload'])['report'] == 'usage' &&
            asJsonMap(frame['payload'])['refresh'] == true,
      );
      final refreshedUsage = await client.fetchUsage(
        'computer-a',
        'instance-a',
        refresh: true,
      );
      expect(
        asJsonMap((await refreshedUsageFrame)['payload'])['refresh'],
        isTrue,
      );
      expect(refreshedUsage.snapshotAt, 1234);
      expect(refreshedUsage.checkedAt, 5678);

      final resetListFrame = incoming.stream.firstWhere(
        (frame) =>
            frame['type'] == 'send' &&
            asJsonMap(frame['payload'])['type'] == 'quota_reset' &&
            asJsonMap(frame['payload'])['action'] == 'list',
      );
      final resetOptions = await client.listQuotaResetOptions(
        'computer-a',
        'instance-a',
      );
      final resetListPayload = asJsonMap(
        asJsonMap(await resetListFrame)['payload'],
      );
      expect(resetListPayload['computerId'], 'computer-a');
      expect(resetListPayload['action'], 'list');
      expect(resetListPayload.containsKey('sessionId'), isFalse);
      expect(resetOptions.single.selectionId, 'opaque-selection');
      expect(resetOptions.single.redeemableCount, 1);

      final resetRedeemFrame = incoming.stream.firstWhere(
        (frame) =>
            frame['type'] == 'send' &&
            asJsonMap(frame['payload'])['type'] == 'quota_reset' &&
            asJsonMap(frame['payload'])['action'] == 'redeem',
      );
      final resetResult = await client.redeemQuotaReset(
        'computer-a',
        'instance-a',
        resetOptions.single.selectionId!,
      );
      final resetRedeemPayload = asJsonMap(
        asJsonMap(await resetRedeemFrame)['payload'],
      );
      expect(resetRedeemPayload['selectionId'], 'opaque-selection');
      expect(resetRedeemPayload.containsKey('credentialId'), isFalse);
      expect(resetResult.ok, isTrue);
      expect(resetResult.code, 'reset');

      final dashboardFrame = incoming.stream.firstWhere(
        (frame) =>
            frame['type'] == 'send' &&
            asJsonMap(frame['payload'])['report'] == 'dashboard',
      );
      final dashboard = await client.fetchDashboard(
        'computer-a',
        'instance-a',
        range: RemoteDashboardRange.week,
      );
      final dashboardRequest = asJsonMap((await dashboardFrame)['payload']);
      expect(dashboardRequest['range'], '7d');
      expect(dashboard.summary.unpricedRequests, 1);
      expect(dashboard.summary.apiEquivalentCost, 0.03);
      expect(dashboard.period.currentDay, '2026-12-24');
      expect(dashboardRequest.containsKey('agent'), isFalse);
      expect(dashboard.supportsThroughput, isTrue);
      final throughputFrame = incoming.stream.firstWhere(
        (frame) =>
            frame['type'] == 'send' &&
            asJsonMap(frame['payload'])['report'] == 'throughput',
      );
      final throughput = await client.fetchTokenThroughput(
        'computer-a',
        'instance-a',
      );
      final throughputRequest = asJsonMap((await throughputFrame)['payload']);
      expect(throughputRequest['report'], 'throughput');
      expect(throughputRequest.containsKey('range'), isFalse);
      expect(throughputRequest.containsKey('refresh'), isFalse);
      expect(throughput.inputTokensPerSecond, 12450.5);
      expect(throughput.outputTokensPerSecond, 87.25);
      expect(throughput.windowSeconds, 10);
      await expectLater(
        client.fetchDashboard(
          'computer-a',
          'instance-a',
          range: RemoteDashboardRange.hour,
        ),
        throwsA(
          isA<RemoteProtocolException>().having(
            (error) => error.code,
            'code',
            'invalid_range',
          ),
        ),
      );
      await expectLater(
        client.fetchUsage('wrong-computer', 'instance-a'),
        throwsA(
          isA<RemoteProtocolException>().having(
            (error) => error.code,
            'code',
            'invalid_report_response',
          ),
        ),
      );

      final pairing = await client.confirmPairing('one-time-pair-code');
      expect(pairing['type'], 'paired');
      expect(asJsonMap(pairing['computer'])['computerId'], 'computer-a');
    },
  );

  test('validates WSS addresses and permits loopback test ports', () {
    expect(
      RemoteClient.endpointFromInput('127.0.0.1:42819').toString(),
      'wss://127.0.0.1:42819/v1',
    );
    expect(
      RemoteClient.endpointFromInput('203.0.113.5').toString(),
      'wss://203.0.113.5/v1',
    );
    expect(
      () => RemoteClient.endpointFromInput('example.org'),
      throwsFormatException,
    );
    expect(
      () => RemoteClient.endpointFromInput('wss://203.0.113.5:8443/v1'),
      throwsFormatException,
    );
    expect(
      () => RemoteClient.endpointFromInput('http://127.0.0.1:8080/v1'),
      throwsFormatException,
    );
  });
}
