import type { VcsHunkSelection } from "@oh-my-pi/pi-natives";
import type { CommitType, ConventionalAnalysis, ConventionalDetail, NumstatEntry } from "../../commit/types";

export interface GitOverviewSnapshot {
	files: string[];
	stat: string;
	numstat: NumstatEntry[];
	scopeCandidates: string;
	isWideScope: boolean;
	untrackedFiles?: string[];
	excludedFiles?: string[];
}

export interface CommitProposal {
	analysis: ConventionalAnalysis;
	summary: string;
	warnings: string[];
}

export type FileChange = VcsHunkSelection;

export interface SplitCommitGroup {
	changes: FileChange[];
	type: CommitType;
	scope: string | null;
	summary: string;
	details: ConventionalDetail[];
	issueRefs: string[];
	rationale?: string;
	dependencies: number[];
}

export interface SplitCommitPlan {
	commits: SplitCommitGroup[];
	warnings: string[];
}

export interface CommitAgentState {
	overview?: GitOverviewSnapshot;
	proposal?: CommitProposal;
	splitProposal?: SplitCommitPlan;
	diffCache?: Map<string, string>;
	diffText?: string;
}
