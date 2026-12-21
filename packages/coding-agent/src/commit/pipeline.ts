import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getProjectDir } from "@oh-my-pi/pi-utils";
import { runAgenticCommit } from "./agentic";
import { formatConventionalCommit } from "./conventional/normalization";
import { type GeneratedGitCommit, generateGitCommit } from "./conventional/service";
import { abortOnGitFailure, pushOrAbort } from "./execute";
import type { CommitCommandArgs } from "./types";

/** Execute the agentic commit flow or the exact deterministic legacy flow. */
export async function runCommitCommand(args: CommitCommandArgs): Promise<{ usedFallback: boolean }> {
	if (!args.legacy) return runAgenticCommit(args);
	await runLegacyCommitCommand(args);
	return { usedFallback: false };
}

async function runLegacyCommitCommand(args: CommitCommandArgs): Promise<void> {
	const cwd = getProjectDir();
	let generated: GeneratedGitCommit;
	try {
		generated = await generateGitCommit({
			cwd,
			modelOverride: args.model,
			stageIfEmpty: true,
			onProgress: message => process.stdout.write(`${message}\n`),
		});
	} catch (error) {
		if (vcs.isVcsError(error)) abortOnGitFailure("Commit generation failed", error);
		if (error instanceof Error && error.message === "No staged changes to analyze") {
			if (args.push) {
				process.stdout.write("No changes to commit; pushing existing commits...\n");
				await pushOrAbort(cwd);
				return;
			}
			process.stderr.write("No changes to commit.\n");
			return;
		}
		throw error;
	}

	const commitMessage = formatConventionalCommit(generated.commit);
	if (args.dryRun) {
		process.stdout.write("\nGenerated commit message:\n");
		process.stdout.write(`${commitMessage}\n`);
		if (generated.validationError) {
			process.stderr.write(`Warning: generated message requires manual correction: ${generated.validationError}\n`);
		}
		return;
	}
	if (generated.validationError) {
		throw new Error(`Generated commit message failed validation: ${generated.validationError}`);
	}

	try {
		await vcs.requireGit(cwd).commitCreate(commitMessage, {});
	} catch (error) {
		if (vcs.isVcsError(error)) abortOnGitFailure("Commit failed", error);
		throw error;
	}
	process.stdout.write("Commit created.\n");
	if (args.push) await pushOrAbort(cwd);
}
