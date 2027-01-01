/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/debug raw-sse`: the raw provider stream. The terminal view is the capture counters
 * over the SSE wire text (one `ansi` block that follows its tail until the
 * user scrolls away); the docked bar carries the copy status and the Copy
 * raw / Close buttons.
 *
 * The terminal shows the framed, scrolling stream with the counters above
 * and the key hints below (the `omp.debug.bar` look).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatRawSseIsoTime, type RawSseSource } from "../../../debug/raw-sse-buffer";
import { copyToClipboard } from "../../../utils/clipboard";
import { formatTooltipKey } from "../../keys/hints";
import "../../styles/apps/raw-sse/look";
import { type FullscreenShell, presentFullscreen } from "../fullscreen";
import { RawSseViewerModel } from "./model";
import { ActionButton } from "../../overlays/panels/common";

/** The docked bar (see the module docs). */
export function RawSseViewer(props: { readonly model: RawSseViewerModel }): JSXNode {
	const model = props.model;
	return (
		<col
			role="omp.debug.bar"
			gap="sm"
			term={{ viewer: model }}
			onKey={key => model.key(key.id)}
			onAction={act => {
				if (act === "copy-raw") model.copy();
				else if (act === "close") model.close();
			}}
		>
			{() => {
				const status = model.status();
				return (
					status && (
						<text
							key="status"
							spans={[{ s: status.failed ? "error" : "success", t: status.text }]}
							wrap="word"
							role="omp.app.status"
						/>
					)
				);
			}}
			<row key="actions" role="omp.actions" gap="sm" align="center">
				<ActionButton
					id="copy-raw"
					label="Copy raw"
					title={`Copy raw  ${formatTooltipKey("ctrl+c")}`}
					tone="accent"
					keys={["ctrl", "c"]}
				/>
				<spacer grow={1} />
				<ActionButton id="close" label="Close" title="Close  esc" keys={["escape"]} />
			</row>
		</col>
	);
}

/**
 * Show `buffer`'s capture full screen until the user closes it (the debug
 * menu's Raw SSE entry, a connection line's Open raw stream).
 */
export async function presentRawSseViewer(
	shell: FullscreenShell,
	buffer: RawSseSource,
	onStatus: (message: string) => void,
): Promise<void> {
	await presentFullscreen(shell, screen => {
		const done = Promise.withResolvers<void>();
		const model = new RawSseViewerModel({
			buffer,
			terminalRows: screen.rows,
			copyToClipboard,
			onExit: () => done.resolve(),
			onStatus,
		});
		return {
			view: () => <RawSseViewer model={model} />,
			focus: root => root.children().at(-1) ?? root,
			done: done.promise,
			dispose: () => model.dispose(),
		};
	});
}
