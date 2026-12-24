import {
	managedChildLaunch,
	registerManagedInstanceReady,
	updateManagedInstanceState,
} from "../../src/remote/attach-manager";

const instanceId = process.argv.at(-1);
if (!instanceId) throw new Error("Missing managed instance ID.");
const launch = await managedChildLaunch(instanceId);
await new Promise(resolve => setTimeout(resolve, 150));
updateManagedInstanceState(instanceId, {
	title: "Fixture active session",
	status: "active",
	model: "fixture/model",
	effort: "high",
});
registerManagedInstanceReady(instanceId, launch.sessionId, "33333333-3333-4333-8333-333333333333");
// Keep the detached pane alive until the parent test kills the managed session.
setInterval(() => {}, 1_000);
