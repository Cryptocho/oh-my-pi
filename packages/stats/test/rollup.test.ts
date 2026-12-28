import { describe, expect, it } from "bun:test";
import { initDb, insertMessageStats, insertToolCalls, updateToolResults } from "@oh-my-pi/omp-stats/db";
import {
	ensureRollupSchema,
	getDailyActivityFromRollup,
	getOverallStats,
	getRollupStatus,
	getSessionRollups,
	getStatsByFolder,
	getStatsByModel,
	getTimeSeries,
	getToolStats,
	getToolTimeSeries,
	refreshRollups,
	type SessionRollupRow,
} from "@oh-my-pi/omp-stats/rollup";
import type { ToolCallStats } from "@oh-my-pi/omp-stats/types";
import { BASE, HOUR, message, minutes, USAGE } from "./helpers/ustats2";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-rollup-");

const toolCall = (entryId: string, timestamp: number, toolName: string): ToolCallStats => ({
	sessionFile: `/tmp/${entryId}.jsonl`,
	entryId,
	toolCallId: `${entryId}-${toolName}`,
	folder: "/work/a",
	toolName,
	model: "model-x",
	provider: "prov",
	timestamp,
	agentType: "main",
	callsInTurn: 1,
	argsChars: 10,
});

const snapshot = (cutoff: number | null) => ({
	overall: getOverallStats(cutoff),
	byModel: getStatsByModel(cutoff),
	byFolder: getStatsByFolder(cutoff),
	series: getTimeSeries({ cutoff, bucketMs: HOUR }),
	tools: getToolStats(cutoff),
	toolSeries: getToolTimeSeries({ cutoff, bucketMs: HOUR }),
	sessions: getSessionRollups().sort((a, b) => a.sessionFile.localeCompare(b.sessionFile)),
});

describe("rollups", () => {
	it("answer range queries identically before and after dirty hours are rolled", async () => {
		await initDb();
		insertMessageStats([
			message("a"),
			message("b", { timestamp: minutes(50), stopReason: "error", model: "model-y", folder: "/work/b" }),
			message("c", { timestamp: minutes(65), duration: null, ttft: null }),
			message("d", { timestamp: BASE + 3 * HOUR, agentType: "subagent" }),
		]);
		insertToolCalls([toolCall("a", minutes(10), "grep"), toolCall("d", BASE + 3 * HOUR, "read")]);
		// Splits the first hour: excludes "a" (…:10) but keeps "b" (…:50).
		const cutoff = minutes(30);

		const raw = snapshot(cutoff);
		const rawAll = snapshot(null);
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);

		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(snapshot(cutoff)).toEqual(raw);
		expect(snapshot(null)).toEqual(rawAll);

		// "c" has no timing, so averages cover only the timed requests.
		expect(raw.overall).toMatchObject({
			totalRequests: 3,
			failedRequests: 1,
			avgDuration: 2000,
			avgTokensPerSecond: 20,
		});
		expect(raw.tools.map(t => t.tool)).toEqual(["read"]);
		expect(rawAll.overall.totalRequests).toBe(4);
		expect(rawAll.tools.map(t => t.tool).sort()).toEqual(["grep", "read"]);
		expect(rawAll.sessions.find(s => s.sessionFile === "/tmp/d.jsonl")).toMatchObject({ requests: 1, toolCalls: 1 });

		// A row written into an already rolled hour shows before the next refresh.
		insertMessageStats([message("late", { timestamp: minutes(20), model: "model-late" })]);
		const withLate = snapshot(null);
		expect(withLate.overall.totalRequests).toBe(5);
		expect(withLate.byModel.map(m => m.model).sort()).toEqual(["model-late", "model-x", "model-y"]);
		await refreshRollups();
		expect(snapshot(null)).toEqual(withLate);
	});

	it("leaves daily activity to the exact query in half-hour-offset timezones", async () => {
		await initDb();
		insertMessageStats([message("a")]);
		await refreshRollups();
		const previousTz = process.env.TZ;
		process.env.TZ = "Asia/Kolkata";
		try {
			expect(new Date().getTimezoneOffset()).toBe(-330);
			expect(getDailyActivityFromRollup(BASE - 24 * HOUR)).toBeNull();
		} finally {
			if (previousTz === undefined) delete process.env.TZ;
			else process.env.TZ = previousTz;
		}
	});

	it("keeps incremental session rollups current across append, replay, and trigger migration", async () => {
		const database = await initDb();
		const sessionFile = "/tmp/incremental-session.jsonl";
		const readSession = () => getSessionRollups().find(row => row.sessionFile === sessionFile)!;
		const dropRollupTriggers = () => {
			for (const table of ["messages", "tool_calls"] as const) {
				for (const event of ["insert", "update", "delete"] as const) {
					database.run(`DROP TRIGGER IF EXISTS rollup_dirty_${table}_${event}`);
				}
			}
		};
		const expectSameSession = (actual: SessionRollupRow, expected: SessionRollupRow) => {
			expect(actual).toMatchObject({
				sessionFile: expected.sessionFile,
				requests: expected.requests,
				startedAt: expected.startedAt,
				endedAt: expected.endedAt,
				totalTokens: expected.totalTokens,
				unpricedRequests: expected.unpricedRequests,
				toolCalls: expected.toolCalls,
			});
			expect((actual.models ?? "").split(",").filter(Boolean).sort()).toEqual(
				(expected.models ?? "").split(",").filter(Boolean).sort(),
			);
			expect(actual.costTotal.toFixed(2)).toBe(expected.costTotal.toFixed(2));
		};
		insertMessageStats([
			message("c", {
				sessionFile,
				model: "model-c",
				timestamp: minutes(30),
				usage: { ...USAGE, cost: { ...USAGE.cost, total: 100_000_000 } },
			}),
			message("a", {
				sessionFile,
				model: "model-a",
				timestamp: minutes(40),
				usage: { ...USAGE, cost: { ...USAGE.cost, total: 0 } },
			}),
		]);
		await refreshRollups();

		// New entries are out of timestamp and entry-id order, and include a
		// model already present in the session.
		insertMessageStats([
			message("b", {
				sessionFile,
				model: "model-new",
				timestamp: minutes(5),
				usage: { ...USAGE, cost: { ...USAGE.cost, total: 0.00000001 } },
			}),
			message("d", {
				sessionFile,
				model: "model-a",
				timestamp: minutes(90),
				usage: {
					...USAGE,
					totalTokens: 410,
					cost: { ...USAGE.cost, total: 0.00000001 },
				},
			}),
			message("unknown-cost", {
				sessionFile,
				model: "model-unknown",
				timestamp: minutes(15),
				usage: {
					...USAGE,
					cost: { ...USAGE.cost, total: "unknown" as unknown as number },
				},
			}),
		]);
		insertToolCalls([
			{
				...toolCall("tool-entry", minutes(20), "read"),
				sessionFile,
				toolCallId: "call-1",
			},
		]);
		const dirtyAppend = readSession();
		await refreshRollups();
		expectSameSession(readSession(), dirtyAppend);
		expect(dirtyAppend).toMatchObject({
			requests: 5,
			startedAt: minutes(5),
			endedAt: minutes(90) + 2000,
			totalTokens: 1210,
			toolCalls: 1,
		});
		expect((dirtyAppend.models ?? "").split(",").sort()).toEqual([
			"model-a",
			"model-c",
			"model-new",
			"model-unknown",
		]);
		insertToolCalls([{ ...toolCall("tool-entry", minutes(20), "read"), sessionFile, toolCallId: "call-1" }]);
		expect(getRollupStatus().dirtySessions).toBe(0);
		expect(readSession().toolCalls).toBe(1);
		updateToolResults([{ sessionFile, toolCallId: "call-1", resultChars: 12, isError: false }]);
		expect(getRollupStatus().dirtySessions).toBe(0);
		const dirtyToolUpdate = readSession();
		await refreshRollups();
		expectSameSession(readSession(), dirtyToolUpdate);

		// The existing upsert replaces duration/cost facts and must take the
		// rebuild path instead of adding the same message twice.
		insertMessageStats([
			message("b", {
				sessionFile,
				model: "model-new",
				duration: 10_000_000,
				usage: { ...USAGE, cost: { ...USAGE.cost, total: 0.123 } },
			}),
		]);
		const dirtyReplay = readSession();
		await refreshRollups();
		expectSameSession(readSession(), dirtyReplay);
		expect(dirtyReplay.endedAt).toBe(minutes(5) + 10_000_000);
		database.query("DELETE FROM messages WHERE session_file = ? AND entry_id = ?").run(sessionFile, "d");
		const dirtyDelete = readSession();
		await refreshRollups();
		expectSameSession(readSession(), dirtyDelete);

		// A previous-version trigger may leave an updated session dirty without
		// invalidating its cursor; migration makes the pending work a rebuild.
		dropRollupTriggers();
		database
			.query("UPDATE messages SET duration = ? WHERE session_file = ? AND entry_id = ?")
			.run(123_456, sessionFile, "c");
		database
			.query(
				"INSERT INTO session_dirty (session_file) SELECT ? WHERE ? NOT IN (SELECT session_file FROM session_dirty)",
			)
			.run(sessionFile, sessionFile);
		database.run("UPDATE meta SET value = '4' WHERE key = 'rollup_triggers_version'");
		ensureRollupSchema(database);
		const dirtyAfterOldRefresh = readSession();
		await refreshRollups();
		expectSameSession(readSession(), dirtyAfterOldRefresh);

		// Old refreshers insert only the legacy columns. New cursors are nullable,
		// so their summaries remain valid and the next append rebuilds once.
		dropRollupTriggers();
		database.run("ALTER TABLE session_rollup DROP COLUMN last_message_id");
		database.run("ALTER TABLE session_rollup DROP COLUMN last_tool_id");
		database.run("UPDATE meta SET value = '4' WHERE key = 'rollup_triggers_version'");
		ensureRollupSchema(database);
		expectSameSession(readSession(), dirtyAfterOldRefresh);
		insertMessageStats([message("e", { sessionFile, model: "model-late", timestamp: minutes(10) })]);
		const dirtyAfterMigration = readSession();
		await refreshRollups();
		expectSameSession(readSession(), dirtyAfterMigration);

		// Deleting the summary row also removes its cursors; reingesting the same
		// path after a purge must start with a fresh full rollup.
		database.query("DELETE FROM messages WHERE session_file = ?").run(sessionFile);
		database.query("DELETE FROM tool_calls WHERE session_file = ?").run(sessionFile);
		database.query("DELETE FROM session_rollup WHERE session_file = ?").run(sessionFile);
		database.query("DELETE FROM session_dirty WHERE session_file = ?").run(sessionFile);
		expect(getSessionRollups().some(row => row.sessionFile === sessionFile)).toBe(false);
		insertMessageStats([message("after-purge", { sessionFile, model: "model-fresh" })]);
		const afterPurgeDirty = readSession();
		await refreshRollups();
		expectSameSession(readSession(), afterPurgeDirty);
	});
});
