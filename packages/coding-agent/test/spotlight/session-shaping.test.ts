import { expect, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SpotlightExperiment, startSpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { shapeToolText } from "@oh-my-pi/pi-coding-agent/spotlight/index";
import { cfgSpotlightExperimentEnabled } from "@oh-my-pi/pi-coding-agent/spotlight/settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type {
	SpotlightJudgeUsage,
	SpotlightRankerHandle,
	SpotlightRankReply,
	SpotlightRankRequest,
} from "@oh-my-pi/pi-coding-agent/spotlight/judge";
import { SPOTLIGHT_ENTRY } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { buildCallContext } from "@oh-my-pi/pi-coding-agent/spotlight/context";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import { TempDir } from "@oh-my-pi/pi-utils";

const LONG_LOG = Array.from({ length: 400 }, (_, index) =>
	index === 200
		? "ERROR: reconnect token was rejected in worker.ts:42"
		: `worker ${index}: synced ${index * 13} records from shard ${index % 6}`,
).join("\n");

function rankerFor(
	requests: SpotlightRankRequest[],
	options: { score?: (item: string) => number; failure?: Error } = {},
): SpotlightRankerHandle {
	const usage: SpotlightJudgeUsage = {
		calls: 0,
		failures: 0,
		attempts: 0,
		failedAttempts: 0,
		ms: 0,
		tokens: 0,
		outputTokens: 0,
		costUsd: 0,
	};
	return {
		model: "test/judge",
		usage,
		async rank(request): Promise<SpotlightRankReply> {
			requests.push(request);
			usage.calls++;
			usage.attempts++;
			usage.ms += 2;
			if (options.failure) {
				usage.failures++;
				usage.failedAttempts++;
				throw options.failure;
			}
			usage.tokens += 123;
			return {
				scores: Object.fromEntries(
					Object.keys(request.questions).map(key => [key, request.items.map(item => options.score?.(item) ?? 0)]),
				),
				ms: 2,
				requests: 1,
				failedRequests: 0,
				inputTokens: 123,
				outputTokens: 2,
				costUsd: 0.0001,
			};
		},
	};
}

async function sessionWith(ranker: SpotlightRankerHandle, intent = "Keep the reconnect failure line") {
	const tempDir = TempDir.createSync("spotlight-session-");
	const manager = SessionManager.inMemory(tempDir.path());
	const experiment = new SpotlightExperiment(() => ranker, manager);
	const session: ToolSession = {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "spotlight.experiment.enabled": true }),
		spotlight: experiment,
		getCallContext: (toolCallId, source) => buildCallContext([], toolCallId, source, intent),
	};
	return { manager, session, dispose: () => tempDir.removeSync() };
}

function shapeEntry(manager: SessionManager): Record<string, unknown> {
	const entry = manager.getEntries().find(item => item.type === "custom" && item.customType === SPOTLIGHT_ENTRY.shape);
	if (!entry || entry.type !== "custom" || typeof entry.data !== "object" || entry.data === null) {
		throw new Error("shaping must journal its rank and fallback metrics");
	}
	return entry.data as Record<string, unknown>;
}

test("session shaping sends tool intent with context, cuts ranked output, and preserves shape metrics", async () => {
	const requests: SpotlightRankRequest[] = [];
	const { manager, session, dispose } = await sessionWith(
		rankerFor(requests, { score: item => (item.startsWith("ERROR") ? 1 : 0) }),
	);
	try {
		const result = await shapeToolText(session, "bash-1", {
			tool: "bash",
			source: "./worker-log",
			text: LONG_LOG,
		});

		expect(requests.length).toBeGreaterThan(0);
		expect(requests[0]!.state).toMatchObject({
			task: "",
			commands: [],
			said: "",
			intent: "Keep the reconnect failure line",
		});
		expect(requests[0]!.source).toBe("./worker-log");
		expect(result.text).toContain("ERROR: reconnect token was rejected in worker.ts:42");
		expect(result.text.length).toBeLessThan(LONG_LOG.length);
		const trace = result.spotlight;
		if (!trace?.original) throw new Error("a changed tool result should carry its original artifact");
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(manager, trace.original.url)).toBe(LONG_LOG);
		expect(trace.original.heat[200]).toBe("9");
		expect(trace.original.kept.some(([from, to]) => from <= 201 && 201 <= to)).toBe(true);
		const entry = shapeEntry(manager);
		expect(entry.spotlight).toMatchObject({ calls: expect.any(Number), failures: 0, tokens: expect.any(Number) });
		expect(entry.ms).toBeGreaterThan(0);
	} finally {
		dispose();
	}
});

test("a failed judge keeps shaping on its no-score fallback rules", async () => {
	const requests: SpotlightRankRequest[] = [];
	const { manager, session, dispose } = await sessionWith(
		rankerFor(requests, { failure: new Error("fake judge unavailable") }),
	);
	try {
		const result = await shapeToolText(session, "bash-2", {
			tool: "bash",
			source: "./worker-log",
			text: LONG_LOG,
		});

		expect(result.text).toBeTruthy();
		const entry = shapeEntry(manager);
		expect(entry.spotlight).toMatchObject({ failures: 1, failureCauses: { Error: 1 } });
		expect(entry.error).toBeUndefined();
	} finally {
		dispose();
	}
});

test("turning Spotlight off mid-session sends no judge request and leaves tool output plain", async () => {
	const requests: SpotlightRankRequest[] = [];
	const { manager, session, dispose } = await sessionWith(rankerFor(requests, { score: () => 1 }));
	try {
		cfgSpotlightExperimentEnabled.override(session.settings, false);
		const result = await shapeToolText(session, "bash-3", {
			tool: "bash",
			source: "./worker-log",
			text: LONG_LOG,
		});

		expect(result.text).toBe(LONG_LOG);
		expect(requests).toHaveLength(0);
		expect(
			manager.getEntries().some(entry => entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.shape),
		).toBe(false);
	} finally {
		dispose();
	}
});

test("session starts journal the judge ranker once, and an explicitly disabled session starts nothing", () => {
	using tempDir = TempDir.createSync("spotlight-journal-");
	const manager = SessionManager.inMemory(tempDir.path());
	const disabled = Settings.isolated({ "spotlight.experiment.enabled": false });

	expect(startSpotlightExperiment(disabled, manager, { registry: {} as ModelRegistry })).toBeUndefined();
	expect(manager.getEntries()).toHaveLength(0);

	const requests: SpotlightRankRequest[] = [];
	const first = new SpotlightExperiment(() => rankerFor(requests), manager, { holdout: 0.15 });
	first.onSessionChange();
	first.onSessionChange();
	new SpotlightExperiment(() => rankerFor(requests), manager, { holdout: 0.3 }).onSessionChange();

	const entries = manager
		.getEntries()
		.filter(entry => entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.session);
	expect(entries).toHaveLength(2);
	expect(entries.map(entry => (entry.type === "custom" ? entry.data : undefined))).toMatchObject([
		{ ranker: "judge", holdout: 0.15, scoreFree: 0, tools: ["*"] },
		{ ranker: "judge", holdout: 0.3, scoreFree: 0, tools: ["*"] },
	]);
});
