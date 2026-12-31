import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { parseInternalUrl } from "../internal-urls/parse";
import { extractActiveOperatorRequests, operatorTitleText } from "../session/messages";
import type { SessionEntry } from "../session/session-entries";

export interface AdvisorEvidenceContext {
	/** Live, durable Imagine mode state for the active Main session. */
	imagineModeEnabled: boolean;
	/** Available TaskTool roles and the descriptions users see for each role. */
	roles?: readonly { name: string; description: string }[];
	/** Current live session messages, including results not yet reflected in a branch snapshot. */
	messages: readonly AgentMessage[];
	/** Operator requests already present in the current Advisor batch. */
	visibleRequests?: readonly AgentMessage[];
	/** Include requests missing from this batch on first context after reset; default true. */
	includeActiveRequests?: boolean;
}

function fencedText(text: string): string {
	const longestFence = text.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length), 0) ?? 0;
	const fence = "`".repeat(Math.max(3, longestFence + 1));
	return `${fence}text\n${text}\n${fence}`;
}

function entryTime(entry: SessionEntry | undefined): number | undefined {
	if (!entry) return undefined;
	const timestamp = Date.parse(entry.timestamp);
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

function messageTime(message: AgentMessage): number | undefined {
	const timestamp = message.timestamp;
	return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : undefined;
}

function latestOperatorRequestTime(messages: readonly AgentMessage[]): number | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (operatorTitleText(message) === undefined) continue;
		return messageTime(message);
	}
	return undefined;
}

function isImagineBuildPath(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		const url = parseInternalUrl(value);
		return (
			url.protocol.toLowerCase() === "imagine:" &&
			url.hostname.toLowerCase() === "build" &&
			(url.pathname === "" || url.pathname === "/") &&
			!url.search &&
			!url.hash &&
			!url.port
		);
	} catch {
		return false;
	}
}

function requestEvidence(
	requests: readonly string[],
	visibleRequests: readonly AgentMessage[] | undefined,
): { index: number; text: string }[] {
	if (!visibleRequests) return requests.map((text, index) => ({ index, text }));

	const visibleCounts = new Map<string, number>();
	for (const message of visibleRequests) {
		const request = operatorTitleText(message);
		if (request !== undefined) visibleCounts.set(request, (visibleCounts.get(request) ?? 0) + 1);
	}
	return requests.flatMap((text, index) => {
		const count = visibleCounts.get(text) ?? 0;
		if (count === 0) return [{ index, text }];
		visibleCounts.set(text, count - 1);
		return [];
	});
}

function activeMessages(
	entries: readonly SessionEntry[],
	startIndex: number,
	startTime: number | undefined,
	useEntryRange: boolean,
	messages: readonly AgentMessage[],
): AgentMessage[] {
	const fromEntry = entries.slice(Math.max(0, startIndex)).flatMap(entry => {
		if (entry.type !== "message") return [];
		const timestamp = entryTime(entry);
		if (startTime !== undefined && (timestamp === undefined || timestamp < startTime)) return [];
		return startTime !== undefined || useEntryRange ? [entry.message] : [];
	});
	const fromLive = messages.filter(message => {
		const timestamp = messageTime(message);
		return startTime !== undefined && timestamp !== undefined && timestamp >= startTime;
	});
	return [...fromEntry, ...fromLive];
}

function startIndexAtTime(entries: readonly SessionEntry[], resetStartIndex: number, startTime: number): number {
	const reset = Math.max(0, resetStartIndex);
	const index = entries.findIndex(
		(entry, candidate) => candidate >= reset && (entryTime(entry) ?? -Infinity) >= startTime,
	);
	return index < 0 ? entries.length : index;
}

function taskDispatchRoles(details: unknown): string[] {
	if (!isRecord(details)) return [];
	const roles = new Set<string>();
	for (const field of ["results", "progress"] as const) {
		const rows = details[field];
		if (!Array.isArray(rows)) continue;
		for (const row of rows) {
			if (isRecord(row) && typeof row.agent === "string" && row.agent) roles.add(row.agent);
		}
	}
	return [...roles];
}

function collectDispatchesAndBuildHandoff(messages: readonly AgentMessage[]): {
	dispatches: { callId: string; roles: string[] }[];
	buildHandedOff: boolean;
} {
	const results = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message.role === "toolResult") results.set(message.toolCallId, message);
	}

	const dispatches: { callId: string; roles: string[] }[] = [];
	let buildHandedOff = false;
	const seenCalls = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || seenCalls.has(block.id)) continue;
			seenCalls.add(block.id);
			const result = results.get(block.id);
			if (!result) continue;
			if (block.name === "write" && isRecord(block.arguments) && isImagineBuildPath(block.arguments.path)) {
				if (result.isError === false) buildHandedOff = true;
			}
			if (block.name !== "task") continue;
			const roles = taskDispatchRoles(result.details);
			if (roles.length > 0) dispatches.push({ callId: block.id, roles });
		}
	}
	return { dispatches, buildHandedOff };
}

/**
 * Project the compact, durable context an advisor needs after compaction.
 * User requests come from the shared active-request extractor; tool dispatches
 * and Imagine handoffs are reported only when a matching successful result is
 * present, so an in-flight or rejected call is not stated as fact.
 */
export function buildAdvisorEvidence(
	entries: readonly SessionEntry[],
	resetStartIndex: number,
	requestStartedAt: number | undefined,
	context: AdvisorEvidenceContext,
): string {
	const extracted = extractActiveOperatorRequests(entries, resetStartIndex, requestStartedAt);
	const requests =
		context.includeActiveRequests === false
			? []
			: requestEvidence(extracted?.requests ?? [], context.visibleRequests);
	const activeStartTime = extracted
		? entryTime(entries[extracted.startIndex])
		: (requestStartedAt ?? latestOperatorRequestTime(context.visibleRequests ?? context.messages));
	const activeStartIndex = extracted
		? extracted.startIndex
		: activeStartTime === undefined
			? entries.length
			: startIndexAtTime(entries, resetStartIndex, activeStartTime);
	const currentTaskMessages = activeMessages(
		entries,
		activeStartIndex,
		activeStartTime,
		extracted !== undefined,
		context.messages,
	);
	const { dispatches, buildHandedOff } = collectDispatchesAndBuildHandoff(currentTaskMessages);
	const mode = context.imagineModeEnabled
		? "Imagine (active)"
		: buildHandedOff
			? "Build (handed off via successful imagine://build)"
			: "normal (no active Imagine/Build handoff)";

	const sections = ["### Active workflow context", `Mode: ${mode}`];
	if (context.roles !== undefined) {
		sections.push(`Available task roles (JSON): ${JSON.stringify(context.roles)}`);
	}
	if (dispatches.length > 0) {
		sections.push(`Recorded task dispatch roles (JSON): ${JSON.stringify(dispatches)}`);
	}
	if (requests.length > 0) {
		const requestSection = requests
			.map(({ index, text }) => {
				const label = index === 0 ? "Original operator request" : `Subsequent operator message ${index}`;
				return `${label}:\n${fencedText(text)}`;
			})
			.join("\n\n");
		sections.push(`### Active operator requests\n${requestSection}`);
	}
	return sections.join("\n\n");
}
