import { expect, test } from "bun:test";
import type { StatusFacts } from "../../src/ui/status/facts";
import type { RemoteActor, RemoteControlRequest } from "../../src/remote/protocol";
import type { RemoteReportHandler, RemoteReportReply, RemoteReportRequest } from "../../src/remote/report-provider";
import {
	decideRpcDesktopControlRequest,
	getRpcDesktopControlRequests,
	getRpcDesktopControlOpen,
	getRpcDesktopStatisticsReport,
	getRpcDesktopStatus,
	getRpcDesktopUsageReport,
	projectRpcControlRequests,
	rpcControlRequestsUpdate,
	rpcRemoteAskFromQuestions,
	rpcRemoteAskResponse,
	RpcRemoteAskBridgeController,
	setRpcDesktopControlOpen,
} from "../../src/modes/rpc/rpc-desktop";

const facts = {
	usage: {
		input: 11,
		output: 13,
		cacheRead: 17,
		cacheWrite: 19,
		subagentTokens: 23,
		premiumRequests: 0,
		cost: 0,
	},
	subagentTreeTokens: 29,
	context: { tokens: 23, window: 100, percent: 23 },
	cwd: "/work/project",
	now: 1,
	usingSubscription: false,
	autoCompact: true,
	subagents: 0,
	jobs: 0,
	activeMs: 0,
	hooks: [],
} as StatusFacts;

test("desktop status returns effective configured segments and raw token counters", () => {
	const result = getRpcDesktopStatus({
		settings: () => ({
			preset: "custom",
			leftSegments: ["model", "token_in"],
			rightSegments: ["cache_read"],
			separator: "none",
			transparent: true,
		}),
		facts: () => facts,
	});

	expect(result.available).toBe(true);
	if (!result.available) return;
	expect(result.settings.leftSegments).toEqual(["model", "token_in"]);
	expect(result.settings.rightSegments).toEqual(["cache_read"]);
	expect(result.settings.separator).toBe("none");
	expect(result.settings.transparent).toBe(true);
	expect(result.facts).toMatchObject({
		usage: { input: 11, output: 13, cacheRead: 17, cacheWrite: 19, subagentTokens: 23 },
		subagentTreeTokens: 29,
	});
});

test("desktop status explicitly reports an empty configured line as unavailable", () => {
	const result = getRpcDesktopStatus({
		settings: () => ({ preset: "custom", leftSegments: [], rightSegments: [] }),
		facts: () => facts,
	});
	expect(result).toEqual({ available: false });
});

test("control-open RPC helpers return authoritative state and reject stale or unavailable controllers", async () => {
	let currentSessionId = "current";
	let open = false;
	const source = {
		get: () => open,
		set: (_sessionId: string, value: boolean) => (open = value),
		subscribe: () => () => {},
	};

	expect(await getRpcDesktopControlOpen(source, "current", () => currentSessionId)).toEqual({
		sessionId: "current",
		open: false,
	});
	expect(await setRpcDesktopControlOpen(source, "current", true, () => currentSessionId)).toEqual({
		sessionId: "current",
		open: true,
	});
	await expect(getRpcDesktopControlOpen(source, "old", () => currentSessionId)).rejects.toMatchObject({
		code: "stale_session",
	});
	currentSessionId = "changed";
	await expect(setRpcDesktopControlOpen(source, "current", false, () => currentSessionId)).rejects.toMatchObject({
		code: "stale_session",
	});
	currentSessionId = "current";
	await expect(getRpcDesktopControlOpen(undefined, "current", () => currentSessionId)).rejects.toMatchObject({
		code: "control_unavailable",
	});
});

test("manual control request operations return mapped pending state and guard current session", () => {
	const current = "current";
	const request: RemoteControlRequest = {
		requestId: "request-1",
		deviceId: "phone-1",
		name: "Phone",
		action: "steer",
		expiresAt: 50_000,
	};
	const calls: string[] = [];
	const source = {
		get: (sessionId: string) => {
			calls.push(`get:${sessionId}`);
			return [request];
		},
		decide: (sessionId: string, requestId: string) => {
			calls.push(`decide:${sessionId}:${requestId}`);
			return requestId === request.requestId;
		},
		subscribe: () => () => {},
	};

	expect(getRpcDesktopControlRequests(source, current, () => current)).toEqual({
		sessionId: current,
		requests: projectRpcControlRequests([request]),
	});
	expect(projectRpcControlRequests([request])).toEqual([
		{ requestId: "request-1", deviceId: "phone-1", deviceLabel: "Phone", action: "steer", expiresAt: 50_000 },
	]);
	expect(rpcControlRequestsUpdate(current, [request])).toEqual({
		type: "control_requests_update",
		sessionId: current,
		requests: projectRpcControlRequests([request]),
	});
	expect(decideRpcDesktopControlRequest(source, current, request.requestId, "allow_10m", () => current)).toEqual({
		sessionId: current,
		requestId: request.requestId,
		applied: true,
	});
	expect(() => getRpcDesktopControlRequests(source, "stale", () => current)).toThrow(/no longer current/);
	expect(() => decideRpcDesktopControlRequest(source, "stale", "request-1", "deny", () => current)).toThrow(
		/no longer current/,
	);
	expect(calls).toEqual(["get:current", "decide:current:request-1"]);
	expect(() => getRpcDesktopControlRequests(undefined, current, () => current)).toThrow(/unavailable/);
});

test("remote Ask bridge accepts one valid answer, clears the active Ask, and rejects stale sessions", () => {
	let currentSessionId = "session-1";
	let acceptedAnswers = 0;
	let cancellations = 0;
	let changes = 0;
	const controller = new RpcRemoteAskBridgeController(() => currentSessionId);
	const bridge = controller.asBridge();
	const unsubscribe = bridge.subscribe(() => changes++);
	const ask = rpcRemoteAskFromQuestions("ask-1", [
		{ id: "q", question: "Choose", options: [{ label: "yes" }, { label: "no" }] },
	]);
	controller.activate({
		sessionId: currentSessionId,
		ask,
		answer: answers => {
			const response = rpcRemoteAskResponse(ask, answers);
			if (!response) return false;
			acceptedAnswers++;
			return true;
		},
		cancel: () => cancellations++,
	});

	expect(bridge.getAsk()).toEqual(ask);
	expect(bridge.answerAsk("ask-1", { q: ["yes"] })).toBe(false);
	expect(bridge.getAsk()).toEqual(ask);
	expect(bridge.answerAsk("ask-1", { q: "yes" })).toBe(true);
	expect(acceptedAnswers).toBe(1);
	expect(cancellations).toBe(0);
	expect(bridge.answerAsk("ask-1", { q: "yes" })).toBe(false);
	expect(bridge.getAsk()).toBeUndefined();
	expect(changes).toBe(2);

	controller.activate({
		sessionId: currentSessionId,
		ask,
		answer: () => true,
		cancel: () => cancellations++,
	});
	currentSessionId = "session-2";
	expect(bridge.answerAsk("ask-1", { q: "yes" })).toBe(false);
	expect(bridge.getAsk()).toBeUndefined();
	expect(cancellations).toBe(1);
	unsubscribe();
});

function reportHandler(): {
	handler: RemoteReportHandler;
	requests: RemoteReportRequest[];
} {
	const requests: RemoteReportRequest[] = [];
	const handler: RemoteReportHandler = {
		async handle(request: RemoteReportRequest, _actor: RemoteActor): Promise<RemoteReportReply> {
			requests.push(request);
			if (request.report === "usage") {
				return {
					type: "report",
					id: request.id,
					instanceId: request.instanceId,
					report: "usage",
					data: {
						snapshotAt: 0,
						snapshotSource: "history",
						providers: [],
						activity: {
							from: "",
							through: "",
							costAvailable: false,
							totalRequests: 0,
							totalTokens: 0,
							totalCost: 0,
							daily: [],
						},
						truncated: false,
					},
				};
			}
			return {
				type: "report",
				id: request.id,
				instanceId: request.instanceId,
				report: "dashboard",
				data: {
					range: request.range ?? "24h",
					period: { from: null, through: 0, currentDay: "" },
					summary: {
						requests: 0,
						successfulRequests: 0,
						failedRequests: 0,
						errorRate: 0,
						inputTokens: 0,
						outputTokens: 0,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						apiEquivalentCost: 0,
						unpricedRequests: 0,
						cacheRate: 0,
						cacheSavings: 0,
						costAvailable: false,
						activeTimeMs: 0,
						avgDurationMs: null,
						avgTtftMs: null,
						avgTokensPerSecond: null,
						costBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
					series: [],
					models: [],
					providers: [],
					attribution: [],
					costSeries: [],
					truncated: false,
				},
			};
		},
	};
	return { handler, requests };
}

test("desktop usage report delegates cached/fresh intent without changing the report shape", async () => {
	const { handler, requests } = reportHandler();
	const result = await getRpcDesktopUsageReport(handler, true);
	expect(result.snapshotSource).toBe("history");
	expect(requests[0]).toMatchObject({ report: "usage", refresh: true });
});

test("desktop statistics report defaults to 24h and forwards selected ranges", async () => {
	const { handler, requests } = reportHandler();
	expect((await getRpcDesktopStatisticsReport(handler)).range).toBe("24h");
	expect(requests[0]).toMatchObject({ report: "dashboard", range: "24h" });
	expect((await getRpcDesktopStatisticsReport(handler, "7d")).range).toBe("7d");
	expect(requests[1]).toMatchObject({ report: "dashboard", range: "7d" });
});
