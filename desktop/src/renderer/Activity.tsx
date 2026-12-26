import { type CSSProperties, type ReactNode, useState } from "react";
import type { Goal } from "../../../packages/coding-agent/src/tools/details/goal";
import type { TodoItem, TodoPhase } from "../../../packages/coding-agent/src/tools/details/todo";
import { Icon, type IconName } from "./Icon";
import type { LocalSessionSnapshot, SessionSnapshot } from "./session";
import { agentModel, agentStep, isLive, type WorkPhase } from "./work-state";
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
	intelligence?: number;
	task?: string;
	activity?: string;
	result?: string;
	progress?: LocalSessionSnapshot["subagents"][number]["progress"];
}

function agentLine(
	agent: LocalSessionSnapshot["subagents"][number],
	models: LocalSessionSnapshot["models"],
): AgentLine {
	const p = agent.progress;
	return {
		id: agent.id,
		status: agent.status,
		...agentModel(models, p),
		task: agent.description || p?.description || agent.task || agent.assignment || p?.task,
		activity: agentStep(p),
		progress: p,
	};
}

function identity(line: AgentLine) {
	const score = line.intelligence;
	// One continuous cool-to-warm scale. A worker's colour doesn't change as peers come and go.
	const hue = score == null ? undefined : Math.min(390, Math.max(175, 60 + score * 4.5));
	return {
		"data-agent": line.id,
		"data-status": line.status,
		"data-intelligence": score,
		style: hue == null ? undefined : ({ "--agent-color": `oklch(82% .12 ${hue})` } as CSSProperties),
		title: [
			line.id,
			statusText[line.status],
			line.model,
			score == null ? undefined : `Intelligence Index ${score}`,
			line.activity,
			line.task,
		]
			.filter(Boolean)
			.join(" · "),
	};
}

const goalLabels: Record<Goal["status"], string> = {
	active: "目标进行中",
	paused: "目标已暂停",
	complete: "目标已完成",
	"budget-limited": "目标预算已用尽",
	dropped: "目标已移除",
};

function GoalStatus({ goal }: { goal: Goal }) {
	const status = goal.status;
	return (
		<span className="work-goal" data-status={status} title={`${goalLabels[status]} · ${goal.objective}`}>
			<Icon
				name={
					status === "active"
						? "context"
						: status === "paused"
							? "pause"
							: status === "complete"
								? "check"
								: status === "dropped"
									? "ban"
									: "alert"
				}
				size={15}
			/>
			<b>{goalLabels[status]}</b>
		</span>
	);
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
		agents = snapshot.subagents.map(agent => agentLine(agent, snapshot.models));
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
	const goal = snapshot.kind === "local" ? (snapshot.state.goal?.goal ?? snapshot.recentGoal) : undefined;
	return {
		phases,
		agents,
		active,
		next,
		running,
		goal,
		done: tasks.filter(task => task.status === "completed").length,
		total: tasks.length,
	};
}

export interface ActivityView {
	phases: TodoPhase[];
	agents: AgentLine[];
	active?: TodoPhase;
	next?: TodoItem;
	running: AgentLine[];
	goal?: Goal;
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
	const running = line.status === "running";
	const detail = running ? line.activity || line.task || statusText.running : statusText[line.status];
	return (
		<span className="work-agent-line" {...identity(line)}>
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
	const { total, done, active, next, agents, running, goal } = view;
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
				{goal && <GoalStatus goal={goal} />}
				{total > 0 && (
					<span className="work-todo" data-state={done === total ? "complete" : next ? "active" : "closed"}>
						<Icon name={done === total ? "check" : "todo"} />
						<b>
							TODO {done}/{total}
						</b>
						<span className="work-summary-next">
							{[active?.name, next?.content ?? (done === total ? "全部完成" : "已结束")]
								.filter(Boolean)
								.join(" · ")}
						</span>
					</span>
				)}
				{running.length > 0 && (
					<span className="work-team" title={`${running.length} 个子 Agent 运行中`}>
						<Icon name="agents" size={14} />
						<span>运行中</span>
						{running.length}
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
					<div className={`work-agent is-${line.status}`} key={line.id} {...identity(line)}>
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
									{line.intelligence != null && ` · 智能指数 ${line.intelligence}`}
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
				{view.goal && (
					<section className="work-objective">
						<GoalStatus goal={view.goal} />
						<p>{view.goal.objective}</p>
					</section>
				)}
				{view.total > 0 && <Checklist view={view} />}
				{view.agents.length > 0 && <Agents view={view} />}
			</div>
		</aside>
	);
}
