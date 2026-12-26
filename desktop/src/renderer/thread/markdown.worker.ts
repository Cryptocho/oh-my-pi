import { IncrementalMarkdown, type MarkdownBlock, type MarkdownPatch } from "./markdown-render";

interface ReplaceRequest {
	type: "replace";
	documentId: string;
	version: number;
	source: string;
	streaming: boolean;
}

interface AppendRequest {
	type: "append";
	documentId: string;
	version: number;
	delta: string;
}

interface FinishRequest {
	type: "finish";
	documentId: string;
	version: number;
}

interface DisposeRequest {
	type: "dispose";
	documentId: string;
}

type WorkerRequest = ReplaceRequest | AppendRequest | FinishRequest | DisposeRequest;

interface WorkerResponse {
	documentId: string;
	version: number;
	replaceFrom: number;
	blocks: MarkdownBlock[];
	count: number;
}

interface PendingAppend {
	chunks: string[];
	version: number;
	timer: number;
}

interface WorkerScope {
	onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
	postMessage(message: WorkerResponse): void;
}

const documents = new Map<string, IncrementalMarkdown>();
const pending = new Map<string, PendingAppend>();
const scope = self as unknown as WorkerScope;
const APPEND_BATCH_MS = 48;

function emit(documentId: string, version: number, patch: MarkdownPatch): void {
	const response: WorkerResponse = {
		documentId,
		version,
		replaceFrom: patch.replaceFrom,
		blocks: patch.blocks,
		count: patch.count,
	};
	scope.postMessage(response);
}

function flush(documentId: string): void {
	const queue = pending.get(documentId);
	if (!queue) return;
	clearTimeout(queue.timer);
	pending.delete(documentId);
	const document = documents.get(documentId);
	if (!document) return;
	emit(documentId, queue.version, document.append(queue.chunks.join("")));
}

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
	const request = event.data;
	if (request.type === "dispose") {
		const queued = pending.get(request.documentId);
		if (queued) clearTimeout(queued.timer);
		pending.delete(request.documentId);
		documents.delete(request.documentId);
		return;
	}

	let document = documents.get(request.documentId);
	if (!document) {
		document = new IncrementalMarkdown();
		documents.set(request.documentId, document);
	}

	switch (request.type) {
		case "replace":
			flush(request.documentId);
			emit(request.documentId, request.version, document.replace(request.source, request.streaming));
			break;
		case "append": {
			const previous = pending.get(request.documentId);
			if (previous) {
				previous.chunks.push(request.delta);
				previous.version = request.version;
				break;
			}
			const queued: PendingAppend = {
				chunks: [request.delta],
				version: request.version,
				timer: setTimeout(() => flush(request.documentId), APPEND_BATCH_MS) as unknown as number,
			};
			pending.set(request.documentId, queued);
			break;
		}
		case "finish":
			flush(request.documentId);
			emit(request.documentId, request.version, document.finish());
			break;
	}
};
