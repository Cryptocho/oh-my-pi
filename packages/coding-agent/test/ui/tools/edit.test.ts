import { expect, test } from "bun:test";
import "../../../src/ui/styles/tools/edit";
import type { EditToolDetails } from "../../../src/tools/details/edit";
import type { ToolPresenter } from "../../../src/ui/tools/contract";
import { type EditArgs, editToolPresenter } from "../../../src/ui/tools/edit";
import { toolScreenSuite } from "./screens";

// The screen capture fed the renderer a spinner frame until "spinner stopped", even after
// the args completed or while a result streamed; the transcript spins only while args stream.
const capturePresenter: ToolPresenter<EditArgs, EditToolDetails> = {
	...editToolPresenter,
	call(args, state) {
		const view = editToolPresenter.call!(args, state);
		return view && { ...view, term: { ...view.term, spinning: true } };
	},
	result(result, state, args) {
		const view = editToolPresenter.result!(result, state, args);
		return view && state.isPartial ? { ...view, term: { ...view.term, spinning: true } } : view;
	},
};

toolScreenSuite({ dir: "tools/edit", name: "edit", presenter: capturePresenter });

test("a partly rejected edit is error-styled yet still shows the diff that landed", () => {
	const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };
	const rejected = 'Operation 2 did not match a.ts. Failed fragment: "zzz();" has 0 occurrences.';
	const view = editToolPresenter.result!(
		{
			content: [{ type: "text", text: "[a.ts]\n1:A();" }],
			details: { diff: "-1|a();\n+1|A();", path: "/tmp/a.ts", rejected },
			isError: true,
		},
		state,
		{ path: "/tmp/a.ts" },
	);
	if (!view) throw new Error("no result view");
	expect(view.tone).toBe("error");
	expect(view.term).toMatchObject({
		edit: { cards: [{ phase: "error", body: [{ k: "diff" }, { k: "error", text: rejected }] }] },
	});
});
