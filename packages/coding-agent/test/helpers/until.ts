/** Poll until `predicate` holds. */
export async function until(predicate: () => boolean, message = "condition never held", timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message);
		await Bun.sleep(2);
	}
}
