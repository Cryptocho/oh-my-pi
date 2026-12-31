import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { completeSimple, Effort } from "@oh-my-pi/pi-ai";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { prompt } from "@oh-my-pi/pi-utils";

import type { ModelRegistry } from "../config/model-registry";
import { formatModelRoleAlias } from "../config/model-roles";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import type { AgentTraceRecorder, AgentTraceValue } from "../session/agent-trace-recorder";
import type { Settings } from "../config/settings";
import { redactMemorySecrets } from "../memory-backend/redact";
import editorChunkInputTemplate from "../prompts/memories/editor_chunk_input.md" with { type: "text" };
import editorChunkSystemPrompt from "../prompts/memories/editor_chunk_system.md" with { type: "text" };
import editorInputTemplate from "../prompts/memories/editor_input.md" with { type: "text" };
import editorSystemPrompt from "../prompts/memories/editor_system.md" with { type: "text" };
import { concreteThinkingLevel, shouldDisableReasoning, toReasoningEffort } from "../thinking/levels";
import {
	COMPACT_MEMORY_DOCUMENT_CHARS,
	MAX_MEMORY_DOCUMENT_CHARS,
	MAX_MEMORY_OUTPUT_CHARS,
	normalizeMemoryName,
} from "./documents";
import type { MemoryChange, MemoryEditor } from "./queue";

export { COMPACT_MEMORY_DOCUMENT_CHARS, MAX_MEMORY_DOCUMENT_CHARS, MAX_MEMORY_OUTPUT_CHARS } from "./documents";

const MAX_OUTPUT_TOKENS = 8192;
const MAX_CHUNK_OUTPUT_TOKENS = 4096;
const MAX_CHUNK_SUMMARY_CHARS = 16_000;
const MAX_CHUNKS_PER_PASS = 64;
const MAX_COMPACTION_REQUESTS = 128;
const MAX_COMPACTION_PASSES = 8;
const INPUT_TOKEN_OVERHEAD = 1024;
const MINIMUM_OUTPUT_TOKENS = 512;
// Leave room for the persisted trailing newline so startup does not enqueue another compaction.
const TARGET_MEMORY_OUTPUT_CHARS = Math.min(COMPACT_MEMORY_DOCUMENT_CHARS - 2, MAX_MEMORY_OUTPUT_CHARS);

export interface MemoryEditorOptions {
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionId: string;
	trace?: AgentTraceRecorder;
	agentId?: string;
}

/**
 * Build an isolated editor for one local memory document.
 *
 * Every request contains only this document and its scoped changes; it does not
 * inherit a Main session's messages, tools, or other memory documents.
 */
export function createMemoryEditor({
	settings,
	modelRegistry,
	sessionId,
	trace,
	agentId = sessionId,
}: MemoryEditorOptions): MemoryEditor {
	return async (scope, current, changes, signal, memoryName, batch) => {
		signal.throwIfAborted();
		if (scope !== "global" && scope !== "project") {
			throw new TypeError("Memory editor received an invalid scope");
		}
		const compact = current.length >= COMPACT_MEMORY_DOCUMENT_CHARS;
		if (changes.length === 0 && !compact) {
			throw new TypeError("Memory editor requires at least one scoped change");
		}

		const safeCurrent = redactMemorySecrets(current);
		const safeChanges = changes.map(validateAndRedactChange);
		const compactionOnly = safeChanges.every(change => !change.memory.trim());
		if (
			safeCurrent.trim().length === 0 &&
			safeChanges.every(change => !change.memory.trim() && !change.context?.trim())
		) {
			throw new TypeError("Memory editor requires a document or a non-empty scoped change");
		}
		const changesJson = JSON.stringify(safeChanges);
		const available = modelRegistry.getAvailable();
		const resolved = resolveModelRoleValue(formatModelRoleAlias("memory"), available, {
			settings,
			matchPreferences: getModelMatchPreferences(settings),
		});
		if (!resolved.model) {
			throw new Error("No available model for modelRoles.memory; configure that role or an available fallback");
		}

		const model = resolved.model;
		const thinkingLevel = concreteThinkingLevel(resolved.thinkingLevel);
		const disableReasoning = shouldDisableReasoning(thinkingLevel);
		const requestedReasoning = disableReasoning ? undefined : (toReasoningEffort(thinkingLevel) ?? Effort.Low);
		const contextWindow = model.contextWindow ?? 64_000;
		const modelMaxTokens = model.maxTokens !== null && model.maxTokens > 0 ? model.maxTokens : MAX_OUTPUT_TOKENS;
		const memoryIdentity = memoryName === undefined ? "" : `:${normalizeMemoryName(memoryName)}`;
		const requestSessionId = `${sessionId}:memory:${scope}${memoryIdentity}`;
		const traceId = batch?.batchId ?? crypto.randomUUID();
		const batchTrace = batch?.traceSuppressed ? undefined : (batch?.trace ?? trace);
		const tokenizer = new Tokenizer(model);
		const maxChunkTokens = Math.min(MAX_CHUNK_OUTPUT_TOKENS, modelMaxTokens, Math.floor(contextWindow / 4));
		if (maxChunkTokens < 512) {
			throw new RangeError("Selected memory model cannot safely compact document chunks; no changes were saved");
		}

		let requestCount = 0;
		const complete = async (
			systemPrompt: string,
			input: string,
			maxChars: number,
			requestedMaxTokens: number,
			minimumOutputTokens: number,
		): Promise<string> => {
			if (requestCount >= MAX_COMPACTION_REQUESTS) {
				throw new RangeError("Memory compaction exceeded its bounded model-request budget; no changes were saved");
			}
			const inputTokens = tokenizer.countTokens([systemPrompt, input]);
			const availableOutputTokens = contextWindow - inputTokens - INPUT_TOKEN_OVERHEAD;
			const maxTokens = Math.min(requestedMaxTokens, modelMaxTokens, availableOutputTokens);
			if (maxTokens < minimumOutputTokens) {
				throw new RangeError(
					"Memory request exceeds the selected model's safe context budget; no changes were saved",
				);
			}
			requestCount++;
			const requestId = `${traceId}:model:${requestCount}`;
			const reasoning = clampThinkingLevelForModel(model, requestedReasoning);
			if (batchTrace) {
				const traceDetails: Record<string, AgentTraceValue> = {
					requestId,
					scope,
					model: `${model.provider}/${model.id}`,
					systemPrompt: redactMemorySecrets(systemPrompt),
					userPrompt: redactMemorySecrets(input),
					maxTokens,
					...(batch
						? {
								batchId: batch.batchId,
								attempt: batch.attempt,
								sources: batch.sources.map(source => ({
									changeId: source.changeId,
									...(source.sessionId ? { sessionId: source.sessionId } : {}),
									...(source.sessionFile ? { sessionFile: source.sessionFile } : {}),
									...(source.toolCallId ? { toolCallId: source.toolCallId } : {}),
									...(source.traceId ? { traceId: source.traceId } : {}),
								})),
							}
						: {}),
					...(reasoning ? { reasoning } : {}),
					...(disableReasoning ? { disableReasoning: true } : {}),
				};
				batchTrace.record({
					agent: "memory",
					agentId,
					event: "model.request",
					traceId,
					details: traceDetails,
				});
			}

			let response;
			try {
				response = await completeSimple(
					model,
					{
						systemPrompt: [systemPrompt],
						messages: [{ role: "user", content: [{ type: "text", text: input }], timestamp: Date.now() }],
					},
					{
						apiKey: modelRegistry.resolver(model, sessionId),
						sessionId: requestSessionId,
						maxTokens,
						reasoning,
						...(disableReasoning ? { disableReasoning: true } : {}),
						signal,
					},
				);
			} catch (error) {
				if (batchTrace) {
					batchTrace.record({
						agent: "memory",
						agentId,
						event: "model.error",
						traceId,
						details: {
							requestId,
							outcome: signal.aborted ? "cancelled" : "error",
							error: redactMemorySecrets(String(error)),
						},
					});
				}
				throw error;
			}
			const responseText = response.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map(block => block.text)
				.join("\n");
			if (batchTrace) {
				batchTrace.record({
					agent: "memory",
					agentId,
					event: "model.response",
					traceId,
					details: {
						requestId,
						stopReason: response.stopReason,
						response: redactMemorySecrets(responseText),
						usage: response.usage as unknown as AgentTraceValue,
					},
				});
			}
			if (response.stopReason !== "stop") {
				throw new Error(
					`Memory editor returned an incomplete response (${response.stopReason}); no changes were saved`,
				);
			}
			const markdown = responseText.trim();
			if (!markdown) {
				throw new Error("Memory editor returned an empty document; no changes were saved");
			}
			if (markdown.length > maxChars) {
				throw new RangeError(`Memory editor output exceeds its ${maxChars}-character limit; no changes were saved`);
			}
			if (hasUnclosedMarkdownFence(markdown)) {
				throw new Error("Memory editor returned an incomplete Markdown fence; no changes were saved");
			}
			return redactMemorySecrets(markdown);
		};

		const renderEditInput = (document: string, compactPass: boolean) =>
			prompt.render(editorInputTemplate, {
				scope,
				compact: compactPass,
				compaction_only: compactionOnly,
				max_output_chars: TARGET_MEMORY_OUTPUT_CHARS,
				document_json: JSON.stringify(document),
				changes_json: changesJson,
			});
		const fitsFinalRequest = (document: string, compactPass: boolean) =>
			canFitRequest(
				tokenizer,
				contextWindow,
				editorSystemPrompt,
				renderEditInput(document, compactPass),
				MAX_OUTPUT_TOKENS,
				modelMaxTokens,
				MINIMUM_OUTPUT_TOKENS,
			);

		if (current.length <= MAX_MEMORY_DOCUMENT_CHARS && fitsFinalRequest(safeCurrent, compact)) {
			const result = await complete(
				editorSystemPrompt,
				renderEditInput(safeCurrent, compact),
				TARGET_MEMORY_OUTPUT_CHARS,
				MAX_OUTPUT_TOKENS,
				MINIMUM_OUTPUT_TOKENS,
			);
			return `${result}\n`;
		}

		const summarizePass = async (source: string): Promise<string> => {
			const chunks = splitForChunkRequests(source, chunk => {
				const input = prompt.render(editorChunkInputTemplate, {
					scope,
					chunk_json: JSON.stringify(chunk),
					max_output_chars: MAX_CHUNK_SUMMARY_CHARS,
				});
				return canFitRequest(
					tokenizer,
					contextWindow,
					editorChunkSystemPrompt,
					input,
					maxChunkTokens,
					modelMaxTokens,
					maxChunkTokens,
				);
			});
			const summaries: string[] = [];
			for (const chunk of chunks) {
				const input = prompt.render(editorChunkInputTemplate, {
					scope,
					chunk_json: JSON.stringify(chunk),
					max_output_chars: MAX_CHUNK_SUMMARY_CHARS,
				});
				summaries.push(
					await complete(editorChunkSystemPrompt, input, MAX_CHUNK_SUMMARY_CHARS, maxChunkTokens, maxChunkTokens),
				);
			}
			return summaries.join("\n\n");
		};

		let compactedDocument = await summarizePass(safeCurrent);
		for (let pass = 0; pass <= MAX_COMPACTION_PASSES; pass++) {
			const finalInput = renderEditInput(compactedDocument, true);
			if (fitsFinalRequest(compactedDocument, true)) {
				const result = await complete(
					editorSystemPrompt,
					finalInput,
					TARGET_MEMORY_OUTPUT_CHARS,
					MAX_OUTPUT_TOKENS,
					MINIMUM_OUTPUT_TOKENS,
				);
				return `${result}\n`;
			}
			if (pass === MAX_COMPACTION_PASSES) break;
			const reduced = await summarizePass(compactedDocument);
			if (!reduced || reduced.length >= compactedDocument.length) {
				throw new Error("Memory chunk summaries did not reduce the final request enough; no changes were saved");
			}
			compactedDocument = reduced;
		}
		throw new RangeError("Memory document and changes exceed the bounded compaction budget; no changes were saved");
	};
}

function canFitRequest(
	tokenizer: Tokenizer,
	contextWindow: number,
	systemPrompt: string,
	input: string,
	requestedMaxTokens: number,
	modelMaxTokens: number,
	minimumOutputTokens: number,
): boolean {
	const availableOutputTokens = contextWindow - tokenizer.countTokens([systemPrompt, input]) - INPUT_TOKEN_OVERHEAD;
	return Math.min(requestedMaxTokens, modelMaxTokens, availableOutputTokens) >= minimumOutputTokens;
}

function splitForChunkRequests(source: string, canFit: (chunk: string) => boolean): string[] {
	if (!source) return [];
	const chunks: string[] = [];
	let start = 0;
	while (start < source.length) {
		if (chunks.length >= MAX_CHUNKS_PER_PASS) {
			throw new RangeError("Memory document exceeds the bounded chunk count; no changes were saved");
		}
		let end = safeChunkBoundary(source, start, Math.min(source.length, start + MAX_MEMORY_DOCUMENT_CHARS));
		while (end > start && !canFit(source.slice(start, end))) {
			const span = end - start;
			const firstCharacterLength = source.codePointAt(start)! > 0xffff ? 2 : 1;
			if (span <= firstCharacterLength) {
				throw new RangeError(
					"Memory document has a chunk that cannot fit the selected model; no changes were saved",
				);
			}
			end = safeChunkBoundary(source, start, start + Math.max(firstCharacterLength, Math.floor(span * 0.7)));
		}
		if (end <= start) {
			throw new RangeError("Memory chunking could not advance without losing source text; no changes were saved");
		}
		if (end < source.length) {
			const lineBreak = source.lastIndexOf("\n", end - 1);
			if (lineBreak > start + Math.floor((end - start) * 0.5)) end = lineBreak + 1;
		}
		chunks.push(source.slice(start, end));
		start = end;
	}
	return chunks;
}

function safeChunkBoundary(source: string, start: number, end: number): number {
	if (
		end > start &&
		end < source.length &&
		source.charCodeAt(end - 1) >= 0xd800 &&
		source.charCodeAt(end - 1) <= 0xdbff &&
		source.charCodeAt(end) >= 0xdc00 &&
		source.charCodeAt(end) <= 0xdfff
	) {
		return end - 1 > start ? end - 1 : end + 1;
	}
	return end;
}

function validateAndRedactChange(change: MemoryChange): MemoryChange {
	if (!change || typeof change.memory !== "string") {
		throw new TypeError("Memory editor change must include a Markdown string");
	}
	if (change.context !== undefined && typeof change.context !== "string") {
		throw new TypeError("Memory editor change context must be a string");
	}
	return {
		memory: redactMemorySecrets(change.memory),
		...(change.context === undefined ? {} : { context: redactMemorySecrets(change.context) }),
	};
}

function hasUnclosedMarkdownFence(markdown: string): boolean {
	let fence: { char: "`" | "~"; length: number } | undefined;
	for (const line of markdown.split(/\r?\n/)) {
		const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
		if (!match) continue;
		const marker = match[1]!;
		const char = marker[0] as "`" | "~";
		if (!fence) {
			fence = { char, length: marker.length };
		} else if (char === fence.char && marker.length >= fence.length && match[2]!.trim().length === 0) {
			fence = undefined;
		}
	}
	return fence !== undefined;
}
