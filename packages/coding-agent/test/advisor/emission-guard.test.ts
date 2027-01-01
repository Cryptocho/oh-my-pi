import { describe, expect, it } from "bun:test";
import {
	AdvisorEmissionGuard,
	type AdvisorSuppressionReason,
	normalizeAdvisorNote,
} from "../../src/advisor/emission-guard";

type GuardOptions = { capacity?: number; budgetPerUpdate?: number } | undefined;
type Expectation = true | AdvisorSuppressionReason;
type Step = [note: string, rank: number, expected: Expectation] | "next-update" | "reset";

function play(options: GuardOptions, steps: Step[]) {
	const guard = new AdvisorEmissionGuard(options);
	steps.forEach((step, i) => {
		if (step === "next-update") return guard.beginUpdate();
		if (step === "reset") return guard.reset();
		const [note, rank, expected] = step;
		const decision = guard.admit(note, { rank });
		const want = expected === true ? { accepted: true } : { accepted: false, reason: expected };
		expect({ step: i, decision }).toEqual({ step: i, decision: want });
	});
}

describe("normalizeAdvisorNote", () => {
	it.each([
		["Stop.", "stop"],
		["  STOP!  ", "stop"],
		["*Stop*", "stop"],
		["No issue; continue.", "no issue continue"],
		["Refactor `auth-flow.ts`: drop legacy branch.", "refactor auth flow ts drop legacy branch"],
		["   ", ""],
		["...", ""],
	])("normalizes %j to %j", (note, key) => {
		expect(normalizeAdvisorNote(note)).toBe(key);
	});
});

describe("AdvisorEmissionGuard", () => {
	const retry = "Concrete: read race in #handleRetry.";
	const migration = "The migration drops the users table without a backup.";

	it.each<[string, GuardOptions, Step[]]>([
		[
			"drops content-free filler",
			undefined,
			["Stop.", "Done.", "No issue; continue.", "LGTM", "No further watcher input needed."].map(
				note => [note, 1, "noise"] as Step,
			),
		],
		[
			"dedupes normalized text across the session while admitting strict severity escalations",
			undefined,
			[
				["Move retries into the queue, not the request path.", 1, true],
				["Move retries into the queue, not the request path.", 2, true],
				"next-update",
				["move retries into the queue, not the request path", 2, "duplicate"],
				["Move retries into the queue, not the request path!", 1, "duplicate"],
			],
		],
		[
			"limits each update to four non-blockers by default",
			undefined,
			[
				...[1, 2, 3, 4].map(i => [`Distinct concern ${i}.`, 2, true] as Step),
				["Distinct concern 5.", 2, "rate-limit"],
				"next-update",
				["Distinct concern 5.", 2, true],
			],
		],
		[
			"spends no budget on noise, duplicates, or empty notes",
			{ budgetPerUpdate: 1 },
			[
				["Stop.", 2, "noise"],
				["", 1, "empty"],
				["   ", 1, "empty"],
				[retry, 2, true],
				["Second concern: wrong env var name.", 2, "rate-limit"],
				"next-update",
				[retry, 2, "duplicate"],
				["New concern: cache eviction never fires.", 2, true],
			],
		],
		[
			"lets blockers through without spending non-blocker budget",
			{ budgetPerUpdate: 1 },
			[
				["Concern: only one of three reads done.", 2, true],
				["Blocker: the run stopped before the third read.", 3, true],
				["Blocker: the diff was never exercised end to end.", 3, true],
				["Nit: consider a shorter loop.", 1, "rate-limit"],
				["Blocker: the run stopped before the third read.", 3, "duplicate"],
			],
		],
		[
			"does not retract an already-routed note when a more severe note arrives",
			{ budgetPerUpdate: 1 },
			[
				["Nit: rename the helper for clarity.", 1, true],
				["Concern: the helper drops the lock early.", 2, "rate-limit"],
			],
		],
		[
			"admits a same-text blocker escalation without reopening non-blocker budget",
			{ budgetPerUpdate: 1 },
			[
				[migration, 1, true],
				["THE MIGRATION DROPS THE USERS TABLE WITHOUT A BACKUP!", 3, true],
				["A separate concern.", 2, "rate-limit"],
				[migration, 2, "duplicate"],
			],
		],
		[
			"charges one slot for a same-update severity re-raise",
			{ budgetPerUpdate: 2 },
			[
				["The helper drops the lock early.", 1, true],
				["The helper drops the lock early.", 2, true],
				["Distinct nit: naming.", 1, true],
				["Distinct nit: formatting.", 1, "rate-limit"],
			],
		],
		[
			"reset clears dedupe and the per-update gate for a re-primed advisor",
			{ budgetPerUpdate: 1 },
			[
				["Race in #handleRetry.", 2, true],
				["Race in #handleRetry.", 2, "duplicate"],
				"reset",
				["Race in #handleRetry.", 2, true],
			],
		],
		[
			"evicts the oldest dedupe entries past capacity",
			{ capacity: 3 },
			[
				["first", 1, true],
				"next-update",
				["second", 1, true],
				"next-update",
				["third", 1, true],
				"next-update",
				["first", 1, "duplicate"],
				"next-update",
				["fourth", 1, true],
				"next-update",
				["first", 1, true],
			],
		],
	])("%s", (_label, options, steps) => play(options, steps));

	it("releases only the exact dropped admission, even after escalation", () => {
		const guard = new AdvisorEmissionGuard({ budgetPerUpdate: 1 });
		const first = "The helper drops the lock early.";
		expect(guard.admit(first, { rank: 2 })).toEqual({ accepted: true });
		const concernToken = guard.admissionToken(first, 2)!;
		expect(guard.admit(first, { rank: 3 })).toEqual({ accepted: true });
		const blockerToken = guard.admissionToken(first, 3)!;
		expect(guard.releaseAdmission(first, 2, concernToken)).toBe(false);
		expect(guard.releaseAdmission(first, 3, blockerToken)).toBe(true);
		expect(guard.admit(first, { rank: 3 })).toEqual({ accepted: true });
	});

	it("end-to-end: the reporter's 309-call spam log yields a single unique note", () => {
		const guard = new AdvisorEmissionGuard();
		const stream: string[] = [
			...Array(114).fill("Stop."),
			...Array(52).fill("No issue; continue."),
			...Array(41).fill("Done."),
			...Array(102).fill("Concrete-but-repeated nit: x"),
		];
		const accepted: string[] = [];
		const perCycle = Math.ceil(stream.length / 50);
		stream.forEach((note, i) => {
			if (i % perCycle === 0) guard.beginUpdate();
			if (guard.admit(note, { rank: 1 }).accepted) accepted.push(note);
		});
		expect(accepted).toEqual(["Concrete-but-repeated nit: x"]);
	});
});
