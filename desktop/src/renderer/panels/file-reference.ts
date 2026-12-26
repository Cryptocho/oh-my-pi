export const PROJECT_FILE_REFERENCE_MIME = "application/x-omp-project-id";

export function formatFileReference(path: string, first?: number, last?: number): string {
	if (first === undefined) return path;
	return `${path}:L${first}-${last ?? first}`;
}

export function dragFileReference(
	data: DataTransfer,
	projectId: string,
	path: string,
	first?: number,
	last?: number,
): void {
	data.setData(PROJECT_FILE_REFERENCE_MIME, projectId);
	data.setData("text/plain", formatFileReference(path, first, last));
	data.effectAllowed = "copy";
}

export function readDraggedFileReference(
	data: DataTransfer,
	projectId: string | undefined,
): string | undefined {
	if (!projectId || data.getData(PROJECT_FILE_REFERENCE_MIME) !== projectId) return undefined;
	const location = data.getData("text/plain");
	return location && !/[\u0000-\u001f\u007f]/u.test(location) ? location : undefined;
}

export function insertFileReferenceAt(
	text: string,
	start: number,
	end: number,
	location: string,
): { text: string; caret: number } {
	const from = Math.max(0, Math.min(text.length, start));
	const to = Math.max(from, Math.min(text.length, end));
	const before = text.slice(0, from);
	const after = text.slice(to);
	const leadingSpace = before && !/\s$/u.test(before) && !/^\s/u.test(location) ? " " : "";
	const trailingSpace = after && !/^\s/u.test(after) && !/\s$/u.test(location) ? " " : "";
	const result = `${before}${leadingSpace}${location}${trailingSpace}${after}`;
	return { text: result, caret: before.length + leadingSpace.length + location.length + trailingSpace.length };
}
