import { type ReactNode, useState } from "react";
import type { TodoItem, TodoPhase } from "../../../packages/coding-agent/src/tools/details/todo";
import { Icon, type IconName } from "./Icon";
import type { LocalSessionSnapshot, SessionSnapshot } from "./session";
import { agentStep, isLive, type WorkPhase } from "./work-state";
import { useReveal } from "./motion";
import "./activity.css";

const statusText = {
	pending: "排队中",
	running: "运行中",
	completed: "完成",
	aborted: "已中止",
	failed: "失败",
	parked: "已暂停",
	idle: "空闲",
};

interface AgentLine {
	id: string;
	status: keyof typeof statusText;
	model?: string;
	task?: string;
	activity?: string;
	result?: string;
	progress?: LocalSessionSnapshot["subagents"][number]["progress"];
}

function agentLine(agent: LocalSessionSnapshot["subagents"][number]): AgentLine {
	const p = agent.progress;
	return {
		id: agent.id,
		status: agent.status,
		model: p?.resolvedModelIdentity ?? p?.resolvedModel,
		task: agent.description || p?.description || agent.task || agent.assignment || p?.task,
		activity: agentStep(p),
		progress: p,
	};
}

function closed(task: TodoItem) {
	return task.status === "completed" || task.status === "abandoned";
}

export function activityFor(snapshot: SessionSnapshot, connected: boolean) {
	if (!connected) return null;
	let phases: TodoPhase[];
	let agents: AgentLine[];
	if (snapshot.kind === "local") {
		phases = snapshot.state.todoPhases.filter(phase => phase.tasks.length > 0);
		agents = snapshot.subagents.map(agentLine);
		if (snapshot.recentAgents) agents.push(...snapshot.recentAgents);
	} else {
		const groups = new Map<string, TodoPhase>();
		for (const todo of snapshot.todos) {
			const name = todo.phase ?? "";
			const phase: TodoPhase = groups.get(name) ?? { name, tasks: [] };
			phase.tasks.push({ status: todo.status, content: todo.text });
			groups.set(name, phase);
		}
		phases = [...groups.values()];
		agents = snapshot.agents.map(agent => ({ ...agent, task: agent.title }));
	}
	const tasks = phases.flatMap(phase => phase.tasks);
	const next = tasks.find(task => task.status === "in_progress") ?? tasks.find(task => !closed(task));
	const active = phases.find(phase => next && phase.tasks.includes(next));
	const running = agents.filter(agent => agent.status === "running");
	return { phases, agents, active, next, running, done: tasks.filter(closed).length, total: tasks.length };
}

export interface ActivityView {
	phases: TodoPhase[];
	agents: AgentLine[];
	active?: TodoPhase;
	next?: TodoItem;
	running: AgentLine[];
	done: number;
	total: number;
}

interface ActivityProps {
	view: ActivityView;
	onToggle: () => void;
	phase: WorkPhase;
	open?: boolean;
}

function AgentSignal({ line, live }: { line: AgentLine; live: boolean }) {
	const ref = useReveal<HTMLSpanElement>(line.status, "0 3px");
	const running = line.status === "running";
	const detail = running ? line.activity || line.task || statusText.running : statusText[line.status];
	return (
		<span
			ref={ref}
			className="work-agent-line"
			data-agent={line.id}
			data-status={line.status}
			title={[line.id, statusText[line.status], line.activity, line.task].filter(Boolean).join(" · ")}
		>
			{running ? (
				<i className="work-beacon" data-live={live} />
			) : (
				<Icon
					name={
						line.status === "completed"
							? "check"
							: line.status === "failed"
								? "x"
								: line.status === "aborted"
									? "ban"
									: "pause"
					}
					size={13}
				/>
			)}
			<b>{line.id}</b>
			<span>{detail}</span>
		</span>
	);
}

export function ActivitySummary({
	view,
	onToggle,
	open = false,
	phase,
	children,
}: ActivityProps & { children: ReactNode }) {
	const { total, done, active, next, agents, running } = view;
	const other = agents.filter(line => line.status !== "running");
	const visible = [...running.slice(0, other.length ? 2 : 3), ...other].slice(0, 3);
	return (
		<button
			type="button"
			className="work-summary"
			onClick={onToggle}
			title={open ? "收起会话活动" : "展开会话活动"}
			aria-expanded={open}
		>
			<span className="work-summary-line">
				{children}
				{total > 0 && (
					<span className="work-todo">
						<Icon name="todo" />
						<b>
							TODO {done}/{total}
						</b>
						<span className="work-summary-next">
							{[active?.name, next?.content ?? "已结束"].filter(Boolean).join(" · ")}
						</span>
					</span>
				)}
				{running.length > 0 && (
					<span className="work-team">
						<Icon name="agents" size={14} />
						运行中 {running.length}
					</span>
				)}
				<Icon name="chevron-right" />
			</span>
			{agents.length > 0 && (
				<span className="work-agent-strip">
					{visible.map(line => (
						<AgentSignal key={line.id} line={line} live={isLive(phase)} />
					))}
				</span>
			)}
		</button>
	);
}

const taskIcon: Record<TodoItem["status"], IconName> = {
	completed: "check",
	abandoned: "ban",
	pending: "circle",
	in_progress: "dot",
};

function Checklist({ view }: { view: ActivityView }) {
	const [expanded, setExpanded] = useState(false);
	const { phases, active, done, total } = view;
	const current = active ?? phases.at(-1)!;
	const open = current.tasks.filter(task => !active || !closed(task));
	const first = Math.max(0, open.findIndex(task => task === view.next) - 4);
	const preview = open.slice(first, first + 5);
	const shown = expanded ? phases : [{ name: current.name, tasks: preview }];
	const expandable = preview.length !== total || preview.some(task => task.notes?.length || task.details);
	return (
		<section className="work-plan">
			<header>
				<Icon name="todo" />
				TODO{" "}
				<span>
					{done} / {total}
				</span>
			</header>
			<progress value={done} max={total} aria-label="TODO 进度" />
			{shown.map((phase, index) => (
				<div key={index} className="work-phase">
					{phase.name && <h3>{phase.name}</h3>}
					{phase.tasks.map((task, i) => (
						<div className={`work-task is-${task.status}`} key={i}>
							<Icon name={taskIcon[task.status]} size={14} />
							<span>
								{task.content}
								{expanded && task.details && <small>{task.details}</small>}
								{expanded && task.notes?.map((note, j) => <small key={j}>{note}</small>)}
							</span>
						</div>
					))}
				</div>
			))}
			{(expandable || expanded) && (
				<button
					type="button"
					className="work-toggle"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					<Icon name={expanded ? "chevron-up" : "chevron-down"} size={14} />
					{expanded ? "收起任务" : `查看全部 ${total} 项`}
				</button>
			)}
		</section>
	);
}

function AgentDetails({ line }: { line: AgentLine }) {
	const p = line.progress;
	const ref = useReveal<HTMLDivElement>();
	return (
		<div className="work-details" ref={ref}>
			{p?.assignment && p.assignment !== line.task && <p>{p.assignment}</p>}
			{p && (
				<small>
					{p.requests} 次请求 · {p.toolCount} 次工具调用 · {Math.floor(p.durationMs / 1000)} 秒
				</small>
			)}
			{p?.recentTools?.map((tool, index) => (
				<div className="work-tool" key={index}>
					<Icon name={tool.isError ? "x" : "check"} size={13} />
					<span>
						{tool.tool} · {tool.intent || tool.args}
					</span>
				</div>
			))}
			{line.result && <p>{line.result}</p>}
		</div>
	);
}

function Agents({ view }: { view: ActivityView }) {
	const [focus, setFocus] = useState<string>();
	const [expanded, setExpanded] = useState(false);
	const { agents, running } = view;
	const lines = [...running, ...agents.filter(agent => agent.status !== "running")];
	return (
		<section className="work-agents">
			<header>
				<Icon name="agents" />子 Agent
				<span>{running.length ? `运行中 ${running.length}` : "最近活动"}</span>
			</header>
			{lines.slice(0, expanded ? undefined : 3).map(line => {
				const focused = focus === line.id;
				const effort = line.progress?.resolvedThinkingLevel;
				return (
					<div className={`work-agent is-${line.status}`} key={line.id}>
						<button type="button" aria-expanded={focused} onClick={() => setFocus(focused ? undefined : line.id)}>
							<div className="work-agent-name">
								<Icon name="dot" size={12} />
								<strong>{line.id}</strong>
								<small>{statusText[line.status]}</small>
								<Icon name={focused ? "chevron-down" : "chevron-right"} size={13} />
							</div>
							{line.model && (
								<div className="work-model" title={line.model}>
									{line.model}
									{effort && ` · ${effort}`}
								</div>
							)}
							{line.task && line.task !== line.id && <div className="work-intent">{line.task}</div>}
							{line.activity && (
								<div className="work-call">
									<Icon name="activity" size={14} />
									<span>{line.activity}</span>
								</div>
							)}
						</button>
						{focused && <AgentDetails line={line} />}
					</div>
				);
			})}
			{agents.length > 3 && (
				<button
					type="button"
					className="work-toggle"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					<Icon name={expanded ? "chevron-up" : "chevron-down"} size={14} />
					{expanded ? "收起" : `更多 ${agents.length - 3} 个 Agent`}
				</button>
			)}
		</section>
	);
}

export function Activity({ view, onToggle, phase }: ActivityProps) {
	const ref = useReveal<HTMLElement>(true, "0 9px");
	return (
		<aside
			ref={ref}
			className="work-panel work-popover"
			role="dialog"
			aria-label="会话活动"
			data-live={isLive(phase)}
		>
			<header>
				<Icon name="activity" />
				会话活动
				<button type="button" className="ui-icon-btn" onClick={onToggle} title="收起活动" aria-label="收起活动">
					<Icon name="x" />
				</button>
			</header>
			<div className="work-scroll">
				{view.total > 0 && <Checklist view={view} />}
				{view.agents.length > 0 && <Agents view={view} />}
			</div>
		</aside>
	);
}
