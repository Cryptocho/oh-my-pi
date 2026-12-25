import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

List<RemoteInstance> reportSourceComputers(
  List<RemoteInstance> instances,
  String identityId, {
  String? preferredComputerId,
  String? preferredInstanceId,
}) {
  final byComputer = <String, List<RemoteInstance>>{};
  for (final instance in instances) {
    if (!instance.online) continue;
    byComputer.putIfAbsent(instance.computerId, () => []).add(instance);
  }

  final sources = byComputer.entries.map((entry) {
    final candidates = entry.value
      ..sort((a, b) {
        final ownership = (a.ownerId == identityId ? 0 : 1).compareTo(
          b.ownerId == identityId ? 0 : 1,
        );
        return ownership != 0
            ? ownership
            : a.instanceId.compareTo(b.instanceId);
      });
    if (entry.key == preferredComputerId) {
      final preferred = candidates
          .where((item) => item.instanceId == preferredInstanceId)
          .firstOrNull;
      if (preferred != null) return preferred;
    }
    return candidates.first;
  }).toList();
  sources.sort((a, b) {
    final ownership = (a.ownerId == identityId ? 0 : 1).compareTo(
      b.ownerId == identityId ? 0 : 1,
    );
    if (ownership != 0) return ownership;
    final label = a.computerLabel.compareTo(b.computerLabel);
    if (label != 0) return label;
    return a.computerId.compareTo(b.computerId);
  });
  return sources;
}

class ReportSourceSelector extends StatelessWidget {
  const ReportSourceSelector({
    required this.instances,
    required this.identityId,
    required this.selectedComputerId,
    required this.onSelected,
    this.preferredInstanceId,
    super.key,
  });

  final List<RemoteInstance> instances;
  final String identityId;
  final String? selectedComputerId;
  final String? preferredInstanceId;
  final ValueChanged<RemoteInstance> onSelected;

  @override
  Widget build(BuildContext context) {
    final choices = reportSourceComputers(
      instances,
      identityId,
      preferredComputerId: selectedComputerId,
      preferredInstanceId: preferredInstanceId,
    );

    if (choices.isEmpty) {
      return Card(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Icon(Icons.cloud_off_rounded, color: Mocha.muted),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '没有在线电脑',
                      style: const TextStyle(
                        color: Mocha.text,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 5),
                    Text(
                      '连接一台在线电脑后即可查看报表。',
                      style: const TextStyle(color: Mocha.muted, height: 1.4),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      );
    }

    final itemLabels = <String, String>{};
    final labelCounts = <String, int>{};
    for (final item in choices) {
      var label = item.computerLabel;
      if (item.ownerId != identityId) {
        label = '$label · 其他用户';
      }
      final occurrence = (labelCounts[label] ?? 0) + 1;
      labelCounts[label] = occurrence;
      if (occurrence > 1) {
        label = '$label · $occurrence';
      }
      itemLabels[item.computerId] = label;
    }
    final active = choices
        .where((item) => item.computerId == selectedComputerId)
        .firstOrNull;

    return DropdownButtonFormField<String>(
      key: ValueKey('report-source-${active?.computerId ?? 'none'}'),
      initialValue: active?.computerId,
      isExpanded: true,
      decoration: const InputDecoration(
        labelText: '报表来源电脑',
        prefixIcon: Icon(Icons.computer_outlined),
      ),
      selectedItemBuilder: (context) => choices
          .map(
            (item) => Align(
              alignment: Alignment.centerLeft,
              child: Text(
                itemLabels[item.computerId]!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          )
          .toList(),
      items: choices
          .map(
            (item) => DropdownMenuItem(
              value: item.computerId,
              child: Row(
                children: [
                  Icon(Icons.circle, size: 12, color: Mocha.green),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      itemLabels[item.computerId]!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
            ),
          )
          .toList(),
      onChanged: (id) {
        if (id == null) return;
        final next = choices.where((item) => item.computerId == id).firstOrNull;
        if (next != null) onSelected(next);
      },
    );
  }
}
