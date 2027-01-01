import { afterEach, describe, expect, it } from "bun:test";
import {
	decodeWebKitReply,
	WebKitError,
	WebKitFrameReader,
	WebKitProtocolClient,
} from "@oh-my-pi/pi-coding-agent/tools/browser/webkit/wire";
import { fakeWebKitClient, type FakeHost, frame, jsonPayload, startFakeHost } from "./browser-protocol-fake-host";

let daemon: FakeHost | undefined;
let client: WebKitProtocolClient | undefined;

afterEach(async () => {
	client?.close();
	client = undefined;
	await daemon?.close();
	daemon = undefined;
});

async function setup(...args: Parameters<typeof startFakeHost>) {
	daemon = await startFakeHost(...args);
	client = fakeWebKitClient(daemon.socketPath);
	return { daemon, client };
}

describe("WebKitProtocolClient", () => {
	it("greets with a JSON hello and correlates answers by id", async () => {
		const held: number[] = [];
		const { daemon, client } = await setup((op, id) => {
			if (op.op === "slow") {
				held.push(id);
				return null;
			}
			return { ok: { echo: op.value } };
		});
		const slow = client.request({ op: "slow" });
		const fast = await client.request({ op: "fast", value: 7 });
		expect(fast).toEqual({ echo: 7 });
		daemon.answer(held[0]!, { ok: "late" });
		expect(await slow).toBe("late");
		expect(daemon.requests.map(request => request.id)).toEqual([1, 2]);
		// The bytes a real WebKit host reads: a JSON object first, distinct from its protobuf clients.
		expect(new TextDecoder().decode(daemon.hellos[0])).toBe('{"hello":{}}');
		expect(frame(daemon.hellos[0]!).slice(0, 4)).toEqual(new Uint8Array([12, 0, 0, 0]));
	});

	it("skips members and message kinds it does not know and rejects frames that are not answers", () => {
		expect(decodeWebKitReply(jsonPayload({ welcome: { version: 99 } }))).toEqual({ type: "welcome", ops: [] });
		expect(decodeWebKitReply(jsonPayload({ welcome: { ops: ["browser", 7, "custom"] } }))).toEqual({
			type: "welcome",
			ops: ["browser", "custom"],
		});
		expect(decodeWebKitReply(jsonPayload({ id: 3, output: {} }))).toEqual({ type: "other" });
		expect(decodeWebKitReply(jsonPayload({ id: 3, browser: { ok: 1 }, extra: true }))).toEqual({
			type: "browser",
			id: 3,
			answer: { ok: 1 },
		});
		for (const payload of [
			new Uint8Array([0x0a, 0x04]),
			jsonPayload([1, 2]),
			jsonPayload({ browser: { ok: 1 } }),
			new Uint8Array([0x7b, 0xff, 0x7d]),
		]) {
			const failure = (() => {
				try {
					decodeWebKitReply(payload);
					return undefined;
				} catch (error) {
					return error;
				}
			})();
			expect(failure).toBeInstanceOf(WebKitError);
			expect((failure as WebKitError).kind).toBe("protocol");
		}
	});

	it("turns an error envelope into a protocol error carrying its kind", async () => {
		const { client } = await setup(() => ({ error: { kind: "no_window", message: "no WebKit window is open" } }));
		const failure = await client.request({ op: "open" }).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(WebKitError);
		expect((failure as WebKitError).kind).toBe("no_window");
		expect((failure as WebKitError).message).toContain("no WebKit window is open");
	});

	it("reports when a host closes before it can answer the protocol greeting", async () => {
		const { client } = await setup(() => ({ ok: {} }), { hangUp: true });
		const failure = await client.connect().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(WebKitError);
		expect((failure as WebKitError).kind).toBe("connect");
		expect((failure as WebKitError).message).toContain("closed the connection before greeting");
	});

	it("reports a missing host socket as a connection error", async () => {
		client = fakeWebKitClient("/tmp/omp-webkit-missing-host.sock");
		const failure = await client.connect().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(WebKitError);
		expect((failure as WebKitError).kind).toBe("connect");
	});

	it("rejects an op whose fields are not JSON without leaving it pending", async () => {
		const { daemon, client } = await setup(() => ({ ok: "fine" }));
		const cyclic: Record<string, unknown> = { op: "eval" };
		cyclic.self = cyclic;
		const failure = await client.request(cyclic, { timeoutMs: 20 }).catch((error: unknown) => error);
		expect((failure as WebKitError).kind).toBe("invalid");
		expect(daemon.requests).toHaveLength(0);
		// The connection stays usable.
		expect(await client.request({ op: "state" })).toBe("fine");
	});

	it("hands a late answer of an abandoned op to its onLateAnswer hook", async () => {
		const received = Promise.withResolvers<number>();
		const { daemon, client } = await setup((_op, id) => {
			received.resolve(id);
			return null;
		});
		const late = Promise.withResolvers<unknown>();
		const aborter = new AbortController();
		const pending = client.request({ op: "open" }, { signal: aborter.signal, onLateAnswer: late.resolve });
		const id = await received.promise;
		aborter.abort(new Error("gave up"));
		expect(((await pending.catch((error: unknown) => error)) as Error).message).toBe("gave up");
		daemon.answer(id, { ok: { block: 12 } });
		expect(await late.promise).toEqual({ block: 12 });
	});

	it("assembles frames split across many chunks, and several frames in one chunk", () => {
		const reader = new WebKitFrameReader();
		const big = new Uint8Array(100_000).map((_, index) => index % 251);
		const bytes = frame(big);
		const payloads: Uint8Array[] = [];
		for (let offset = 0; offset < bytes.length; offset += 777)
			payloads.push(...reader.push(bytes.subarray(offset, offset + 777)));
		expect(payloads).toHaveLength(1);
		expect(payloads[0]).toEqual(big);
		const both = new Uint8Array([...frame(new Uint8Array([1, 2])), ...frame(new Uint8Array([3]))]);
		expect(reader.push(both).map(payload => [...payload])).toEqual([[1, 2], [3]]);
	});

	it("rejects pending ops on close, on timeout and on abort", async () => {
		const { client } = await setup(() => null);
		const timedOut = await client.request({ op: "state" }, { timeoutMs: 30 }).catch((error: unknown) => error);
		expect((timedOut as WebKitError).kind).toBe("timeout");
		const aborter = new AbortController();
		const aborted = client.request({ op: "state" }, { signal: aborter.signal }).catch((error: unknown) => error);
		aborter.abort(new Error("stop"));
		expect(((await aborted) as Error).message).toBe("stop");
		const pending = client.request({ op: "state" }).catch((error: unknown) => error);
		client.close();
		const closed = await pending;
		expect((closed as WebKitError).kind).toBe("closed");
	});
});
