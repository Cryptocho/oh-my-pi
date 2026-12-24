import nativesNotices from "@oh-my-pi/pi-natives/THIRD-PARTY-NOTICES.txt" with { type: "text" };
import license from "../../LICENSE" with { type: "text" };
import forkLicense from "../../LICENSE-MITNC-1.0" with { type: "text" };
import licenseScope from "../../LICENSES.md" with { type: "text" };
import cliNotices from "../../THIRD-PARTY-NOTICES.txt" with { type: "text" };

/**
 * `omp --license` output: upstream and fork license terms, then notices for the embedded CLI and native addon.
 */
export function formatLicenseOutput(): string {
	const sections = [license, licenseScope, forkLicense, cliNotices, nativesNotices].map(text => text.trimEnd());
	return `OMP Licenses and Third-Party Notices\n\n${sections.join("\n\n")}\n`;
}
