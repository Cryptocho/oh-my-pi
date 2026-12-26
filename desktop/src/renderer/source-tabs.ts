import type { PreviewTarget } from "./panels/FilePreview";

export interface SourceTab {
	target: PreviewTarget;
	projectId: string;
	relativePath?: string;
}

export interface SessionSourceTabs {
	items: SourceTab[];
	activeId: string | null;
}

export interface OpenSourceTabResult {
	tabs: SessionSourceTabs;
	replacedId?: string;
}

export const EMPTY_SOURCE_TABS: SessionSourceTabs = { items: [], activeId: null };

export function openSourceTab(
	current: SessionSourceTabs,
	target: PreviewTarget,
	projectId: string,
): OpenSourceTabResult {
	const existing = current.items.find(
		item => item.projectId === projectId && (item.relativePath === target.path || item.target.path === target.path),
	);
	const items = existing
		? current.items.map(item =>
				item === existing ? { ...item, target, relativePath: undefined } : item,
			)
		: [...current.items, { target, projectId }];
	return {
		tabs: { items, activeId: target.openId },
		...(existing ? { replacedId: existing.target.openId } : {}),
	};
}

export function selectSourceTab(current: SessionSourceTabs, openId: string | null): SessionSourceTabs {
	return { ...current, activeId: openId };
}

export function resolveSourceTab(current: SessionSourceTabs, openId: string, relativePath: string): SessionSourceTabs {
	return {
		...current,
		items: current.items.map(item =>
			item.target.openId === openId && item.relativePath !== relativePath ? { ...item, relativePath } : item,
		),
	};
}

export function closeSourceTab(
	current: SessionSourceTabs,
	openId: string,
): { tabs: SessionSourceTabs; returnsToChat: boolean } {
	const index = current.items.findIndex(item => item.target.openId === openId);
	if (index < 0) return { tabs: current, returnsToChat: false };
	const items = current.items.filter(item => item.target.openId !== openId);
	const activeId =
		current.activeId !== openId ? current.activeId : items[Math.min(index, items.length - 1)]?.target.openId ?? null;
	return {
		tabs: { items, activeId },
		returnsToChat: current.activeId === openId && activeId === null,
	};
}
