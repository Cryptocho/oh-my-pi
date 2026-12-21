import * as stats from "@oh-my-pi/omp-stats";
import { journalJudgmentUsage, resolveJudge, sharedJudgmentCache, type ChainJudge } from "../../judgment";
import type { AgentSession } from "../../session/agent-session";

export const DEFAULT_STATS_DASHBOARD_PORT = 3847;

interface StatsDashboardServer {
	hostname: string;
	port: number;
	stop: () => void;
}

export interface StatsDashboardArgs {
	port: number;
	host: string;
}

export interface StatsDashboardLaunchResult {
	url: string;
}

const STATS_DASHBOARD_USAGE = "Usage: /stats [--port <port>] [--host <host>]";

function parsePort(value: string | undefined): number | string {
	if (!value) return `Missing port. ${STATS_DASHBOARD_USAGE}`;
	if (!/^\d+$/.test(value)) return `Invalid port: ${value}`;
	const port = Number(value);
	if (!Number.isInteger(port) || port < 0 || port > 65_535) return `Invalid port: ${value}`;
	return port;
}

export function parseStatsDashboardArgs(args: string): StatsDashboardArgs | { error: string } {
	const tokens = args.split(/\s+/).filter(Boolean);
	let port = DEFAULT_STATS_DASHBOARD_PORT;
	let host = "127.0.0.1";

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--port" || token === "-p") {
			const parsed = parsePort(tokens[++i]);
			if (typeof parsed === "string") return { error: parsed };
			port = parsed;
			continue;
		}
		if (token.startsWith("--port=")) {
			const parsed = parsePort(token.slice("--port=".length));
			if (typeof parsed === "string") return { error: parsed };
			port = parsed;
			continue;
		}
		if (token === "--host") {
			const value = tokens[++i];
			if (!value) return { error: `Missing host. ${STATS_DASHBOARD_USAGE}` };
			host = value;
			continue;
		}
		if (token.startsWith("--host=")) {
			const value = token.slice("--host=".length);
			if (!value) return { error: `Missing host. ${STATS_DASHBOARD_USAGE}` };
			host = value;
			continue;
		}
		return { error: `Unknown option: ${token}. ${STATS_DASHBOARD_USAGE}` };
	}

	return { port, host };
}

/** The same session-backed judge used by `/stats` and the automatic Main dashboard. */
export function sessionStatsJudgeProvider(session: AgentSession): stats.StatsJudgeProvider {
	let judge: ChainJudge | undefined;
	return async () => {
		if (!judge) {
			judge = resolveJudge({
				settings: session.settings,
				registry: session.modelRegistry,
				sessionModel: session.model,
				sessionId: session.sessionId,
				purpose: "stats_frustration",
				onUsage: journalJudgmentUsage(session.sessionManager),
				telemetry: session.agent.telemetry,
				cache: sharedJudgmentCache(),
			});
		}
		return judge;
	};
}

/** Start or reuse the local dashboard without waiting for session ingest. */
export async function startStatsDashboard(
	args: StatsDashboardArgs,
	judge?: stats.StatsJudgeProvider,
	takeover = false,
): Promise<StatsDashboardServer> {
	return stats.startServer(args.port, args.host, { judge, takeover });
}

/** Start or reuse the dashboard and return only its shareable address. */
export async function launchStatsDashboard(
	args: StatsDashboardArgs,
	judge?: stats.StatsJudgeProvider,
): Promise<StatsDashboardLaunchResult> {
	const server = await startStatsDashboard(args, judge);
	const url = stats.formatStatsDashboardUrl(server.hostname, server.port);
	return { url };
}
