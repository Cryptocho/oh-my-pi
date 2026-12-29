import 'package:flutter_test/flutter_test.dart';
import 'package:omp_remote/remote/models.dart';

void main() {
  test('older peers use the unique wire id when title is a shared role', () {
    final agent = RemoteAgent.fromJson({
      'id': 'scout-2',
      'title': 'scout',
      'status': 'running',
      'activity': 'running read',
    });

    expect(agent.displayName, 'scout-2');
    expect(agent.displayRole, 'scout');
    expect(agent.modelLabel, isNull);
    expect(agent.currentWork, 'running read');
  });

  test(
    'parses safe live work fields and ignores malformed optional values',
    () {
      final agent = RemoteAgent.fromJson({
        'id': 'Scout-2',
        'title': 'Scout',
        'name': 'Scout-2',
        'role': 'Scout',
        'status': 'running',
        'model': 'sonnet',
        'effort': 'high',
        'tool': 'read',
        'intent': 'Review the changed source',
        'toolArgs': '/private/secret.txt',
      });

      expect(agent.displayName, 'Scout-2');
      expect(agent.displayRole, 'Scout');
      expect(agent.modelLabel, 'sonnet · high');
      expect(agent.currentWork, 'read · Review the changed source');
      expect(agent.currentWork, isNot(contains('/private/secret.txt')));

      final malformed = RemoteAgent.fromJson({
        'id': 'agent',
        'title': 'agent',
        'status': 'running',
        'model': 3,
        'effort': ['high'],
        'tool': false,
        'intent': {},
      });
      expect(malformed.modelLabel, isNull);
      expect(malformed.currentWork, isNull);
    },
  );

  test(
    'settled agents never expose a stale tool or intent as current work',
    () {
      final agent = RemoteAgent.fromJson({
        'id': 'Scout-2',
        'title': 'Scout',
        'status': 'idle',
        'tool': 'task',
        'intent': 'Old intent',
        'activity': 'running task',
      });

      expect(agent.currentWork, isNull);
    },
  );
}
