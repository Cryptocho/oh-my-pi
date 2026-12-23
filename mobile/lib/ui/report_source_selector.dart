import 'package:material_ui/material_ui.dart';

import '../remote/models.dart';
import 'theme.dart';

class ReportSourceSelector extends StatelessWidget {
  const ReportSourceSelector({
    required this.instances,
    required this.ownerId,
    required this.selectedInstanceId,
    required this.onSelected,
    super.key,
  });

  final List<RemoteInstance> instances;
  final String ownerId;
  final String? selectedInstanceId;
  final ValueChanged<RemoteInstance> onSelected;

  @override
  Widget build(BuildContext context) {
    final mine = instances.where((item) => item.ownerId == ownerId).toList()
      ..sort((a, b) {
        final label = a.computerLabel.compareTo(b.computerLabel);
        return label != 0 ? label : a.instanceId.compareTo(b.instanceId);
      });
    final selected = mine
        .where((item) => item.instanceId == selectedInstanceId)
        .firstOrNull;
    final choices = mine
        .where((item) => item.online || item.instanceId == selected?.instanceId)
        .toList();

    if (choices.isEmpty) {
      final hasOwnInstances = mine.isNotEmpty;
      return Card(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Icon(
                hasOwnInstances ? Icons.cloud_off_rounded : Icons.computer,
                color: Mocha.muted,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      hasOwnInstances ? '没有在线的自有电脑' : '尚未发现自有 OMP 实例',
                      style: const TextStyle(
                        color: Mocha.text,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 5),
                    Text(
                      hasOwnInstances
                          ? '连接一台自己的电脑后即可查看报表。'
                          : '报表只读取你自己的在线 OMP 实例。',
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

    final computers = <String, List<RemoteInstance>>{};
    for (final item in choices) {
      computers.putIfAbsent(item.computerId, () => []).add(item);
    }
    final itemLabels = <String, String>{};
    for (final group in computers.values) {
      for (var index = 0; index < group.length; index++) {
        final item = group[index];
        final suffix = group.length > 1 ? ' · 实例 ${index + 1}' : '';
        itemLabels[item.instanceId] =
            '${item.computerLabel}$suffix${item.online ? '' : ' · 离线'}';
      }
    }
    final active = choices
        .where((item) => item.instanceId == selectedInstanceId)
        .firstOrNull;

    return DropdownButtonFormField<String>(
      key: ValueKey('report-source-${active?.instanceId ?? 'none'}'),
      initialValue: active?.instanceId,
      decoration: const InputDecoration(
        labelText: '报表来源电脑',
        prefixIcon: Icon(Icons.computer_outlined),
      ),
      selectedItemBuilder: (context) => choices
          .map(
            (item) => Align(
              alignment: Alignment.centerLeft,
              child: Text(
                itemLabels[item.instanceId]!,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          )
          .toList(),
      items: choices
          .map(
            (item) => DropdownMenuItem(
              value: item.instanceId,
              enabled: item.online,
              child: Row(
                children: [
                  Icon(
                    item.online ? Icons.circle : Icons.cloud_off_outlined,
                    size: 12,
                    color: item.online ? Mocha.green : Mocha.muted,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      itemLabels[item.instanceId]!,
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
        final next = choices.where((item) => item.instanceId == id).firstOrNull;
        if (next?.online == true) onSelected(next!);
      },
    );
  }
}
