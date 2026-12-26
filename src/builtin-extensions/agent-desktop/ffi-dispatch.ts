/**
 * Translate the vendor argv that cli-command emits into FFI calls.
 *
 * Only the envelope-producing hot path is handled in-process (status,
 * snapshot, ref actions). Anything unrecognized — list-*, find, get, is,
 * permissions, clipboard, screenshot, session, wait, open/close — returns
 * null and the worker falls back to spawning the agent-desktop CLI, so the
 * FFI surface can grow incrementally without breaking commands.
 */

import { type FfiAdapter, FFI_ACTION_KIND, buildAction } from "./ffi.js";
import type { DesktopRunResult } from "./runner.js";

const SURFACES: Record<string, number> = {
	window: 0,
	focused: 1,
	menu: 2,
	menubar: 3,
	sheet: 4,
	popover: 5,
	alert: 6,
	desktop: 7,
	taskbar: 8,
	"system-tray": 9,
	"quick-settings": 10,
	"notification-center": 11,
	toolbar: 12,
	dock: 13,
	spotlight: 14,
	"menu-bar-extras": 15,
	"system-tray-overflow": 16,
	"start-menu": 17,
	"action-center": 18,
};

const DIRECTIONS: Record<string, number> = { up: 0, down: 1, left: 2, right: 3 };

/** Action kinds whose only payload is an optional text field. */
const TEXT_ACTIONS = new Set(["type", "set-value", "select"]);
/** Action kinds with no payload beyond kind + ref. */
const PLAIN_ACTIONS = new Set([
	"click",
	"double-click",
	"right-click",
	"triple-click",
	"focus",
	"set-focus",
	"expand",
	"collapse",
	"toggle",
	"check",
	"uncheck",
	"clear",
	"hover",
	"scroll-to",
]);

/** Boolean flags that never consume the following token as a value. */
const BOOLEAN_FLAGS = new Set([
	"interactive-only",
	"compact",
	"skeleton",
	"headed",
	"force",
	"stdin",
	"verbose",
	"debug",
	"include-bounds",
	"force-electron-a11y",
	"all",
	"foreground",
]);

interface ParsedArgs {
	flags: Map<string, string | true>;
	positionals: string[];
}

function parseArgs(tokens: string[]): ParsedArgs {
	const flags = new Map<string, string | true>();
	const positionals: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "-i") {
			flags.set("interactive-only", true);
		} else if (token === "-w") {
			if (i + 1 < tokens.length) flags.set("wait-for", tokens[++i]);
			else flags.set("wait-for", true);
		} else if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			if (eq > 0) {
				flags.set(token.slice(2, eq), token.slice(eq + 1));
			} else {
				const name = token.slice(2);
				if (BOOLEAN_FLAGS.has(name)) {
					flags.set(name, true);
				} else if (i + 1 < tokens.length && !tokens[i + 1].startsWith("-")) {
					flags.set(name, tokens[++i]);
				} else {
					flags.set(name, true);
				}
			}
		} else {
			positionals.push(token);
		}
	}
	return { flags, positionals };
}

function ok(envelope: string): DesktopRunResult {
	return { code: 0, stdout: envelope, stderr: "" };
}

const RESULT_CODES: Record<number, string> = {
	[-1]: "PERM_DENIED",
	[-2]: "ELEMENT_NOT_FOUND",
	[-3]: "APP_NOT_FOUND",
	[-4]: "ACTION_FAILED",
	[-5]: "ACTION_NOT_SUPPORTED",
	[-6]: "STALE_REF",
	[-7]: "WINDOW_NOT_FOUND",
	[-8]: "PLATFORM_NOT_SUPPORTED",
	[-9]: "TIMEOUT",
	[-10]: "INVALID_ARGS",
	[-11]: "NOTIFICATION_NOT_FOUND",
	[-12]: "INTERNAL",
	[-13]: "SNAPSHOT_NOT_FOUND",
	[-14]: "POLICY_DENIED",
	[-15]: "AMBIGUOUS_TARGET",
	[-16]: "APP_UNRESPONSIVE",
	[-17]: "SANDBOX_NOT_FOUND",
};

/**
 * Observation commands cannot partially deliver and retrying them is always
 * safe. The vendor FFI error envelopes say unknown/unknown where the CLI
 * computes real values, so normalize the disposition for reads only.
 * Mutating ref actions keep the conservative vendor values.
 */
function normalizeReadEnvelope(raw: string): string {
	try {
		const parsed = JSON.parse(raw) as {
			ok?: boolean;
			error?: { disposition?: { delivery?: string; retry?: string } };
		};
		const disposition = parsed.error?.disposition;
		if (parsed.ok !== false || !disposition) return raw;
		if (disposition.delivery === "unknown") disposition.delivery = "not_delivered";
		if (disposition.retry === "unknown") disposition.retry = "safe";
		return JSON.stringify(parsed);
	} catch {
		return raw;
	}
}

function envelope(command: string, data: Record<string, unknown>): DesktopRunResult {
	return ok(JSON.stringify({ version: "2.6", ok: true, command, data }));
}

function fail(message: string): DesktopRunResult {
	return {
		code: 1,
		stdout: JSON.stringify({ ok: false, error: { code: "INTERNAL", message } }),
		stderr: "",
	};
}

function failFromRc(command: string, rc: number): DesktopRunResult {
	return {
		code: 1,
		stdout: JSON.stringify({
			version: "2.6",
			ok: false,
			command,
			error: { code: RESULT_CODES[rc] ?? "INTERNAL", message: `agent-desktop returned ${rc}` },
		}),
		stderr: "",
	};
}

/**
 * Returns null when the command is outside the FFI-covered subset — the
 * caller then runs it through the CLI. Session selection (`--session`) is
 * honored by the FFI adapter; the flag itself is consumed here.
 */
export function dispatchViaFfi(ffi: FfiAdapter, argv: string[], stdin?: string): DesktopRunResult | null {
	const [subcommand, ...rest] = argv;
	const parsed = parseArgs(rest);
	const sessionId = typeof parsed.flags.get("session") === "string" ? (parsed.flags.get("session") as string) : undefined;

	try {
		if (subcommand === "status") {
			return ok(normalizeReadEnvelope(ffi.status()));
		}

		if (subcommand === "version") {
			return ok(normalizeReadEnvelope(ffi.version()));
		}

		if (subcommand === "permissions") {
			// `--guide` opens OS settings — let the CLI handle it.
			if (parsed.flags.has("guide")) return null;
			const rawStatus = ffi.status();
			try {
				const statusObj = JSON.parse(rawStatus) as {
					ok?: boolean;
					data?: { permissions?: Record<string, unknown> };
				};
				if (statusObj.ok === true && statusObj.data?.permissions) {
					return envelope("permissions", statusObj.data.permissions);
				}
			} catch {
				// fall through to CLI
			}
			return null;
		}

		// Clipboard goes to the CLI: the FFI adapter's clipboard read/write
		// returns ACTION_NOT_SUPPORTED on macOS where the CLI uses a working
		// path (verified against the live binary).
		if (subcommand === "clipboard-get" || subcommand === "clipboard-set" || subcommand === "clipboard-clear") {
			return null;
		}

		if (subcommand === "list-apps") {
			// CLI includes `presentation: foreground|background`; fall back when
			// callers ask for foreground filtering so background daemons stay hidden.
			if (parsed.flags.has("foreground")) return null;
			const appFilter = typeof parsed.flags.get("app") === "string" ? (parsed.flags.get("app") as string).toLowerCase() : undefined;
			const apps = ffi
				.listApps()
				.filter((app) => !appFilter || (app.name ?? "").toLowerCase().includes(appFilter) || (app.bundleId ?? "").toLowerCase() === appFilter)
				.map((app) => ({ name: app.name, pid: app.pid, bundle_id: app.bundleId }));
			return envelope("list-apps", { apps });
		}

		if (subcommand === "close-app") {
			const id = parsed.positionals[0] ?? (typeof parsed.flags.get("app") === "string" ? parsed.flags.get("app") : undefined);
			if (typeof id !== "string" || !id) return null;
			const rc = ffi.closeApp(id, parsed.flags.has("force"));
			return rc === 0 ? envelope("close-app", { closed: id }) : failFromRc("close-app", rc);
		}

		if (subcommand === "snapshot") {
			// Flags without an ad_snapshot FFI equivalent must go to the CLI
			// instead of being silently ignored.
			if (
				parsed.flags.has("root") ||
				parsed.flags.has("window-id") ||
				parsed.flags.has("skeleton") ||
				parsed.flags.has("include-bounds") ||
				parsed.flags.has("wait-for") ||
				parsed.flags.has("wait-for-gone") ||
				parsed.flags.has("force-electron-a11y") ||
				parsed.flags.has("timeout-ms")
			) {
				return null;
			}
			const surfaceFlag = parsed.flags.get("surface");
			const surface = typeof surfaceFlag === "string" ? SURFACES[surfaceFlag] : SURFACES.window;
			if (surface === undefined) return null;
			const depthFlag = parsed.flags.get("max-depth");
			const maxDepth = typeof depthFlag === "string" ? Number.parseInt(depthFlag, 10) : 10;
			const appFlag = parsed.flags.get("app");
			return ok(
				normalizeReadEnvelope(
					ffi.snapshot(
						{
							app: typeof appFlag === "string" ? appFlag : undefined,
							surface,
							maxDepth: Number.isFinite(maxDepth) ? maxDepth : 10,
							interactiveOnly: parsed.flags.has("interactive-only"),
							compact: parsed.flags.has("compact"),
						},
						sessionId,
					),
				),
			);
		}

		// Wait flags on ref actions have no ad_execute_by_ref equivalent.
		if (parsed.flags.has("wait-for") || parsed.flags.has("wait-for-gone") || parsed.flags.has("timeout-ms")) {
			return null;
		}
		const mappedKind = subcommand === "focus" ? FFI_ACTION_KIND["set-focus"] : FFI_ACTION_KIND[subcommand];
		if (mappedKind === undefined) return null;
		const ref = parsed.positionals.find((token) => token.startsWith("@"));
		if (!ref) return null;
		const policy = parsed.flags.has("headed") ? 2 : 0;

		if (PLAIN_ACTIONS.has(subcommand)) {
			return ok(ffi.executeRef(ref, buildAction({ kind: mappedKind }), sessionId, policy));
		}
		if (TEXT_ACTIONS.has(subcommand)) {
			const text = parsed.flags.has("stdin") ? stdin : parsed.positionals.find((token) => !token.startsWith("@"));
			if (text === undefined) return null;
			return ok(ffi.executeRef(ref, buildAction({ kind: mappedKind, text }), sessionId, policy));
		}
		if (subcommand === "scroll") {
			const dirFlag = parsed.flags.get("direction");
			const direction = typeof dirFlag === "string" ? DIRECTIONS[dirFlag] : undefined;
			if (direction === undefined) return null;
			const amountFlag = parsed.flags.get("amount");
			const amount = typeof amountFlag === "string" ? Number.parseInt(amountFlag, 10) : 1;
			return ok(ffi.executeRef(ref, buildAction({ kind: mappedKind, direction, amount }), sessionId, policy));
		}
		return null;
	} catch (error) {
		return fail(`agent-desktop ffi error: ${error instanceof Error ? error.message : String(error)}`);
	}
}
