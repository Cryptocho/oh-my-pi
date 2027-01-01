import type { Accessor, JSX } from "@oh-my-pi/pi-tui";

/** A sheet's `overlay` attributes: its role, head, size and anchor, and handlers kept on the layer. */
export type SheetAttributes = Omit<JSX.IntrinsicElements["overlay"], "children">;

/** Root role for the terminal renderer's sheet painter. */
export function rowsRole(role: string): Accessor<string | undefined> {
	return () => role;
}
