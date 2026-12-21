/** @jsxImportSource @oh-my-pi/pi-tui */
/** A single clickable address for the local stats dashboard. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { ActionButton } from "./common";

export interface StatsNoticeProps {
	readonly url: string;
	readonly onOpen?: () => void;
}

export function StatsNotice(props: StatsNoticeProps): JSXNode {
	return (
		<row
			align="center"
			gap="md"
			wrap
			onAction={act => {
				if (act === "open") props.onOpen?.();
			}}
		>
			<ActionButton id="open" label={props.url} title={props.url} href={props.url || undefined} />
		</row>
	);
}
