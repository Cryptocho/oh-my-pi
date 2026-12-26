import type { ExtensionRunner } from "../extensibility/extensions/runner";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import type { AgentSessionConfig } from "./agent-session-types";

const configuredRunners = new WeakMap<object, ExtensionRunner>();
const sessionRunners = new WeakMap<object, ExtensionRunner>();
const configuredTestFactories = new WeakMap<object, readonly TestBuiltinFactory[]>();

export interface TestBuiltinFactory {
	name: string;
	factory: ExtensionFactory;
}

/** Attach test-only source-defined builtins without adding them to public session options. */
export function withTestBuiltinFactories<T extends object>(options: T, factories: readonly TestBuiltinFactory[]): T {
	const result = { ...options };
	configuredTestFactories.set(result, factories);
	return result;
}

/** Constructor-only lookup for test builtins attached by {@link withTestBuiltinFactories}. */
export function testBuiltinFactoriesFor(options: object): readonly TestBuiltinFactory[] {
	return configuredTestFactories.get(options) ?? [];
}

/** Attach the session-local builtin runtime without exposing it on public session config. */
export function withBuiltinRunner(config: AgentSessionConfig, runner: ExtensionRunner | undefined): AgentSessionConfig {
	const result = { ...config };
	if (runner) configuredRunners.set(result, runner);
	return result;
}

/** Constructor-only lookup for the builtin runtime attached by {@link withBuiltinRunner}. */
export function configuredBuiltinRunner(config: AgentSessionConfig): ExtensionRunner | undefined {
	return configuredRunners.get(config);
}

/** Register the internal runtime for package-owned session integrations. */
export function rememberBuiltinRunner(session: object, runner: ExtensionRunner | undefined): void {
	if (runner) sessionRunners.set(session, runner);
}

/** Package-internal runner access; never exported from the coding-agent barrel. */
export function builtinRunnerFor(session: object): ExtensionRunner | undefined {
	return sessionRunners.get(session);
}
