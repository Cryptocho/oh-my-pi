/** Header stamped on every dashboard response so reuse probes can identify us. */
export const STATS_DASHBOARD_HEADER = "x-omp-stats-dashboard";
/** Header recording the server's requested bind host so reuse cannot change its exposure scope. */
export const STATS_DASHBOARD_HOSTNAME_HEADER = "x-omp-stats-hostname";
/** Identity-header value for dashboards enforcing an explicit bind host and same-origin access. */
export const STATS_DASHBOARD_SECURITY_VERSION = "3";
/** IPv4 loopback address shared by the dashboard server and reuse probe. */
export const STATS_DASHBOARD_HOSTNAME = "127.0.0.1";

const STATS_PROBE_TIMEOUT_MS = 3_000;

type StatsDashboardProbe = "reusable" | "replaceable" | "occupied" | "unresponsive" | "unreachable";

/**
 * Check identity using OPTIONS: unlike the old models API probe this cannot open
 * the database or trigger ingest while sibling processes look for an owner.
 */
async function probeStatsDashboard(port: number, hostname: string): Promise<StatsDashboardProbe> {
	const probeHostname = hostname === "0.0.0.0" ? STATS_DASHBOARD_HOSTNAME : hostname === "::" ? "::1" : hostname;
	const urlHostname = probeHostname.includes(":") ? `[${probeHostname}]` : probeHostname;
	const signal = AbortSignal.timeout(STATS_PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(`http://${urlHostname}:${port}/`, { method: "OPTIONS", signal, proxy: false });
		const dashboardVersionHeader = response.headers.get(STATS_DASHBOARD_HEADER);
		const dashboardVersion = dashboardVersionHeader === null ? Number.NaN : Number(dashboardVersionHeader);
		const replaceable =
			response.status === 200 &&
			Number.isSafeInteger(dashboardVersion) &&
			dashboardVersion > 0 &&
			dashboardVersion <= Number(STATS_DASHBOARD_SECURITY_VERSION);
		const reusable =
			response.status === 200 &&
			dashboardVersionHeader === STATS_DASHBOARD_SECURITY_VERSION &&
			response.headers.get(STATS_DASHBOARD_HOSTNAME_HEADER) === hostname &&
			!response.headers.has("Access-Control-Allow-Origin");
		await response.body?.cancel();
		if (reusable) return "reusable";
		return replaceable ? "replaceable" : "occupied";
	} catch {
		return signal.aborted ? "unresponsive" : "unreachable";
	}
}

/** Whether this exact dashboard version and bind host answer on the port. */
export async function hasCurrentStatsDashboard(port: number, hostname = STATS_DASHBOARD_HOSTNAME): Promise<boolean> {
	return (await probeStatsDashboard(port, hostname)) === "reusable";
}

/**
 * How {@link startServer} proceeds with a requested port: bind it, reuse the
 * matching dashboard, or leave the existing listener alone and fall back.
 */
export type StatsPortClaim = "bind" | "reuse" | "fallback";

async function claimStatsPort(port: number, hostname: string, ifUnreachable: StatsPortClaim): Promise<StatsPortClaim> {
	const probe = await probeStatsDashboard(port, hostname);
	switch (probe) {
		case "reusable":
			return "reuse";
		case "replaceable":
		case "occupied":
		case "unresponsive":
			// Never terminate another process. A version mismatch, foreign listener,
			// or temporarily busy dashboard is left intact.
			return "fallback";
		case "unreachable":
			return ifUnreachable;
	}
}

/** Reuse a current dashboard, or bind the port if nothing is listening. */
export async function prepareStatsPort(port: number, hostname = STATS_DASHBOARD_HOSTNAME): Promise<StatsPortClaim> {
	if (port === 0) return "bind";
	return claimStatsPort(port, hostname, "bind");
}

/** Reuse a listener that won a simultaneous bind, or report a foreign conflict. */
export async function recoverStatsPort(port: number, hostname = STATS_DASHBOARD_HOSTNAME): Promise<StatsPortClaim> {
	return claimStatsPort(port, hostname, "fallback");
}
