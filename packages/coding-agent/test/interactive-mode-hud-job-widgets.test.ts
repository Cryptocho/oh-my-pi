import { describe, expect, it, spyOn } from "bun:test";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getSubagentTreeRefs } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { JobWidgetEntry, JobWidgetView } from "@oh-my-pi/pi-coding-agent/tools/details/job-widget";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import type { RemoteInstanceStatus } from "../src/remote/protocol";
import { HudPills, type HudPillsModel } from "../src/ui/dock";
import { useModeHarness } from "./helpers/tcodingagen19";

/** A node as the native backend describes it. */
interface Described {
	readonly k: string;
	readonly key?: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly Described[];
}

function nodes(root: Described | undefined): Described[] {
	return root ? [root, ...(root.c ?? []).flatMap(nodes)] : [];
}

function prop(node: Described | undefined, name: string): unknown {
	return node?.p?.[name];
}

/** The HUD pills row over `model`, as the native backend describes it. */
function describePills(model: HudPillsModel): Described {
	return createRoot(dispose => {
		try {
			const [root] = resolveChildren(HudPills({ model }))();
			if (!root) throw new Error("the pills built nothing");
			return describeTree(root, staticEnvironment(currentTheme()), 120) as Described;
		} finally {
			dispose();
		}
	});
}

/** A job snapshot running background jobs `ids`. */
function running(...ids: string[]): AsyncJobSnapshot {
	return snapshot(ids.map((id, index) => ({ id, type: "bash", status: "running", label: id, startTime: index })));
}

function snapshot(items: AsyncJobSnapshot["running"]): AsyncJobSnapshot {
	return { running: items, recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } };
}

const decode: JobWidgetView = {
	title: "loadtest · decode",
	headline: { text: "186 tok/s", label: "decode", trend: { text: "▲ 15%", tone: "success" } },
	blocks: [
		{
			kind: "spark",
			label: "tok/s",
			values: Array.from({ length: 24 }, (_, i) => 150 + i),
			min: 0,
			max: 220,
			last: "186 tok/s",
		},
	],
	state: "live",
	updatedAt: 2_000,
};
const evalRun: JobWidgetView = {
	title: "eval · per model",
	blocks: [{ kind: "meter", label: "trials", value: 7 / 9, text: "7/9 trials" }],
	state: "live",
	updatedAt: 1_000,
};

describe("InteractiveMode HUD pills", () => {
	const h = useModeHarness({}, "all");

	/** The jobs segment after the mode re-reads the session's jobs (as a job widget change makes it). */
	const jobsSegment = (): Described | undefined => {
		h.mode.applyPinnedAgentsSetting();
		return nodes(describePills(h.mode.hud.pills)).find(
			node => node.key === "jobs" && prop(node, "role") === "omp.hud.seg",
		);
	};

	it("shows the freshest headline and a mini spark, lists every widget in the title and stacks them in a hover card", () => {
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(running("bg_1", "bg_2"));
		spyOn(h.session, "getRunningJobWidgets").mockReturnValue([
			{ id: "bg_1", type: "bash", view: evalRun },
			{ id: "bg_2", type: "bash", view: decode },
		]);

		const segment = jobsSegment()!;
		const glance = nodes(segment).find(node => prop(node, "role") === "omp.hud.glance");
		expect(prop(glance, "spans")).toEqual([
			{ t: "186 tok/s", s: "num strong" },
			{ t: " ▲ 15%", s: "success" },
		]);
		const spark = nodes(segment).find(node => node.k === "chart");
		expect(spark?.p).toMatchObject({ kind: "spark", min: 0, max: 220 });
		expect(prop(spark, "series")).toHaveLength(16);
		expect(prop(segment, "title")).toBe(
			"2 jobs running  /jobs\nbg_1  eval · per model — trials 7/9 trials\nbg_2  loadtest · decode — decode 186 tok/s ▲ 15%",
		);
		const card = prop(segment, "hovercard") as Described;
		expect(card).toMatchObject({ k: "col", p: { role: "omp.jobs.hovercard" } });
		expect(card.c?.map(child => prop(child, "role"))).toEqual(["omp.job.tiles"]);
		expect(card.c?.[0]?.c?.map(child => prop(child, "role"))).toEqual(["omp.job.tile", "omp.job.tile"]);
	});

	// A refresh recomputes the view from the wall clock (rate decay) even when no data moved:
	// updatedAt and state stand still while the view object is swapped for a fresh one.
	it("re-describes the segment when a refresh swaps the view object without moving updatedAt or state", () => {
		let entries: JobWidgetEntry[] = [{ id: "bg_1", type: "bash", view: decode }];
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(running("bg_1"));
		spyOn(h.session, "getRunningJobWidgets").mockImplementation(() => entries);

		const segment = jobsSegment()!;
		expect(prop(segment, "title")).toContain("bg_1  loadtest · decode — decode 186 tok/s ▲ 15%");

		entries = [{ id: "bg_1", type: "bash", view: { ...decode, headline: { text: "171 tok/s" } } }];

		const next = jobsSegment()!;
		const glance = nodes(next).find(node => prop(node, "role") === "omp.hud.glance");
		expect(prop(glance, "spans")).toEqual([{ t: "171 tok/s", s: "num strong" }]);
		expect(prop(next, "title")).toBe("1 job running  /jobs\nbg_1  loadtest · decode — 171 tok/s");
	});

	it("keeps the bare count segment while no running job draws a widget", () => {
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(running("bg_1"));
		spyOn(h.session, "getRunningJobWidgets").mockReturnValue([]);
		const segment = jobsSegment()!;
		expect(prop(segment, "hovercard")).toBeUndefined();
		expect(prop(segment, "title")).toBe("1 job running  /jobs");
	});

	// An agent's task job draws a widget too; it belongs to the agents segment, so it neither makes nor grows the jobs segment.
	it("counts and lists background jobs only, never a job that runs an agent", () => {
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(
			snapshot([
				{ id: "bg_1", type: "bash", status: "running", label: "loadtest", startTime: 1 },
				{ id: "Scout", type: "task", status: "running", label: "scout", startTime: 2, agentId: "Scout" },
			]),
		);
		spyOn(h.session, "getRunningJobWidgets").mockReturnValue([
			{ id: "bg_1", type: "bash", view: decode },
			{ id: "Scout", type: "task", view: evalRun },
		]);
		const segment = jobsSegment()!;
		expect(prop(segment, "title")).toBe("1 job running  /jobs\nbg_1  loadtest · decode — decode 186 tok/s ▲ 15%");
		const card = prop(segment, "hovercard") as Described;
		expect(card.c?.[0]?.c).toHaveLength(1);

		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(
			snapshot([{ id: "Scout", type: "task", status: "running", label: "scout", startTime: 2, agentId: "Scout" }]),
		);
		spyOn(h.session, "getRunningJobWidgets").mockReturnValue([{ id: "Scout", type: "task", view: evalRun }]);
		expect(jobsSegment()).toBeUndefined();
	});

	it("counts only running agents while keeping idle agents inspectable", () => {
		const registry = AgentRegistry.global();
		const id = "hud-finished-sub";
		const idleId = "hud-already-idle-sub";
		const agentsSegment = (): Described | undefined => {
			h.mode.syncRunningSubagentBadge();
			return nodes(describePills(h.mode.hud.pills)).find(
				node => node.key === "agents" && prop(node, "role") === "omp.hud.seg",
			);
		};
		try {
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				session: null,
				status: "running",
				history: { rootSessionId: h.session.sessionManager.getSessionId() },
			});
			registry.register({
				id: idleId,
				displayName: idleId,
				kind: "sub",
				session: null,
				status: "idle",
				history: { rootSessionId: h.session.sessionManager.getSessionId() },
			});
			expect(prop(agentsSegment(), "title")).toStartWith("1 agent running");
			expect(h.mode.statusLine.subagentCount).toBe(1);
			const tree = getSubagentTreeRefs({
				refs: registry.list(),
				rootSessionFile: h.session.sessionManager.getSessionFile() ?? undefined,
				rootSessionId: h.session.sessionManager.getSessionId(),
			});
			expect(tree.filter(ref => ref.status === "running" || ref.status === "idle")).toHaveLength(2);

			registry.setStatus(id, "idle");
			const idle = agentsSegment();
			expect(h.mode.statusLine.subagentCount).toBe(0);
			expect(prop(idle, "actions")).toEqual({ click: "agents.open" });
			expect(prop(idle, "title")).toStartWith("No agents running · 2 in this session");

			registry.unregister(id);
			expect(prop(agentsSegment(), "title")).toStartWith("No agents running · 1 in this session");
			registry.unregister(idleId);
			expect(agentsSegment()).toBeUndefined();
		} finally {
			registry.unregister(id);
			registry.unregister(idleId);
		}
	});

	it("refreshes cached child spend before Remote observes a new session, even with the running count unchanged", async () => {
		const registry = AgentRegistry.global();
		const id = "hud-cache-session-scope";
		const previousSessionId = h.session.sessionManager.getSessionId();
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			session: null,
			status: "running",
			history: {
				rootSessionId: previousSessionId,
				directCost: 0.02,
				directTokens: 279_810,
				metrics: { tokens: 279_810, requests: 1, tools: 0, cost: 0.02, durationMs: 0 },
			},
		});
		const currentTree = () =>
			getSubagentTreeRefs({
				refs: registry.list(),
				rootSessionFile: h.session.sessionManager.getSessionFile() ?? undefined,
				rootSessionId: h.session.sessionManager.getSessionId(),
			});
		const remote = createRemoteDesktopHost(h.session, {
			getAsk: () => undefined,
			answerAsk: () => false,
			getAgents: () => [],
			getTodos: () => [],
			getSubagentCount: () => currentTree().filter(ref => ref.status === "running" || ref.status === "idle").length,
			getSubagentTreeCost: () => h.mode.statusLine.cachedSubagentTreeCost(),
			getSubagentTreeTokens: () => h.mode.statusLine.cachedSubagentTreeTokens(),
		});
		let notifiedStatus: RemoteInstanceStatus | undefined;
		const unsubscribe = h.mode.statusLine.subscribeRemoteStatus(() => {
			notifiedStatus = remote.getStatus();
		});

		try {
			await h.mode.init();
			h.mode.syncRunningSubagentBadge();
			expect(remote.getStatus()).toMatchObject({
				sessionId: previousSessionId,
				subagentCount: 1,
				subagentTokens: 279_810,
				sessionCost: 0.02,
			});

			registry.setHistory(id, { rootSessionId: previousSessionId, directCost: 0.04, directTokens: 300_000 });
			expect(h.mode.syncRunningSubagentBadge()).toBe(true);
			expect(h.mode.statusLine.subagentCount).toBe(1);
			expect(h.mode.statusLine.cachedSubagentTreeCost()).toBe(0.04);
			expect(h.mode.statusLine.cachedSubagentTreeTokens()).toBe(300_000);
			expect(remote.getStatus()).toMatchObject({ subagentTokens: 300_000, sessionCost: 0.04 });

			expect(await h.session.newSession()).toBe(true);
			const newSessionId = h.session.sessionManager.getSessionId();
			expect(newSessionId).not.toBe(previousSessionId);
			expect(h.mode.statusLine.subagentCount).toBe(0);
			expect(h.mode.statusLine.cachedSubagentTreeCost()).toBe(0);
			expect(h.mode.statusLine.cachedSubagentTreeTokens()).toBe(0);
			expect(notifiedStatus).toMatchObject({
				sessionId: newSessionId,
				subagentTokens: 0,
				sessionTokens: 0,
				sessionCost: 0,
			});

			h.mode.applyPinnedAgentsSetting();
			expect(
				nodes(describePills(h.mode.hud.pills)).find(
					node => node.key === "agents" && prop(node, "role") === "omp.hud.seg",
				),
			).toBeUndefined();
		} finally {
			unsubscribe();
			registry.unregister(id);
		}
	});
});

describe("InteractiveMode Remote subagent status", () => {
	const h = useModeHarness({}, "each");

	it("notifies the idle main status on background start and end without a manual badge sync", async () => {
		h.mode.statusLine.previewSettings({ preset: "custom", leftSegments: [], rightSegments: [] });
		await h.mode.init();
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.isRunActive).toBe(false);

		const registry = AgentRegistry.global();
		const id = "remote-idle-main-background-agent";
		const notifiedCounts: number[] = [];
		let lastCount = h.mode.statusLine.subagentCount;
		const started = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const unsubscribe = h.mode.statusLine.subscribeRemoteStatus(() => {
			const count = h.mode.statusLine.subagentCount;
			if (count === lastCount) return;
			lastCount = count;
			notifiedCounts.push(count);
			if (count === 1) started.resolve();
			if (count === 0) ended.resolve();
		});

		try {
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				session: null,
				status: "running",
				history: { rootSessionId: h.session.sessionManager.getSessionId() },
			});
			await started.promise;

			registry.setStatus(id, "idle");
			await ended.promise;

			expect(notifiedCounts).toEqual([1, 0]);
		} finally {
			unsubscribe();
			registry.unregister(id);
		}
	});
});
