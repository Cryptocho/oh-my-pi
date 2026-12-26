import { describe, expect, it } from "bun:test";
import { resolveMCPStdioPaths } from "@oh-my-pi/pi-coding-agent/mcp/stdio-paths";

describe("resolveMCPStdioPaths", () => {
	it("roots relative cwd and command at the config directory", () => {
		expect(resolveMCPStdioPaths({ command: "./bin/server", cwd: "work" }, "/config", "config-dir")).toEqual({
			command: "/config/bin/server",
			cwd: "/config/work",
		});
	});

	it("roots path-like commands against the resolved cwd when requested", () => {
		expect(resolveMCPStdioPaths({ command: "./bin/mcp", cwd: "server" }, "/config", "cwd")).toEqual({
			command: "/config/server/bin/mcp",
			cwd: "/config/server",
		});
	});

	it("leaves bare and absolute commands unchanged", () => {
		expect(resolveMCPStdioPaths({ command: "npx" }, "/config", "cwd")).toEqual({ command: "npx" });
		expect(resolveMCPStdioPaths({ command: "/usr/bin/node", cwd: "/server" }, "/config", "cwd")).toEqual({
			command: "/usr/bin/node",
			cwd: "/server",
		});
	});
});
