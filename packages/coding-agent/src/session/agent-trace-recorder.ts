import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { JSONL_SUFFIX } from "../advisor/transcript-names";

/** One session-scoped, append-only trace shared by local agent features. */
export const AGENT_TRACE_FILENAME = "__agent-trace.ndjson";

/** JSON-compatible values accepted in an agent trace record. Callers redact content first. */
export type AgentTraceValue =
	| string
	| number
	| boolean
	| null
	| readonly AgentTraceValue[]
	| { readonly [key: string]: AgentTraceValue };

/** A lifecycle, model, or delivery event tied to one agent decision or job. */
export interface AgentTraceRecord {
	readonly agent: "advisor" | "memory";
	readonly agentId: string;
	readonly event: string;
	readonly traceId: string;
	readonly parentTraceId?: string;
	/** JSON-safe metadata or already-redacted prompts/visible output; never hidden reasoning or credentials. */
	readonly details?: { readonly [key: string]: AgentTraceValue };
}

/** Versioned JSONL envelope persisted in the owning session's artifacts directory. */
export interface AgentTraceEntry extends AgentTraceRecord {
	readonly schemaVersion: 1;
	readonly timestamp: string;
	/** Session journal basename; the sidecar's sibling directory provides the session linkage. */
	readonly sessionFile: string;
}

const writeQueues = new Map<string, Promise<void>>();

/**
 * Appends inspectable agent lifecycle and model events beside a session journal.
 *
 * This sidecar is deliberately not a `.jsonl` transcript: existing transcript
 * discovery, history, and export paths must not mistake trace data for a
 * messageable agent session. `details` may include prompt or visible-response
 * text only when the caller has already applied the appropriate redaction;
 * hidden reasoning, credentials, and opaque provider payloads are not trace
 * data.
 */
export class AgentTraceRecorder {
	readonly #pending = new Map<string, Promise<void>>();

	constructor(private readonly resolveSessionFile: () => string | undefined) {}

	/** Queue one event without delaying the agent; use {@link flush} at a boundary. */
	record(record: AgentTraceRecord): void {
		const sessionFile = this.resolveSessionFile();
		if (!sessionFile?.endsWith(JSONL_SUFFIX)) return;
		const file = path.join(sessionFile.slice(0, -JSONL_SUFFIX.length), AGENT_TRACE_FILENAME);
		const entry: AgentTraceEntry = {
			schemaVersion: 1,
			timestamp: new Date().toISOString(),
			sessionFile: path.basename(sessionFile),
			...record,
		};
		const line = `${JSON.stringify(entry)}\n`;
		const previous = writeQueues.get(file) ?? Promise.resolve();
		const next = previous
			.then(async () => {
				await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
				await fs.appendFile(file, line, { encoding: "utf8", mode: 0o600 });
			})
			.catch(err => {
				logger.warn("agent trace append failed", { file: path.basename(file), error: String(err) });
			});
		writeQueues.set(file, next);
		this.#pending.set(file, next);
		void next.then(() => {
			if (writeQueues.get(file) === next) writeQueues.delete(file);
		});
	}

	/** Wait for events queued before this call by this recorder. */
	async flush(): Promise<void> {
		await Promise.all(this.#pending.values());
	}

	/** Wait for all queued records; no file handle is retained between appends. */
	close(): Promise<void> {
		return this.flush();
	}
}
