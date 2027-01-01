import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	buildBranchContext,
	CONTEXT_UPDATE_CUSTOM_TYPE,
	initialContextUpdateEntries,
	latestContextUpdateEntries,
	type ContextUpdateDetails,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CustomMessageEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function update(
	id: string,
	key: string,
	content: string | null,
	text: string,
	options: {
		baselineOnly?: true;
		foldedHead?: true;
		audience?: ContextUpdateDetails["audience"];
	} = {},
): CustomMessageEntry<ContextUpdateDetails> {
	return {
		type: "custom_message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: CONTEXT_UPDATE_CUSTOM_TYPE,
		content: text,
		details: { key, content, ...options },
		display: false,
	};
}

function userMessage(id: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: Date.parse("2026-01-01T00:00:00.000Z") },
	};
}

function assistantMessage(id: string, text: string): SessionEntry {
	const timestamp = Date.parse("2026-01-01T00:00:00.000Z");
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { ...createAssistantMessage(text), timestamp },
	};
}

function contextUpdateTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role === "custom" &&
		message.customType === CONTEXT_UPDATE_CUSTOM_TYPE &&
		typeof message.content === "string"
			? [message.content]
			: [],
	);
}

describe("durable context-update projection", () => {
	it("keeps the latest baseline or tombstone per key in last-event order, separately by audience", () => {
		const entries: SessionEntry[] = [
			update("shared-old", "memory", "old memory", "Old memory", { audience: "both" }),
			update("main-rules", "rules", "rules", "Rules changed", { audience: "main" }),
			update("advisor-watchdog", "watchdog", "watchdog", "Advisor rules", { audience: "advisor" }),
			update("shared-remove", "memory", null, "Shared memory was removed", { audience: "both" }),
		];

		const main = latestContextUpdateEntries(entries, "main");
		expect([...main.keys()]).toEqual(["rules", "memory"]);
		expect(main.get("memory")?.details).toMatchObject({ content: null, audience: "both" });
		expect([...latestContextUpdateEntries(entries, "advisor").keys()]).toEqual(["watchdog", "memory"]);
		const initial = initialContextUpdateEntries(entries, "main");
		expect([...initial.keys()]).toEqual(["memory", "rules"]);
		expect(initial.get("memory")?.details?.content).toBe("old memory");
	});

	it("preserves non-baseline events, suppresses prompt baselines, and retains the existing message prefix", () => {
		const base: SessionEntry[] = [userMessage("prompt", "Keep this conversation prefix.")];
		const before = buildBranchContext(base).messages;
		const entries: SessionEntry[] = [
			...base,
			update("old", "agents", "old rules", "Old rules"),
			update("baseline", "startup", "already in prompt", "Already in the system prompt", { baselineOnly: true }),
			update("latest", "agents", "new rules", "AGENTS.md changed"),
		];

		const messages = buildBranchContext(entries).messages;
		expect(messages.slice(0, before.length)).toEqual(before);
		expect(contextUpdateTexts(messages)).toEqual(["Old rules", "AGENTS.md changed"]);
		expect(contextUpdateTexts(buildBranchContext(entries, { transcript: true }).messages)).toEqual([
			"Old rules",
			"Already in the system prompt",
			"AGENTS.md changed",
		]);
	});

	it("folded-head baselines hide earlier same-key deltas only from model replay", () => {
		const entries: SessionEntry[] = [
			update("before-head", "rules", "B", "Change B"),
			update("folded-head", "rules", "B", "Committed head baseline", {
				baselineOnly: true,
				foldedHead: true,
			}),
			update("after-head", "rules", "C", "Change C"),
		];

		expect(contextUpdateTexts(buildBranchContext(entries).messages)).toEqual(["Change C"]);
		expect(contextUpdateTexts(buildBranchContext(entries, { transcript: true }).messages)).toEqual([
			"Change B",
			"Committed head baseline",
			"Change C",
		]);

		const advisorOnlyHead: SessionEntry[] = [
			update("main-before-advisor-head", "rules", "B", "Change B"),
			update("advisor-head", "rules", "B", "Advisor head baseline", {
				baselineOnly: true,
				foldedHead: true,
				audience: "advisor",
			}),
			update("main-after-advisor-head", "rules", "C", "Change C"),
		];
		expect(contextUpdateTexts(buildBranchContext(advisorOnlyHead).messages)).toEqual(["Change B", "Change C"]);
	});

	it("preserves every update in exact order on replay and keeps the sent provider prefix byte-for-byte", () => {
		const entries: SessionEntry[] = [
			userMessage("user", "Question"),
			update("b", "source-b", "B", "Source B changed"),
			assistantMessage("assistant-1", "First answer"),
			update("advisor-only", "watchdog", "WATCHDOG", "Advisor-only update", { audience: "advisor" }),
			update("c", "source-c", "C", "Source C changed"),
			assistantMessage("assistant-2", "Second answer"),
		];
		const beforeSecondUpdate = buildBranchContext(entries.slice(0, 3)).messages;
		const replayed = buildBranchContext(entries).messages;
		const beforeProvider = convertToLlm(beforeSecondUpdate);
		const replayedProvider = convertToLlm(replayed);

		expect(replayed.map(message => message.role)).toEqual(["user", "custom", "assistant", "custom", "assistant"]);
		expect(contextUpdateTexts(replayed)).toEqual(["Source B changed", "Source C changed"]);
		expect(replayedProvider.slice(0, beforeProvider.length)).toEqual(beforeProvider);
		expect(replayedProvider.map(message => message.role)).toEqual([
			"user",
			"developer",
			"assistant",
			"developer",
			"assistant",
		]);
	});

	it("folds only removed updates after compaction and keeps retained updates in their original slots", () => {
		const postCompactionEntries: SessionEntry[] = [
			update("post-compaction", "f", "latest f", "Post-compaction update"),
			userMessage("post-user", "After compaction."),
		];
		const entries: SessionEntry[] = [
			update("old-a", "a", "old a", "Old A"),
			update("b", "b", "current b", "Current B"),
			update("a", "a", "current a", "Current A"),
			update("baseline-d", "d", "current d", "Already present in prompt", { baselineOnly: true }),
			update("removed-c", "c", null, "Context C was removed"),
			userMessage("kept", "Recent history."),
			update("latest-d", "d", "latest d", "Context D changed"),
			update("baseline-e", "e", "current e", "Already present in prompt", { baselineOnly: true }),
			{
				type: "compaction",
				id: "compact",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				summary: "Compacted conversation",
				firstKeptEntryId: "kept",
				tokensBefore: 100,
			},
			...postCompactionEntries,
		];

		const messages = buildBranchContext(entries).messages;
		expect(messages[0]).toMatchObject({ role: "compactionSummary", summary: "Compacted conversation" });
		expect(messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"custom",
			"custom",
			"custom",
			"user",
			"custom",
			"custom",
			"user",
		]);
		expect(contextUpdateTexts(messages.slice(1, 4))).toEqual(["Current B", "Current A", "Context C was removed"]);
		expect(messages[4]).toMatchObject({ role: "user", content: "Recent history." });
		expect(messages[5]).toMatchObject({ role: "custom", content: "Context D changed" });
		expect(contextUpdateTexts(messages.slice(6))).toEqual(["Post-compaction update"]);
		const retainedEntries = [
			userMessage("kept", "Recent history."),
			update("latest-d", "d", "latest d", "Context D changed"),
		];
		const fullProvider = convertToLlm(messages);
		const retainedProviderStart = convertToLlm(messages.slice(0, 4)).length;
		const retainedProvider = convertToLlm(buildBranchContext(retainedEntries).messages);
		expect(fullProvider.slice(retainedProviderStart, retainedProviderStart + retainedProvider.length)).toEqual(
			retainedProvider,
		);
		expect(fullProvider.slice(retainedProviderStart + retainedProvider.length)).toEqual(
			convertToLlm(buildBranchContext(postCompactionEntries).messages),
		);
		const baselines = latestContextUpdateEntries(entries);
		expect(baselines.get("a")?.details?.content).toBe("current a");
		expect(baselines.get("d")?.details?.content).toBe("latest d");
		expect(baselines.get("e")?.details).toMatchObject({ content: "current e", baselineOnly: true });
		expect(baselines.get("c")?.details?.content).toBeNull();
	});

	it("does not re-fold a removed update when a folded-head marker follows compaction", () => {
		const entries: SessionEntry[] = [
			update("removed", "rules", "B", "Change B"),
			userMessage("kept", "Recent history."),
			{
				type: "compaction",
				id: "compact",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				summary: "Compacted conversation",
				firstKeptEntryId: "kept",
				tokensBefore: 100,
			},
			update("folded-head", "rules", "B", "Committed head baseline", {
				baselineOnly: true,
				foldedHead: true,
			}),
			update("after-head", "rules", "C", "Change C"),
		];

		expect(contextUpdateTexts(buildBranchContext(entries).messages)).toEqual(["Change C"]);
	});

	it("resets folded baselines at a clear boundary", () => {
		const entries: SessionEntry[] = [
			update("before-clear", "rules", "old rules", "Old rules"),
			{ type: "reset_boundary", id: "clear", parentId: null, timestamp: "2026-01-01T00:00:00.000Z" },
			update("after-clear", "memory", null, "Memory was removed"),
		];

		expect([...latestContextUpdateEntries(entries).keys()]).toEqual(["memory"]);
		expect(initialContextUpdateEntries(entries).get("memory")?.details?.content).toBeNull();
		expect(contextUpdateTexts(buildBranchContext(entries).messages)).toEqual(["Memory was removed"]);
	});
});
