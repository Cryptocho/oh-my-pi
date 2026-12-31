import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { buildAdvisorEvidence } from "../../src/advisor/evidence";
import { ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE } from "../../src/session/messages";
import type { SessionEntry } from "../../src/session/session-entries";
import { createAssistantMessage } from "../helpers/agent-session-setup";

function messageEntry(id: string, timestamp: number, message: AgentMessage): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message,
	} as SessionEntry;
}

function activeRequestEntries(): SessionEntry[] {
	const startedAt = 1_000;
	return [
		messageEntry("user-original", startedAt, {
			role: "user",
			content: "Implement the upload flow and preserve $$IMG7$$.",
			attribution: "user",
			timestamp: startedAt,
		} as AgentMessage),
		{
			type: "custom",
			customType: ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE,
			data: { startedAt, includePreviousRequest: true },
			id: "request-start",
			parentId: "user-original",
			timestamp: new Date(startedAt).toISOString(),
		} as SessionEntry,
		messageEntry("user-correction", 2_000, {
			role: "user",
			content: "Correction: keep the existing upload menu wording.",
			attribution: "user",
			timestamp: 2_000,
		} as AgentMessage),
	];
}

function successfulBuildAndTaskMessages(): AgentMessage[] {
	return [
		{
			...createAssistantMessage(""),
			content: [
				{
					type: "toolCall",
					id: "build-call",
					name: "write",
					arguments: { path: "imagine://build", content: "Implement the agreed flow." },
				},
				{ type: "toolCall", id: "task-call", name: "task", arguments: { task: "Review the upload flow." } },
				{
					type: "toolCall",
					id: "pending-call",
					name: "task",
					arguments: { agent: "sonic", task: "Still being written." },
				},
			],
			stopReason: "toolUse",
			timestamp: 3_000,
		},
		{
			role: "toolResult",
			toolCallId: "build-call",
			toolName: "write",
			content: [{ type: "text", text: "Build handoff accepted." }],
			isError: false,
			timestamp: 3_100,
		} as AgentMessage,
		{
			role: "toolResult",
			toolCallId: "task-call",
			toolName: "task",
			content: [{ type: "text", text: "Reviewer and task agents completed." }],
			isError: false,
			details: {
				results: [{ agent: "reviewer" }, { agent: "task" }],
				progress: [{ agent: "reviewer" }, { agent: "task" }],
			},
			timestamp: 3_200,
		} as AgentMessage,
	];
}

describe("buildAdvisorEvidence", () => {
	it("restores only missing active requests and reports factual Build and dispatched roles", () => {
		const persistedMessages = successfulBuildAndTaskMessages();
		const entries = [
			...activeRequestEntries(),
			...persistedMessages.map((message, index) => messageEntry(`persisted-${index}`, 3_000 + index * 100, message)),
		];
		const visibleRequests = [
			{
				role: "user",
				content: "Implement the upload flow and preserve $$IMG7$$.",
				attribution: "user",
				timestamp: 1_000,
			},
		] as AgentMessage[];
		const evidence = buildAdvisorEvidence(entries, 0, 1_000, {
			imagineModeEnabled: false,
			roles: [
				{ name: "task", description: "General-purpose multi-step implementation." },
				{ name: "reviewer", description: "Independent code and design review." },
				{ name: "scout", description: "Read-only exploration." },
			],
			messages: [],
			visibleRequests,
		});

		expect(evidence).toContain("Mode: Build (handed off via successful imagine://build)");
		expect(evidence).toContain('"name":"task","description":"General-purpose multi-step implementation."');
		expect(evidence).toContain('"name":"reviewer","description":"Independent code and design review."');
		expect(evidence).toContain('"name":"scout","description":"Read-only exploration."');
		expect(evidence).toContain('"roles":["reviewer","task"]');
		expect(evidence).toContain("Subsequent operator message 1:");
		expect(evidence).toContain("Correction: keep the existing upload menu wording.");
		expect(evidence).not.toContain("Original operator request:");
		expect(evidence).not.toContain("sonic");
	});

	it("keeps the original index when the correction is the only missing request", () => {
		const evidence = buildAdvisorEvidence(activeRequestEntries(), 0, 1_000, {
			imagineModeEnabled: true,
			roles: [{ name: "task", description: "General-purpose implementation." }],
			messages: [],
			visibleRequests: [
				{
					role: "user",
					content: "Implement the upload flow and preserve $$IMG7$$.",
					attribution: "user",
					timestamp: 1_000,
				},
			],
		});

		expect(evidence).toContain("Mode: Imagine (active)");
		expect(evidence).toContain("Subsequent operator message 1:");
		expect(evidence).not.toContain("Original operator request:");
	});

	it("preserves protected placeholders in recovered operator originals", () => {
		const evidence = buildAdvisorEvidence(activeRequestEntries(), 0, 1_000, {
			imagineModeEnabled: false,
			roles: [],
			messages: [],
		});

		expect(evidence).toContain("Original operator request:");
		expect(evidence).toContain("Implement the upload flow and preserve $$IMG7$$.");
	});

	it("does not carry an old Build handoff into a later active task", () => {
		const earlierBuild = successfulBuildAndTaskMessages().slice(0, 2);
		const entries = [
			...activeRequestEntries(),
			...earlierBuild.map((message, index) => messageEntry(`earlier-build-${index}`, 3_000 + index * 100, message)),
			{
				type: "custom",
				customType: ACTIVE_OPERATOR_REQUEST_START_ENTRY_TYPE,
				data: { startedAt: 5_000, includePreviousRequest: false },
				id: "later-request-start",
				parentId: null,
				timestamp: new Date(5_000).toISOString(),
			} as SessionEntry,
			messageEntry("later-request", 5_000, {
				role: "user",
				content: "Start a separate conversation.",
				attribution: "user",
				timestamp: 5_000,
			} as AgentMessage),
		];
		const evidence = buildAdvisorEvidence(entries, 0, 5_000, {
			imagineModeEnabled: false,
			messages: [],
		});

		expect(evidence).toContain("Mode: normal (no active Imagine/Build handoff)");
		expect(evidence).not.toContain("Build (handed off");
		expect(evidence).not.toContain("Available task roles");
	});

	it("distinguishes an explicitly empty roster from an omitted unchanged roster", () => {
		const context = {
			imagineModeEnabled: false,
			messages: [] as AgentMessage[],
		};
		const omitted = buildAdvisorEvidence(activeRequestEntries(), 0, 1_000, context);
		const empty = buildAdvisorEvidence(activeRequestEntries(), 0, 1_000, { ...context, roles: [] });

		expect(omitted).not.toContain("Available task roles");
		expect(empty).toContain("Available task roles (JSON): []");
	});

	it("does not repeat extracted active requests on regular Advisor deltas", () => {
		const evidence = buildAdvisorEvidence(activeRequestEntries(), 0, 1_000, {
			imagineModeEnabled: false,
			roles: undefined,
			messages: [],
			visibleRequests: [
				{
					role: "user",
					content: "Correction: keep the existing upload menu wording.",
					attribution: "user",
					timestamp: 2_000,
				},
			] as AgentMessage[],
			includeActiveRequests: false,
		});

		expect(evidence).not.toContain("Active operator requests");
		expect(evidence).not.toContain("Implement the upload flow");
		expect(evidence).not.toContain("keep the existing upload menu wording");
	});

	it("does not infer a Build handoff from a failed result or an unpaired write", () => {
		const messages: AgentMessage[] = [
			{
				...createAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "failed-build",
						name: "write",
						arguments: { path: "imagine://build", content: "Do it." },
					},
				],
				stopReason: "toolUse",
				timestamp: 3_000,
			},
			{
				role: "toolResult",
				toolCallId: "failed-build",
				toolName: "write",
				content: [{ type: "text", text: "Handoff rejected." }],
				isError: true,
				timestamp: 3_100,
			},
			{
				...createAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "unpaired-build",
						name: "write",
						arguments: { path: "imagine://build", content: "Still pending." },
					},
				],
				stopReason: "toolUse",
				timestamp: 3_200,
			},
		];
		const evidence = buildAdvisorEvidence(activeRequestEntries(), 0, 1_000, {
			imagineModeEnabled: false,
			roles: [{ name: "task", description: "General-purpose implementation." }],
			messages,
		});

		expect(evidence).toContain("Mode: normal (no active Imagine/Build handoff)");
		expect(evidence).not.toContain("Build (handed off");
	});
});
