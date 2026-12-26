import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { Metrics } from "./Metrics";
import { Questions } from "./Questions";
import type { DraftStore, SessionCommandAPI, SessionConnection, SessionSnapshot } from "./session";
import "./composer.css";

const effortLabels: Record<string, string> = {
	inherit: "跟随",
	off: "关闭",
	auto: "自动",
	minimal: "极低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
	max: "最高",
	persistent: "持续",
};

interface ComposerProps {
	connection: SessionConnection;
	snapshot: SessionSnapshot;
	drafts: DraftStore;
	running: boolean;
	activity?: ReactNode;
	report: (message: string) => void;
}

function Dragon({ running, asking, draft }: { running: boolean; asking: boolean; draft: string }) {
	const [asleep, setAsleep] = useState(false);
	useEffect(() => {
		setAsleep(false);
		if (running || asking) return;
		const timer = window.setTimeout(() => setAsleep(true), 60_000);
		return () => window.clearTimeout(timer);
	}, [running, asking, draft]);
	const pose = asking ? "sit" : running ? "work" : asleep ? "sleep" : "sit";
	return <img className="composer-dragon" draggable={false} src={`./assets/white-dragon/${pose}.png`} alt="" />;
}

function Models({ snapshot, onPick }: { snapshot: SessionSnapshot; onPick: (provider: string, id: string) => void }) {
	const [filter, setFilter] = useState("");
	const [cursor, setCursor] = useState(0);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => input.current?.focus(), []);
	useEffect(() => {
		input.current
			?.closest(".model-popup")
			?.querySelector("[data-current=true]")
			?.scrollIntoView({ block: "nearest" });
	}, [cursor]);
	const active =
		snapshot.kind === "local"
			? `${snapshot.state.model?.provider}/${snapshot.state.model?.id}`
			: snapshot.status.model;
	const models =
		snapshot.kind === "local"
			? snapshot.models
			: (snapshot.models ?? []).map(value => {
					const slash = value.indexOf("/");
					return { provider: slash < 0 ? "" : value.slice(0, slash), id: value.slice(slash + 1), name: value };
				});
	const query = filter.trim().toLowerCase();
	const shown = models
		.filter(model => `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(query))
		.slice(0, 100);
	return (
		<div className="composer-popup model-popup">
			<label>
				<Icon name="search" />
				<input
					type="search"
					ref={input}
					aria-label="搜索模型"
					placeholder="搜索模型或提供方"
					value={filter}
					onChange={event => {
						setCursor(0);
						setFilter(event.target.value);
					}}
					onKeyDown={event => {
						if (event.nativeEvent.isComposing || event.keyCode === 229 || !shown.length) return;
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							setCursor((cursor + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
						}
						const current = shown[cursor];
						if (event.key === "Enter" && current) onPick(current.provider, current.id);
					}}
				/>
			</label>
			<div className="composer-list">
				{shown.map((model, i) => {
					const key = `${model.provider}/${model.id}`;
					return (
						<button
							key={key}
							type="button"
							aria-pressed={active === key}
							data-current={cursor === i}
							onClick={() => onPick(model.provider, model.id)}
						>
							<span>
								{model.name || model.id}
								<small>{key}</small>
							</span>
							{active === key && <Icon name="check" />}
						</button>
					);
				})}
				{!shown.length && <p>没有匹配的模型</p>}
			</div>
		</div>
	);
}

function inputHistory(connection: SessionConnection) {
	const id = connection.descriptor.id;
	const messages: string[] = [];
	for (const key of connection.transcript.getMessageIds(id)) {
		const message = connection.transcript.getMessage(id, key)?.message;
		if (!message) continue;
		if ("role" in message && message.role === "user") {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
			if (text) messages.push(text);
		} else if ("kind" in message && message.kind === "user") messages.push(message.editableText ?? message.text);
	}
	return messages;
}

type Popup = "model" | "effort" | "metrics" | "command";

export function Composer({ connection, snapshot, drafts, running, activity, report }: ComposerProps) {
	const { descriptor, commands } = connection;
	const { id, modelFamily } = descriptor;
	const local = snapshot.kind === "local";
	const ask = snapshot.asks[0];
	const readOnly = !descriptor.connected || (!local && snapshot.rights.mode === "read");
	const editor = useRef<HTMLTextAreaElement>(null);
	const box = useRef<HTMLDivElement>(null);
	const [draft, setDraft] = useState(() => drafts.get(id));
	const [busy, setBusy] = useState(false);
	const [popup, setPopup] = useState<Popup>();
	const [index, setIndex] = useState(0);
	const history = useRef<{ items: string[]; index: number } | null>(null);
	const composing = useRef(false);
	const dragon = modelFamily === "gpt" || modelFamily === "chatgpt";
	const model = local
		? snapshot.state.model?.name || snapshot.state.model?.id
		: snapshot.status.model?.split("/").at(-1);
	const modelId =
		local && snapshot.state.model
			? `${snapshot.state.model.provider}/${snapshot.state.model.id}`
			: !local
				? snapshot.status.model
				: undefined;
	const needsModel = local && !readOnly && !snapshot.state.model;
	const unavailable = needsModel && !snapshot.models.length;
	const effort = local
		? (snapshot.state.configuredThinkingLevel ?? snapshot.state.thinkingLevel)
		: snapshot.status.effort;
	const efforts = local ? (snapshot.state.thinkingLevels ?? snapshot.thinkingLevels) : (snapshot.efforts ?? []);
	const queue = local ? snapshot.state.queuedMessages : undefined;
	const command = popup === "command" && local ? (draft.startsWith("/") ? draft.slice(1).toLowerCase() : "") : null;
	const suggestions =
		command != null && local
			? snapshot.commands.filter(item => item.name.toLowerCase().startsWith(command)).slice(0, 60)
			: [];
	const choice = suggestions[index];
	const canSend = !readOnly && !busy && !!draft.trim() && (!needsModel || draft.trimStart().startsWith("/"));

	useEffect(() => {
		if (!popup) return;
		function dismiss(event: PointerEvent) {
			if (event.target instanceof Node && !box.current?.contains(event.target)) setPopup(undefined);
		}
		document.addEventListener("pointerdown", dismiss);
		return () => document.removeEventListener("pointerdown", dismiss);
	}, [popup]);
	useEffect(() => {
		if (popup === "command")
			box.current?.querySelector(".composer-list [aria-selected=true]")?.scrollIntoView({ block: "nearest" });
	}, [popup, index]);
	useEffect(() => {
		setPopup(undefined);
		if (!ask && !readOnly) editor.current?.focus();
	}, [!!ask, readOnly]);
	useEffect(
		() =>
			connection.subscribe(event => {
				if (event.type !== "extension.request" || event.request.method !== "set_editor_text") return;
				drafts.set(id, event.request.text);
				setDraft(event.request.text);
			}),
		[connection, drafts, id],
	);

	function update(text: string) {
		setDraft(text);
		drafts.set(id, text);
		history.current = null;
		setIndex(0);
		setPopup(local && /^\/[^\s]*$/.test(text) ? "command" : undefined);
	}
	function insertCommand(name: string) {
		editor.current?.focus();
		update(`/${name} ${draft.startsWith("/") ? "" : draft}`);
	}
	async function action(run: () => Promise<unknown>) {
		setPopup(undefined);
		editor.current?.focus();
		try {
			await run();
		} catch (error) {
			report(error instanceof Error ? error.message : String(error));
		}
	}
	async function send(followUp = false) {
		if (!canSend || composing.current) return;
		setBusy(true);
		const message = draft.trim();
		const slash = local && message.match(/^\/(\S+)(?:\s+([\s\S]+))?$/);
		try {
			if (slash && slash[1]) await commands.runCommand(slash[1], slash[2]);
			else if (running && followUp) await commands.followUp(message);
			else if (running) await commands.steer(message);
			else await commands.prompt(message);
			if (drafts.get(id) === draft) update("");
		} catch (error) {
			report(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	}
	function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (readOnly || event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return;
		const input = event.currentTarget;
		const up = event.key === "ArrowUp";
		const down = event.key === "ArrowDown";
		if (choice && (up || down)) {
			event.preventDefault();
			setIndex((index + (up ? -1 : 1) + suggestions.length) % suggestions.length);
		} else if (
			choice &&
			(event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && draft !== `/${choice.name}`))
		) {
			event.preventDefault();
			insertCommand(choice.name);
		} else if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void send(event.altKey);
		} else if (event.key === "Escape" && !popup && running) {
			event.preventDefault();
			void action(() => commands.abort());
		} else if (
			!event.shiftKey &&
			!event.ctrlKey &&
			!event.altKey &&
			input.selectionStart === input.selectionEnd &&
			((up && input.selectionStart === 0) ||
				(history.current && (up || down) && (input.selectionStart === 0 || input.selectionEnd === draft.length)))
		) {
			if (!history.current) {
				const items = inputHistory(connection);
				history.current = { items: [...items, draft], index: items.length };
			}
			const cursor = history.current;
			cursor.index = Math.max(0, Math.min(cursor.items.length - 1, cursor.index + (up ? -1 : 1)));
			const text = cursor.items[cursor.index]!;
			event.preventDefault();
			setDraft(text);
			drafts.set(id, text);
			requestAnimationFrame(() => input.setSelectionRange(up ? 0 : text.length, up ? 0 : text.length));
		}
	}
	const sendLabel = needsModel && !canSend ? "请选择可用模型后发送" : running ? "发送引导 · Enter" : "发送 · Enter";
	return (
		<div
			ref={box}
			className="composer"
			onKeyDown={event => {
				if (event.key === "Escape" && popup && !event.nativeEvent.isComposing) {
					event.stopPropagation();
					setPopup(undefined);
					editor.current?.focus();
				}
			}}
		>
			{(activity || dragon || running) && (
				<div className="composer-edge">
					{activity ??
						(running && !ask && (
							<span className="composer-running">
								<Icon name="loader" size={14} />
								{local && snapshot.state.isCompacting ? "正在压缩上下文" : "正在工作"}
							</span>
						))}
					{dragon && <Dragon running={running} asking={!!ask} draft={draft} />}
				</div>
			)}
			<div className="composer-frame">
				{ask ? (
					<Questions key={"askId" in ask ? ask.askId : ask.id} ask={ask} commands={commands} readOnly={readOnly} />
				) : (
					<>
						{unavailable && (
							<div className="composer-setup" role="status">
								<Icon name="alert" size={15} />
								<span>
									本机暂无可用模型。请在终端运行 <code>omp login</code> 或配置模型提供方，然后重新打开会话。
								</span>
							</div>
						)}
						{queue && (queue.steering.length > 0 || queue.followUp.length > 0) && (
							<div className="composer-queue">
								{queue.steering.map((message, i) => (
									<div key={i}>引导 · {message}</div>
								))}
								{queue.followUp.map((message, i) => (
									<div key={i}>排队 · {message}</div>
								))}
							</div>
						)}
						<textarea
							ref={editor}
							className="composer-input"
							value={draft}
							rows={1}
							aria-label="输入消息"
							spellCheck={false}
							placeholder={
								!descriptor.connected
									? "连接已断开"
									: readOnly
										? "只读会话 · 取得控制权后可发送消息"
										: needsModel
											? "可以先写草稿，选择模型后发送…"
											: running
												? "继续引导，或用 Alt + Enter 排队…"
												: local
													? "输入消息，或键入 / 选择命令…"
													: "发送到远程会话…"
							}
							readOnly={readOnly}
							onChange={event => update(event.target.value)}
							onKeyDown={keys}
							onCompositionStart={() => {
								composing.current = true;
							}}
							onCompositionEnd={() => {
								composing.current = false;
							}}
							onFocus={() => {
								if (popup !== "command") setPopup(undefined);
							}}
						/>
						<div className="composer-toolbar">
							{local && (
								<button
									className="ui-icon-btn"
									type="button"
									disabled={readOnly || !snapshot.commands.length}
									title="斜杠命令"
									aria-label="斜杠命令"
									onClick={() => {
										editor.current?.focus();
										if (!draft) update("/");
										else setPopup(popup === "command" ? undefined : "command");
									}}
								>
									<Icon name="command" />
								</button>
							)}
							<button
								type="button"
								className="composer-pick"
								disabled={readOnly || !snapshot.models?.length}
								title={modelId || (unavailable ? "本机暂无可用模型" : "选择模型")}
								aria-label="选择模型"
								aria-expanded={popup === "model"}
								onClick={() => setPopup(popup === "model" ? undefined : "model")}
							>
								<Icon name="model" size={16} />
								<span>{model || "选择模型"}</span>
								<Icon name="chevron-down" size={13} />
							</button>
							{(effort || efforts.length > 0) && (
								<button
									type="button"
									className="composer-pick"
									disabled={readOnly || !efforts.length}
									title={`思考强度${effort ? ` · ${effort}` : ""}`}
									aria-label="思考强度"
									aria-expanded={popup === "effort"}
									onClick={() => setPopup(popup === "effort" ? undefined : "effort")}
								>
									<Icon name="lightbulb" size={15} />
									<span>思考{effort ? ` ${effortLabels[effort] ?? effort}` : ""}</span>
									<Icon name="chevron-down" size={13} />
								</button>
							)}
							{local && snapshot.state.fastModeActive && (
								<Icon name="fast" title="快速模式" className="composer-fast" />
							)}
							<span className="composer-spacer" />
							{running && !readOnly && (
								<button
									type="button"
									className="ui-icon-btn"
									title="排队发送 · Alt + Enter"
									aria-label="排队发送"
									disabled={!canSend}
									onClick={() => void send(true)}
								>
									<Icon name="queue" />
								</button>
							)}
							{running && !readOnly && (
								<button
									type="button"
									className="composer-abort"
									aria-label="停止"
									title="停止 · Escape"
									onClick={() => void action(() => commands.abort())}
								>
									<Icon name="stop" size={15} />
								</button>
							)}
							{(!running || draft) && (
								<button
									type="button"
									className="composer-send"
									aria-label="发送"
									title={sendLabel}
									disabled={!canSend}
									onClick={() => void send()}
								>
									<Icon name={busy ? "loader" : "arrow-up"} size={18} />
								</button>
							)}
						</div>
					</>
				)}
			</div>
			<div className="composer-status">
				<Metrics
					snapshot={snapshot}
					expanded={popup === "metrics"}
					onToggle={() => setPopup(popup === "metrics" ? undefined : "metrics")}
				/>
				{!readOnly && !ask && <span className="composer-hint">Shift + Enter 换行</span>}
			</div>
			{popup === "model" && (
				<Models
					snapshot={snapshot}
					onPick={(provider, modelId) => void action(() => commands.setModel(provider, modelId))}
				/>
			)}
			{popup === "effort" && (
				<div className="composer-popup composer-list effort-popup">
					{efforts.map(level => (
						<button
							type="button"
							key={level}
							aria-pressed={effort === level}
							onClick={() =>
								void action(() =>
									commands.setThinkingLevel(level as Parameters<SessionCommandAPI["setThinkingLevel"]>[0]),
								)
							}
						>
							{effortLabels[level] ?? level}
							<small>{level}</small>
							{effort === level && <Icon name="check" />}
						</button>
					))}
				</div>
			)}
			{suggestions.length > 0 && (
				<div className="composer-popup composer-list" role="listbox" aria-label="命令">
					{suggestions.map((item, i) => (
						<button
							type="button"
							role="option"
							key={item.name}
							aria-selected={index === i}
							onMouseDown={event => event.preventDefault()}
							onClick={() => insertCommand(item.name)}
						>
							<b>/{item.name}</b>
							<span>{item.description}</span>
						</button>
					))}
				</div>
			)}
		</div>
	);
}
