import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import type { SessionCommandAPI, SessionSnapshot } from "./session";

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
	const ref = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const dialog = ref.current!;
		dialog.showModal();
		return () => dialog.close();
	}, []);
	return (
		<dialog className="desk-dialog" aria-label={title} ref={ref} onCancel={onClose}>
			<header>
				<strong>{title}</strong>
				<button className="ui-icon-btn" onClick={onClose} aria-label="关闭">
					<Icon name="x" />
				</button>
			</header>
			{children}
		</dialog>
	);
}

interface AccessProps {
	snapshot: SessionSnapshot;
	commands: SessionCommandAPI;
	disabled: boolean;
	report: (message: string) => void;
}

const intentLabels: Record<string, string> = {
	send: "发送消息",
	steer: "引导当前任务",
	queue: "排队发送",
	interrupt: "停止任务",
	new_session: "新建会话",
	ask: "回答问题",
	model: "切换模型",
	effort: "调整思考强度",
	btw: "旁路提问",
	compact: "压缩上下文",
	rewind: "回退会话",
};

export function Access({ snapshot, commands, disabled, report }: AccessProps) {
	const [dialog, setDialog] = useState(false);
	const [busy, setBusy] = useState(false);
	const owner = snapshot.kind === "local" || snapshot.rights.mode === "owner";
	const grant = snapshot.kind === "remote" && snapshot.rights.mode !== "read" ? snapshot.rights.grant : undefined;
	const open = snapshot.controlOpen;
	const title = owner ? (open ? "已开放" : "开放会话") : grant ? "控制中" : open ? "接手会话" : "申请控制";
	if (owner && open === undefined && !grant) return null;
	async function apply(action: () => Promise<void>) {
		setBusy(true);
		try {
			await action();
			setDialog(false);
			if (!owner && !grant && !open) report("已向会话所有者申请控制");
		} catch (error) {
			setDialog(false);
			report(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	}
	return (
		<>
			<button
				type="button"
				className={`desk-access${open || grant ? " is-open" : ""}`}
				disabled={disabled || busy || (!owner && !grant && !commands.requestControl)}
				onClick={() => (owner || grant ? setDialog(true) : void apply(() => commands.requestControl!()))}
				title={title}
				aria-label={title}
			>
				<Icon name={open || grant ? "unlock" : "lock"} size={15} />
				<span>{title}</span>
			</button>
			{dialog && (
				<Dialog title="会话控制权" onClose={() => setDialog(false)}>
					{owner && (
						<p>
							{open
								? "其他已连接的设备可直接接手此会话。关闭后将撤销通过开放获得的控制权，手动授权不受影响。"
								: "开放后，其他已连接的设备无需你的批准即可控制当前会话，待处理的控制申请也会自动通过。"}
						</p>
					)}
					{grant && (
						<p>
							{owner ? `${grant.name} 正在控制此会话` : "你已获得此会话的控制权"}
							{grant.expiresAt && `，至 ${new Date(grant.expiresAt).toLocaleTimeString("zh-CN")}`}
						</p>
					)}
					<footer>
						<button className="ui-btn" onClick={() => setDialog(false)}>
							取消
						</button>
						{owner && grant && commands.revokeControl && (
							<button
								className="ui-btn"
								disabled={disabled || busy}
								onClick={() => void apply(() => commands.revokeControl!(grant.grantId))}
							>
								撤销授权
							</button>
						)}
						{owner && open !== undefined && commands.setControlOpen && (
							<button
								className="ui-btn primary"
								disabled={disabled || busy}
								onClick={() => void apply(() => commands.setControlOpen!(!open))}
							>
								{open ? "停止开放" : "确认开放"}
							</button>
						)}
					</footer>
				</Dialog>
			)}
		</>
	);
}

export function Requests({ snapshot, commands, disabled, report }: AccessProps) {
	const [busy, setBusy] = useState(false);
	const requests = snapshot.controlRequests;
	if (!requests?.length || !commands.decideControlRequest) return null;
	async function decide(id: string, decision: "allow_session" | "allow_10m" | "deny") {
		setBusy(true);
		try {
			const applied = await commands.decideControlRequest!(id, decision);
			if (!applied) report("这项申请已失效");
		} catch (error) {
			report(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="desk-requests">
			{requests.map(request => (
				<div key={request.requestId}>
					<Icon name="shield" />
					<span title={`设备 ID：${request.deviceId}`}>
						{"deviceLabel" in request ? request.deviceLabel : request.name} 申请控制会话 ·{" "}
						{intentLabels[request.action] ?? request.action}
					</span>
					{(["deny", "allow_10m", "allow_session"] as const).map((decision, i) => (
						<button
							className="ui-btn"
							key={decision}
							onClick={() => void decide(request.requestId, decision)}
							disabled={disabled || busy || Date.now() >= request.expiresAt}
						>
							{["拒绝", "允许 10 分钟", "允许本次会话"][i]}
						</button>
					))}
				</div>
			))}
		</div>
	);
}
