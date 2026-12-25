import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// The Rust integration test injects the checkout-local module URI as an environment variable.
const { DesktopRemoteBackend } = await import(process.env.OMP_REMOTE_BACKEND!);
const relayUrl = new URL(process.env.OMP_REMOTE_TEST_URL!);
const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-integration-"));
const events: Array<Record<string, unknown>> = [];
const controlWaiters = new Map<boolean, () => void>();
const emit = (value: unknown): void => process.stdout.write(JSON.stringify(value) + "\n");

const backend = new DesktopRemoteBackend({
	agentDir,
	createWebSocket: (url: string) => new WebSocket(url.replace(/^wss:/, "ws:")),
	onEvent: (event: string, data: Record<string, unknown>) => {
		if (event !== "session") return;
		const payload = data.payload;
		if (
			!payload ||
			!(
				(payload as Record<string, unknown>).type === "subscribed" ||
				(payload as Record<string, unknown>).type === "snapshot" ||
				(payload as Record<string, unknown>).type === "ack" ||
				(payload as Record<string, unknown>).type === "control_state"
			)
		) {
			return;
		}
		const sessionPayload = payload as Record<string, unknown>;
		events.push(sessionPayload);
		emit({ step: "session_event", payload: sessionPayload });
		if (sessionPayload.type === "control_state") controlWaiters.get(sessionPayload.open === true)?.();
	},
});

const waitForControl = (open: boolean): Promise<void> => {
	if (events.some(item => item.type === "control_state" && item.open === open)) return Promise.resolve();
	const waiter = Promise.withResolvers<void>();
	controlWaiters.set(open, waiter.resolve);
	return waiter.promise;
};

try {
	await backend.handle("setup", {
		address: relayUrl.host,
		activationCode: process.env.OMP_REMOTE_TEST_CODE,
		name: "Local relay test",
		label: "Desktop viewer fixture",
		allowFileFallback: true,
	});
	const instances = (await backend.handle("instances")) as Array<Record<string, unknown>>;
	const instance = instances.find(item => item.online === true);
	if (!instance) throw new Error("No live fixture instance was discovered.");
	await backend.handle("selectRemoteSession", {
		computerId: instance.computerId,
		instanceId: instance.instanceId,
		sessionId: instance.sessionId,
	});
	const target = {
		computerId: instance.computerId,
		instanceId: instance.instanceId,
		sessionId: instance.sessionId,
	};
	const subscribed = backend.handle("subscribe", target);
	emit({
		step: "ready_subscribe",
		computerId: instance.computerId,
		instanceId: instance.instanceId,
		sessionId: instance.sessionId,
	});
	await subscribed;
	emit({ step: "subscribed" });
	emit({ step: "sending_action" });
	const action = await backend.handle("sendAction", {
		...target,
		action: { kind: "send", text: "local relay integration prompt" },
	});
	emit({ step: "action_result", result: action });
	const openedState = waitForControl(true);
	const opened = await backend.handle("setSessionOpen", { ...target, open: true });
	await openedState;
	emit({ step: "control_open_result", open: true, result: opened });
	const closedState = waitForControl(false);
	const closed = await backend.handle("setSessionOpen", { ...target, open: false });
	await closedState;
	emit({ step: "control_open_result", open: false, result: closed });
	emit({ step: "done" });
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	emit({ step: "failed", message });
	process.stderr.write(JSON.stringify({ step: "failed", message }) + "\n");
	process.exitCode = 1;
} finally {
	backend.dispose();
	await fs.rm(agentDir, { recursive: true, force: true });
}
