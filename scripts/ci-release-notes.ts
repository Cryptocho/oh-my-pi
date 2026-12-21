#!/usr/bin/env bun

const tagInput = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? "";
if (!tagInput) {
	console.error("Error: version not provided. Pass as argv (e.g. `v15.4.3`) or set GITHUB_REF_NAME.");
	process.exit(1);
}

const version = tagInput.replace(/^v/, "").trim();
const outputPath = process.argv[3] ?? "release-notes.md";

if (/^\d+\.\d+\.\d+-canary\.\d+$/.test(version)) {
	const upcomingVersion = version.replace(/-canary\.\d+$/, "");
	await Bun.write(
		outputPath,
		`This is a canary prerelease of ${upcomingVersion}. Install it with \`omp update --canary\`.\n`,
	);
	console.log(`Wrote canary release notes to ${outputPath}.`);
} else {
	await Bun.write(outputPath, `Release v${version}\n`);
	console.log(`Wrote release notes to ${outputPath} (version ${version}).`);
}
