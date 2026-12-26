/** Persisted edit/write diagnostic shape retained for historical transcript rendering. */
export interface FileDiagnosticsResult {
	/** Historical source name, if recorded. */
	server?: string;
	messages: string[];
	summary: string;
	errored: boolean;
	unreported?: string[];
	formatter?: FileFormatResult;
}

/** Historical edit/write formatter status values. */
export enum FileFormatResult {
	UNCHANGED = "unchanged",
	FORMATTED = "formatted",
	FAILED = "failed",
	UNSUPPORTED = "unsupported",
}
