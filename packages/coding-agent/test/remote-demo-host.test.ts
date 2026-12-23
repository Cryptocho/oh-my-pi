import { describe, expect, test } from "bun:test";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import type { RemoteActor, RemoteDesktopFrame, RemoteSessionResponse } from "../src/remote/protocol";
import { createDemoHost } from "../scripts/remote-demo-host";

const owner: RemoteActor = {
	connectionId: "connection",
	identityId: "identity",
	deviceId: "device",
	name: "phone",
};

const screenshot = {
	type: "image" as const,
	mimeType: "image/png",
	data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64"),
};

async function largePng(): Promise<Buffer> {
	const image = Buffer.from(
		await Bun.file(new URL("../scripts/remote-demo-screenshot.png", import.meta.url)).arrayBuffer(),
	);
	const text = Buffer.alloc(4 * 1024 * 1024 + 137, 0x41);
	Buffer.from("remote-demo-test\0").copy(text);
	const chunk = Buffer.alloc(text.length + 12);
	chunk.writeUInt32BE(text.length, 0);
	chunk.write("tEXt", 4, 4, "ascii");
	text.copy(chunk, 8);
	chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)), chunk.length - 4);
	return Buffer.concat([image.subarray(0, image.length - 12), chunk, image.subarray(image.length - 12)]);
}

describe("remote demo session", () => {
	test("keeps image-only and captioned uploads accessible byte-for-byte through the real controller and projection", async () => {
		const host = createDemoHost(screenshot);
		const frames: RemoteDesktopFrame[] = [];
		const sessionId = host.getSessionId()!;
		const controller = new RemoteDesktopController({
			host,
			identityId: owner.identityId,
			deviceId: "demo-desktop",
			instanceId: "demo-instance",
			send: frame => frames.push(frame),
		});
		controller.start();
		function request(payload: Record<string, unknown>) {
			controller.receive({ v: 1, type: "request", from: owner, payload });
		}
		function response(id: string): RemoteSessionResponse | undefined {
			const frame = frames.findLast(
				frame =>
					frame.type === "deliver" &&
					frame.to === owner.connectionId &&
					"id" in frame.payload &&
					frame.payload.id === id,
			);
			return frame?.type === "deliver" ? frame.payload : undefined;
		}

		request({ type: "subscribe", id: "subscribe", sessionId });
		const snapshot = frames.findLast(
			(frame): frame is Extract<RemoteDesktopFrame, { type: "deliver" }> =>
				frame.type === "deliver" && frame.to === owner.connectionId && frame.payload.type === "snapshot",
		)?.payload;
		expect(snapshot?.type).toBe("snapshot");
		if (!snapshot || snapshot.type !== "snapshot") throw new Error("missing desktop snapshot");
		expect(snapshot.rights.mode).toBe("owner");

		const imageBytes = await largePng();
		expect(imageBytes.length).toBeGreaterThan(4 * 1024 * 1024);

		async function uploadAndDownload(text: string) {
			const beginId = crypto.randomUUID();
			request({
				type: "image_begin",
				id: beginId,
				sessionId,
				mime: "image/png",
				size: imageBytes.length,
			});
			const begin = response(beginId);
			expect(begin?.type).toBe("image_upload");
			if (!begin || begin.type !== "image_upload") throw new Error("image upload did not begin");

			for (let offset = 0; offset < imageBytes.length; offset += 128 * 1024) {
				const bytes = imageBytes.subarray(offset, Math.min(offset + 128 * 1024, imageBytes.length));
				const chunkId = crypto.randomUUID();
				request({
					type: "image_chunk",
					id: chunkId,
					sessionId,
					transferId: begin.transferId,
					offset,
					data: bytes.toString("base64"),
				});
				expect(response(chunkId)).toMatchObject({ type: "image_upload", nextOffset: offset + bytes.length });
			}

			const actionId = crypto.randomUUID();
			request({
				type: "action",
				id: actionId,
				sessionId,
				action: { kind: "send", text, images: [{ transferId: begin.transferId }] },
			});
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(response(actionId)).toMatchObject({ type: "ack", accepted: true });

			const historyId = crypto.randomUUID();
			request({ type: "history", id: historyId, sessionId, limit: 50 });
			await new Promise(resolve => setTimeout(resolve, 0));
			const history = response(historyId);
			expect(history?.type).toBe("history");
			if (!history || history.type !== "history") throw new Error("uploaded image is absent from history");
			const block = history.blocks.find(candidate => candidate.kind === "user" && candidate.text === text);
			const reference = block?.attachments?.[0];
			expect(reference).toMatchObject({ mime: "image/png", size: imageBytes.length });
			if (!reference) throw new Error("history block did not keep its image attachment");

			const chunks: Uint8Array[] = [];
			for (let offset = 0; offset < imageBytes.length; offset += 128 * 1024) {
				const attachmentId = crypto.randomUUID();
				request({ type: "attachment", id: attachmentId, sessionId, attachmentId: reference.attachmentId, offset });
				await new Promise(resolve => setTimeout(resolve, 0));
				const chunk = response(attachmentId);
				expect(chunk).toMatchObject({
					type: "attachment_chunk",
					attachmentId: reference.attachmentId,
					mime: "image/png",
					size: imageBytes.length,
					offset,
				});
				if (!chunk || chunk.type !== "attachment_chunk") throw new Error("image attachment chunk was not returned");
				chunks.push(Buffer.from(chunk.data, "base64"));
			}
			expect(Buffer.concat(chunks).equals(imageBytes)).toBe(true);
		}

		await uploadAndDownload("");
		await uploadAndDownload("图片说明");
		controller.dispose();
	});

	test("keeps stable message IDs and paginates the bounded transcript", async () => {
		const host = createDemoHost(screenshot);
		for (let index = 0; index < 260; index++) {
			await host.applyAction({ kind: "send", text: `demo-turn-${index}` }, owner);
		}

		const snapshot = host.getSnapshot();
		const latestPage = await host.getHistory!(undefined, 50);
		expect(latestPage.blocks.map(block => block.blockId)).toEqual(
			snapshot.blocks.slice(-50).map(block => block.blockId),
		);
		const repeatedLatestPage = await host.getHistory!(undefined, 50);
		expect(repeatedLatestPage.blocks.map(block => block.blockId)).toEqual(
			latestPage.blocks.map(block => block.blockId),
		);

		const pages = [latestPage.blocks];
		let before = latestPage.before;
		while (before) {
			const page = await host.getHistory!(before, 50);
			pages.unshift(page.blocks);
			before = page.before;
		}
		const history = pages.flat();
		expect(history).toHaveLength(502);
		expect(new Set(history.map(block => block.blockId)).size).toBe(history.length);
		const userTexts = history.filter(block => block.kind === "user").map(block => block.text);
		expect(userTexts[0]).toBe("demo-turn-10");
		expect(userTexts.at(-1)).toBe("demo-turn-259");
	});
});
