import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { extensionTheme } from "../../ui/extensions/render-output";
import type { ExtensionUIContext } from "./types";

/** Build the inert UI context handed to a builtin when no UI is attached. */
export function createNoOpUIContext(): ExtensionUIContext {
	return {
		select: async (_title, _options, _dialogOptions) => undefined,
		confirm: async (_title, _message, _dialogOptions) => false,
		input: async (_title, _placeholder, _dialogOptions) => undefined,
		notify: () => {},
		onTerminalInput: () => () => {},
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		custom: async () => undefined as never,
		setEditorText: () => {},
		pasteToEditor: () => {},
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		get theme() {
			return extensionTheme(currentTheme());
		},
		getAllThemes: () => Promise.resolve([]),
		getTheme: () => Promise.resolve(undefined),
		setTheme: _theme => Promise.resolve({ success: false, error: "UI not available" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}
