import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../Icon";
import type { DesktopCommand } from "./catalog";
import { commandIcon, type CommandOption, commandOrigin, commandTitle } from "./command-search";
import "./commands.css";

export function useCommandList(options: readonly CommandOption[], selectFirst: boolean) {
	const id = useId();
	const [selected, select] = useState<string>();
	const cursor = selected === undefined ? -1 : options.findIndex(item => item.name === selected);
	const index = cursor < 0 && selectFirst && options.length ? 0 : cursor;
	const choice = options[index];
	function navigate(event: KeyboardEvent) {
		if (!options.length || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
		const up = event.key === "ArrowUp";
		if (!up && event.key !== "ArrowDown") return false;
		event.preventDefault();
		const from = index < 0 && up ? 0 : index;
		select(options[(from + (up ? -1 : 1) + options.length) % options.length]!.name);
		return true;
	}
	return {
		list: { options, id, index, select },
		choice,
		navigate,
		reset: () => select(undefined),
		inputProps: {
			"aria-controls": options.length ? id : undefined,
			"aria-expanded": options.length > 0,
			"aria-activedescendant": choice ? `${id}-${index}` : undefined,
		},
	};
}

interface CommandListProps {
	options: readonly CommandOption[];
	id: string;
	index: number;
	select: (name: string) => void;
	sessions?: boolean;
	onChoose: (item: CommandOption) => void;
}

export function CommandList({ options, id, index, select, sessions, onChoose }: CommandListProps) {
	const list = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const element = list.current;
		if (!element) return;
		if (index < 0) element.scrollTop = 0;
		else element.children[index]?.scrollIntoView({ block: "nearest" });
	}, [index, options[index]?.name]);
	if (!options.length) return null;
	return (
		<div className="command-list" ref={list} id={id} role="listbox" aria-label={sessions ? "最近会话" : "命令"}>
			{options.map((item, i) => {
				const command = "source" in item ? item : undefined;
				const aliases = command?.aliases?.map(name => `/${name}`).join(" · ");
				const origin = command && commandOrigin(command);
				const title = commandTitle(item);
				const note = command?.disabled
					? "不可用"
					: (origin ?? aliases ?? ("usage" in item ? item.usage : undefined));
				return (
					<button
						type="button"
						key={item.name}
						id={`${id}-${i}`}
						role="option"
						tabIndex={-1}
						aria-selected={i === index}
						aria-disabled={!!command?.disabled}
						title={command?.disabled ?? item.description}
						onMouseDown={event => event.preventDefault()}
						onMouseMove={() => select(item.name)}
						onClick={() => !command?.disabled && onChoose(item)}
					>
						<Icon name={sessions ? "history" : commandIcon(item)} size={16} />
						{!sessions && (
							<code>
								{command ? "/" : ""}
								{item.name}
							</code>
						)}
						<span className="command-title">{title}</span>
						{note && <small>{note}</small>}
					</button>
				);
			})}
		</div>
	);
}

export function CommandHint({ command, hint }: { command: DesktopCommand; hint?: string }) {
	const origin = commandOrigin(command);
	return (
		<span className="command-hint" title={hint || command.description}>
			{command.disabled ? (
				<span className="command-caution">{command.disabled}</span>
			) : (
				<>
					{origin && <span className="command-caution">可能调用模型</span>}
					<code>/{command.name}</code>
					{hint && <code>{hint}</code>}
				</>
			)}
		</span>
	);
}
