import { expect, test } from "bun:test";
import type { RemoteSessionSnapshot } from "./session";
import { quotaWindows, sessionMetrics } from "./session-metrics";

test("累计统计保留四种 Token 与满血率，停止生成后不把最后速度显示成实时速度", () => {
	const snapshot: RemoteSessionSnapshot = {
		kind: "remote",
		asks: [],
		agents: [],
		todos: [],
		controlRequests: [],
		rights: { mode: "read" },
		status: {
			sessionId: "test",
			project: "工程",
			title: "对话",
			state: "working",
			inputTokens: 19,
			outputTokens: 8,
			cacheRead: 112,
			cacheWrite: 7,
			tokenRate: 41.8,
			modelDialRate: 0.07,
			sessionCost: 1.12,
			cost: 3,
			contextUsed: 300,
			contextLimit: 1200,
		},
	};
	const active = sessionMetrics(snapshot);
	expect(active.total).toBe(146);
	expect(active.context?.percent).toBe(25);
	expect(active.fullPower).toBe(93);
	expect(active.cost).toBe(1.12);
	expect(active.speed).toBe(42);
	snapshot.status.state = "idle";
	expect(sessionMetrics(snapshot).speed).toBeUndefined();
	snapshot.status.contextLimit = 0;
	expect(sessionMetrics(snapshot).context).toBeUndefined();
});

test("配额展开区不混用五小时与周额度的重置单位，缺失时间不捏造倒计时", () => {
	const [short, week, month] = quotaWindows({
		fiveHour: { percent: 31.7, resetMinutes: 55 },
		sevenDay: { percent: 47, resetHours: 44 },
		monthly: { percent: 72 },
	});
	expect(short?.percent).toBe(32);
	expect(short?.reset).toContain("55 分钟");
	expect(week?.reset).toContain("44 小时");
	expect(month?.reset).toBeUndefined();
});
