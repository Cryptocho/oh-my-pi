import { connectManagedTerminal } from "../../src/remote/attach-terminal";

const socketPath = process.argv.at(-1);
if (!socketPath) throw new Error("Missing managed terminal socket path.");

// Exercise the production terminal client over ordinary pipes. These terminal
// properties belong only to this isolated helper process, never the test runner.
for (const stream of [process.stdin, process.stdout]) {
	Object.defineProperties(stream, {
		isTTY: { configurable: true, value: true },
		columns: { configurable: true, value: 100 },
		rows: { configurable: true, value: 30 },
	});
}
Object.defineProperty(process.stdin, "setRawMode", {
	configurable: true,
	value: () => process.stdin,
});

await connectManagedTerminal(socketPath);
