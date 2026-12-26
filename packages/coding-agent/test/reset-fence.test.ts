import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ResetCreditRedeemOutcome } from "@oh-my-pi/pi-ai";
import { type MarkedRedeem, withResetFence } from "@oh-my-pi/pi-coding-agent/session/reset-fence";
import { TempDir } from "@oh-my-pi/pi-utils";

it("returns a spent reset when the marker write after it fails", async () => {
	using tempDir = TempDir.createSync("pi-reset-fence-");
	const lockPath = path.join(tempDir.path(), "reset.lock");
	const result = await withResetFence(
		lockPath,
		async () => undefined,
		markedRedeem =>
			markedRedeem(async () => {
				// The provider spent the reset; the marker path then refuses the write.
				await fs.rm(lockPath);
				await fs.mkdir(lockPath);
				return { ok: true, code: "reset" };
			}),
	);
	expect(result?.outcome.code).toBe("reset");
});

it("lets two racing session instances spend an account's saved reset only once", async () => {
	using tempDir = TempDir.createSync("pi-reset-race-");
	const lockPath = path.join(tempDir.path(), "reset.lock");
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<ResetCreditRedeemOutcome>();
	let redeemCalls = 0;
	const redeem = async (markedRedeem: MarkedRedeem) => {
		const { outcome } = await markedRedeem(async () => {
			redeemCalls++;
			started.resolve();
			return release.promise;
		});
		return outcome.code;
	};
	const spend = () => withResetFence<string>(lockPath, async marker => `fenced:${marker.state}`, redeem);

	const first = spend();
	await started.promise;
	const second = spend();
	await Bun.sleep(20);
	release.resolve({ ok: true, code: "reset", provider: "openai-codex" });

	expect(await Promise.all([first, second])).toEqual(["reset", "fenced:reset"]);
	expect(redeemCalls).toBe(1);
});
