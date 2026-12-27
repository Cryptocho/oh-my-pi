/**
 * Internal URL scheme syntax shared by the router, selector peeling and
 * transcript presenters.
 */

/**
 * Kind of mutation a writable scheme performs.
 * - `workspace`: mutates user/external state.
 * - `sandbox`: mutates session-local scratch space (local://).
 * - `coordination`: sends a message or changes session coordination state.
 */
export type SchemeWriteScope = "workspace" | "sandbox" | "coordination";

const URL_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;

/** Split a hierarchical `scheme://rest` URL into its lowercased scheme and the text after `://`. */
export function splitUrlScheme(input: string): { scheme: string; rest: string } | undefined {
	const match = URL_SCHEME_RE.exec(input);
	return match ? { scheme: match[1].toLowerCase(), rest: input.slice(match[0].length) } : undefined;
}
