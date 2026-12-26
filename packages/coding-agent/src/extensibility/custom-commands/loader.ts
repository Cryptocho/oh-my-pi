/** Builds the bundled executable slash commands. */
import { type } from "@oh-my-pi/omptype";
import * as zod from "@oh-my-pi/omptype/zod";
import { execCommand } from "../../exec/exec";
import { getCodingAgentApi } from "../host-api";
import * as typebox from "../legacy-typebox";
import { GreenCommand } from "./bundled/ci-green";
import { AnnotateCommand } from "./bundled/annotate/command";
import { ReviewCommand } from "./bundled/review";
import type { CustomCommandAPI, LoadedCustomCommand } from "./types";

const arktype = Object.assign(Function.prototype.bind.call(type, undefined) as typeof type, type, { type });

export function loadBuiltinCustomCommands({ cwd }: { cwd: string }): LoadedCustomCommand[] {
	const sharedApi: CustomCommandAPI = {
		cwd,
		exec: (command: string, args: string[], execOptions) =>
			execCommand(command, args, execOptions?.cwd ?? cwd, execOptions),
		typebox,
		arktype,
		zod,
		get pi() {
			return getCodingAgentApi();
		},
	};
	return [
		{ path: "bundled:green", resolvedPath: "bundled:green", command: new GreenCommand(sharedApi), source: "bundled" },
		{
			path: "bundled:review",
			resolvedPath: "bundled:review",
			command: new ReviewCommand(sharedApi),
			source: "bundled",
		},
		{
			path: "bundled:annotate",
			resolvedPath: "bundled:annotate",
			command: new AnnotateCommand(sharedApi),
			source: "bundled",
		},
	];
}
