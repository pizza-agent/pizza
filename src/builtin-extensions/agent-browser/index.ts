import { chromeFor, pairChrome, resetChrome } from "../../core/browser/chrome.js";
import type { ExtensionFactory } from "../../core/extensions/types.js";
import { registerCommandRedactor } from "../../core/tools/command-redaction.js";
import { browserBuiltinCommand, redactBrowserCommandLine, setActiveBrowserSession } from "./browser-builtin.js";

export const AGENT_BROWSER_EXTENSION_ID = "agent-browser";

let redactorRegistered = false;

export const createAgentBrowserExtension: ExtensionFactory = pizza => {
	if (!redactorRegistered) {
		redactorRegistered = true;
		registerCommandRedactor(redactBrowserCommandLine);
	}
	pizza.registerCliCommand(browserBuiltinCommand);
	pizza.on("session_start", (_event, ctx) => setActiveBrowserSession(ctx.sessionManager.getSessionId()));
	pizza.on("session_shutdown", (_event, ctx) => resetChrome(ctx.sessionManager.getSessionId()));
	pizza.registerCommand("browser", {
		description: "Chrome browser control: connect, status, label, disconnect",
		async handler(args, ctx) {
			const session = ctx.sessionManager.getSessionId();
			setActiveBrowserSession(session);
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const verb = parts[0] ?? "";
			const rest = parts.slice(1).join(" ");
			let message: string;
			switch (verb) {
				case "chrome": case "connect":
					message = await pairChrome(session, parts[1] || undefined);
					break;
				case "label": {
					const chrome = chromeFor(session);
					if (!chrome) {
						message = "Chrome not connected. Run /browser connect first.";
					} else {
						message = await chrome.request("label", rest ? [rest] : [], rest ? {} : { clear: "1" });
					}
					break;
				}
				case "disconnect": case "stop":
					resetChrome(session);
					message = "Chrome disconnected";
					break;
				case "status":
					message = chromeFor(session)?.status() ?? "Not connected. Run /browser connect after enabling remote debugging at chrome://inspect/#remote-debugging in Chrome.";
					break;
				default:
					message = "/browser connect [url|port] | label <title> | status | disconnect — uses Chrome native remote debugging (chrome://inspect/#remote-debugging).";
			}
			ctx.ui.notify(message, "info");
		},
	});
};
