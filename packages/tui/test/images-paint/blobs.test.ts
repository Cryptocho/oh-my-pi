import { expect, test } from "bun:test";
import { getBlob, registerBlob, registerManagedBlob } from "@oh-my-pi/pi-tui/images/blobs";
import { UiNode } from "../../src/node";
import { signal } from "../../src/reactive";

test("managed image bytes stay shared until the last referencing node is disposed", () => {
	const bytes = Uint8Array.from([1, 2, 3, 4]);
	const id = registerManagedBlob(bytes, "image/test");
	const first = new UiNode("image", { blob: id });
	const second = new UiNode("image", { blob: id });

	first.props();
	second.props();
	first.dispose();
	expect(getBlob(id)?.bytes).toBe(bytes);

	second.dispose();
	expect(getBlob(id)).toBeUndefined();
});

test("managed props update releases old bytes and keeps current bytes", () => {
	const firstId = registerManagedBlob(Uint8Array.from([5, 6]), "image/test");
	const secondId = registerManagedBlob(Uint8Array.from([7, 8]), "image/test");
	const current = signal(firstId);
	const node = new UiNode("image", { blob: current });

	node.props();
	expect(getBlob(firstId)).toBeDefined();
	current.set(secondId);
	node.props();
	expect(getBlob(firstId)).toBeUndefined();
	expect(getBlob(secondId)).toBeDefined();

	node.dispose();
	expect(getBlob(secondId)).toBeUndefined();
});

test("terminal-only command image references keep a blob alive for their owner", () => {
	const bytes = Uint8Array.from([11, 12, 13]);
	const id = registerManagedBlob(bytes, "image/test");
	const command = new UiNode("tool", { term: { imageBlobs: [id] } });
	const picture = new UiNode("image", { blob: id });

	command.props();
	picture.props();
	picture.dispose();
	expect(getBlob(id)?.bytes).toBe(bytes);

	command.dispose();
	expect(getBlob(id)).toBeUndefined();
});

test("registerBlob keeps bytes persistent when sharing a managed content address", () => {
	const bytes = Uint8Array.from([9, 10]);
	const id = registerManagedBlob(bytes, "image/test");
	const node = new UiNode("image", { blob: id });
	node.props();
	expect(registerBlob(bytes, "image/test")).toBe(id);

	node.dispose();
	expect(getBlob(id)?.bytes).toBe(bytes);
});
