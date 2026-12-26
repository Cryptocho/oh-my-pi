import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../Icon";
import type { RendererAPI } from "../session";
import type { RemoteInstanceInfo, RemoteTuple } from "../remote/adapter";
import { errorMessage, ReportState } from "./report-shared";

export function InstancesPanel({ api }: { api: RendererAPI }) {
	const remote = api.remote;
	const [instances, setInstances] = useState<RemoteInstanceInfo[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [opening, setOpening] = useState<string | null>(null);
	const [filter, setFilter] = useState<"all" | "online">("all");
	const [actionError, setActionError] = useState<string | null>(null);
	const request = useRef(0);

	const refresh = useCallback(async () => {
		if (!remote) {
			setLoading(false);
			setError("OMP Remote 当前不可用。");
			return;
		}
		const current = ++request.current;
		setLoading(true);
		setError(null);
		try {
			const discovery = await remote.getDiscovery();
			if (current !== request.current) return;
			setInstances(discovery.instances);
			setError(null);
		} catch (cause) {
			if (current !== request.current) return;
			setError(errorMessage(cause));
		} finally {
			if (current === request.current) setLoading(false);
		}
	}, [remote]);

	useEffect(() => {
		void refresh();
		if (!remote) return;
		const unsubscribe = remote.subscribe(event => {
			if (event.type === "changed") {
				request.current++;
				setInstances(event.discovery.instances);
				setError(null);
				setLoading(false);
			} else if (event.type === "error") {
				setError(event.message);
			}
		});
		return () => {
			request.current++;
			unsubscribe();
		};
	}, [refresh, remote]);

	const filtered = useMemo(
		() => instances.filter(instance => filter === "all" || instance.online),
		[filter, instances],
	);
	const groups = useMemo(() => {
		const byComputer = new Map<string, RemoteInstanceInfo[]>();
		for (const instance of filtered) {
			const group = byComputer.get(instance.computerId) ?? [];
			group.push(instance);
			byComputer.set(instance.computerId, group);
		}
		for (const group of byComputer.values()) {
			group.sort((left, right) => left.status.title.localeCompare(right.status.title, "zh-CN"));
		}
		return [...byComputer.entries()].sort((left, right) => {
			const leftOnline = left[1].some(instance => instance.online);
			const rightOnline = right[1].some(instance => instance.online);
			return Number(rightOnline) - Number(leftOnline) || left[1][0]!.computerLabel.localeCompare(right[1][0]!.computerLabel, "zh-CN");
		});
	}, [filtered]);

	const openSession = async (instance: RemoteInstanceInfo) => {
		if (!remote || !instance.online || opening) return;
		const tuple: RemoteTuple = {
			computerId: instance.computerId,
			instanceId: instance.instanceId,
			sessionId: instance.sessionId,
		};
		setActionError(null);
		setOpening(instance.key);
		try {
			await api.openRemoteSession(tuple);
		} catch (cause) {
			setActionError(errorMessage(cause));
		} finally {
			setOpening(null);
		}
	};

	const empty = !remote
		? "OMP Remote 当前不可用。"
		: filter === "online"
			? "当前没有在线实例。"
			: "尚无可访问的远程电脑或实例。配对并启用远程访问后会显示在这里。";

	return (
		<section className="desk-page panel-page">
			<header className="panel-heading">
				<div>
					<p className="panel-eyebrow">REMOTE</p>
					<h1>实例</h1>
					<p className="panel-lead">查看已配对电脑的在线会话，选择后在聊天页打开。</p>
				</div>
				<button className="ui-icon-btn" type="button" onClick={() => void refresh()} disabled={loading} title="刷新电脑与实例">
					<Icon name="refresh" />
				</button>
			</header>

			<div className="panel-toolbar panel-toolbar-wrap">
				<div className="panel-range" role="group" aria-label="实例筛选">
					<button type="button" className={`panel-range-button ${filter === "all" ? "active" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
					<button type="button" className={`panel-range-button ${filter === "online" ? "active" : ""}`} aria-pressed={filter === "online"} onClick={() => setFilter("online")}>在线</button>
				</div>
				{instances.length > 0 && <span className="panel-updated">{instances.filter(instance => instance.online).length} 个在线实例</span>}
			</div>

			<div className="panel-scroll">
				{actionError && <div className="panel-notice panel-notice-error" role="alert"><Icon name="alert" />{actionError}</div>}
				{loading && instances.length === 0 ? (
					<ReportState loading error={null} empty={empty} />
				) : error && instances.length === 0 ? (
					<ReportState loading={false} error={error} empty={empty} onRetry={() => void refresh()} />
				) : groups.length === 0 ? (
					<ReportState loading={false} error={error} empty={empty} onRetry={() => void refresh()} />
				) : (
					<div className="panel-content panel-instance-groups">
						{error && <div className="panel-notice panel-notice-error" role="alert"><Icon name="alert" />{error}</div>}
						{groups.map(([computerId, computerInstances]) => {
							const first = computerInstances[0]!;
							const onlineCount = computerInstances.filter(instance => instance.online).length;
							return (
								<section className="panel-instance-group" key={computerId}>
									<header className="panel-instance-heading">
										<div>
											<h2>{first.computerLabel || computerId}</h2>
											<p>{first.ownerName} · {onlineCount} / {computerInstances.length} 在线</p>
										</div>
										<Icon name="computer" size={18} />
									</header>
									{computerInstances.map(instance => (
										<article className="panel-instance-row" key={instance.key}>
											<div>
												<h3>{instance.status.title || instance.status.project || "未命名会话"}</h3>
												<p>
													{instance.status.project || "项目未知"}
													{instance.status.model ? ` · ${instance.status.model}` : ""}
													{instance.status.effort ? ` · ${instance.status.effort}` : ""}
												</p>
											</div>
											<div className="panel-instance-actions">
												<span className={`panel-instance-state ${instance.online ? instance.status.state : ""}`}>
													{instance.online ? stateLabel(instance.status.state) : "离线"}
												</span>
												<button
													className="ui-btn primary"
													type="button"
													disabled={!instance.online || opening !== null}
													onClick={() => void openSession(instance)}
												>
													{opening === instance.key ? "打开中…" : "打开会话"}
												</button>
											</div>
										</article>
									))}
								</section>
							);
						})}
					</div>
				)}
			</div>
		</section>
	);
}

function stateLabel(state: RemoteInstanceInfo["status"]["state"]): string {
	switch (state) {
		case "working": return "工作中";
		case "waiting": return "等待回答";
		default: return "空闲";
	}
}
