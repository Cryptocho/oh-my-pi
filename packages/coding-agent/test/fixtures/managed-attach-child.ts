import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { listenManagedTerminal } from "../../src/remote/attach-terminal";
import {
	managedChildLaunch,
	managedSocketPath,
	registerManagedInstanceReady,
	updateManagedInstanceState,
} from "../../src/remote/attach-manager";

const instanceId = process.argv.at(-1);
if (!instanceId) throw new Error("Missing managed instance ID.");
if (process.env.TMUX || process.env.TMUX_PANE) throw new Error("Managed child inherited a tmux environment.");
const launch = await managedChildLaunch(instanceId);
const socketPath = managedSocketPath(instanceId);
const metadataRoot = path.join(
	path.resolve(process.env.XDG_RUNTIME_DIR || os.tmpdir()),
	`omp-attach-${process.getuid?.() ?? "user"}`,
	instanceId,
);
await fs.writeFile(path.join(metadataRoot, "fixture-started"), "started\n", { mode: 0o600 });
const listener = await listenManagedTerminal(socketPath, async terminal => {
	if (!terminal.signal.aborted) {
		const { promise, resolve } = Promise.withResolvers<void>();
		terminal.signal.addEventListener("abort", () => resolve(), { once: true });
		await promise;
	}
});
const keepAlive = setInterval(() => {}, 1_000);
const metadataPath = path.join(metadataRoot, "instance.json");
const stopPath = path.join(metadataRoot, "fixture-stop");
let stopping = false;
const closeFixture = (): void => {
	if (stopping) return;
	stopping = true;
	clearInterval(keepAlive);
	void listener.close().then(() => process.exit(0));
};
setInterval(() => {
	if (stopping) return;
	void Promise.all([
		fs.access(stopPath).then(
			() => true,
			() => false,
		),
		fs.access(metadataPath).then(
			() => true,
			() => false,
		),
	]).then(([stopRequested, metadataExists]) => {
		if (stopRequested || !metadataExists) closeFixture();
	});
}, 50);
await Bun.sleep(150);
updateManagedInstanceState(instanceId, {
	title: "Fixture active session",
	status: "active",
	model: "fixture/model",
	effort: "high",
});
registerManagedInstanceReady(instanceId, launch.sessionId, "33333333-3333-4333-8333-333333333333");
process.once("SIGTERM", closeFixture);
