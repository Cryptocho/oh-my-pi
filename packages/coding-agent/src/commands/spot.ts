/**
 * Highlight how the configured judge ranks lines in a file or piped text.
 */

import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { spotHelp as commandHelp } from "../cli/command-help";
import { runSpotCommand } from "../cli/spot-cli";

export default class Spot extends Command {
	static description = commandHelp.description;
	static args = {
		path: Args.string({
			description: "File to score (host path or internal URL); omit it or pass `-` to read stdin",
		}),
	};

	static flags = {
		query: Flags.string({
			description: "Rank lines by relevance to this goal instead of overall importance",
		}),
		json: Flags.boolean({ description: "Emit scores and usage as JSON" }),
		"no-judge": Flags.boolean({ description: "Disallow judge calls without an active session provider" }),
		offline: Flags.boolean({ description: "Apply both provider restrictions" }),
		name: Flags.string({
			description:
				"Name used as context for the judge (`read <name>`; default: the path, or `stdin`). Scores shift with it, so keep it fixed across runs you compare",
		}),
	};

	static examples = [
		"omp spot src/cli/find-cli.ts",
		`omp spot src/spotlight/judge.ts --query "How does Spotlight use the configured judge?"`,
		"omp render-system | omp spot",
		`omp spot --name notes.md <<< "$(pbpaste)"`,
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Spot);
		await runSpotCommand({
			path: args.path,
			name: flags.name,
			query: flags.query,
			json: flags.json ?? false,
			noJudge: flags["no-judge"] ?? false,
			offline: flags.offline ?? false,
		});
	}
}
