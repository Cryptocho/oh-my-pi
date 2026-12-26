import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../Icon";
import { useReveal } from "../motion";
import { commandBlockReason, type CommandDeckProps, type DesktopCommand } from "./catalog";
import { CommandHint, CommandList, useCommandList } from "./CommandList";
import {
	commandArguments,
	commandIcon,
	type CommandOption,
	commandOrigin,
	commandTitle,
	isSessionPicker,
	searchCommands,
	slashInput,
} from "./command-search";

interface CommandPaletteProps extends CommandDeckProps {
	/** A command submitted in the editor that still needs a selection or confirmation. */
	initial?: { command: DesktopCommand; args: string };
}

export function CommandPalette({ commands, onRun, onClose, initial, running = false }: CommandPaletteProps) {
	const editor = useRef<HTMLTextAreaElement>(null);
	const composing = useRef(false);
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState(initial?.command);
	const [args, setArgs] = useState(initial?.args ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	// The catalog can change while editing. Never reuse a removed command or a newly shadowing alias.
	const command = selected && commands.find(item => item.name === selected.name && item.source === selected.source);
	const disabled = selected && !command ? "此命令已不可用，请重新选择。" : command?.disabled;
	const blocked = command && commandBlockReason(command, args, running);
	const sessions = command && isSessionPicker(command);
	const typed = slashInput(commands, query, running);
	const argument = command && commandArguments(command, args);
	const options = selected
		? (argument?.options ?? [])
		: searchCommands(commands, typed?.command?.name ?? query.replace(/^\//u, ""));
	const menu = useCommandList(options, !selected || !!sessions || (!!args && !argument?.current));
	const choice = menu.choice;
	const current = choice && "source" in choice ? choice : undefined;
	const hint = argument?.hint;
	const missing = argument?.missing;
	const origin = command && commandOrigin(command);
	const placeholder = !selected
		? "搜索命令、别名或描述…"
		: command?.direct
			? commandTitle(command)
			: !sessions && options.length
				? "选择子命令，或直接输入参数…"
				: hint || "输入参数（可选）";

	useLayoutEffect(() => {
		const element = dialog.current!;
		element.showModal();
		const input = editor.current!;
		input.focus();
		input.setSelectionRange(input.value.length, input.value.length);
		return () => element.close();
	}, []);
	// Keep the native focus trap synchronous; animate only after showModal().
	const dialog = useReveal<HTMLDialogElement>(true, "0 -10px");

	function back() {
		if (busy) return;
		if (!selected || initial) return onClose();
		setSelected(undefined);
		menu.reset();
		setError("");
		editor.current?.focus();
	}

	async function run(item: DesktopCommand, value: string) {
		if (busy || disabled || blocked || item.disabled) return;
		setBusy(true);
		setError("");
		try {
			// Only the second step renders the warning and an explicit confirmation action.
			await onRun(item.name, value, command === item && !!command.confirm);
			onClose();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
			setBusy(false);
			editor.current?.focus();
		}
	}

	function choose(item: CommandOption) {
		if (busy || disabled) return;
		if ("source" in item) {
			if (item.disabled) return;
			const value = typed?.command === item ? typed.args : "";
			if (item.direct && !item.confirm && !value && !commandBlockReason(item, value, running))
				return void run(item, "");
			setSelected(item);
			setArgs(value);
		} else if (command && sessions) {
			return void run(command, item.name);
		} else {
			setArgs(`${item.name} `);
		}
		menu.reset();
		setError("");
		editor.current?.focus();
	}

	function submit() {
		if (choice && (!command || sessions || choice !== argument?.current)) choose(choice);
		else if (command && !sessions && !missing) void run(command, args);
	}

	function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || busy || menu.navigate(event))
			return;
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			if (!event.repeat) submit();
		} else if (event.key === "Tab" && !event.shiftKey && options.length && !sessions) {
			event.preventDefault();
			const option = choice ?? options[0]!;
			if (selected || (typed?.command === option && typed.args)) choose(option);
			else setQuery(`/${option.name}`);
		} else if (event.key === "Backspace" && !args && selected && !initial) {
			event.preventDefault();
			back();
		}
	}

	return (
		<dialog
			className="command-palette"
			ref={dialog}
			aria-label="命令面板"
			closedby={busy ? "none" : "any"}
			onCancel={event => {
				event.preventDefault();
				if (!busy && !composing.current) onClose();
			}}
			onKeyDown={event => {
				if (event.key !== "Escape") return;
				// Native <dialog> would otherwise dismiss even when the IME owns Escape.
				event.preventDefault();
				event.stopPropagation();
				if (!composing.current && !event.nativeEvent.isComposing && event.keyCode !== 229) back();
			}}
		>
			<div className="command-search">
				{selected ? (
					<>
						{!initial && (
							<button
								className="ui-icon-btn"
								type="button"
								onClick={back}
								aria-label="返回命令列表"
								disabled={busy}
							>
								<Icon name="chevron-left" />
							</button>
						)}
						<code title={`/${selected.name}`}>/{selected.name}</code>
					</>
				) : (
					<Icon name="search" size={18} />
				)}
				<textarea
					ref={editor}
					rows={1}
					aria-label={selected ? (sessions ? "搜索最近会话" : "命令参数") : "搜索命令"}
					aria-autocomplete="list"
					{...menu.inputProps}
					spellCheck={false}
					readOnly={busy || !!disabled || (!!command?.direct && !args)}
					placeholder={placeholder}
					value={selected ? args : query}
					onKeyDown={keys}
					onCompositionStart={() => {
						composing.current = true;
					}}
					onCompositionEnd={() => {
						composing.current = false;
					}}
					onChange={event => {
						if (selected) setArgs(event.target.value);
						else setQuery(event.target.value);
						menu.reset();
						setError("");
					}}
				/>
				<button
					type="button"
					className="command-escape"
					disabled={busy}
					onClick={back}
					aria-label={selected && !initial ? "返回" : "关闭命令面板"}
				>
					<kbd>Esc</kbd>
				</button>
			</div>
			{command && !command.direct && (
				<div className="command-summary">
					<Icon name={commandIcon(command)} />
					<span className="command-title">{commandTitle(command)}</span>
					{origin && <span className="command-caution">{origin} · 可能调用模型</span>}
				</div>
			)}
			{!disabled && <CommandList {...menu.list} sessions={sessions} onChoose={choose} />}
			{!disabled && !options.length && (!selected || sessions) && (
				<p className="command-empty">{sessions ? "没有匹配的最近会话" : "没有匹配的命令，试试名称或中文描述"}</p>
			)}
			{command?.confirm && (
				<p className="command-confirm">
					<Icon name="alert" />
					{command.confirm}
				</p>
			)}
			{(error || disabled || blocked) && (
				<div className="command-error" role="alert">
					{error || disabled || blocked}
				</div>
			)}
			<footer className="command-footer">
				{selected ? (
					<>
						{!sessions && hint && <code className="command-usage">{hint}</code>}
						{missing && <span className="command-caution">请补充参数</span>}
						{command?.confirm && (
							<button type="button" className="ui-btn" disabled={busy} onClick={back}>
								取消
							</button>
						)}
						<button
							type="button"
							className="ui-btn primary"
							disabled={busy || !!disabled || !!blocked || missing || (sessions && !choice)}
							onClick={submit}
						>
							{busy && <Icon name="loader" size={14} />}
							{sessions
								? "继续会话"
								: choice && choice !== argument?.current
									? "补全"
									: command?.confirm
										? "确认执行"
										: "运行"}
							<kbd>Enter</kbd>
						</button>
					</>
				) : (
					<>
						{current && <CommandHint command={current} hint={current.input?.hint} />}
						{current && !current.disabled && (
							<span className="command-keys">
								<kbd>↑↓</kbd> 选择 <kbd>Enter</kbd> {current.direct && !current.confirm ? "执行" : "打开"}
							</span>
						)}
					</>
				)}
			</footer>
		</dialog>
	);
}
