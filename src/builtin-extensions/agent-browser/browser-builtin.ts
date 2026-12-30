import { resolve } from "node:path";
import type { CliCommandDefinition } from "../../core/extensions/types.js";
import type { ToolCallIntent } from "../../core/intent/types.js";
import { splitShellWords } from "../../core/exec/shell-words.js";
import { chromeFor, lookupBrowserRef, pairChrome, resetChrome } from "../../core/browser/chrome.js";
import { isBrowserTarget, parseBrowserTarget } from "../../core/browser/locators.js";
import { SettingsManager } from "../../core/config/settings-manager.js";
import { isDestructiveName, SECRET_NAME_KEY } from "../agent-desktop/policy.js";
import { peekSecret, stashSecret } from "../agent-desktop/secrets.js";

const READ_ONLY_COMMANDS = new Set([
	"help", "status", "tabs", "snapshot", "screenshot", "console", "network", "downloads",
	"wait", "get", "extract", "label", "indicator", "handoff", "viewport", "pdf",
]);

const COMMANDS = new Set([
	"connect", "disconnect", "status", "tabs", "use", "open", "goto", "close",
	"back", "forward", "reload", "snapshot", "click", "dblclick", "right-click",
	"hover", "focus", "check", "uncheck", "drag", "mouse", "type", "select",
	"upload", "key", "scroll", "get", "extract", "fetch", "screenshot", "pdf",
	"viewport", "storage", "cookies", "permission", "wait", "console", "network",
	"dialog", "downloads", "label", "indicator", "handoff", "eval", "run",
]);

const MAX_RUN_STEPS = 20;

const help = `_browser — control the user's Chrome via native remote debugging (CDP)
Targets (<target>) accept: @eN (snapshot ref), css=<sel>, text=<str>, role=<role>[name="..."]

Prefer _browser goto <url> to reuse the active tab. Use _browser open <url> for a new tab.
Use _browser snapshot -i or --query on large pages, then act on @eN refs.
Destructive actions, mutating fetch/storage/cookies, upload, and eval require approval.

Connection & Branding:
  connect [chrome|ws://...|http://127.0.0.1:9222|9222] [--title "..."] [--no-indicator]
  disconnect | status                release or check connection
  label <title> | label --clear      set custom "🍕 Pizza · <title>" banner & Chrome tab title
  indicator [on|off|status] [--no-tab-title]  toggle in-browser Pizza HUD overlay
  handoff [reason]                   highlight browser in amber ("Your turn") for login/2FA

Tabs & Navigation:
  tabs | use tN | close [tN] [--force]  list / activate / close tabs ([user] tabs protected)
  goto <url> | open <url>            navigate current tab / open new [agent] tab
  back | forward | reload [--ignore-cache]

Observe & Extract:
  snapshot [-i] [--query text] [--selector css] [--text] [--full] [--max-lines N]
  get <target> [--prop text|value|href|html|outer-html|box|attrs|attr:<name>]
  extract [links|tables|text|meta] [--selector css]
  screenshot [--full] [--ref <target>] [--jpeg] [--quality N] [--max-edge N] [--with-overlay]
  pdf [outputPath]                   save current page as PDF

Interact:
  click | dblclick | right-click | hover | focus | check | uncheck <target>
  type <target> <text> [--append] [--submit] [--secret]  (also supports <<EOF heredoc)
  select <target> <value-or-label>   choose option in <select>
  drag <fromTarget> <toTarget>       drag and drop between two elements
  mouse click <x> <y> [--button left|right|middle] [--double] | move <x> <y> | wheel <x> <y> <dx> <dy> | drag <x1> <y1> <x2> <y2>
  scroll [<target>] [up|down|left|right] [px]
  key <chord>                        Enter, Tab, Escape, ControlOrMeta+A, Shift+Tab, …
  upload <target> <file1> [file2...] attach local file(s) (requires approval)

Wait, Network, State & Batch:
  wait [--url sub] [--text sub] [--gone sub] [--selector css] [--hidden css] [--network-idle] [--ms N]
  fetch <url> [--method GET|POST|...] [--header K:V] [--body JSON]  in-page authenticated fetch
  console [--clear] [--all] [--errors] | network [--clear] [--all] [--errors]
  dialog [accept [text]|dismiss] | downloads
  viewport <width> <height> [--mobile] | viewport reset
  storage <local|session> [list|get <k>|set <k> <v>|remove <k>|clear]
  cookies [list|clear] | permission <name> <granted|denied|prompt>
  eval <js>                          evaluate JS in page (requires approval)
  run <<EOF                          run multiple _browser steps in one turn (stops on error)`;

export interface BrowserParsedStep {
	subcommand: string;
	args: string[];
	flags: Record<string, string>;
	secretRef?: number;
	targetName?: string;
	targetRole?: string;
	steps?: BrowserParsedStep[];
}

let activeBrowserSession: string | undefined;

export function setActiveBrowserSession(sessionId: string | undefined): void {
	activeBrowserSession = sessionId;
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: undefined };
}

function lookupTargetMetadata(rawTarget: string | undefined): { name?: string; role?: string } {
	if (!rawTarget) return {};
	const parsed = parseBrowserTarget(rawTarget);
	if (!parsed) return {};
	if (parsed.kind === "ref") {
		if (!activeBrowserSession) return {};
		const ref = lookupBrowserRef(activeBrowserSession, parsed.ref);
		return ref ? { name: ref.name, role: ref.role } : {};
	}
	if (parsed.kind === "text") return { name: parsed.text };
	if (parsed.kind === "role") return { role: parsed.role, name: parsed.name };
	return { name: parsed.selector };
}

function quoteWord(word: string): string {
	if (word === "") return "''";
	if (/[\s'"\\$`|&;<>(){}]/.test(word)) return `'${word.replace(/'/g, `'\\''`)}'`;
	return word;
}

function isNumberToken(tok: string | undefined): boolean {
	return Boolean(tok !== undefined && /^-?\d+(?:\.\d+)?$/.test(tok));
}

function parseSingleStep(rawTokens: string[], heredoc?: string, allowRun = true): BrowserParsedStep {
	const [action, ...rest] = rawTokens;
	if (!action || action === "help" || action === "--help" || action === "-h" || rest.includes("--help") || rest.includes("-h")) {
		return { subcommand: "help", args: [], flags: {} };
	}
	if (!COMMANDS.has(action)) throw new Error(help);
	if (action === "run" && !allowRun) {
		throw new Error("_browser run cannot be nested inside run");
	}
	const args = [...rest];
	const flags: Record<string, string> = {};
	let secretRef: number | undefined;

	if (action === "run") {
		const script = heredoc ?? args.join("\n");
		const lines = script
			.split(/\r?\n/)
			.map(l => l.trim())
			.filter(l => l.length > 0 && !l.startsWith("#"));
		if (!lines.length) throw new Error("_browser run requires at least one step (use <<EOF heredoc)");
		if (lines.length > MAX_RUN_STEPS) throw new Error(`_browser run supports at most ${MAX_RUN_STEPS} steps per call`);
		const steps = lines.map((line) => {
			const words = splitShellWords(line);
			const normalized = words[0] === "_browser" ? words.slice(1) : words;
			return parseSingleStep(normalized, undefined, false);
		});
		return { subcommand: "run", args: [], flags, steps };
	}

	if (action === "connect") {
		let target = "chrome";
		let hasTarget = false;
		for (let i = 0; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "--port" && /^\d+$/.test(args[i + 1] ?? "")) {
				target = args[++i]!;
				hasTarget = true;
			} else if (tok === "--title" && args[i + 1] !== undefined) {
				flags.title = args[++i]!;
			} else if (tok.startsWith("--title=")) {
				flags.title = tok.slice("--title=".length);
			} else if (tok === "--no-indicator") {
				flags.noIndicator = "1";
			} else if (!hasTarget && (tok === "chrome" || /^(wss?|https?):\/\//i.test(tok) || /^\d+$/.test(tok))) {
				target = tok;
				hasTarget = true;
			} else {
				throw new Error(help);
			}
		}
		return { subcommand: "connect", args: [target], flags };
	}

	if (action === "label") {
		if (args.length === 1 && args[0] === "--clear") {
			return { subcommand: "label", args: [], flags: { clear: "1" } };
		}
		if (!args.length) throw new Error(help);
		return { subcommand: "label", args, flags };
	}

	if (action === "indicator") {
		const positional: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "--no-tab-title") flags.noTabTitle = "1";
			else if (tok === "--title" && args[i + 1] !== undefined) flags.title = args[++i]!;
			else if (tok.startsWith("--title=")) flags.title = tok.slice("--title=".length);
			else if (["on", "off", "status"].includes(tok.toLowerCase()) && positional.length === 0) positional.push(tok.toLowerCase());
			else throw new Error(help);
		}
		return { subcommand: "indicator", args: positional, flags };
	}

	if (action === "handoff") {
		return { subcommand: "handoff", args, flags };
	}

	if (action === "snapshot") {
		const remaining: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "-i" || tok === "--interactive" || tok === "--interactive-only") flags.interactive = "1";
			else if (tok === "--full") flags.full = "1";
			else if (tok === "--text") flags.text = "1";
			else if (tok === "--query" && args[i + 1]) flags.query = args[++i]!;
			else if (tok.startsWith("--query=")) flags.query = tok.slice("--query=".length);
			else if (tok === "--selector" && args[i + 1]) flags.selector = args[++i]!;
			else if (tok.startsWith("--selector=")) flags.selector = tok.slice("--selector=".length);
			else if (tok === "--max-lines" && /^\d+$/.test(args[i + 1] ?? "")) flags.maxLines = args[++i]!;
			else if (tok.startsWith("--max-lines=") && /^\d+$/.test(tok.slice("--max-lines=".length))) flags.maxLines = tok.slice("--max-lines=".length);
			else remaining.push(tok);
		}
		if (remaining.length) throw new Error(help);
		return { subcommand: action, args: [], flags };
	}

	if (action === "screenshot") {
		for (let i = 0; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "--full" || tok === "--full-page") flags.full = "1";
			else if (tok === "--jpeg" || tok === "--jpg") flags.jpeg = "1";
			else if (tok === "--with-overlay" || tok === "--with-indicator") flags.withOverlay = "1";
			else if (tok === "--ref" && isBrowserTarget(args[i + 1])) flags.ref = args[++i]!;
			else if (tok.startsWith("--ref=") && isBrowserTarget(tok.slice("--ref=".length))) flags.ref = tok.slice("--ref=".length);
			else if (tok === "--quality" && /^\d+$/.test(args[i + 1] ?? "")) { flags.quality = args[++i]!; flags.jpeg = "1"; }
			else if (tok.startsWith("--quality=") && /^\d+$/.test(tok.slice("--quality=".length))) { flags.quality = tok.slice("--quality=".length); flags.jpeg = "1"; }
			else if (tok === "--max-edge" && /^\d+$/.test(args[i + 1] ?? "")) flags.maxEdge = args[++i]!;
			else if (tok.startsWith("--max-edge=") && /^\d+$/.test(tok.slice("--max-edge=".length))) flags.maxEdge = tok.slice("--max-edge=".length);
			else throw new Error(help);
		}
		return { subcommand: action, args: [], flags };
	}

	if (action === "wait") {
		while (args.length) {
			const flag = args.shift();
			if (flag === "--network-idle") {
				flags.networkIdle = "1";
				continue;
			}
			const value = args.shift();
			if ((flag !== "--url" && flag !== "--ms" && flag !== "--text" && flag !== "--gone" && flag !== "--selector" && flag !== "--hidden") || !value) {
				throw new Error(help);
			}
			flags[flag.slice(2)] = value;
		}
		if (!flags.url && !flags.ms && !flags.text && !flags.gone && !flags.selector && !flags.hidden && !flags.networkIdle) {
			throw new Error(help);
		}
		return { subcommand: action, args: [], flags };
	}

	if (action === "click" || action === "dblclick" || action === "right-click" || action === "hover" || action === "focus" || action === "check" || action === "uncheck") {
		if (!isBrowserTarget(args[0]) || args.length !== 1) throw new Error(help);
		const meta = lookupTargetMetadata(args[0]);
		return { subcommand: action, args, flags, targetName: meta.name, targetRole: meta.role };
	}

	if (action === "drag") {
		if (args.length !== 2 || !isBrowserTarget(args[0]) || !isBrowserTarget(args[1])) throw new Error(help);
		return { subcommand: action, args, flags };
	}

	if (action === "mouse") {
		const verb = (args[0] ?? "").toLowerCase();
		if (verb === "click") {
			if (!isNumberToken(args[1]) || !isNumberToken(args[2])) throw new Error(help);
			for (let i = 3; i < args.length; i++) {
				const tok = args[i]!;
				if (tok === "--double") flags.double = "1";
				else if (tok === "--button" && ["left", "right", "middle"].includes(args[i + 1] ?? "")) flags.button = args[++i]!;
				else if (tok.startsWith("--button=") && ["left", "right", "middle"].includes(tok.slice("--button=".length))) flags.button = tok.slice("--button=".length);
				else throw new Error(help);
			}
			return { subcommand: "mouse", args: ["click", args[1]!, args[2]!], flags };
		}
		if (verb === "move") {
			if (args.length !== 3 || !isNumberToken(args[1]) || !isNumberToken(args[2])) throw new Error(help);
			return { subcommand: "mouse", args: ["move", args[1]!, args[2]!], flags };
		}
		if (verb === "wheel") {
			if (args.length !== 5 || !isNumberToken(args[1]) || !isNumberToken(args[2]) || !isNumberToken(args[3]) || !isNumberToken(args[4])) throw new Error(help);
			return { subcommand: "mouse", args: ["wheel", args[1]!, args[2]!, args[3]!, args[4]!], flags };
		}
		if (verb === "drag") {
			if (args.length !== 5 || !isNumberToken(args[1]) || !isNumberToken(args[2]) || !isNumberToken(args[3]) || !isNumberToken(args[4])) throw new Error(help);
			return { subcommand: "mouse", args: ["drag", args[1]!, args[2]!, args[3]!, args[4]!], flags };
		}
		throw new Error(help);
	}

	if (action === "get") {
		if (!isBrowserTarget(args[0])) throw new Error(help);
		for (let i = 1; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "--prop" && args[i + 1]) flags.prop = args[++i]!;
			else if (tok.startsWith("--prop=")) flags.prop = tok.slice("--prop=".length);
			else throw new Error(help);
		}
		return { subcommand: "get", args: [args[0]!], flags };
	}

	if (action === "extract") {
		let kind = "text";
		let hasKind = false;
		for (let i = 0; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "--selector" && args[i + 1]) flags.selector = args[++i]!;
			else if (tok.startsWith("--selector=")) flags.selector = tok.slice("--selector=".length);
			else if (!hasKind && ["links", "tables", "text", "meta"].includes(tok.toLowerCase())) {
				kind = tok.toLowerCase();
				hasKind = true;
			} else {
				throw new Error(help);
			}
		}
		return { subcommand: "extract", args: [kind], flags };
	}

	if (action === "fetch") {
		let url: string | undefined;
		const headers: Record<string, string> = {};
		for (let i = 0; i < args.length; i++) {
			const tok = args[i]!;
			if ((tok === "--method" || tok === "-X") && args[i + 1]) flags.method = args[++i]!.toUpperCase();
			else if (tok.startsWith("--method=")) flags.method = tok.slice("--method=".length).toUpperCase();
			else if ((tok === "--header" || tok === "-H") && args[i + 1]) {
				const raw = args[++i]!;
				const idx = raw.indexOf(":");
				if (idx <= 0) throw new Error("Header must be Key:Value");
				headers[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
			} else if (tok === "--body" && args[i + 1] !== undefined) flags.body = args[++i]!;
			else if (tok.startsWith("--body=")) flags.body = tok.slice("--body=".length);
			else if (!url && (/^https?:\/\//i.test(tok) || tok.startsWith("/"))) url = tok;
			else throw new Error(help);
		}
		if (!url) throw new Error(help);
		if (heredoc !== undefined && flags.body === undefined) flags.body = heredoc;
		if (Object.keys(headers).length) flags.headers = JSON.stringify(headers);
		return { subcommand: "fetch", args: [url], flags };
	}

	if (action === "viewport") {
		if (args.length === 1 && args[0] === "reset") {
			return { subcommand: "viewport", args: ["reset"], flags };
		}
		if (!/^\d+$/.test(args[0] ?? "") || !/^\d+$/.test(args[1] ?? "")) throw new Error(help);
		for (let i = 2; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "--mobile") flags.mobile = "1";
			else if (tok === "--scale" && isNumberToken(args[i + 1])) flags.scale = args[++i]!;
			else if (tok.startsWith("--scale=") && isNumberToken(tok.slice("--scale=".length))) flags.scale = tok.slice("--scale=".length);
			else throw new Error(help);
		}
		return { subcommand: "viewport", args: [args[0]!, args[1]!], flags };
	}

	if (action === "pdf") {
		if (args.length > 1) throw new Error(help);
		return { subcommand: "pdf", args, flags };
	}

	if (action === "storage") {
		const scope = (args[0] ?? "").toLowerCase();
		if (scope !== "local" && scope !== "session") throw new Error(help);
		const op = (args[1] ?? "list").toLowerCase();
		if (!["list", "get", "set", "remove", "clear"].includes(op)) throw new Error(help);
		if ((op === "get" || op === "remove") && args.length !== 3) throw new Error(help);
		if (op === "set" && args.length < 4) throw new Error(help);
		if ((op === "list" || op === "clear") && args.length > 2) throw new Error(help);
		return { subcommand: "storage", args: [scope, op, ...args.slice(2)], flags };
	}

	if (action === "cookies") {
		const op = (args[0] ?? "list").toLowerCase();
		if (!["list", "clear"].includes(op) || args.length > 1) throw new Error(help);
		return { subcommand: "cookies", args: [op], flags };
	}

	if (action === "permission") {
		if (args.length !== 2 || !["granted", "denied", "prompt"].includes(args[1]!.toLowerCase())) throw new Error(help);
		return { subcommand: "permission", args: [args[0]!, args[1]!.toLowerCase()], flags };
	}

	if (action === "type") {
		const target = args[0];
		if (!isBrowserTarget(target)) throw new Error(help);
		const words: string[] = [];
		for (let i = 1; i < args.length; i++) {
			const tok = args[i]!;
			if (tok === "--append") flags.append = "1";
			else if (tok === "--submit") flags.submit = "1";
			else if (tok === "--secret") flags.secret = "1";
			else if (tok === "--secret-ref" && /^\d+$/.test(args[i + 1] ?? "")) secretRef = Number(args[++i]!);
			else if (tok.startsWith("--secret-ref=") && /^\d+$/.test(tok.slice("--secret-ref=".length))) secretRef = Number(tok.slice("--secret-ref=".length));
			else words.push(tok);
		}
		const meta = lookupTargetMetadata(target);
		if (secretRef === undefined && words.length === 0 && heredoc === undefined) throw new Error(help);
		const isSecret = Boolean(flags.secret) || Boolean(meta.name && SECRET_NAME_KEY.test(meta.name));
		if (secretRef === undefined && isSecret) {
			const rawText = heredoc ?? words.join(" ");
			secretRef = stashSecret(rawText);
			return { subcommand: action, args: [target!], flags, secretRef, targetName: meta.name, targetRole: meta.role };
		}
		return {
			subcommand: action,
			args: heredoc !== undefined && words.length === 0 ? [target!, heredoc] : [target!, ...words],
			flags,
			secretRef,
			targetName: meta.name,
			targetRole: meta.role,
		};
	}

	if (action === "select") {
		if (!isBrowserTarget(args[0]) || args.length < 2) throw new Error(help);
		const meta = lookupTargetMetadata(args[0]);
		return { subcommand: action, args, flags, targetName: meta.name, targetRole: meta.role };
	}

	if (action === "upload") {
		if (!isBrowserTarget(args[0]) || args.length < 2) throw new Error(help);
		const meta = lookupTargetMetadata(args[0]);
		return { subcommand: action, args, flags, targetName: meta.name, targetRole: meta.role };
	}

	if (action === "use") {
		if (!/^t\d+$/.test(args[0] ?? "") || args.length !== 1) throw new Error(help);
		return { subcommand: action, args, flags };
	}

	if (action === "close") {
		const positional: string[] = [];
		for (const tok of args) {
			if (tok === "--force") flags.force = "1";
			else if (/^t\d+$/.test(tok) && positional.length === 0) positional.push(tok);
			else throw new Error(help);
		}
		return { subcommand: action, args: positional, flags };
	}

	if (action === "reload") {
		if (args.length === 1 && args[0] === "--ignore-cache") flags.ignoreCache = "1";
		else if (args.length) throw new Error(help);
		return { subcommand: action, args: [], flags };
	}

	if (action === "scroll") {
		let idx = 0;
		const outArgs: string[] = [];
		if (args[0] && isBrowserTarget(args[0])) {
			outArgs.push(args[0]);
			idx = 1;
		}
		const restScroll = args.slice(idx);
		if (restScroll.length > 2) throw new Error(help);
		if (restScroll[0] && !["up", "down", "left", "right"].includes(restScroll[0])) throw new Error(help);
		if (restScroll[1] && !/^\d+$/.test(restScroll[1])) throw new Error(help);
		outArgs.push(...restScroll);
		return { subcommand: action, args: outArgs, flags };
	}

	if (action === "open" || action === "goto") {
		if (args.length !== 1 || !/^https?:\/\//i.test(args[0] ?? "")) throw new Error(help);
		return { subcommand: action, args, flags };
	}

	if (action === "key") {
		if (!args.length) throw new Error(help);
		return { subcommand: action, args, flags };
	}

	if (action === "eval") {
		const expr = heredoc ?? args.join(" ");
		if (!expr.trim()) throw new Error(help);
		return { subcommand: action, args: [expr], flags };
	}

	if (action === "console" || action === "network") {
		for (const tok of args) {
			if (tok === "--clear") flags.clear = "1";
			else if (tok === "--all") flags.all = "1";
			else if (tok === "--errors") flags.errors = "1";
			else throw new Error(help);
		}
		return { subcommand: action, args: [], flags };
	}

	if (action === "dialog") {
		if (args.length && !["accept", "dismiss"].includes(args[0] ?? "")) throw new Error(help);
		if (args[0] === "dismiss" && args.length !== 1) throw new Error(help);
		return { subcommand: action, args, flags };
	}

	if (args.length) throw new Error(help);
	return { subcommand: action, args: [], flags };
}

function isStepReadOnly(step: BrowserParsedStep): boolean {
	if (READ_ONLY_COMMANDS.has(step.subcommand)) return true;
	if (step.subcommand === "fetch") {
		const method = (step.flags.method ?? "GET").toUpperCase();
		return method === "GET" || method === "HEAD";
	}
	if (step.subcommand === "cookies") return (step.args[0] ?? "list") === "list";
	if (step.subcommand === "storage") {
		const op = step.args[1] ?? "list";
		return op === "list" || op === "get";
	}
	if (step.subcommand === "run" && step.steps) {
		return step.steps.every(isStepReadOnly);
	}
	return false;
}

function isStepDangerous(step: BrowserParsedStep): { dangerous: boolean; reason?: string } {
	if (step.subcommand === "eval") return { dangerous: true, reason: "eval executes arbitrary JavaScript in the page" };
	if (step.subcommand === "upload") return { dangerous: true, reason: "upload attaches local files to a web page" };
	if (step.subcommand === "close" && step.flags.force) return { dangerous: true, reason: "close --force closes a user-owned tab" };
	if (step.subcommand === "cookies" && step.args[0] === "clear") {
		return { dangerous: true, reason: "cookies clear deletes browser session cookies" };
	}
	if (step.subcommand === "storage" && ["set", "remove", "clear"].includes(step.args[1] ?? "")) {
		return { dangerous: true, reason: `storage ${step.args[0]} ${step.args[1]} mutates site storage` };
	}
	if (step.subcommand === "permission" && step.args[1] === "granted") {
		return { dangerous: true, reason: `granting browser permission "${step.args[0]}"` };
	}
	if (step.subcommand === "fetch") {
		const method = (step.flags.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "HEAD") {
			return { dangerous: true, reason: `in-page authenticated ${method} request` };
		}
	}
	if (
		step.targetName &&
		isDestructiveName(step.targetName) &&
		(["click", "dblclick", "select", "check", "uncheck"].includes(step.subcommand) ||
			(step.subcommand === "type" && step.flags.submit))
	) {
		return { dangerous: true, reason: `${step.subcommand} on "${step.targetName}"` };
	}
	if (step.subcommand === "run" && step.steps) {
		for (const inner of step.steps) {
			const check = isStepDangerous(inner);
			if (check.dangerous) return check;
		}
	}
	return { dangerous: false };
}

export function classifyBrowserCommand(params: BrowserParsedStep): ToolCallIntent {
	const danger = isStepDangerous(params);
	const targetLabel = params.targetName ? ` on ${params.targetName}` : "";
	const description = `Browser ${params.subcommand}${targetLabel}`;
	if (danger.dangerous) {
		return {
			category: "shell_dangerous",
			forceApproval: true,
			description: `${description} needs confirmation (${danger.reason})`,
		};
	}
	if (isStepReadOnly(params)) {
		return { category: "shell_safe", description };
	}
	return { category: "shell_moderate", description };
}

/** Redact secret text in `_browser type` commands before logging to the EventStore. Idempotent. */
export function redactBrowserCommandLine(command: string): string {
	const trimmed = command.trim();
	if (!trimmed.startsWith("_browser ") || trimmed.includes("--secret-ref")) return command;
	const words = splitShellWords(trimmed);
	if (words[0] !== "_browser" || words[1] !== "type") return command;
	const target = words[2];
	if (!isBrowserTarget(target)) return command;
	const hasSecretFlag = words.includes("--secret");
	const meta = lookupTargetMetadata(target);
	const isSecretField = Boolean(meta.name && SECRET_NAME_KEY.test(meta.name));
	if (!hasSecretFlag && !isSecretField) return command;

	const keptFlags: string[] = [];
	const textWords: string[] = [];
	for (let i = 3; i < words.length; i++) {
		const w = words[i]!;
		if (w === "--append" || w === "--submit" || w === "--secret") keptFlags.push(w);
		else textWords.push(w);
	}
	if (!textWords.length) return command;
	const handle = stashSecret(textWords.join(" "));
	return ["_browser", "type", target!, ...keptFlags, "--secret-ref", String(handle)].map(quoteWord).join(" ");
}

export const browserBuiltinCommand: CliCommandDefinition<BrowserParsedStep> = {
	name: "_browser",
	usage: "_browser <connect|status|label|handoff|tabs|goto|snapshot|click|type|extract|fetch|run|...> [args]",
	description: "Control the user's Chrome via CDP. See _browser --help for actions and locators.",
	promptGuidelines: [
		"For web pages, check _browser status first. If disconnected, use _browser connect chrome. Prefer goto to reuse the tab, then snapshot and act on @eN refs.",
		"Use _browser handoff for login, 2FA or CAPTCHA. Destructive browser actions require approval.",
	],
	help,
	parseArguments(args, heredoc) {
		return parseSingleStep(args, heredoc, true);
	},
	classify: classifyBrowserCommand,
	async execute(_id, params, signal, _onUpdate, ctx) {
		const session = ctx.sessionManager.getSessionId();
		setActiveBrowserSession(session);
		const action = params.subcommand;
		const audit = (outcome: string, reason?: string) => {
			try {
				ctx.sessionManager.eventStore?.append({
					actor_id: "runtime",
					type: "BROWSER_ACTION",
					payload: { action, outcome, ...(reason ? { reason } : {}) },
					session_id: ctx.sessionManager.projection?.getDescriptor().session_id,
				});
			} catch { /* Do not retry a completed action on audit failure. */ }
		};

		const executeStep = async (
			step: BrowserParsedStep,
		): Promise<{ content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: undefined }> => {
			signal?.throwIfAborted();
			const sub = step.subcommand;
			if (sub === "help") {
				return text(help);
			}
			if (sub === "disconnect") {
				resetChrome(session);
				return text("Chrome disconnected");
			}
			if (sub === "connect") {
				return text(await pairChrome(session, step.args[0], {
					...(step.flags.title !== undefined ? { title: step.flags.title } : {}),
					...(step.flags.noIndicator ? { indicator: false } : {}),
				}));
			}
			const chrome = chromeFor(session);
			if (!chrome) {
				return text("Chrome not connected. Run _browser connect chrome; the user enables remote debugging at chrome://inspect/#remote-debugging and clicks Allow.");
			}
			if (sub === "status") return text(chrome.status());
			if (sub === "screenshot") {
				if (SettingsManager.create(ctx.cwd).getBlockImages()) return text("Screenshots disabled by settings");
				if (chrome.captureScreenshot) {
					const shot = await chrome.captureScreenshot(step.flags, signal);
					const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
						{ type: "image", data: shot.data, mimeType: shot.mimeType },
					];
					if (shot.note) content.push({ type: "text", text: shot.note });
					return { content, details: undefined };
				}
				const data = await chrome.request(sub, step.args, step.flags, signal);
				return { content: [{ type: "image", data, mimeType: "image/png" }], details: undefined };
			}

			let execArgs = step.args;
			if (sub === "type" && step.secretRef !== undefined) {
				const secret = peekSecret(step.secretRef);
				if (secret === undefined) {
					throw new Error("The typed secret is no longer available (secrets expire after 15 minutes). Re-issue the command.");
				}
				execArgs = [step.args[0]!, secret];
			} else if (sub === "upload") {
				execArgs = [step.args[0]!, ...step.args.slice(1).map(p => resolve(ctx.cwd, p))];
			} else if (sub === "pdf" && step.args[0]) {
				execArgs = [resolve(ctx.cwd, step.args[0])];
			}

			const out = await chrome.request(sub, execArgs, step.flags, signal);
			return text(out);
		};

		try {
			signal?.throwIfAborted();
			if (action === "run" && params.steps) {
				const outputs: string[] = [];
				let lastImage: { type: "image"; data: string; mimeType: string } | undefined;
				for (let i = 0; i < params.steps.length; i++) {
					const step = params.steps[i]!;
					try {
						const stepRes = await executeStep(step);
						const txtParts = stepRes.content.filter(c => c.type === "text").map(c => (c as { text: string }).text);
						const imgPart = stepRes.content.find(c => c.type === "image") as { type: "image"; data: string; mimeType: string } | undefined;
						if (imgPart) lastImage = imgPart;
						outputs.push(`[${i + 1}/${params.steps.length} ${step.subcommand}] ${txtParts.join("\n") || (imgPart ? "(image)" : "ok")}`);
					} catch (stepErr) {
						const msg = stepErr instanceof Error ? stepErr.message : String(stepErr);
						outputs.push(`[${i + 1}/${params.steps.length} ${step.subcommand}] FAILED: ${msg}`);
						audit("failed", msg.slice(0, 120));
						return text(`_browser run stopped at step ${i + 1}/${params.steps.length}:\n${outputs.join("\n")}`);
					}
				}
				audit("ok");
				const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
					{ type: "text", text: outputs.join("\n") },
				];
				if (lastImage) content.push(lastImage);
				return { content, details: undefined };
			}

			const res = await executeStep(params);
			audit("ok");
			return res;
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			audit("failed", msg.slice(0, 120));
			return text(`_browser ${action} failed: ${msg}`);
		}
	},
};
