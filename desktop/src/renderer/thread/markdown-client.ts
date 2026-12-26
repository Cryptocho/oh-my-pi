import type { MarkdownBlock } from "./markdown-render";

interface WorkerResponse {
	documentId: string;
	version: number;
	replaceFrom: number;
	blocks: MarkdownBlock[];
	count: number;
}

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

let sharedWorker: Worker | undefined;
const documents = new Map<string, MarkdownDocument>();
let nextDocumentId = 0;

function getWorker(): Worker {
	if (sharedWorker) return sharedWorker;
	sharedWorker = new Worker(new URL("./markdown.worker.js", import.meta.url), { type: "module" });
	sharedWorker.onmessage = (event: MessageEvent<WorkerResponse>) => {
		documents.get(event.data.documentId)?.apply(event.data);
	};
	sharedWorker.onerror = error => {
		for (const document of documents.values()) document.fail(error.message || "Markdown worker stopped");
	};
	return sharedWorker;
}

export class MarkdownDocument {
	#id = `markdown-${++nextDocumentId}`;
	#requestVersion = 0;
	#appliedVersion = 0;
	#renderVersion = 0;
	#count = 0;
	#blocks = new Map<number, MarkdownBlock>();
	#listeners = new Set<() => void>();
	#error: string | undefined;

	constructor(source: string, streaming: boolean) {
		documents.set(this.#id, this);
		this.#post({ type: "replace", documentId: this.#id, version: ++this.#requestVersion, source, streaming });
	}

	get version(): number {
		return this.#renderVersion;
	}

	get count(): number {
		return this.#count;
	}

	get error(): string | undefined {
		return this.#error;
	}

	getBlock(index: number): MarkdownBlock | undefined {
		return this.#blocks.get(index);
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	append(delta: string): void {
		if (delta.length === 0 || this.#error) return;
		this.#post({ type: "append", documentId: this.#id, version: ++this.#requestVersion, delta });
	}

	replace(source: string, streaming: boolean): void {
		this.#error = undefined;
		this.#post({ type: "replace", documentId: this.#id, version: ++this.#requestVersion, source, streaming });
	}

	finish(): void {
		this.#post({ type: "finish", documentId: this.#id, version: ++this.#requestVersion });
	}

	dispose(): void {
		documents.delete(this.#id);
		this.#post({ type: "dispose", documentId: this.#id });
		this.#listeners.clear();
	}

	apply(response: WorkerResponse): void {
		if (response.version <= this.#appliedVersion) return;
		this.#appliedVersion = response.version;
		for (let index = response.replaceFrom; index < this.#count; index++) this.#blocks.delete(index);
		response.blocks.forEach((block, offset) => this.#blocks.set(response.replaceFrom + offset, block));
		this.#count = response.count;
		this.#error = undefined;
		this.#renderVersion++;
		for (const listener of this.#listeners) listener();
	}

	fail(message: string): void {
		this.#error = message;
		this.#renderVersion++;
		for (const listener of this.#listeners) listener();
	}

	#post(request: WorkerRequest): void {
		try {
			getWorker().postMessage(request);
		} catch (error) {
			this.fail(error instanceof Error ? error.message : "Markdown worker unavailable");
		}
	}
}
