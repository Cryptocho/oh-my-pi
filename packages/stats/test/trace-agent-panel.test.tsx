import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AgentTracePanel } from "../src/client/traces/AgentTracePanel";
import type { TraceAgentEvent, TraceAgentInvocation } from "../src/client/types";

const globals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

async function flushPromises() {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	for (const [name, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	globals.clear();
});

describe("Memory and Advisor trace panel", () => {
	it("keeps evidence out of the overview and inspects both invocation outcomes in the drawer", async () => {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
		installGlobal("window", domWindow);
		installGlobal("document", domWindow.document);
		installGlobal("Node", domWindow.Node);
		installGlobal("Element", domWindow.Element);
		installGlobal("HTMLElement", domWindow.HTMLElement);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const container = domWindow.document.getElementById("root");
		if (!container) throw new Error("Expected test root");
		root = createRoot(container as unknown as Element);

		const invocations: TraceAgentInvocation[] = [
			{
				id: "advisor:review-1",
				agent: "advisor",
				agentId: "workflow",
				traceId: "review-1",
				trackId: "main",
				start: 1_700_000_000_000,
				end: 1_700_000_000_250,
				eventCount: 3,
				events: [
					{ event: "decision.scheduled", timestamp: 1_700_000_000_000 },
					{ event: "model.request", timestamp: 1_700_000_000_100 },
					{ event: "delivery.accepted", timestamp: 1_700_000_000_250 },
				],
				outcome: "completed",
				effectiveDelivery: "delivered",
				lastFailure: { event: "model.error", timestamp: 1_700_000_000_050 },
				model: "provider/advisor",
				usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25 },
			},
			{
				id: "memory:batch-1",
				agent: "memory",
				agentId: "session-1",
				traceId: "batch-1",
				trackId: "main",
				start: 1_700_000_001_000,
				end: 1_700_000_001_100,
				eventCount: 2,
				events: [
					{ event: "model.response", timestamp: 1_700_000_001_000 },
					{ event: "queue.commit", timestamp: 1_700_000_001_100 },
				],
				outcome: "no-op",
				usage: { input: 8, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
			},
			{
				id: "advisor:review-coalesced",
				agent: "advisor",
				agentId: "workflow",
				traceId: "review-coalesced",
				trackId: "main",
				start: 1_700_000_002_000,
				end: 1_700_000_002_000,
				eventCount: 1,
				events: [{ event: "review.coalesced", timestamp: 1_700_000_002_000 }],
				outcome: "coalesced",
			},
		];
		const longAdvisorPrompt = Array.from(
			{ length: 80 },
			(_, index) => `第 ${index + 1} 条：请检查主线是否满足用户约束，并指出可由轨迹证据验证的遗漏。`,
		).join("\n\n");
		const longMemoryPrompt = Array.from(
			{ length: 80 },
			(_, index) => `第 ${index + 1} 项：把经验合并到项目记忆，保留已有约束并说明理由。`,
		).join("\n");
		const longMemoryResponse = Array.from(
			{ length: 80 },
			(_, index) => `第 ${index + 1} 项：无需修改，现有内容已覆盖这条经验，本次以 no-op 结束。`,
		).join("\n");
		const advisorEvents: TraceAgentEvent[] = [
			{
				agent: "advisor",
				agentId: "workflow",
				event: "model.request",
				traceId: "review-1",
				timestamp: new Date(1_700_000_000_100).toISOString(),
				sessionFile: "session.jsonl",
				details: { systemPrompt: "已脱敏的 Advisor 系统证据", userPrompt: longAdvisorPrompt },
			},
			{
				agent: "advisor",
				agentId: "workflow",
				event: "model.response",
				traceId: "review-1",
				timestamp: new Date(1_700_000_000_200).toISOString(),
				sessionFile: "session.jsonl",
				details: {
					visibleOutput: "可见的 Advisor 建议：应对照原始用户需求复查。",
					usage: { input: 20, output: 5 },
				},
			},
		];
		const memoryEvents: TraceAgentEvent[] = [
			{
				agent: "memory",
				agentId: "session-1",
				event: "model.request",
				traceId: "batch-1",
				timestamp: new Date(1_700_000_001_000).toISOString(),
				sessionFile: "session.jsonl",
				details: { systemPrompt: "已脱敏的 Memory 指令", userPrompt: longMemoryPrompt },
			},
			{
				agent: "memory",
				agentId: "session-1",
				event: "model.response",
				traceId: "batch-1",
				timestamp: new Date(1_700_000_001_050).toISOString(),
				sessionFile: "session.jsonl",
				details: { response: longMemoryResponse, usage: { input: 8, output: 2, totalTokens: 10 } },
			},
			{
				agent: "memory",
				agentId: "session-1",
				event: "queue.trace-link",
				traceId: "batch-1",
				timestamp: new Date(1_700_000_001_100).toISOString(),
				sessionFile: "session.jsonl",
				details: {
					outcome: "no-op",
					sourceTraceIds: ["change-1"],
					workerTraceFile: "../worker/__agent-trace.ndjson",
					workerTraceNotFollowed: true,
				},
			},
		];
		const loadEvents = async (_file: string, invocation: Pick<TraceAgentInvocation, "agent">) =>
			invocation.agent === "advisor" ? advisorEvents : memoryEvents;

		await act(async () =>
			root?.render(
				<AgentTracePanel file="/sessions/session.jsonl" invocations={invocations} loadEvents={loadEvents} />,
			),
		);
		let body = domWindow.document.body.textContent ?? "";
		expect(body).toContain("Advisor");
		expect(body).toContain("Memory");
		expect(body).toContain("delivered");
		expect(body).toContain("no-op");
		expect(body).toContain("coalesced · no separate request");
		expect(body).not.toContain("Last failure before recovery");
		expect(body).not.toContain("model.error");
		expect(body).not.toContain(longAdvisorPrompt.slice(0, 30));
		expect(body).not.toContain(longMemoryPrompt.slice(0, 30));
		expect(body).not.toContain("可见的 Advisor 建议");

		const rows = domWindow.document.querySelectorAll("button.agent-trace-row");
		await act(async () => {
			rows[0]?.dispatchEvent(new domWindow.Event("click", { bubbles: true }));
			await flushPromises();
		});
		body = domWindow.document.body.textContent ?? "";
		expect(body).toContain("已脱敏的 Advisor 系统证据");
		expect(body).toContain(longAdvisorPrompt);
		expect(body).toContain("可见的 Advisor 建议：应对照原始用户需求复查。");
		expect(
			Array.from(domWindow.document.querySelectorAll(".agent-trace-text")).some(node =>
				(node.textContent ?? "").includes("\n"),
			),
		).toBe(true);
		expect(domWindow.document.querySelector(".agent-trace-raw pre")?.textContent).toContain('"userPrompt"');
		expect(body).toContain("Advisor tool arguments and results remain in the existing Advisor transcript track.");
		expect(body).toContain("Last failure before recovery");
		expect(body).toContain("model.error");

		const close = domWindow.document.querySelector('button[aria-label="Close"]');
		await act(async () => close?.dispatchEvent(new domWindow.Event("click", { bubbles: true })));
		await act(async () => {
			rows[1]?.dispatchEvent(new domWindow.Event("click", { bubbles: true }));
			await flushPromises();
		});
		body = domWindow.document.body.textContent ?? "";
		expect(body).toContain("已脱敏的 Memory 指令");
		expect(body).toContain(longMemoryPrompt);
		expect(body).toContain(longMemoryResponse);
		expect(body).toContain("../worker/__agent-trace.ndjson");
		expect(domWindow.document.querySelector('a[href*="worker"]')).toBeNull();
	});
});
