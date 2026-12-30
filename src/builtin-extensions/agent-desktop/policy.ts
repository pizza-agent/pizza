/**
 * Pure policy for the agent-desktop execution layer.
 *
 * Pizza keeps the decisions: which commands exist, which ones need a fresh
 * snapshot, and which ones are irreversible. agent-desktop stays a CLI that
 * returns one JSON envelope.
 */

import type { ToolCallIntent } from "../../core/intent/types.js";
import { splitShellWords } from "../../core/exec/shell-words.js";
import { peekSecret, stashSecret } from "./secrets.js";

export const DESKTOP_COMMAND_NAME = "_desktop";

/** Commands that read or wait. They do not mark the current snapshot spent. */
const OBSERVATION = new Set([
	"snapshot",
	"find",
	"get",
	"is",
	"screenshot",
	"list-apps",
	"list-windows",
	"list-displays",
	"list-surfaces",
	"list-notifications",
	"status",
	"permissions",
	"version",
	"skills",
	"wait",
	"help",
	"invalidate",
	"clipboard-get",
]);

/**
 * Commands that change the desktop. After one of them succeeds, element refs
 * from the current snapshot are spent and must not be reused.
 */
const MUTATING = new Set([
	"click",
	"double-click",
	"triple-click",
	"right-click",
	"type",
	"set-value",
	"clear",
	"focus",
	"select",
	"toggle",
	"check",
	"uncheck",
	"expand",
	"collapse",
	"scroll",
	"scroll-to",
	"hover",
	"drag",
	"press",
	"mouse-move",
	"mouse-click",
	"mouse-wheel",
	"launch",
	"close-app",
	"focus-window",
	"resize-window",
	"move-window",
	"minimize",
	"maximize",
	"restore",
	"open-system-surface",
	"dismiss-notification",
	"dismiss-all-notifications",
	"notification-action",
	"clipboard-set",
	"clipboard-clear",
]);

/** Commands whose target is an element ref from the current snapshot. */
const ELEMENT_COMMANDS = new Set([
	"click",
	"double-click",
	"triple-click",
	"right-click",
	"type",
	"set-value",
	"clear",
	"focus",
	"select",
	"toggle",
	"check",
	"uncheck",
	"expand",
	"collapse",
	"scroll",
	"scroll-to",
	"hover",
	"drag",
	"get",
	"is",
	"wait",
]);

/** Refused outright. batch would skip per-command approval; held input fails closed upstream. */
const REJECTED = new Set([
	"batch",
	"session",
	"sandbox",
	"trace",
	"cursor-overlay",
	"key-down",
	"key-up",
	"mouse-down",
	"mouse-up",
]);

const SECRET_COMMANDS = new Set(["type", "set-value", "clipboard-set"]);

const NO_SESSION = new Set(["help", "permissions", "version", "skills", "status", "invalidate"]);

/** Flags Pizza owns. The model cannot point a command at another session or trace. */
const STRIPPED_FLAGS = new Set(["session", "agent-id", "trace", "trace-strict", "force"]);
const STRIPPED_BOOLEAN = new Set(["trace-strict", "force"]);

const DESTRUCTIVE_COMMANDS = new Set([
	"close-app",
	"dismiss-notification",
	"dismiss-all-notifications",
	"notification-action",
]);

const DESTRUCTIVE_KEYS = new Set([
	"return",
	"enter",
	"cmd+enter",
	"cmd+return",
	"ctrl+enter",
	"ctrl+return",
	"control+enter",
	"control+return",
	"cmdorctrl+enter",
	"cmdorctrl+return",
	"cmd+q",
	"ctrl+q",
	"control+q",
	"cmdorctrl+q",
	"alt+f4",
	"cmd+w",
	"ctrl+w",
	"control+w",
	"cmdorctrl+w",
	"cmd+delete",
	"ctrl+delete",
	"control+delete",
	"cmd+backspace",
	"ctrl+backspace",
	"control+backspace",
	"cmdorctrl+delete",
	"cmdorctrl+backspace",
]);

const DESTRUCTIVE_NAME =
	/\b(send|pay|paid|purchase|buy|checkout|delete|remove|erase|logout|log out|sign out|signout|transfer|subscribe|unsubscribe|deactivate)\b|place order|confirm payment|change password|delete account|close account|account settings/i;

const REF_RE = /@[A-Za-z0-9]+:e\d+/g;
const SINGLE_REF_RE = /^@[A-Za-z0-9]+:e\d+$/;

export interface DesktopDisplayOptions {
	/** Output raw structured JSON instead of compact indented tree text. */
	json?: boolean;
	/** Filter snapshot tree to elements matching substring + ancestors. */
	query?: string;
	/** Skip automatic post-action follow-up snapshot diff. */
	noObserve?: boolean;
	/** Force automatic post-action follow-up snapshot diff. */
	observe?: boolean;
	/** Include background helper processes in list-apps. */
	all?: boolean;
	/** Screenshot max edge in pixels (for inline image resizing). */
	maxEdge?: number;
	/** Screenshot JPEG quality (1-100). */
	quality?: number;
	/** Screenshot image format (`png` or `jpeg`). */
	format?: "png" | "jpeg";
	/** Allow re-grounding an already-acted ref from a recent snapshot when identity still matches. */
	reground?: boolean;
	/** Deferred target selector (`role:name` or `name`) resolved locally against a live snapshot/wait. */
	target?: string;
	/** Timeout in milliseconds when waiting for a deferred `--target` to appear. */
	targetTimeoutMs?: number;
	/** Optional maximum observation cache age in ms when talking to the desktop worker. */
	freshMs?: number;
}

export interface DesktopParams {
	subcommand: string;
	/** Arguments with secrets and stripped control flags removed. */
	args: string[];
	/** Handle for text held outside the event log. */
	secretRef?: number;
	/** Accessible names of the targeted refs, when this workspace has indexed them. */
	targetNames: string[];
	/** Pizza-level display/observation options stripped before invoking vendor CLI. */
	options?: DesktopDisplayOptions;
}

export interface RefFreshness {
	ok: boolean;
	code?: "STALE_REF";
	message?: string;
}

export function isObservation(subcommand: string): boolean {
	return OBSERVATION.has(subcommand);
}

export function isMutating(subcommand: string): boolean {
	return MUTATING.has(subcommand);
}

export function isElementCommand(subcommand: string): boolean {
	return ELEMENT_COMMANDS.has(subcommand);
}

export function needsDesktopSession(subcommand: string): boolean {
	return !NO_SESSION.has(subcommand);
}

export function isRejectedCommand(subcommand: string): boolean {
	return REJECTED.has(subcommand);
}

export function extractRefs(args: readonly string[]): string[] {
	const refs: string[] = [];
	for (const token of args) {
		const matches = token.match(REF_RE);
		if (matches) refs.push(...matches);
	}
	return refs;
}

export function snapshotIdOfRef(ref: string): string | undefined {
	const match = /^@([A-Za-z0-9]+):e\d+$/.exec(ref);
	return match?.[1];
}

export function isWebRole(role: string | undefined): boolean {
	if (!role) return false;
	return /webarea|axwebarea|^web$|^html$/i.test(role.trim());
}

export function isDestructiveName(name: string | undefined): boolean {
	if (!name) return false;
	return DESTRUCTIVE_NAME.test(name);
}

function flagValue(args: readonly string[], name: string): string | undefined {
	const exact = `--${name}`;
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === exact) return args[i + 1];
		if (token.startsWith(`${exact}=`)) return token.slice(exact.length + 1);
	}
	return undefined;
}

/** Carry a snapshot's surface onto a later ref action that does not repeat `--surface`. */
export function argsWithSurface(args: readonly string[], surface: string | undefined): string[] {
	if (!surface || flagValue(args, "surface")) return [...args];
	return [...args, "--surface", surface];
}

export function pressKey(args: readonly string[]): string | undefined {
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--") continue;
		if (token.startsWith("--")) {
			const name = token.slice(2).split("=")[0]!;
			if (!token.includes("=") && !STRIPPED_BOOLEAN.has(name) && name !== "headed" && name !== "verbose" && name !== "force") {
				i++;
			}
			continue;
		}
		positionals.push(token);
	}
	return positionals[0]?.toLowerCase();
}

export function classifyDesktopCommand(params: DesktopParams): ToolCallIntent {
	const sub = params.subcommand.toLowerCase();
	const target = params.targetNames.find((name) => name.trim() !== "");
	const description = target ? `Desktop ${sub} on ${target}` : `Desktop ${sub}`;
	if (isDestructiveAction(sub, params)) {
		return {
			category: "shell_dangerous",
			forceApproval: true,
			description: `${description} needs confirmation`,
		};
	}
	if (isObservation(sub)) {
		return { category: "shell_safe", description };
	}
	return { category: "shell_moderate", description };
}

export function isDestructiveAction(subcommand: string, params: Pick<DesktopParams, "args" | "targetNames">): boolean {
	if (DESTRUCTIVE_COMMANDS.has(subcommand)) return true;
	if (subcommand === "press") {
		const key = pressKey(params.args);
		if (key && DESTRUCTIVE_KEYS.has(key)) return true;
	}
	return params.targetNames.some((name) => isDestructiveName(name));
}

/**
 * Decide whether a ref may be used.
 *
 * `spent` means a mutating command already ran against this snapshot, so the
 * UI may have changed. Reads (`get`, `is`, `wait`) may still use it once.
 * Another mutation, or a ref from a different snapshot, is refused.
 */
export function checkRefFreshness(
	subcommand: string,
	args: readonly string[],
	binding: { snapshotId?: string; spent?: boolean; elements?: Record<string, { role?: string }> } | undefined,
): RefFreshness {
	const refs = extractRefs(args);
	const rooted = subcommand === "snapshot" || subcommand === "find" ? flagValue(args, "root") : undefined;
	const rootedRefs = rooted ? extractRefs([rooted]) : [];
	const allRefs = [...refs, ...rootedRefs];
	const needsRef = ELEMENT_COMMANDS.has(subcommand) || rootedRefs.length > 0;
	const blindMutation = (subcommand === "press" || subcommand.startsWith("mouse-")) && allRefs.length === 0;

	if (!needsRef && !blindMutation) return { ok: true };
	if (!binding?.snapshotId) {
		return {
			ok: false,
			code: "STALE_REF",
			message: "No snapshot for this workspace and thread. Run _desktop snapshot, then use the refs it returns.",
		};
	}
	for (const ref of allRefs) {
		const snapshotId = snapshotIdOfRef(ref);
		if (!snapshotId || snapshotId !== binding.snapshotId) {
			return {
				ok: false,
				code: "STALE_REF",
				message: `Ref ${ref} is not from the current snapshot (${binding.snapshotId}) for this thread. Run _desktop snapshot again and use the new refs.`,
			};
		}
	}
	if (binding.spent && isMutating(subcommand)) {
		return {
			ok: false,
			code: "STALE_REF",
			message: "The current snapshot was already used for an action. Run _desktop snapshot again before the next action.",
		};
	}
	return { ok: true };
}

export function stripOwnedFlags(args: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (!token.startsWith("--")) {
			out.push(token);
			continue;
		}
		const eq = token.indexOf("=");
		const name = token.slice(2, eq === -1 ? undefined : eq);
		if (!STRIPPED_FLAGS.has(name)) {
			out.push(token);
			continue;
		}
		if (eq === -1 && !STRIPPED_BOOLEAN.has(name)) i++;
	}
	return out;
}

function quoteWord(word: string): string {
	if (word === "") return "''";
	if (/[\s'"\\$`|&;<>(){}]/.test(word)) return `'${word.replace(/'/g, `'\\''`)}'`;
	return word;
}

/**
 * Pull typed text out of a type / set-value / clipboard-set invocation.
 * The returned args are safe to log. The text itself is only available
 * through the secret handle.
 */
export function consumeSecretArgs(
	subcommand: string,
	args: string[],
	heredoc?: string,
): { args: string[]; secretRef?: number } {
	if (!SECRET_COMMANDS.has(subcommand)) return { args: stripOwnedFlags(args) };
	const kept: string[] = [];
	let secret: string | undefined;
	let secretRef: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--secret-ref") {
			const id = Number(args[++i]);
			if (Number.isInteger(id)) secretRef = id;
			continue;
		}
		if (token.startsWith("--secret-ref=")) {
			const id = Number(token.slice("--secret-ref=".length));
			if (Number.isInteger(id)) secretRef = id;
			continue;
		}
		if (token === "--text" || token === "--value") {
			secret = args[++i] ?? "";
			continue;
		}
		if (token.startsWith("--text=") || token.startsWith("--value=")) {
			secret = token.slice(token.indexOf("=") + 1);
			continue;
		}
		kept.push(token);
	}
	if (heredoc !== undefined && secret === undefined && secretRef === undefined) secret = heredoc;
	if (secret === undefined && secretRef === undefined) {
		const stripped = stripOwnedFlags(kept);
		const positionals: string[] = [];
		const flags: string[] = [];
		for (let i = 0; i < stripped.length; i++) {
			const token = stripped[i]!;
			if (token.startsWith("--")) {
				flags.push(token);
				const name = token.slice(2).split("=")[0]!;
				const booleanFlag = token.includes("=") || name === "stdin" || name === "headed" || name === "verbose" || name === "image" || name === "file-url";
				if (!booleanFlag && name !== "image" && name !== "file-url" && !token.includes("=")) {
					const next = stripped[i + 1];
					if (next !== undefined && !next.startsWith("--")) {
						flags.push(next);
						i++;
					}
				}
				continue;
			}
			positionals.push(token);
		}
		if (subcommand === "clipboard-set") {
			if (positionals.length > 0 && !flags.some((flag) => flag === "--image" || flag.startsWith("--image=") || flag === "--file-url" || flag.startsWith("--file-url="))) {
				secret = positionals.join(" ");
				return { args: flags, secretRef: stashSecret(secret) };
			}
			return { args: stripOwnedFlags(kept) };
		}
		const ref = positionals.find((token) => token.startsWith("@"));
		const textParts = positionals.filter((token) => token !== ref);
		if (textParts.length > 0) {
			secret = textParts.join(" ");
			const rest = [...flags];
			if (ref) rest.unshift(ref);
			return { args: stripOwnedFlags(rest), secretRef: stashSecret(secret) };
		}
		return { args: stripOwnedFlags(kept) };
	}
	if (secret !== undefined && secretRef === undefined) secretRef = stashSecret(secret);
	return { args: stripOwnedFlags(kept), secretRef };
}

/** Replace secret text in a raw `_desktop` command before it is logged. Idempotent. */
export function redactDesktopCommandLine(command: string): string {
	const trimmed = command.trim();
	if (!trimmed.startsWith(`${DESKTOP_COMMAND_NAME} `) || trimmed.includes("--secret-ref")) return command;
	const heredoc = trimmed.match(/^(.*?)\s+<<\s*(['"]?)(\w+)\2\s*\n([\s\S]*)\n\3\s*$/);
	const prefix = heredoc ? (heredoc[1] ?? "").trim() : trimmed;
	const words = splitShellWords(prefix);
	if (words[0] !== DESKTOP_COMMAND_NAME) return command;
	const sub = (words[1] ?? "").toLowerCase();
	if (!SECRET_COMMANDS.has(sub)) return command;
	const consumed = consumeSecretArgs(sub, words.slice(2), heredoc?.[4]);
	if (consumed.secretRef === undefined) return command;
	return [...words.slice(0, 2), ...consumed.args, "--secret-ref", String(consumed.secretRef)].map(quoteWord).join(" ");
}

/** Expand cross-platform `cmdorctrl+...` key combos for the current OS. */
export function normalizeDesktopKeyArgs(subcommand: string, args: readonly string[], platform = process.platform): string[] {
	if (subcommand !== "press") return [...args];
	const mod = platform === "darwin" ? "cmd" : "ctrl";
	return args.map((token) => token.replace(/\bcmdorctrl\b/gi, mod));
}

/** Extract Pizza-only display/observation flags so they are not passed to agent-desktop. */
export function extractDisplayOptions(args: readonly string[]): { args: string[]; options: DesktopDisplayOptions } {
	const out: string[] = [];
	const options: DesktopDisplayOptions = {};
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--json") {
			options.json = true;
			continue;
		}
		if (token === "--no-observe" || token === "--no-snapshot") {
			options.noObserve = true;
			continue;
		}
		if (token === "--observe") {
			options.observe = true;
			continue;
		}
		if (token === "--reground") {
			options.reground = true;
			continue;
		}
		if (token === "--target") {
			options.target = args[++i] ?? "";
			continue;
		}
		if (token.startsWith("--target=")) {
			options.target = token.slice("--target=".length);
			continue;
		}
		if (token === "--target-timeout-ms") {
			const val = Number(args[++i]);
			if (Number.isFinite(val) && val > 0) options.targetTimeoutMs = Math.round(val);
			continue;
		}
		if (token.startsWith("--target-timeout-ms=")) {
			const val = Number(token.slice("--target-timeout-ms=".length));
			if (Number.isFinite(val) && val > 0) options.targetTimeoutMs = Math.round(val);
			continue;
		}
		if (token === "--fresh-ms") {
			const val = Number(args[++i]);
			if (Number.isFinite(val) && val >= 0) options.freshMs = Math.round(val);
			continue;
		}
		if (token.startsWith("--fresh-ms=")) {
			const val = Number(token.slice("--fresh-ms=".length));
			if (Number.isFinite(val) && val >= 0) options.freshMs = Math.round(val);
			continue;
		}
		if (token === "--all") {
			options.all = true;
			continue;
		}
		if (token === "--jpeg") {
			options.format = "jpeg";
			continue;
		}
		if (token === "--query") {
			options.query = args[++i] ?? "";
			continue;
		}
		if (token.startsWith("--query=")) {
			options.query = token.slice("--query=".length);
			continue;
		}
		if (token === "--max-edge") {
			const val = Number(args[++i]);
			if (Number.isFinite(val) && val > 0) options.maxEdge = Math.round(val);
			continue;
		}
		if (token.startsWith("--max-edge=")) {
			const val = Number(token.slice("--max-edge=".length));
			if (Number.isFinite(val) && val > 0) options.maxEdge = Math.round(val);
			continue;
		}
		if (token === "--quality") {
			const val = Number(args[++i]);
			if (Number.isFinite(val) && val >= 1 && val <= 100) options.quality = Math.round(val);
			continue;
		}
		if (token.startsWith("--quality=")) {
			const val = Number(token.slice("--quality=".length));
			if (Number.isFinite(val) && val >= 1 && val <= 100) options.quality = Math.round(val);
			continue;
		}
		if (token === "--format") {
			const fmt = (args[++i] ?? "").toLowerCase();
			if (fmt === "jpeg" || fmt === "jpg") options.format = "jpeg";
			else if (fmt === "png") options.format = "png";
			continue;
		}
		if (token.startsWith("--format=")) {
			const fmt = token.slice("--format=".length).toLowerCase();
			if (fmt === "jpeg" || fmt === "jpg") options.format = "jpeg";
			else if (fmt === "png") options.format = "png";
			continue;
		}
		out.push(token);
	}
	return { args: out, options };
}

function stripAppFlag(args: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--app") {
			i++;
			continue;
		}
		if (token.startsWith("--app=")) continue;
		out.push(token);
	}
	return out;
}

export interface TargetSpec {
	role?: string;
	name: string;
	raw: string;
}

/**
 * Parse a `--target` selector such as `"menuitem:Export"`, `"button:Search"`,
 * or `"Export"` into a structured target specification.
 */
export function parseTargetSpec(raw: string): TargetSpec | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const colonIdx = trimmed.indexOf(":");
	if (colonIdx > 0) {
		const rolePart = trimmed.slice(0, colonIdx).trim();
		const namePart = trimmed.slice(colonIdx + 1).trim();
		if (rolePart && !/\s/.test(rolePart) && namePart) {
			return { role: rolePart.toLowerCase(), name: namePart, raw: trimmed };
		}
	}
	return { name: trimmed, raw: trimmed };
}

export function parseDesktopInvocation(args: string[], heredoc?: string): DesktopParams {
	const first = args[0]?.toLowerCase();
	const subcommand = first && first !== "--help" && first !== "-h" ? first : "help";
	const rawRest = args.slice(subcommand === "help" ? 0 : 1);
	const { args: withoutDisplay, options } = extractDisplayOptions(rawRest);
	let effectiveArgs = withoutDisplay;
	// Models occasionally pass a qualified snapshot ref to `--target @s1:e1`
	// (sometimes alongside `--app`). Unwrap it transparently to a positional ref
	// so it takes the fast ref / local re-grounding path instead of timing out.
	if (options.target && SINGLE_REF_RE.test(options.target.trim())) {
		const unwrappedRef = options.target.trim();
		delete options.target;
		effectiveArgs = [unwrappedRef, ...(subcommand !== "wait" && ELEMENT_COMMANDS.has(subcommand) ? stripAppFlag(withoutDisplay) : withoutDisplay)];
	}
	const consumed = consumeSecretArgs(subcommand, effectiveArgs, heredoc);
	const target = options.target && parseTargetSpec(options.target);
	return {
		subcommand,
		args: normalizeDesktopKeyArgs(subcommand, consumed.args),
		secretRef: consumed.secretRef,
		targetNames: target ? [target.name] : [],
		options,
	};
}

export function secretText(secretRef: number | undefined): string | undefined {
	if (secretRef === undefined) return undefined;
	return peekSecret(secretRef);
}

export const SECRET_NAME_KEY = /password|token|cookie|authorization|secret|api[\s_-]?key/i;

const SECRET_KEY = SECRET_NAME_KEY;

/** Drop secrets, image bytes, and vendor-only bulk from an envelope before it is shown or stored. */
export function redactEnvelope(value: unknown, secret?: string): unknown {
	if (typeof value === "string") {
		if (secret && secret.length > 0 && value.includes(secret)) return value.split(secret).join("[redacted]");
		return value;
	}
	if (Array.isArray(value)) return value.map((item) => redactEnvelope(item, secret));
	if (!value || typeof value !== "object") return value;
	const source = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, inner] of Object.entries(source)) {
		if (key === "data" && typeof inner === "string" && inner.length > 256) continue;
		if (typeof inner === "string" && SECRET_KEY.test(key)) {
			out[key] = "[redacted]";
			continue;
		}
		out[key] = redactEnvelope(inner, secret);
	}
	if (typeof out.name === "string" && SECRET_KEY.test(out.name) && typeof out.value === "string") {
		out.value = "[redacted]";
	}
	return out;
}

export interface CompactElement {
	ref_id: string;
	role?: string;
	name?: string;
	value?: string;
}

export function collectElements(node: unknown, out: CompactElement[] = [], limit = 400): CompactElement[] {
	if (!node || out.length >= limit) return out;
	if (Array.isArray(node)) {
		for (const item of node) collectElements(item, out, limit);
		return out;
	}
	if (typeof node !== "object") return out;
	const record = node as Record<string, unknown>;
	if (typeof record.ref_id === "string") {
		const element: CompactElement = { ref_id: record.ref_id };
		if (typeof record.role === "string") element.role = record.role;
		if (typeof record.name === "string") element.name = record.name;
		if (typeof record.value === "string" && !isWebRole(element.role) && !SECRET_KEY.test(element.name ?? "") && !SECRET_KEY.test(element.role ?? "")) {
			element.value = record.value.length > 200 ? `${record.value.slice(0, 200)}…` : record.value;
		}
		out.push(element);
	}
	const children = record.children;
	if (Array.isArray(children)) {
		for (const child of children) collectElements(child, out, limit);
	}
	const matches = record.matches;
	if (Array.isArray(matches)) {
		for (const match of matches) collectElements(match, out, limit);
	}
	return out;
}

export function desktopError(command: string, code: string, message: string): string {
	return JSON.stringify({ ok: false, command, error: { code, message } }, null, 2);
}

export function platformCaveat(platform = process.platform): string | undefined {
	if (platform === "darwin") return undefined;
	if (platform === "win32") {
		return "Windows is not the primary path. agent-desktop uses UI Automation on Windows 10 1809+ in the signed-in interactive desktop. There is no Accessibility grant dialog; an elevated app cannot be driven from a lower-integrity terminal (UIPI). The binary is unsigned.";
	}
	if (platform === "linux") {
		return "Linux is not the primary path. agent-desktop uses AT-SPI on Ubuntu 24.04+ (glibc 2.35) inside the signed-in graphical session. There is no macOS-style permission dialog; an empty supported_surfaces list means the accessibility bus did not answer. Wayland pointer actions are limited.";
	}
	return `agent-desktop has no adapter for platform '${platform}'.`;
}
