/**
 * Discovery Module
 *
 * Auto-registers all providers by importing them.
 * Import this module to ensure all providers are registered with the capability registry.
 */
// Import capability definitions (ensures capabilities are defined before providers register)
import "../capability/context-file";
import "../capability/instruction";
import "../capability/mcp";
import "../capability/prompt";
import "../capability/rule";
import "../capability/settings";
import "../capability/skill";
import "../capability/slash-command";
import "../capability/ssh";
import "../capability/system-prompt";
// Import providers (each registers itself on import)
import "./agents-md";
import "./claude-md";
import "./custom-context-files";
import "./builtin";
import "./builtin-defaults";
import "./claude";
import "./agents";
import "./codex";
import "./opencode";
import "./mcp-json";
import "./skillshare";
import "./ssh";
import "./ssh-config";

// Re-export the main API from capability registry
export {
	cacheStats,
	// Provider management
	disableProvider,
	enableProvider,
	getAllCapabilitiesInfo,
	getAllProvidersInfo,
	// Introspection
	getCapability,
	getCapabilityInfo,
	getDisabledProviders,
	getProviderInfo,
	// Initialization
	initializeWithSettings,
	invalidate,
	isProviderEnabled,
	listCapabilities,
	// Loading API
	loadCapability,
	// Cache management
	reset,
	resetCapabilityForTests,
	setDisabledProviders,
} from "../capability";
export type { ContextFile } from "../capability/context-file";
export type { Instruction } from "../capability/instruction";
// Re-export capability item types
export type { MCPServer } from "../capability/mcp";
export type { Prompt } from "../capability/prompt";
export type { Rule, RuleFrontmatter } from "../capability/rule";
export type { Settings } from "../capability/settings";
export type { Skill, SkillFrontmatter } from "../capability/skill";
export type { SlashCommand } from "../capability/slash-command";
export type { SSHHost } from "../capability/ssh";
export type { SystemPrompt } from "../capability/system-prompt";
// Re-export types
export type * from "../capability/types";
