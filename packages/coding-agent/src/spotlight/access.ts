import type { Settings } from "../config/settings";
import { cfgSpotlightExperimentEnabled } from "./settings";

/** Whether Spotlight consumers are enabled; judge/offline restrictions are enforced by the judge role itself. */
export function spotlightAllowed(settings: Settings): boolean {
	return cfgSpotlightExperimentEnabled.get(settings);
}
