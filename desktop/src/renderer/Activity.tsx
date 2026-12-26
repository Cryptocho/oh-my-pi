import { useState } from "react";
import type { TodoItem, TodoPhase } from "../../../packages/coding-agent/src/tools/details/todo";
import { Icon, type IconName } from "./Icon";
import type { LocalSessionSnapshot, SessionSnapshot } from "./session";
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
	const writing = p?.streaming?.kind === "call" ? p.streaming : undefined;
	const call = p?.currentTool ?? writing?.tool;
	const intent = p?.currentToolIntent ?? writing?.intent ?? p?.stage ?? p?.lastIntent;
	const activity =
		[call, intent].filter(Boolean).join(" · ") || (p?.streaming?.kind === "thinking" ? "正在思考" : undefined);
	return {
		id: agent.id,
		status: agent.status,
		model: p?.resolvedModelIdentity ?? p?.resolvedModel,
		task: agent.description || p?.description || agent.task || agent.assignment || p?.task,
		activity,
		progress: p,
	};
}

function closed(task: TodoItem) {
	return task.status === "completed" || task.status === "abandoned";
}

export function activityFor(snapshot: SessionSnapshot) {
	let phases: TodoPhase[];
	let agents: AgentLine[];
	if (snapshot.kind === "local") {
		phases = snapshot.state.todoPhases.filter(phase => phase.tasks.length > 0);
		agents = snapshot.subagents.map(agentLine);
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
	open?: boolean;
}

export function ActivitySummary({ view, onToggle, open = false }: ActivityProps) {
	const { total, done, active, next, agents, running } = view;
	const lead = running[0] ?? agents[0];
	return (
		<button
			type="button"
			className="work-summary"
			onClick={onToggle}
			title={open ? "收起会话活动" : "展开会话活动"}
			aria-expanded={open}
		>
			{total > 0 && (
				<>
					<Icon name="todo" />
					<b>
						TODO {done}/{total}
					</b>
					<span className="work-summary-next">
						{[active?.name, next?.content ?? "已结束"].filter(Boolean).join(" · ")}
					</span>
				</>
			)}
			{lead && (
				<>
					<Icon name="agents" />
					<b>
						{running.length}/{agents.length}
					</b>
					<span>
						{lead.id}
						{!total && ` · ${lead.activity || lead.task || statusText[lead.status]}`}
					</span>
				</>
			)}
			<Icon name="chevron-right" />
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
	return (
		<div className="work-details">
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
				<span>
					运行中 {running.length} / {agents.length}
				</span>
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

export function Activity({ view, onToggle }: ActivityProps) {
	return (
		<aside className="work-panel work-popover" role="dialog" aria-label="会话活动">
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
