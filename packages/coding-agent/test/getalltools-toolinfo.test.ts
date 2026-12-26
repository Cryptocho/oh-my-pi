import { describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("AgentSession.getAllToolInfos", () => {
	// Special tools register after the factory built-ins; with tool commands on,
	// the session's built-in set came from createTools and used to omit them.
	for (const commands of [true, false]) {
		it(`reports host special tools as builtin with tools.commands=${commands}`, async () => {
			using tempDir = TempDir.createSync("getalltools-special-");
			const authStorage = createInMemoryAuthStorage();
			const { session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
				settings: Settings.isolated({ "tools.commands": commands }),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,

				skipPythonPreflight: true,
				rules: [],
			});
			try {
				const byName = new Map(session.getAllToolInfos().map(t => [t.name, t.sourceInfo]));
				for (const name of ["propose", "resolve", "reject"]) {
					expect(byName.get(name)).toMatchObject({ source: "builtin", path: `<builtin:${name}>` });
				}
			} finally {
				await session.dispose();
				authStorage.close();
			}
		}, 60_000);
	}
});
