import { describe, expect, it, vi } from "bun:test";
import type { AsyncJob } from "../src/async/job-manager";
import type { AgentRecordLike } from "../src/registry/agent-hub-types";
import type { ObservableSession } from "../src/task/session-observer-registry";
import { TrayModel } from "../src/ui/dock/tray";
import { TrayFeed, type TrayHost, type TrayInput } from "../src/modes/tray";

function agent(id: string, status: AgentRecordLike["status"] = "idle", openable = true): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		status,
		session: null,
		sessionFile: openable ? `${id}.jsonl` : null,
		createdAt: 1,
		lastActivity: 1,
	};
}

function job(id: string, status: AsyncJob["status"], overrides: Partial<AsyncJob> = {}): AsyncJob {
	return {
		id,
		status,
		foreground: false,
		startTime: 1,
		endTime: status === "running" ? undefined : 2,
		agentId: undefined,
		...overrides,
	} as AsyncJob;
}

function input(overrides: Partial<TrayInput> = {}): TrayInput {
	return {
		sessions: [],
		refs: [],
		jobs: [],
		consumed: () => false,
		canOpen: ref => ref.session !== null || ref.sessionFile !== null,
		reviving: new Set(),
		...overrides,
	};
}

function host(current: TrayInput) {
	return {
		input: () => current,
		focusAgent: vi.fn(),
		stopTurn: vi.fn(),
		killAgent: vi.fn(),
		retryJob: vi.fn(),
		cancelJob: vi.fn(),
		openThread: vi.fn(),
		canOpenThread: vi.fn((_ref: string) => false),
	} satisfies TrayHost;
}

describe("fleet status snapshot", () => {
	it("publishes active agents, retained completed statuses and unconsumed background jobs", () => {
		const failed: ObservableSession = {
			id: "Failed",
			kind: "subagent",
			label: "Failed",
			status: "failed",
			lastUpdate: 3,
		};
		const current = input({
			refs: [agent("Running", "running"), agent("Done"), agent("Failed")],
			sessions: [failed],
			jobs: [job("build", "running"), job("tests", "completed"), job("cancelled", "cancelled")],
			consumed: id => id === "cancelled",
		});
		const model = new TrayModel();
		const feed = new TrayFeed(host(current), model);

		expect(feed.refresh()).toBe(true);
		expect(model.items()).toEqual([
			{
				item: "agent",
				ref: "Running",
				status: "running",
				openable: true,
				tool: "",
				text: "",
				added: 0,
				removed: 0,
				callFailed: false,
			},
			{
				item: "done",
				ref: "done",
				entries: [
					{ id: "Done", status: "done", openable: true },
					{ id: "Failed", status: "failed", openable: true },
				],
			},
		]);
		expect(model.jobs()).toEqual([
			{ ref: "build", status: "running" },
			{ ref: "tests", status: "done" },
		]);
		expect(feed.refresh()).toBe(false);
		feed.dispose();
	});

	it("routes terminal thread actions to agents, jobs and transcript threads", () => {
		const current = input({ refs: [agent("Runner", "running")] });
		const actions = host(current);
		actions.canOpenThread.mockImplementation(ref => ref === "task-call");
		const feed = new TrayFeed(actions, new TrayModel());
		feed.refresh();

		feed.act("fleet.open", "Runner");
		feed.act("tray.stop", "Runner");
		feed.act("tray.kill", "Runner");
		feed.act("tray.thread", "task-call");

		expect(actions.focusAgent).toHaveBeenCalledWith("Runner");
		expect(actions.stopTurn).toHaveBeenCalledWith("Runner");
		expect(actions.killAgent).toHaveBeenCalledWith("Runner");
		expect(actions.openThread).toHaveBeenCalledWith("task-call");
		feed.dispose();
	});

	it("retries and cancels background jobs without treating agent jobs as standalone", () => {
		const current = input({
			jobs: [job("failed-job", "failed"), job("agent-job", "running", { agentId: "Runner" })],
		});
		const actions = host(current);
		const feed = new TrayFeed(actions, new TrayModel());
		feed.refresh();

		feed.act("tray.retry", "failed-job");
		feed.act("tray.stop", "agent-job");

		expect(actions.retryJob).toHaveBeenCalledWith("failed-job");
		expect(actions.cancelJob).not.toHaveBeenCalled();
		feed.dispose();
	});
});
