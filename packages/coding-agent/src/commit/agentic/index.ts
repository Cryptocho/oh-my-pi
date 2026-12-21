import { createInterface } from "node:readline/promises";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $env, getProjectDir, prompt } from "@oh-my-pi/pi-utils";
import { formatCommitMessage } from "../../commit/message";
import { resolvePrimaryModel } from "../../commit/model-selection";
import type { CommitCommandArgs, ConventionalAnalysis, NumstatEntry } from "../../commit/types";
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import { discoverAuthStorage, discoverContextFiles, loadCliExtensionProviders } from "../../sdk";
import type { AuthStorage } from "../../session/auth-storage";
import { abortOnGitFailure, pushOrAbort } from "../execute";
import { runCommitAgentSession } from "./agent";
import { generateFallbackProposal } from "./fallback";
import { assignLockFilesToPlan } from "./lock-files";
import splitConfirmPrompt from "./prompts/split-confirm.md" with { type: "text" };
import type { CommitAgentState, CommitProposal, FileChange, SplitCommitPlan } from "./state";
import { computeDependencyOrder } from "./topo-sort";
import { detectTrivialChange } from "./trivial";

interface CommitExecutionContext {
	cwd: string;
	dryRun: boolean;
	push: boolean;
}

export async function runAgenticCommit(args: CommitCommandArgs): Promise<{ usedFallback: boolean }> {
	const cwd = getProjectDir();
	const repo = vcs.requireGit(cwd);
	const settings = await Settings.init({ cwd });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	// Release the credential store once the command settles: the local store holds
	// `agent.db` open and a broker-backed one runs a sync loop that pins the event loop.
	try {
		return await runAgenticCommitWithAuth(args, cwd, repo, settings, authStorage);
	} finally {
		authStorage.close();
	}
}

async function runAgenticCommitWithAuth(
	args: CommitCommandArgs,
	cwd: string,
	repo: VcsGitRepo,
	settings: Settings,
	authStorage: AuthStorage,
): Promise<{ usedFallback: boolean }> {
	process.stdout.write("● Resolving model...\n");
	const modelRegistry = new ModelRegistry(authStorage);
	await modelRegistry.refresh();
	await loadCliExtensionProviders(modelRegistry, settings, cwd);
	const stagedFilesPromise = (async () => {
		let stagedFiles = await repo.changedFiles({ cached: true });
		if (stagedFiles.length === 0) {
			process.stdout.write("No staged changes detected, staging all changes...\n");
			await repo.stageFiles([]);
			stagedFiles = await repo.changedFiles({ cached: true });
		}
		return stagedFiles;
	})();

	const primaryModelPromise = resolvePrimaryModel(args.model, settings, modelRegistry);
	const [primaryModelResult, stagedFiles] = await Promise.all([primaryModelPromise, stagedFilesPromise]);
	const { model: primaryModel, thinkingLevel: primaryThinkingLevel } = primaryModelResult;
	process.stdout.write(`  └─ ${primaryModel.name}\n`);

	if (stagedFiles.length === 0) {
		if (args.push) {
			process.stdout.write("No changes to commit; pushing existing commits...\n");
			await pushOrAbort(cwd);
			return { usedFallback: false };
		}
		process.stderr.write("No changes to commit.\n");
		return { usedFallback: false };
	}

	const [contextFiles, numstat, diff] = await Promise.all([
		discoverContextFiles(cwd),
		repo
			.numstat({ cached: true })
			.then(entries =>
				entries.map(entry => ({ path: entry.path, additions: entry.added ?? 0, deletions: entry.removed ?? 0 })),
			),
		repo.diffText({ cached: true }),
	]);

	process.stdout.write("● Discovering context files...\n");

	const contextMdFiles = contextFiles.filter(
		file => file.path.endsWith("AGENTS.md") || file.path.endsWith("CLAUDE.md"),
	);
	if (contextMdFiles.length > 0) {
		for (const file of contextMdFiles) {
			process.stdout.write(`  └─ ${file.path}\n`);
		}
	} else {
		process.stdout.write("  └─ (none found)\n");
	}
	const forceFallback = $env.PI_COMMIT_TEST_FALLBACK?.toLowerCase() === "true";
	if (forceFallback) {
		process.stdout.write("● Forcing fallback commit generation...\n");
		const fallbackProposal = generateFallbackProposal(numstat);
		await runSingleCommit(fallbackProposal, { cwd, dryRun: args.dryRun, push: args.push });
		return { usedFallback: true };
	}

	const trivialChange = detectTrivialChange(diff);
	if (trivialChange) {
		process.stdout.write(`● Detected trivial change: ${trivialChange.summary}\n`);
		const trivialProposal: CommitProposal = {
			analysis: {
				type: trivialChange.type,
				scope: null,
				details: [],
				issueRefs: [],
			},
			summary: trivialChange.summary,
			warnings: [],
		};
		await runSingleCommit(trivialProposal, { cwd, dryRun: args.dryRun, push: args.push });
		return { usedFallback: false };
	}

	process.stdout.write("● Starting commit agent...\n");
	let agentSessionCompleted = false;
	let usedFallback = false;

	try {
		await runCommitAgentSession({
			cwd,
			model: primaryModel,
			thinkingLevel: primaryThinkingLevel,
			settings,
			modelRegistry,
			authStorage,
			userContext: args.context,
			contextFiles,
			diffText: diff,
			onComplete: async commitState => {
				agentSessionCompleted = true;
				usedFallback = await completeAgentCommitState(commitState, {
					cwd,
					dryRun: args.dryRun,
					push: args.push,
					numstat,
				});
			},
		});
		return { usedFallback };
	} catch (error) {
		if (agentSessionCompleted) {
			throw error;
		}
		const errorMessage = error instanceof Error ? error.message : String(error);
		process.stderr.write(`Agent error: ${errorMessage}\n`);
		if (error instanceof Error && error.stack && $env.DEBUG) {
			process.stderr.write(`${error.stack}\n`);
		}
		process.stdout.write("● Using fallback commit generation...\n");
		const fallbackProposal = generateFallbackProposal(numstat);
		await runSingleCommit(fallbackProposal, { cwd, dryRun: args.dryRun, push: args.push });
		return { usedFallback: true };
	}
}

async function completeAgentCommitState(
	commitState: CommitAgentState,
	ctx: CommitExecutionContext & { numstat: NumstatEntry[] },
): Promise<boolean> {
	let usedFallback = false;
	if (!commitState.proposal && !commitState.splitProposal) {
		if ($env.PI_COMMIT_NO_FALLBACK?.toLowerCase() !== "true") {
			process.stdout.write("● Agent did not provide proposal, using fallback...\n");
			commitState.proposal = generateFallbackProposal(ctx.numstat);
			usedFallback = true;
		}
	}

	if (commitState.proposal) {
		await runSingleCommit(commitState.proposal, ctx);
		return usedFallback;
	}

	if (commitState.splitProposal) {
		await runSplitCommit(commitState.splitProposal, ctx);
		return usedFallback;
	}

	throw new Error("Commit agent did not provide a proposal.");
}

async function runSingleCommit(proposal: CommitProposal, ctx: CommitExecutionContext): Promise<void> {
	const repo = vcs.requireGit(ctx.cwd);
	if (proposal.warnings.length > 0) {
		process.stdout.write(formatWarnings(proposal.warnings));
	}
	const commitMessage = formatCommitMessage(proposal.analysis, proposal.summary);
	if (ctx.dryRun) {
		process.stdout.write("\nGenerated commit message:\n");
		process.stdout.write(`${commitMessage}\n`);
		return;
	}
	process.stdout.write("● Creating commit...\n");
	try {
		await repo.commitCreate(commitMessage, {});
	} catch (error) {
		if (vcs.isVcsError(error)) abortOnGitFailure("Commit failed", error);
		throw error;
	}
	process.stdout.write("Commit created.\n");
	if (ctx.push) await pushOrAbort(ctx.cwd);
}

async function runSplitCommit(plan: SplitCommitPlan, ctx: CommitExecutionContext): Promise<void> {
	const repo = vcs.requireGit(ctx.cwd);
	if (plan.warnings.length > 0) {
		process.stdout.write(formatWarnings(plan.warnings));
	}
	const stagedFiles = await repo.changedFiles({ cached: true });
	assignLockFilesToPlan(plan, stagedFiles);
	const plannedFiles = new Set(plan.commits.flatMap(commit => commit.changes.map(change => change.path)));
	const missingFiles = stagedFiles.filter(file => !plannedFiles.has(file));
	if (missingFiles.length > 0) {
		throw new Error(`Split commit plan missing staged files: ${missingFiles.join(", ")}`);
	}

	if (ctx.dryRun) {
		process.stdout.write("\nSplit commit plan (dry run):\n");
		for (const [index, commit] of plan.commits.entries()) {
			const analysis: ConventionalAnalysis = {
				type: commit.type,
				scope: commit.scope,
				details: commit.details,
				issueRefs: commit.issueRefs,
			};
			const message = formatCommitMessage(analysis, commit.summary);
			process.stdout.write(`Commit ${index + 1}:\n${message}\n`);
			const changeSummary = commit.changes.map(change => formatFileChangeSummary(change.path, change)).join(", ");
			process.stdout.write(`Changes: ${changeSummary}\n`);
		}
		return;
	}

	if (!(await confirmSplitCommitPlan(plan))) {
		process.stdout.write("Split commit aborted by user.\n");
		return;
	}

	const order = computeDependencyOrder(plan.commits);
	if ("error" in order) {
		throw new Error(order.error);
	}

	process.stdout.write("● Creating split commits...\n");
	const stagedDiff = await repo.diffText({ cached: true, binary: true });
	await repo.unstage([]);
	for (const [position, commitIndex] of order.entries()) {
		const commit = plan.commits[commitIndex];
		await repo.stageHunks(commit.changes, stagedDiff);
		const analysis: ConventionalAnalysis = {
			type: commit.type,
			scope: commit.scope,
			details: commit.details,
			issueRefs: commit.issueRefs,
		};
		const message = formatCommitMessage(analysis, commit.summary);
		try {
			await repo.commitCreate(message, {});
		} catch (error) {
			if (vcs.isVcsError(error)) {
				const stagedNow = await repo.changedFiles({ cached: true });
				abortOnGitFailure(
					`Commit ${position + 1} of ${order.length} failed`,
					error,
					`${position} of ${order.length} commits created; ${stagedNow.length} file(s) remain staged. No changes were lost.`,
				);
			}
			throw error;
		}
		await repo.unstage([]);
	}
	process.stdout.write("Split commits created.\n");
	if (ctx.push) await pushOrAbort(ctx.cwd);
}

async function confirmSplitCommitPlan(plan: SplitCommitPlan): Promise<boolean> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		return true;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const splitConfirmQuestion = prompt.render(splitConfirmPrompt, { count: plan.commits.length });
		const answer = await rl.question(splitConfirmQuestion);
		return ["y", "yes"].includes(answer.trim().toLowerCase());
	} finally {
		rl.close();
	}
}

function formatWarnings(warnings: string[]): string {
	return `Warnings:\n${warnings.map(warning => `- ${warning}`).join("\n")}\n`;
}

function formatFileChangeSummary(path: string, change: FileChange): string {
	if (change.kind === "all") {
		return `${path} (all)`;
	}
	if (change.kind === "indices") {
		return `${path} (hunks ${change.indices?.join(", ")})`;
	}
	return `${path} (lines ${change.start}-${change.end})`;
}
