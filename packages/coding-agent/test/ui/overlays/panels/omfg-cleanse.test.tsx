/** @jsxImportSource @oh-my-pi/pi-tui */
import { CleansePanel, CleanseRun } from "../../../../src/ui/overlays/panels/cleanse-panel";
import { OmfgPanel, OmfgPanelState } from "../../../../src/ui/overlays/panels/omfg-panel";
import { panelSuite } from "./harness";

panelSuite({
	dir: "overlays/omfg-panel",
	mount(caseName) {
		const complaint =
			caseName === "flow" ? "stop\tusing unwrap" : caseName === "empty" ? "" : `${"x".repeat(300)} 日本語`;
		const state = new OmfgPanelState();
		return {
			view: () => <OmfgPanel complaint={complaint} state={state} />,
			steps: {
				append: () => state.appendDraft("---\nname: no-unwrap\n"),
				"append empty": () => state.appendDraft(""),
				"append more": () => state.appendDraft("---\n# Rule\n\n- never `unwrap()`\n\t- tabbed 日本語\n"),
				validating: () => state.setStatus("validating", "Attempt 1/3 · validating\twith tab"),
				setRule: () => state.setRule("# Final rule\n\nBody **bold**"),
				confirming: () => state.setStatus("confirming", "Couldn't confirm a conversation match."),
				saving: () => state.setStatus("saving", "Saving no-unwrap…"),
				rejected: () => state.markRejected(),
				aborted: () => state.markAborted(),
				error: () => state.markError("The model did not return a valid TTSR rule.\nsecond\tline"),
				"clear rule": () => state.setRule(""),
				generating: () => state.setStatus("generating", "Attempt 2/3 · generating"),
				"empty rule": () => state.setRule("   "),
				"error default": () => state.markError(""),
				close: () => state.close(),
				"after close": () => state.setStatus("saving", "ignored"),
				"after close append": () => state.appendDraft("ignored"),
			},
		};
	},
});

const ASSIGNMENT = { index: 0, groups: [{ file: "src/a.ts" }, { file: "src/b.ts" }], weight: 3 };
const CLEANSE_ENDINGS: Record<string, (run: CleanseRun) => void> = {
	clean: run => run.finish("clean"),
	unresolved: run => run.finish("unresolved"),
	unsupported: run => run.finish("unsupported"),
	cancelled: run => run.finish("cancelled"),
	error: run => run.markError("Unexpected\tfailure 日本語"),
	close: run => run.close(),
};

panelSuite({
	dir: "overlays/cleanse-panel",
	mount(caseName) {
		const run = new CleanseRun(() => 1_700_000_000_000);
		const steps: Record<string, () => void> = {
			phase: () => run.phase("Discovering checkers…"),
			checkerStarted: () => run.checkerStarted({ id: "tsc", label: "tsc" }),
			"checkerStarted 2": () => run.checkerStarted({ id: "lint", label: "oxlint\twith tab" }),
			log: () => run.log("plain\tlog line 日本語"),
			logError: () => run.logError("stderr line"),
			checkerFinished: () => run.checkerFinished({ id: "tsc", label: "tsc", diagnostics: [1, 2] }, 1234),
			"checkerFinished clean": () => run.checkerFinished({ id: "lint", label: "oxlint", diagnostics: [] }, 50),
			"phase clear": () => run.phase(undefined),
			agentStarted: () => run.agentStarted("agent-1", ASSIGNMENT),
			agentProgress: () => run.agentProgress("agent-1", { tokens: 1200, cost: 0.02 } as never),
			agentFinished: () => run.agentFinished({ name: "agent-1", success: true, resolvedModel: "m" }, ASSIGNMENT),
			"agentStarted 2": () => run.agentStarted("agent-2", ASSIGNMENT),
			"agentFinished err": () =>
				run.agentFinished({ name: "agent-2", success: false, error: "boom\nline" }, ASSIGNMENT),
			repairFinished: () => run.repairFinished(),
		};
		for (let i = 0; i < 16; i++) steps[`log ${i}`] = () => run.log(`line ${i}`);
		const ending = CLEANSE_ENDINGS[caseName];
		if (ending) steps.finish = () => ending(run);
		return {
			view: () => <CleansePanel run={run} request={caseName === "no-request" ? undefined : "fix\tall"} />,
			steps,
		};
	},
});
