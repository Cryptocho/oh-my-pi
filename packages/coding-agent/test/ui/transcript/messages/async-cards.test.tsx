/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterAll, setSystemTime } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import "../../../../src/ui/styles/tools/irc";
import type { AsyncNotifyDetails } from "../../../../src/session/transcript/messages";
import {
	AsyncNotify,
	AsyncResult,
	IrcMessageBlock,
	LaunchCompletion,
	type AsyncResultDetails,
	type LaunchCompletionDetails,
	ParentIrcMessage,
} from "../../../../src/ui/transcript/messages/async-cards";
import { region, screenSuite, single } from "./harness";

afterAll(() => setSystemTime());

/** The transcript's expansion and tool-activity toggles, driven by the stage labels. */
function toggles() {
	const expanded = signal(false);
	const visible = signal(true);
	return {
		expanded,
		visible,
		apply(label: string): void {
			if (label === "expanded") expanded.set(true);
			else if (label === "collapsed") expanded.set(false);
			else if (label === "tool activity hidden") visible.set(false);
			else if (label === "tool activity shown") visible.set(true);
			else throw new Error(`unknown stage ${label}`);
		},
	};
}

screenSuite("async-result", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { details?: AsyncResultDetails };
	};
	const t = toggles();
	return {
		node: region(<AsyncResult details={inputs.message.details} visible={t.visible} />),
		apply: t.apply,
	};
});

screenSuite("async-notify", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { details?: AsyncNotifyDetails };
	};
	const t = toggles();
	return { node: single(<AsyncNotify details={inputs.message.details} visible={t.visible} />), apply: t.apply };
});

screenSuite("launch-completion", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { details?: LaunchCompletionDetails; content: unknown };
	};
	const t = toggles();
	return {
		node: single(
			<LaunchCompletion details={inputs.message.details} content={inputs.message.content} visible={t.visible} />,
		),
		apply: t.apply,
	};
});

screenSuite("irc-message", corpusCase => {
	const inputs = corpusCase.inputs as {
		message: { customType: string; details?: unknown; timestamp: number };
		nowMs: number;
	};
	setSystemTime(new Date(inputs.nowMs));
	const t = toggles();
	return {
		node: single(<IrcMessageBlock message={inputs.message} expanded={t.expanded} visible={t.visible} />),
		apply: t.apply,
	};
});

screenSuite("parent-irc", corpusCase => {
	const inputs = corpusCase.inputs as {
		parentIrc: { from: string; body: string };
		timestamp: number;
		nowMs: number;
	};
	setSystemTime(new Date(inputs.nowMs));
	const t = toggles();
	return {
		node: single(
			<ParentIrcMessage parentIrc={inputs.parentIrc} timestamp={inputs.timestamp} expanded={t.expanded} />,
		),
		apply: t.apply,
	};
});
