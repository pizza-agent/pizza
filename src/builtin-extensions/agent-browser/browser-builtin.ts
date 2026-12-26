import type { CliCommandDefinition } from "../../core/extensions/types.js";
import { chromeFor, pairChrome, resetChrome } from "../../core/browser/chrome.js";
import { SettingsManager } from "../../core/config/settings-manager.js";

const commands = new Set([
	"connect", "disconnect", "status", "open", "snapshot", "click", "type", "key",
	"scroll", "screenshot", "tabs", "use", "wait", "console", "network", "dialog", "downloads",
]);
const help = `_browser — control the user's Chrome via native remote debugging
  connect chrome             connect (click Allow in Chrome's dialog)
  disconnect | status        release or check the connection
  tabs | use tN              list / activate tabs
  open <url>                 open a new tab at an absolute HTTP(S) URL
  snapshot                   accessibility tree with [ref=eN] controls, including frames
  click @eN | type @eN text  snapshot again after navigation
  key <chord>                Enter, Tab, Escape, Control+A, …
  scroll [up|down] [amount]  scroll the page in pixels
  screenshot                 visible area as PNG
  wait [--url substring] [--ms milliseconds]  maximum 30 seconds
  console [--clear]          recent console messages and page exceptions
  network [--clear]          recent requests (method, status, URL)
  dialog [accept|dismiss]    last dialog; accept/dismiss applies to the next one
  downloads                  files saved from the current Chrome session

First-time setup: enable remote debugging at chrome://inspect/#remote-debugging
in the user's Chrome, then connect and click Allow in the authorization dialog.`;

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: undefined };
}

export const browserBuiltinCommand: CliCommandDefinition = {
	name: "_browser",
	usage: "_browser <connect|status|tabs|open|snapshot|click|type|...> [args]",
	description: "Control the user's Chrome via native remote debugging (tabs, snapshot, click, type, screenshot, console, network).",
	help,
	parseArguments([action, ...args]) {
		if (!commands.has(action)) throw new Error(help);
		const flags: Record<string, string> = {};
		if (action === "wait") {
			while (args.length) {
				const flag = args.shift();
				const value = args.shift();
				if ((flag !== "--url" && flag !== "--ms") || !value) throw new Error(help);
				flags[flag.slice(2)] = value;
			}
			if (!flags.url && !flags.ms) throw new Error(help);
		} else if (action === "type" || action === "click") {
			if (!/^@?e\d+$/.test(args[0]) || (action === "type" ? args.length < 2 : args.length !== 1)) throw new Error(help);
		} else if (action === "use") {
			if (!/^t\d+$/.test(args[0])) throw new Error(help);
		} else if (action === "scroll") {
			if (args.length > 2 || !["up", "down"].includes(args[0] ?? "down") || !/^\d+$/.test(args[1] ?? "600")) throw new Error(help);
		} else if (action === "open") {
			if (args.length !== 1 || !/^https?:\/\//i.test(args[0])) throw new Error(help);
		} else if (action === "key") {
			if (!args.length) throw new Error(help);
		} else if (action === "console" || action === "network") {
			if (args.length === 1 && args[0] === "--clear") flags.clear = "1";
			else if (args.length) throw new Error(help);
		} else if (action === "dialog") {
			if (args.length && !["accept", "dismiss"].includes(args[0] ?? "")) throw new Error(help);
			if (args[0] === "dismiss" && args.length !== 1) throw new Error(help);
		} else if (action === "connect" ? args.join(" ") !== "chrome" : args.length) {
			throw new Error(help);
		}
		return { subcommand: action, args, flags };
	},
	async execute(_id, params, signal, _onUpdate, ctx) {
		const session = ctx.sessionManager.getSessionId();
		const action = params.subcommand;
		const audit = (outcome: string) => {
			try {
				ctx.sessionManager.eventStore?.append({
					actor_id: "runtime", type: "BROWSER_ACTION", payload: { action, outcome },
					thread_id: ctx.sessionManager.projection?.getDescriptor().thread_id,
				});
			} catch { /* Do not retry a completed action on audit failure. */ }
		};
		try {
			signal?.throwIfAborted();
			if (action === "disconnect") {
				resetChrome(session);
				return text("Chrome disconnected");
			}
			if (action === "connect") {
				return text(await pairChrome(session));
			}
			const chrome = chromeFor(session);
			if (!chrome) return text("Chrome not connected. Run _browser connect chrome; the user enables remote debugging at chrome://inspect/#remote-debugging and clicks Allow.");
			if (action === "status") return text(chrome.status());
			if (action === "screenshot" && SettingsManager.create(ctx.cwd).getBlockImages()) return text("Screenshots disabled by settings");
			const result = await chrome.request(action, params.args, params.flags, signal);
			audit("ok");
			if (action === "screenshot") return { content: [{ type: "image", data: result, mimeType: "image/png" }], details: undefined };
			return text(result);
		} catch (error) {
			audit("failed");
			return text(`_browser ${action} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	},
};
