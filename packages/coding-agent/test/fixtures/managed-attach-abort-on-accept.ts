import * as net from "node:net";

const socketPath = process.argv.at(-1);
if (!socketPath) throw new Error("Missing managed terminal socket path.");

const PROTOCOL_VERSION = 2;
const hello = Buffer.from(
	JSON.stringify({ version: PROTOCOL_VERSION, columns: 100, rows: 30, env: { TERM: "xterm-256color" } }),
	"utf8",
);
const frame = Buffer.allocUnsafe(5 + hello.byteLength);
frame.writeUInt32BE(hello.byteLength + 1, 0);
frame[4] = 2; // Versioned ATTACH hello.
hello.copy(frame, 5);

const socket = net.createConnection({ path: socketPath });
let buffered = Buffer.alloc(0);
let accepted = false;
let settled = false;

function fail(message: string): void {
	if (settled) return;
	settled = true;
	process.stderr.write(`${message}\n`);
	socket.destroy();
	process.exitCode = 1;
}

socket.on("connect", () => socket.write(frame));
socket.on("data", (chunk: Buffer) => {
	buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
	if (buffered.length < 5) return;
	const length = buffered.readUInt32BE(0);
	if (buffered.length < 4 + length) return;
	const type = buffered[4];
	const payload = buffered.subarray(5, 4 + length);
	if (type !== 0x81 || length !== 2 || payload[0] !== PROTOCOL_VERSION) {
		fail(`Expected versioned ACCEPT, received frame type ${type}.`);
		return;
	}
	accepted = true;
	settled = true;
	process.stdout.write("ACCEPTED\n");
	socket.destroy();
});
socket.on("error", error => fail(error.message));
socket.on("close", () => {
	if (!accepted && !settled) fail("Socket closed before the managed terminal accepted the attach.");
});
