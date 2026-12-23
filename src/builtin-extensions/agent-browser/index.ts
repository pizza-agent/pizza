import { chromeFor, pairChrome, resetChrome, stopChrome } from "../../core/browser/chrome.js";
import type { ExtensionFactory } from "../../core/extensions/types.js";
import { browserBuiltinCommand } from "./browser-builtin.js";

export const AGENT_BROWSER_EXTENSION_ID = "agent-browser";

const hint = `## Chrome browser control
Prefer _browser for web pages. It drives the user's real Chrome via native remote debugging (CDP). _desktop can also drive a browser window when _browser is not the right path.
Check _browser status first. If disconnected, run _browser connect chrome; the user must enable remote debugging at chrome://inspect/#remote-debugging once and click Allow in Chrome's authorization dialog. Never bypass a disconnect.
_browser snapshot gives an accessibility tree with [ref=eN] controls, including iframes. Use _browser click @e3, _browser type @e5 "text", _browser key Enter (or Tab, Escape, Control+A), scroll, or screenshot. Snapshot again after navigation — refs go stale.
_browser console and _browser network show page errors and requests. _browser dialog accept|dismiss handles the next alert/confirm/prompt. _browser downloads lists saved files.
_browser tabs / use tN switch tabs; _browser open <url> opens a new tab. _browser disconnect releases access.`;

export const createAgentBrowserExtension: ExtensionFactory = pizza => {
	pizza.registerCliCommand(browserBuiltinCommand);
	pizza.on("session_shutdown", (_event, ctx) => resetChrome(ctx.sessionManager.getSessionId()));
	pizza.on("before_agent_start", event => ({ systemPrompt: `${event.systemPrompt}\n\n${hint}` }));
	pizza.registerCommand("browser", {
		description: "Chrome browser control: connect, status, disconnect",
		async handler(args, ctx) {
			const session = ctx.sessionManager.getSessionId();
			let message: string;
			switch (args.trim()) {
				case "chrome": case "connect":
					message = await pairChrome(session);
					break;
				case "disconnect": case "stop":
					resetChrome(session);
					message = "Chrome disconnected";
					break;
				case "status":
					message = chromeFor(session)?.status() ?? "Not connected. Run /browser connect after enabling remote debugging at chrome://inspect/#remote-debugging in Chrome.";
					break;
				default:
					message = "/browser connect | status | disconnect — uses Chrome native remote debugging (chrome://inspect/#remote-debugging).";
			}
			ctx.ui.notify(message, "info");
		},
	});
};
