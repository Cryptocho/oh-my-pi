import { afterAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	isPreviewResolutionToolCall,
	resolveDispatchDetails,
	specialToolCommands,
} from "@oh-my-pi/pi-coding-agent/tools/resolve";
import type { ToolCommandDispatch } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import {
	REJECT_COMMAND_NAME,
	RESOLVE_COMMAND_NAME,
	type ResolveDetails,
} from "@oh-my-pi/pi-coding-agent/tools/details/resolve";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function createSession(
	options: {
		handler?: (input: unknown) => Promise<unknown>;
		clearPendingInvokers?: () => void;
	} = {},
): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		peekQueueInvoker: options.handler ? () => options.handler : () => undefined,
		clearPendingInvokers: options.clearPendingInvokers,
	};
}

function command(session: ToolSession, name: string): Tool {
	const tool = specialToolCommands(session).find(candidate => candidate.name === name);
	if (!tool) throw new Error(`Tool ${name} is not available`);
	return tool;
}

function getText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find(part => part.type === "text")?.text ?? "";
}

/** A completed `bash` execution result carrying one dispatch record. */
function bashResult(toolCommands: ToolCommandDispatch[]): unknown {
	return { details: { toolCommands } };
}

describe("special tool commands", () => {
	it.each([
		[RESOLVE_COMMAND_NAME, "apply", "Applied 1 replacement in 1 file."],
		[REJECT_COMMAND_NAME, "discard", "Rejected pending preview."],
	] as const)("%s goes through the pending invoker as %s", async (name, action, text) => {
		const inputs: unknown[] = [];
		const label = "AST Edit: 1 replacement in 1 file";
		const handler = async (input: unknown) => {
			inputs.push(input);
			return {
				content: [{ type: "text", text }],
				details: { ...(input as object), sourceToolName: "ast_edit", label },
			};
		};
		const result = await command(createSession({ handler }), name).execute("call", { reason: "Preview checked" });

		expect(inputs).toEqual([expect.objectContaining({ action, reason: "Preview checked" })]);
		expect(getText(result)).toContain(text);
		expect(result.details).toEqual({ action, reason: "Preview checked", sourceToolName: "ast_edit", label });
	});

	it("errors resolve but cancels reject without a pending action, clearing stale markers either way", async () => {
		let clearRuns = 0;
		const session = createSession({ clearPendingInvokers: () => void clearRuns++ });
		await expect(command(session, RESOLVE_COMMAND_NAME).execute("call", { reason: "looks correct" })).rejects.toThrow(
			"No pending action to apply — `resolve` is only valid while a staged preview is pending.",
		);
		expect(clearRuns).toBe(1);

		const result = await command(session, REJECT_COMMAND_NAME).execute("call", {
			reason: "Abandoning the staged edit.",
		});
		expect(result.isError ?? false).toBe(false);
		expect(getText(result)).toContain("Nothing to reject");
		expect(result.details).toMatchObject({ action: "discard", reason: "Abandoning the staged edit." });
		expect(clearRuns).toBe(2);
	});
});

describe("special command tool-call predicates", () => {
	const bash = (command: string) => ({ name: "bash", arguments: { command } });
	it.each([
		// A direct call, or a bash line starting with the command word.
		[{ name: "resolve" }, true],
		[{ name: "reject" }, true],
		[bash("resolve looks right"), true],
		[bash("reject wrong"), true],
		[{ name: "write", arguments: { path: "/tmp/notes.md" } }, false],
		[bash("echo resolve"), false],
		[bash("grep -r resolve src"), false],
		[{ name: "bash" }, false],
		[{ name: "ask", arguments: {} }, false],
	])("classifies %p (resolution %p)", (call, resolution) => {
		expect(isPreviewResolutionToolCall(call)).toBe(resolution);
	});
});

describe("resolution dispatch details", () => {
	it("reads details from a direct resolve or reject result", () => {
		const details: ResolveDetails = { action: "apply", reason: "ok", sourceToolName: "ast_edit", label: "AST Edit" };
		expect(resolveDispatchDetails(RESOLVE_COMMAND_NAME, { details })).toEqual(details);
		expect(resolveDispatchDetails(REJECT_COMMAND_NAME, { details: { ...details, action: "discard" } })).toEqual({
			...details,
			action: "discard",
		});
		expect(resolveDispatchDetails(RESOLVE_COMMAND_NAME, { details: { reason: "no action" } })).toBeUndefined();
	});

	it("reads the last resolve or reject dispatch from a bash result", () => {
		const result = bashResult([
			{ tool: "resolve", mode: "execute", exitCode: 0, inner: { action: "apply", reason: "first" } },
			{ tool: "reject", mode: "execute", exitCode: 0, inner: { action: "discard", reason: "second" } },
		]);
		expect(resolveDispatchDetails("bash", result)).toEqual({ action: "discard", reason: "second" });
	});

	it("ignores help, failed, and unrelated dispatches on a bash result", () => {
		const result = bashResult([
			{ tool: "resolve", mode: "help", exitCode: 0, inner: { action: "apply", reason: "help" } },
			{ tool: "grep", mode: "execute", exitCode: 0, inner: { action: "apply", reason: "other" } },
			{ tool: "resolve", mode: "execute", exitCode: 1 },
		]);
		expect(resolveDispatchDetails("bash", result)).toBeUndefined();
		expect(resolveDispatchDetails("resolve", result)).toBeUndefined();
	});
});
