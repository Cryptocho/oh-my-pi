/** @jsxImportSource @oh-my-pi/pi-tui */
/** Views the command controllers mount: report sheets, report bodies, transcript outcome lines, dialogs. */
import { type JSXNode, type KeyEvent } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { BorderedLoader } from "../../ui/overlays/panels/bordered-loader";
import { ContextViewer, type ContextViewerModel } from "../../ui/overlays/panels/context-viewer";
import { MoveOverlay, type MoveOverlayProps } from "../../ui/overlays/panels/move-overlay";
import { ReportPanel, type ReportPanelProps } from "../../ui/overlays/panels/report-panel";
import "../../ui/styles/apps/screen/look";
import { AnsiText } from "../../ui/transcript/ansi-text";

/** A focused report page around `content`. */
export function reportSheetView(content: JSXNode, onKey?: (key: KeyEvent) => boolean): JSXNode {
	return (
		<overlay key="report" size="full" role="omp.app.screen" onKey={onKey}>
			{content}
		</overlay>
	);
}

export function reportPanelView(props: ReportPanelProps): JSXNode {
	return <ReportPanel {...props} />;
}

/** A markdown report body, with terminal escapes parsed by the ANSI renderer. */
export function markdownView(text: string): JSXNode {
	return <md text={text} />;
}

/**
 * A report body pre-styled with SGR colors, wrapped as terminal rows.
 */
export function reportTextView(text: string): JSXNode {
	return <AnsiText text={text} />;
}

/** Command output between two rules. */
export function ruledTextView(text: string): JSXNode {
	return (
		<col>
			<rule key="top" />
			<AnsiText text={text} padX={1} padY={1} />
			<rule key="bottom" />
		</col>
	);
}

/** A cancellable wait in the composer's place. */
export function loaderView(message: string, onAbort: () => void): JSXNode {
	return <BorderedLoader message={message} onAbort={onAbort} />;
}

export function contextViewerView(model: ContextViewerModel): JSXNode {
	return <ContextViewer model={model} />;
}

export function moveOverlayView(props: MoveOverlayProps): JSXNode {
	return <MoveOverlay {...props} />;
}

/** A `✓ message` transcript line in the accent color: a session-level outcome (`/new`, `/fork`, `/move`). */
export function successLineView(message: string): JSXNode {
	return [
		<text
			spans={[{ s: "accent", t: `${currentTheme().symbols.symbol("status.success")} ${message}` }]}
			wrap="word"
		/>,
	];
}
