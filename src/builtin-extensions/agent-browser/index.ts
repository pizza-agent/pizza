import { chromeFor, pairChrome, resetChrome } from "../../core/browser/chrome.js";
import type { ExtensionFactory } from "../../core/extensions/types.js";
import { registerCommandRedactor } from "../../core/tools/command-redaction.js";
import { browserBuiltinCommand, redactBrowserCommandLine, setActiveBrowserSession } from "./browser-builtin.js";

export const AGENT_BROWSER_EXTENSION_ID = "agent-browser";

let redactorRegistered = false;

const hint = `## Chrome browser control
Prefer _browser for web pages. It drives the user's real Chrome via native remote debugging (CDP) and shows an in-browser "🍕 Pizza" HUD + tab title indicator on the active tab so the user always knows Pizza is in control.
Check _browser status first. If disconnected, run _browser connect chrome [--title "Task name"] (or pass a CDP URL/port like _browser connect 9222). Use _browser label "Task name" to customize the browser banner/tab title, _browser indicator on|off to toggle it, and _browser handoff "reason" when pausing for user login/2FA/CAPTCHA.
Prefer _browser goto <url> to reuse the active tab instead of leaving extra tabs with _browser open <url>; [user] tabs are protected on close.
_browser snapshot gives a deduplicated accessibility tree with [ref=eN] controls (including cross-origin iframes). Use -i, --query <text>, or --selector <css> on large pages, and _browser extract links|tables|text|meta or _browser get <target> --prop href|value|box for cheap structured reads.
Targets accept @eN, css=<selector>, text=<str>, or role=<role>[name="..."] — so multi-step flows work cleanly in one turn via \`_browser run <<EOF\`.
Actions: click, dblclick, right-click, hover, focus, check, uncheck, drag, mouse click/move/wheel/drag, type [--append|--submit], select, scroll [@eN], key ControlOrMeta+A, upload, fetch (in-page authenticated HTTP), wait [--url|--text|--gone|--selector|--hidden|--network-idle], screenshot [--full|--ref|--jpeg], pdf, viewport, storage, cookies, permission.
_browser console [--errors] and _browser network [--errors] inspect the active tab. _browser dialog accept|dismiss handles JS dialogs. Destructive actions, mutating fetch/storage/cookies, upload, and eval wait for runtime approval.`;

export const createAgentBrowserExtension: ExtensionFactory = pizza => {
	if (!redactorRegistered) {
		redactorRegistered = true;
		registerCommandRedactor(redactBrowserCommandLine);
	}
	pizza.registerCliCommand(browserBuiltinCommand);
	pizza.on("session_start", (_event, ctx) => setActiveBrowserSession(ctx.sessionManager.getSessionId()));
	pizza.on("session_shutdown", (_event, ctx) => resetChrome(ctx.sessionManager.getSessionId()));
	pizza.on("before_agent_start", event => ({ systemPrompt: `${event.systemPrompt}\n\n${hint}` }));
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
