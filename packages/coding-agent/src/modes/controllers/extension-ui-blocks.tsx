/** @jsxImportSource @oh-my-pi/pi-tui */
/** Views the extension UI controller mounts that need markup of their own. */
import type { JSXNode, UiNode } from "@oh-my-pi/pi-tui";
import "../../ui/styles/overlays/bare-sheet";

/**
 * An extension's `custom` view as a terminal overlay: docked to the bottom, or fullscreen.
 */
export function extensionOverlay(view: UiNode, fullscreen: boolean): JSXNode {
	if (fullscreen) {
		return (
			<overlay key="extension" size="full" role="omp.sheet.bare">
				{view}
			</overlay>
		);
	}
	return (
		<overlay key="extension" anchor="bottom" role="omp.sheet.bare" term={{ width: "full" }}>
			{view}
		</overlay>
	);
}
