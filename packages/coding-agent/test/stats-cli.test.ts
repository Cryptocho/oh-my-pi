import { afterEach, describe, expect, it, vi } from "bun:test";
import * as stats from "@oh-my-pi/omp-stats";
import { postmortem } from "@oh-my-pi/pi-utils";
import * as statsCli from "../src/cli/stats-cli";
import Stats from "../src/commands/stats";
import * as themeService from "../src/ui/theme/service";
import * as openUtils from "../src/utils/open";
import { launchStatsDashboard, parseStatsDashboardArgs } from "../src/slash-commands/helpers/stats-dashboard";

const TEST_CONFIG = { bin: "omp", version: "0.0.0-test", commands: new Map() };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("stats dashboard host arguments", () => {
	it("forwards the real omp stats flags to the dashboard runner", async () => {
		vi.spyOn(themeService, "initTheme").mockImplementation(() => {});
		const runStatsCommand = vi.spyOn(statsCli, "runStatsCommand").mockResolvedValue();
		const command = new Stats(["--host", "::", "--port", "3850"], TEST_CONFIG);

		await command.run();

		expect(runStatsCommand).toHaveBeenCalledWith({
			port: 3850,
			host: "::",
			json: false,
			summary: false,
		});
	});

	it("keeps the slash command loopback-only unless a host is requested", () => {
		expect(parseStatsDashboardArgs("")).toEqual({ port: 3847, host: "127.0.0.1" });
		expect(parseStatsDashboardArgs("--host 0.0.0.0")).toEqual({ port: 3847, host: "0.0.0.0" });
	});

	it("returns only the dashboard URL instead of opening a browser or printing a banner", async () => {
		const startServer = vi.spyOn(stats, "startServer").mockResolvedValue({
			hostname: "127.0.0.1",
			port: 3847,
			reused: false,
			stop() {},
		});

		const result = await launchStatsDashboard({ host: "127.0.0.1", port: 3847 });

		expect(result).toEqual({ url: "http://127.0.0.1:3847" });
		expect(startServer).toHaveBeenCalledWith(3847, "127.0.0.1", {
			judge: undefined,
			takeover: false,
		});
	});

	it("prints only a reused dashboard URL and does not open it", async () => {
		const url = "http://127.0.0.1:3847";
		vi.spyOn(stats, "startServer").mockResolvedValue({
			hostname: "127.0.0.1",
			port: 3847,
			reused: true,
			stop() {},
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const openPath = vi.spyOn(openUtils, "openPath").mockImplementation(() => {});

		await statsCli.runStatsCommand({ port: 3847, host: "127.0.0.1", json: false, summary: false });

		expect(log).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledWith(url);
		expect(openPath).not.toHaveBeenCalled();
	});

	it("opens a newly started dashboard in the system browser", async () => {
		const url = "http://127.0.0.1:3847";
		vi.spyOn(stats, "startServer").mockResolvedValue({
			hostname: "127.0.0.1",
			port: 3847,
			reused: false,
			stop() {},
		});
		const stopAtRegistration = new Error("stop test");
		vi.spyOn(postmortem, "register").mockImplementation(() => {
			throw stopAtRegistration;
		});
		const openPath = vi.spyOn(openUtils, "openPath").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});

		await expect(
			statsCli.runStatsCommand({ port: 3847, host: "127.0.0.1", json: false, summary: false }),
		).rejects.toBe(stopAtRegistration);
		expect(openPath).toHaveBeenCalledWith(url);
	});

	it("reports a dashboard startup error without opening a browser or printing a URL", async () => {
		const previousExitCode = process.exitCode;
		vi.spyOn(stats, "startServer").mockRejectedValue(
			new Error("Stats dashboard is unavailable at http://127.0.0.1:3847; the port is occupied or not responding."),
		);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const openPath = vi.spyOn(openUtils, "openPath").mockImplementation(() => {});
		try {
			await statsCli.runStatsCommand({ port: 3847, host: "127.0.0.1", json: false, summary: false });

			expect(process.exitCode).toBe(1);
			expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain("Stats dashboard unavailable:");
			expect(log).not.toHaveBeenCalled();
			expect(openPath).not.toHaveBeenCalled();
		} finally {
			process.exitCode = previousExitCode ?? 0;
		}
	});
});
