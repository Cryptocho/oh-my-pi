import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../Icon";
import type { RendererAPI } from "../session";
import type {
	RemoteDiscoverySnapshot,
	RemoteSettingsSnapshot,
	RemoteSetupInput,
} from "../remote/adapter";
import { errorMessage } from "./report-shared";
import { formatDateTime } from "./format";

const DEFAULT_LABEL = "OMP Desktop";
type RemoteDevice = RemoteDiscoverySnapshot["devices"][number];

export function SettingsPanel({ api }: { api: RendererAPI }) {
	const remote = api.remote;
	const [settings, setSettings] = useState<RemoteSettingsSnapshot | null>(null);
	const [devices, setDevices] = useState<RemoteDevice[]>([]);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [viewerAddress, setViewerAddress] = useState("");
	const [viewerCode, setViewerCode] = useState("");
	const [viewerName, setViewerName] = useState("");
	const [viewerLabel, setViewerLabel] = useState(DEFAULT_LABEL);
	const [viewerFileFallback, setViewerFileFallback] = useState(false);
	const [hostAddress, setHostAddress] = useState("");
	const [hostCode, setHostCode] = useState("");
	const [hostName, setHostName] = useState("");
	const [hostLabel, setHostLabel] = useState(DEFAULT_LABEL);
	const [hostFileFallback, setHostFileFallback] = useState(false);
	const initialized = useRef(false);
	const refreshRequest = useRef(0);

	const refresh = useCallback(async () => {
		if (!remote) {
			setLoading(false);
			setError("OMP Remote 当前不可用。");
			return;
		}
		const current = ++refreshRequest.current;
		setLoading(true);
		setError(null);
		try {
			const snapshot = await remote.getSettings();
			if (current !== refreshRequest.current) return;
			setSettings(snapshot);
			if (!initialized.current) {
				setViewerAddress(snapshot.viewer.address ?? "");
				setViewerName(snapshot.viewer.identityName ?? "");
				setViewerLabel(snapshot.viewer.label || DEFAULT_LABEL);
				setHostAddress(snapshot.host.address ?? "");
				setHostName(snapshot.host.identityName ?? "");
				setHostLabel(snapshot.host.label || DEFAULT_LABEL);
				initialized.current = true;
			}
			try {
				const discovery = await remote.getDiscovery(snapshot);
				if (current !== refreshRequest.current) return;
				setDevices(discovery.devices);
			} catch (cause) {
				if (current !== refreshRequest.current) return;
				setError(errorMessage(cause));
			}
		} catch (cause) {
			if (current !== refreshRequest.current) return;
			setError(errorMessage(cause));
		} finally {
			if (current === refreshRequest.current) setLoading(false);
		}
	}, [remote]);

	useEffect(() => {
		void refresh();
		if (!remote) return;
		const unsubscribe = remote.subscribe(event => {
			if (event.type === "error") {
				setError(event.message);
			} else if (event.type === "pairing") {
				setSettings(previous => previous
					? {
						...previous,
						[event.scope === "host" ? "hostPairing" : "viewerPairing"]: event.pairing,
					}
					: previous);
			} else {
				refreshRequest.current++;
				setSettings(event.settings);
				setDevices(event.discovery.devices);
				setError(null);
				setLoading(false);
			}
		});
		return () => {
			refreshRequest.current++;
			unsubscribe();
		};
	}, [refresh, remote]);

	const run = async <T,>(
		label: string,
		action: () => Promise<T>,
		onResult?: (result: T) => void,
		success?: string,
	) => {
		setBusy(label);
		setError(null);
		setNotice(null);
		try {
			const result = await action();
			onResult?.(result);
			if (success) setNotice(success);
		} catch (cause) {
			setError(errorMessage(cause));
		} finally {
			setBusy("");
		}
	};

	const setupViewer = () => {
		if (!remote) return;
		const input = setupInput(viewerAddress, viewerCode, viewerName, viewerLabel, viewerFileFallback);
		if (!input) {
			setError("请填写 Remote 地址、一次性激活码和设备名称。");
			return;
		}
		void run("viewer-setup", async () => {
			const result = await remote.setupViewer(input);
			setViewerCode("");
			return result;
		}, setSettings, "桌面查看器已激活。");
	};

	const setupHost = () => {
		if (!remote) return;
		const input = setupInput(hostAddress, hostCode, hostName, hostLabel, hostFileFallback);
		if (!input) {
			setError("请填写 Remote 地址、一次性激活码和电脑名称。");
			return;
		}
		void run("host-setup", async () => {
			const result = await remote.setupHost(input);
			setHostCode("");
			return result;
		}, setSettings, "本机 OMP 主机已激活。");
	};

	const beginPairing = () => remote && void run(
		"viewer-pair",
		() => remote.beginPairing(settings?.viewer.label),
		pairing => setSettings(previous => previous ? { ...previous, viewerPairing: pairing } : previous),
	);
	const cancelPairing = () => remote && void run("viewer-pair-cancel", () => remote.cancelPairing());
	const beginHostPairing = () => remote && void run(
		"host-pair",
		() => remote.beginHostPairing(),
		pairing => setSettings(previous => previous ? { ...previous, hostPairing: pairing } : previous),
	);
	const cancelHostPairing = () => remote && void run("host-pair-cancel", () => remote.cancelHostPairing());
	const setViewerEnabled = (enabled: boolean) => remote && void run("viewer-enable", () => remote.setEnabled(enabled), setSettings);
	const setHostEnabled = (enabled: boolean) => remote && void run("host-enable", () => remote.setHostEnabled(enabled), setSettings);

	const revokeDevice = (device: RemoteDevice) => {
		if (!remote || busy) return;
		if (!window.confirm(`立即撤销「${device.label || device.deviceId}」的 Remote 访问？`)) return;
		void run(`revoke:${device.deviceId}`, () => remote.revokeDevice(device.deviceId), discovery => setDevices(discovery.devices), "设备访问已撤销。");
	};

	const quit = () => {
		if (!window.confirm("退出 OMP Desktop 会结束本机已打开的 CLI 子进程；远程电脑上的 OMP 任务不受影响。确定退出？")) return;
		void api.app.quit().catch(cause => setError(errorMessage(cause)));
	};

	const viewer = settings?.viewer;
	const host = settings?.host;
	const currentDeviceIds = new Set([viewer?.deviceId, host?.deviceId].filter((value): value is string => Boolean(value)));
	const isCurrentDevice = (device: RemoteDevice) => currentDeviceIds.has(device.deviceId);

	return (
		<section className="desk-page panel-page">
			<header className="panel-heading">
				<div>
					<p className="panel-eyebrow">PREFERENCES</p>
					<h1>设置</h1>
					<p className="panel-lead">管理 Remote 查看器、本机 OMP 主机、配对设备和应用退出方式。</p>
				</div>
				<button className="ui-icon-btn" type="button" onClick={() => void refresh()} disabled={loading || Boolean(busy)} title="刷新设置与设备">
					<Icon name="refresh" />
				</button>
			</header>

			<div className="panel-scroll">
				<div className="panel-content">
					{error && <div className="panel-notice panel-notice-error" role="alert"><Icon name="alert" />{error}</div>}
					{notice && <div className="panel-notice panel-notice-success" role="status"><Icon name="check" />{notice}</div>}
					{!remote ? (
						<div className="panel-state panel-muted"><Icon name="alert" />OMP Remote 当前不可用。</div>
					) : loading && !settings ? (
						<div className="panel-state panel-muted"><Icon name="loader" />读取 Remote 设置…</div>
					) : (
						<div className="panel-settings-grid">
							<section className="panel-settings-card">
								<div>
									<h2><Icon name="eye" /> 桌面查看器</h2>
									<p>激活此桌面设备以访问已配对电脑上的会话。</p>
								</div>
								{viewer?.configured ? (
									<>
										<div className="panel-status-line">
											<span className={`panel-status-dot ${viewer.connected ? "online" : "warning"}`} />
											{viewer.connected ? "已连接" : "已激活，正在重连"}
											{viewer.identityName ? ` · ${viewer.identityName}` : ""}
										</div>
										<p className="panel-small-note">{viewer.address}</p>
										{viewer.computer && (
											<label className="panel-toggle">
												<input
													type="checkbox"
													checked={viewer.enabled}
													disabled={Boolean(busy) || !viewer.connected}
													onChange={event => setViewerEnabled(event.target.checked)}
												/>
												<span>
													<strong>查看其他电脑的会话</strong>
													<small>{viewer.enabled ? "此桌面可查看已配对电脑的会话" : "查看其他电脑的会话已关闭"}</small>
												</span>
											</label>
										)}
										<div className="panel-settings-actions">
											{settings?.viewerPairing ? (
												<>
													<span className="panel-pairing-code">{settings.viewerPairing.code}</span>
													<span className="panel-muted">到期 {formatDateTime(settings.viewerPairing.expiresAt)}</span>
													<button className="ui-btn" type="button" disabled={Boolean(busy)} onClick={cancelPairing}>取消配对</button>
												</>
											) : (
												<button className="ui-btn" type="button" disabled={Boolean(busy) || !viewer.connected} onClick={beginPairing}>
													<Icon name="link" /> 发起电脑配对
												</button>
											)}
										</div>
										<p className="panel-small-note">将此配对码输入另一台已激活的 OMP Remote 设备，可将当前桌面加入其电脑列表；不会授予会话控制权。</p>
									</>
								) : (
									<RemoteSetupForm
										address={viewerAddress}
										onAddress={setViewerAddress}
										code={viewerCode}
										onCode={setViewerCode}
										name={viewerName}
										onName={setViewerName}
										label={viewerLabel}
										onLabel={setViewerLabel}
										allowFileFallback={viewerFileFallback}
										onAllowFileFallback={setViewerFileFallback}
										busy={Boolean(busy)}
										submitLabel="激活查看器"
										onSubmit={setupViewer}
									/>
								)}
							</section>

							<section className="panel-settings-card">
								<div>
									<h2><Icon name="computer" /> 本机 OMP 主机</h2>
									<p>将这台电脑注册为可被配对查看的会话来源。</p>
								</div>
								{host?.configured ? (
									<>
										<div className="panel-status-line">
											<span className={`panel-status-dot ${host.paired ? "online" : "warning"}`} />
											{host.paired ? (host.enabled ? "已配对 · 远程访问已启用" : "已配对 · 远程访问已关闭") : "已激活 · 等待配对"}
											{host.identityName ? ` · ${host.identityName}` : ""}
										</div>
										<p className="panel-small-note">{host.address}</p>
										{host.paired && (
											<label className="panel-toggle">
												<input
													type="checkbox"
													checked={host.enabled}
													disabled={Boolean(busy)}
													onChange={event => setHostEnabled(event.target.checked)}
												/>
												<span>
													<strong>允许其他设备访问本机</strong>
													<small>关闭后，配对设备不能访问本机的会话</small>
												</span>
											</label>
										)}
										<div className="panel-settings-actions">
											{settings?.hostPairing ? (
												<>
													<span className="panel-pairing-code">{settings.hostPairing.code}</span>
													<span className="panel-muted">到期 {formatDateTime(settings.hostPairing.expiresAt)}</span>
													<button className="ui-btn" type="button" disabled={Boolean(busy)} onClick={cancelHostPairing}>取消配对</button>
												</>
											) : !host.paired ? (
												<button className="ui-btn" type="button" disabled={Boolean(busy)} onClick={beginHostPairing}>
													<Icon name="link" /> 生成电脑配对码
												</button>
											) : (
												<button className="ui-btn" type="button" disabled={Boolean(busy)} onClick={() => void run("host-refresh", () => remote!.refreshHost())}>
													<Icon name="refresh" /> 刷新共享状态
												</button>
											)}
										</div>
										<p className="panel-small-note">将配对码输入另一台已激活的 OMP Remote 设备，即可在其实例页查看本机在线会话。</p>
									</>
								) : (
									<RemoteSetupForm
										address={hostAddress}
										onAddress={setHostAddress}
										code={hostCode}
										onCode={setHostCode}
										name={hostName}
										onName={setHostName}
										label={hostLabel}
										onLabel={setHostLabel}
										allowFileFallback={hostFileFallback}
										onAllowFileFallback={setHostFileFallback}
										busy={Boolean(busy)}
										submitLabel="激活本机 OMP 主机"
										onSubmit={setupHost}
									/>
								)}
							</section>
						</div>
					)}

					<section className="panel-settings-card">
						<div className="panel-section-heading">
							<div>
								<h2><Icon name="devices" /> 已激活设备</h2>
								<p>设备访问可单独撤销；已撤销后需重新激活或配对。</p>
							</div>
							<span className="panel-chip">{devices.length} 台</span>
						</div>
						{devices.length === 0 ? (
							<p className="panel-muted">当前没有可显示的已激活设备。</p>
						) : (
							<div>
								{devices.map(device => (
									<div className="panel-settings-device" key={device.deviceId}>
										<strong>{device.label || "未命名设备"}</strong>
										<small>
											{device.kind === "desktop" ? "桌面设备" : "手机"}
											{device.computer ? ` · ${device.computer.label} · ${device.computer.enabled ? "远程访问已启用" : "远程访问已关闭"}` : ""}
											{device.createdAt ? ` · 激活于 ${formatDateTime(device.createdAt)}` : ""}
										</small>
										{isCurrentDevice(device) ? (
											<span className="panel-chip">本机</span>
										) : (
											<button className="ui-btn danger" type="button" disabled={Boolean(busy)} onClick={() => revokeDevice(device)}>
												撤销
											</button>
										)}
									</div>
								))}
							</div>
						)}
					</section>

					<section className="panel-settings-card panel-lifecycle-card">
						<div>
							<h2><Icon name="tray" /> 托盘与退出</h2>
							<p>关闭窗口只会隐藏到系统托盘；没有托盘时会最小化到任务栏，本机 CLI 子进程仍在运行。远程电脑上的 OMP 任务独立运行。</p>
						</div>
						<button className="ui-btn danger" type="button" onClick={quit}>
							<Icon name="power" /> 退出 OMP Desktop
						</button>
					</section>
				</div>
			</div>
		</section>
	);
}

function RemoteSetupForm({
	address,
	onAddress,
	code,
	onCode,
	name,
	onName,
	label,
	onLabel,
	allowFileFallback,
	onAllowFileFallback,
	busy,
	submitLabel,
	onSubmit,
}: {
	address: string;
	onAddress: (value: string) => void;
	code: string;
	onCode: (value: string) => void;
	name: string;
	onName: (value: string) => void;
	label: string;
	onLabel: (value: string) => void;
	allowFileFallback: boolean;
	onAllowFileFallback: (value: boolean) => void;
	busy: boolean;
	submitLabel: string;
	onSubmit: () => void;
}) {
	return (
		<form className="panel-remote-form" onSubmit={event => { event.preventDefault(); onSubmit(); }}>
			<div className="panel-form-grid">
				<label className="panel-form-field wide">
					<span>Remote 地址</span>
					<input className="ui-field" value={address} onChange={event => onAddress(event.target.value)} placeholder="203.0.113.20 或 wss://203.0.113.20/v1" autoCapitalize="none" autoComplete="off" />
				</label>
				<label className="panel-form-field wide">
					<span>一次性激活码</span>
					<input className="ui-field" type="password" value={code} onChange={event => onCode(event.target.value)} autoComplete="off" spellCheck={false} />
				</label>
				<label className="panel-form-field">
					<span>设备名称</span>
					<input className="ui-field" value={label} onChange={event => onLabel(event.target.value)} maxLength={80} />
				</label>
				<label className="panel-form-field">
					<span>显示名称（可选）</span>
					<input className="ui-field" value={name} onChange={event => onName(event.target.value)} maxLength={80} />
				</label>
			</div>
			<label className="panel-fallback-consent">
				<input type="checkbox" checked={allowFileFallback} onChange={event => onAllowFileFallback(event.target.checked)} />
				<span>若系统安全存储不可用，允许将 Remote 凭据以受限本地文件方式保存。</span>
			</label>
			<div className="panel-settings-actions">
				<button className="ui-btn primary" type="submit" disabled={busy || !address.trim() || !code.trim() || !label.trim()}>
					{busy ? "激活中…" : submitLabel}
				</button>
			</div>
		</form>
	);
}

function setupInput(
	address: string,
	activationCode: string,
	name: string,
	label: string,
	allowFileFallback: boolean,
): RemoteSetupInput | null {
	const trimmedAddress = address.trim();
	const trimmedCode = activationCode.trim();
	const trimmedLabel = label.trim();
	if (!trimmedAddress || !trimmedCode || !trimmedLabel) return null;
	return {
		address: trimmedAddress,
		activationCode: trimmedCode,
		...(name.trim() ? { name: name.trim() } : {}),
		label: trimmedLabel,
		...(allowFileFallback ? { allowFileFallback: true } : {}),
	};
}
