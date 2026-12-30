/**
 * `_desktop` — Pizza's single CLI command for native desktop apps.
 *
 * The model calls this through the existing `cli` tool. Planning, retry,
 * pause, resume, and approval stay in Pizza. agent-desktop is only the
 * process that reads the accessibility tree and performs one action.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.js";
import { SettingsManager } from "../../core/config/settings-manager.js";
import type { CliCommandDefinition, ExtensionContext } from "../../core/extensions/types.js";
import type { DesktopActionEvent } from "../../core/event-store/events.js";
import { formatDimensionNote, resizeImage } from "../../utils/image-resize.js";
import {
	checkRefFreshness,
	classifyDesktopCommand,
	collectElements,
	desktopError,
	DESKTOP_COMMAND_NAME,
	argsWithSurface,
	extractRefs,
	isDestructiveAction,
	isElementCommand,
	isMutating,
	isRejectedCommand,
	needsDesktopSession,
	parseDesktopInvocation,
	parseTargetSpec,
	platformCaveat,
	redactEnvelope,
	SECRET_NAME_KEY,
	secretText,
	snapshotIdOfRef,
	type DesktopDisplayOptions,
	type DesktopParams,
} from "./policy.js";
import {
	buildSnapshotRecord,
	extractSurfaceTokens,
	isRefAlreadyActedFor,
	MAX_REGROUND_CHAIN,
	regroundRef,
	replaceRefInArgs,
	resolveTargetInSnapshot,
	type DesktopSnapshotRecord,
} from "./reground.js";
import { parseEnvelope, runAgentDesktop, type DesktopEnvelope } from "./runner.js";
import {
	artifactDir,
	clearSnapshotLineage,
	findSnapshotRecord,
	indexElements,
	latestSnapshotRecord,
	loadDesktopSession,
	lookupRefNames,
	markRefActed,
	recordSnapshotLineage,
	saveDesktopSession,
	threadBinding,
	updateDesktopSession,
	workspaceKey,
	type DesktopSessionRecord,
	type DesktopThreadBinding,
} from "./session.js";
import {
	diffDesktopSnapshots,
	formatDesktopTree,
	verifyDesktopAction,
	type ActionVerification,
	type DesktopTreeDiffResult,
	type FormattedDesktopTree,
} from "./tree-format.js";

export const AGENT_DESKTOP_EXTENSION_ID = "agent-desktop";

type DesktopAudit = DesktopActionEvent["payload"];

const PERMISSION_CACHE_MS = 30_000;

interface PermissionCache {
	at: number;
	accessibility: boolean;
	screen: boolean;
}

let permissionCache: PermissionCache | undefined;
let activeCwd: string | undefined;

export function setActiveDesktopCwd(cwd: string | undefined): void {
	activeCwd = cwd;
}

export function resetDesktopPermissionCache(): void {
	permissionCache = undefined;
}

export function isAgentDesktopEnabled(cwd: string): boolean {
	return !SettingsManager.create(cwd, getAgentDir()).getDisabledBuiltinExtensions().has(AGENT_DESKTOP_EXTENSION_ID);
}

// One command per cli call, potentially several calls per assistant response.
// Keep --help and the model's default instructions consistent on that boundary.
const desktopGuidelines = [
	'For a named desktop app or window, start with `_desktop snapshot --app "App Name" --compact`. Skip global discovery and browser setup. Prefer _browser for web pages.',
	"Add -i for interactive controls only. Omit -i to read dialog text, labels or status messages. Inspect the scoped snapshot before resorting to screenshots.",
	`After a _desktop snapshot, send all predictable low-risk actions on distinct controls (2–${MAX_REGROUND_CHAIN}) as separate parallel \`cli\` calls in one assistant response. Pizza executes them in order, rechecks refs and stops on error. Use one command per call. Never use \`_desktop batch\`, _code or shell chains.`,
	'For example, issue all requested filter clicks, `_desktop set-value @s1:e7 "query"` and `_desktop click @s1:e9` for local search together. Use the actual refs from that one snapshot. No probe click or observation between calls.',
	'When the user names a low-risk menu item, the opener ref alone is enough, even if it is a plain button and the item is not visible yet. Always send both `cli` calls in the same response, in order. For View → Grid, issue `_desktop click @s1:e2 --no-observe` then `_desktop click --app "App Name" --surface menu --target "menuitem:Grid"`. Substitute the actual ref, app and exact requested label. The second call waits for a unique enabled item. No intervening observation.',
	"If the menu is already open, skip the opener. For inspection, an unknown choice or a decision requiring approval, inspect the menu first with --surface menu. Never reopen a menu just because the tree is unchanged.",
	"Pause whenever a decision needs new information or approval. Send, pay, delete, quit and account changes require approval. Honor `retry=unsafe` even on suspected_noop. Verify by reading state without repeating the action.",
];

function helpText(): string {
	const caveat = platformCaveat();
	return [
		"_desktop — observe and act on native desktop apps via agent-desktop",
		"",
		"macOS (Accessibility / AX) is the supported path.",
		"Windows (UI Automation) and Linux (AT-SPI) run",
		"the same commands with the platform limits below.",
		caveat ? `\n${caveat}\n` : "",
		"The CLI ships with Pizza and is on by default. Grant Accessibility before",
		"the first action (`/desktop permissions`).",
		"",
		...desktopGuidelines,
		"",
		"Refs belong to the current workspace and thread. Actions normally return a tree diff.",
		"For other async controls, use --target role:Name with optional --target-timeout-ms 3000.",
		"If the user takes over the computer, run `_desktop invalidate` or `_desktop snapshot`.",
		"",
		"An unchanged tree (suspected_noop) can mean a delayed update. Verify the effect before retrying.",
		"",
		"Observation:",
		"  _desktop snapshot --app Notes -i --compact [--skeleton] [--query Save] [--json]",
		"  _desktop snapshot --root @s1:e1 -i --compact",
		"  _desktop find --app Notes --role button --name Save",
		"  _desktop get @s1:e1 --property value",
		"  _desktop is @s1:e1 --property enabled",
		"  _desktop screenshot --app Notes [--max-edge 1280] [--jpeg] [--quality 80]",
		"  _desktop list-apps [--all] | list-windows | list-displays | list-surfaces",
		"  _desktop wait --element @s1:e1 --predicate value --value Saved",
		"",
		"Actions (add --no-observe to skip automatic post-action tree diff):",
		"  _desktop click @s1:e1 [--headed] [--reground]",
		"  _desktop click --app Notes --surface menu --target \"menuitem:Export\" [--target-timeout-ms 3000]",
		"  _desktop type @s1:e2 \"hello\"",
		"  _desktop set-value @s1:e2 \"hello\"",
		"  _desktop press cmdorctrl+a   (cmdorctrl expands to cmd on macOS, ctrl elsewhere)",
		"  _desktop launch Notes",
		"  _desktop focus-window --app Notes",
		"",
		"Notification actions also require approval. Held keys (key-down/key-up) are refused.",
		"",
		"  _desktop invalidate     Drop this thread's snapshot",
		"  _desktop status         CLI, permission, and session status",
		"",
		"One durable desktop session is kept per workspace. Do not pass",
		"--session; Pizza binds it.",
	]
		.filter((line) => line !== undefined)
		.join("\n");
}

function threadIdFrom(ctx: ExtensionContext): string {
	const projection = (ctx.sessionManager as { projection?: { getDescriptor?: () => { session_id?: string } } }).projection;
	const raw = projection?.getDescriptor?.().session_id ?? "session";
	const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
	return cleaned || "session";
}

function audit(ctx: ExtensionContext, payload: DesktopAudit): void {
	const store = ctx.sessionManager?.eventStore;
	if (!store?.append) return;
	const sessionId = threadIdFrom(ctx);
	const clean = Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)) as DesktopAudit;
	try {
		store.append({
			actor_id: "runtime",
			type: "DESKTOP_ACTION",
			payload: clean,
			session_id: sessionId,
		});
	} catch {
		// Audit must not hide the action result.
	}
}

function result(
	text: string,
	details: DesktopAudit,
	image?: { data: string; mimeType: string },
) {
	const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
		{ type: "text" as const, text },
	];
	if (image) {
		content.push({ type: "image" as const, data: image.data, mimeType: image.mimeType });
	}
	return { content, details, ...(details.outcome !== "ok" ? { isError: true } : {}) };
}

async function stopSnapshotChain(ctx: ExtensionContext): Promise<void> {
	await updateDesktopSession(ctx.cwd, (record) => {
		const binding = record.threads[threadIdFrom(ctx)];
		// Keep names for approval classification and allow a direct retry on
		// the latest live ref. Older plans must not resume automatically.
		for (const snapshot of binding?.recentSnapshots ?? []) snapshot.stopped = true;
	});
}

async function blocked(ctx: ExtensionContext, command: string, code: string, message: string, outcome: DesktopAudit["outcome"] = "blocked") {
	if (isMutating(command)) await stopSnapshotChain(ctx);
	const details: DesktopAudit = { action: command, outcome, reason: code };
	audit(ctx, details);
	return result(desktopError(command, code, message), details);
}

function accessibilityGranted(envelope: DesktopEnvelope | undefined): boolean {
	const permissions = envelope?.data?.permissions as { accessibility?: { state?: string } } | undefined;
	const direct = envelope?.data?.accessibility as { state?: string } | undefined;
	const state = direct?.state ?? permissions?.accessibility?.state;
	return state === "granted";
}

function screenGranted(envelope: DesktopEnvelope | undefined): boolean {
	const permissions = envelope?.data?.permissions as { screen_recording?: { state?: string } } | undefined;
	const direct = envelope?.data?.screen_recording as { state?: string } | undefined;
	const state = direct?.state ?? permissions?.screen_recording?.state;
	return state === "granted" || state === "not_required";
}

type PermissionRead = PermissionCache | { missing: true; message: string };

async function readPermissions(cwd: string, signal: AbortSignal | undefined): Promise<PermissionRead> {
	if (permissionCache && Date.now() - permissionCache.at < PERMISSION_CACHE_MS && permissionCache.accessibility) {
		return permissionCache;
	}
	const run = await runAgentDesktop(["permissions"], { cwd, signal, timeout: 20_000 });
	const envelope = parseEnvelope(run.stdout);
	if (!envelope) {
		const detail = run.stderr.trim();
		return {
			missing: true,
			message: `agent-desktop CLI is missing from this Pizza install or did not return JSON. Reinstall Pizza; a separate global install is not required.${detail ? ` ${detail}` : ""}`,
		};
	}
	const cache: PermissionCache = {
		at: Date.now(),
		accessibility: accessibilityGranted(envelope),
		screen: screenGranted(envelope),
	};
	if (cache.accessibility) permissionCache = cache;
	return cache;
}

interface AutoObserveResult {
	snapshotId: string;
	app?: string;
	refCount: number;
	diff: DesktopTreeDiffResult;
	artifact?: string;
	surfaces?: string[];
}

interface RegroundTrace {
	fromRef: string;
	toRef: string;
	tier: "identifier" | "path" | "unique_window";
	originalSnapshotId: string;
}

interface TargetResolveTrace {
	selector: string;
	resolvedRef: string;
	attempts: number;
	waitMs: number;
}

const AUTO_OBSERVE_ACTIONS = new Set([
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
	"press",
	"focus-window",
	"maximize",
	"restore",
	"resize-window",
	"move-window",
]);

function snapshotArgsForFollowup(args: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--root" || token === "--wait-for" || token === "-w" || token === "--wait-for-gone" || token === "--wait-timeout") {
			i++;
			continue;
		}
		if (token.startsWith("--root=") || token.startsWith("--wait-for=") || token.startsWith("--wait-for-gone=") || token.startsWith("--wait-timeout=")) {
			continue;
		}
		out.push(token);
	}
	return out;
}

function present(
	envelope: DesktopEnvelope,
	command: string,
	secret: string | undefined,
	artifact?: string,
	binding?: DesktopThreadBinding,
	options?: DesktopDisplayOptions,
	autoObserve?: AutoObserveResult,
	verification?: ActionVerification,
	regroundTrace?: RegroundTrace,
	targetTrace?: TargetResolveTrace,
): string {
	const redacted = redactEnvelope(envelope, secret) as DesktopEnvelope;
	if (command === "snapshot" || command === "find") {
		const data = (redacted.data ?? {}) as Record<string, unknown>;
		const rawTree = data.tree ?? data.matches ?? data.match;
		const formatted = formatDesktopTree(rawTree, { query: options?.query });
		if (options?.json) {
			const elements = collectElements(rawTree);
			const body: Record<string, unknown> = {
				ok: redacted.ok === true,
				command,
				app: data.app,
				snapshot_id: data.snapshot_id,
				ref_count: data.ref_count ?? data.total_matches ?? elements.length,
				complete: data.complete,
				tree: formatted.text,
				elements,
			};
			if (data.truncated !== undefined || formatted.truncated) body.truncated = Boolean(data.truncated || formatted.truncated);
			if (artifact) body.artifact = artifact;
			if (redacted.ok !== true && redacted.error) {
				const failure: Record<string, unknown> = { code: redacted.error.code, message: redacted.error.message };
				if (typeof redacted.error.suggestion === "string") failure.suggestion = redacted.error.suggestion;
				body.error = failure;
			}
			return JSON.stringify(body, null, 2);
		}
		if (redacted.ok !== true && redacted.error) {
			const failure: Record<string, unknown> = { code: redacted.error.code, message: redacted.error.message };
			if (typeof redacted.error.suggestion === "string") failure.suggestion = redacted.error.suggestion;
			return JSON.stringify({ ok: false, command, error: failure }, null, 2);
		}
		const refCount = data.ref_count ?? data.total_matches ?? formatted.orderedKeys.length;
		const headerParts = [
			`command: ${command}`,
			data.app ? `app: ${data.app}` : undefined,
			data.snapshot_id ? `snapshot: ${data.snapshot_id}` : undefined,
			`refs: ${refCount}`,
			data.complete !== undefined ? `complete: ${data.complete}` : undefined,
			data.truncated || formatted.truncated ? "truncated: true" : undefined,
		].filter(Boolean);
		const lines = [headerParts.join(" | ")];
		if (Array.isArray(data.surfaces) && data.surfaces.length > 0) {
			lines.push(`surfaces: ${data.surfaces.join(", ")}`);
		}
		if (artifact) lines.push(`artifact: ${artifact}`);
		lines.push(formatted.text);
		return lines.join("\n");
	}

	const data = (redacted.data ?? {}) as Record<string, unknown>;
	const disposition = data.disposition as { delivery?: string; retry?: string } | undefined;
	const body: Record<string, unknown> = {
		ok: redacted.ok === true,
		command,
	};
	if (artifact) body.artifact = artifact;
	if (Array.isArray(data)) {
		body.items = data;
	} else {
		if (typeof data.app === "string") body.app = data.app;
		if (typeof data.snapshot_id === "string") body.snapshot_id = data.snapshot_id;
		if (disposition?.delivery) body.delivery = disposition.delivery;
		if (disposition?.retry) body.retry = disposition.retry;
		if (verification) body.verification = verification;
		if (regroundTrace) {
			body.regrounded_from = regroundTrace.fromRef;
			body.regrounded_to = regroundTrace.toRef;
			body.reground_tier = regroundTrace.tier;
		}
		if (targetTrace) {
			body.target_selector = targetTrace.selector;
			body.resolved_ref = targetTrace.resolvedRef;
			body.wait_attempts = targetTrace.attempts;
			body.wait_ms = targetTrace.waitMs;
		}
		if (typeof data.path === "string") body.artifact = data.path;
		// Surface the vendor data the model asked for (value, result, apps,
		// text, permissions, ...). Bulk trees are compacted like a snapshot
		// instead of being copied into the log.
		const { tree, matches, match, disposition: _disposition, path: _path, ...rest } = data;
		for (const [key, value] of Object.entries(rest)) {
			if (!(key in body)) body[key] = value;
		}
		// Filter noisy background helper daemons from list-apps by default unless --all is passed.
		if (command === "list-apps" && Array.isArray(body.apps) && !options?.all) {
			const allApps = body.apps as Array<{ presentation?: string }>;
			const hasPresentation = allApps.some((item) => typeof item.presentation === "string");
			if (hasPresentation) {
				const fg = allApps.filter((item) => item.presentation !== "background");
				const hidden = allApps.length - fg.length;
				if (hidden > 0) {
					body.apps = fg;
					body.hidden_background_count = hidden;
					body.note = `${hidden} background apps hidden; pass --all to include.`;
				}
			}
		}
		// A read-back of a secret-named field (Password, token, ...) must not
		// land its stored value in the log or the model context. Role, states,
		// and bounds stay readable.
		const targetName = typeof data.ref === "string" ? binding?.elements?.[data.ref]?.name : undefined;
		const readsValue = data.property === "value" || data.property === undefined;
		if (targetName && SECRET_NAME_KEY.test(targetName) && readsValue && typeof body.value === "string" && body.value) {
			body.value = "[redacted]";
		}
		const embedded = tree ?? matches ?? match;
		if (embedded !== undefined) {
			const formatted = formatDesktopTree(embedded);
			body.tree = formatted.text;
			body.ref_count ??= data.ref_count ?? data.total_matches ?? formatted.orderedKeys.length;
		}
	}
	if (redacted.ok !== true && redacted.error) {
		const failure: Record<string, unknown> = { code: redacted.error.code, message: redacted.error.message };
		if (typeof redacted.error.suggestion === "string") failure.suggestion = redacted.error.suggestion;
		body.error = failure;
	}
	if (autoObserve) {
		if (disposition?.retry === "unsafe" && verification?.startsWith("unverified")) {
			body.note = "Do not repeat this action. Its effect may be delayed or invisible in the tree. Verify with a read-only observation if needed.";
		}
		body.snapshot_id = autoObserve.snapshotId;
		body.ref_count = autoObserve.refCount;
		body.tree_diff_kind = autoObserve.diff.kind;
		if (autoObserve.surfaces && autoObserve.surfaces.length > 0) {
			body.surfaces = autoObserve.surfaces;
		}
		if (options?.json) {
			body.tree = autoObserve.diff.text;
			return JSON.stringify(body, null, 2);
		}
		return `${JSON.stringify(body)}\n${autoObserve.diff.text}`;
	}
	if (isMutating(command) && redacted.ok === true) {
		body.note = "Pre-action snapshot is stale. Use a later observation or take a fresh snapshot before making a new decision.";
	}
	return JSON.stringify(body, null, 2);
}

function surfaceName(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--surface") return args[i + 1];
		if (token.startsWith("--surface=")) return token.slice("--surface=".length);
	}
	return undefined;
}

function applyObservation(
	binding: DesktopThreadBinding,
	envelope: DesktopEnvelope,
	surface: string | undefined,
	snapshotArgs?: string[],
	formatted?: FormattedDesktopTree,
	extraSurfaces?: readonly string[],
): DesktopSnapshotRecord | undefined {
	const data = envelope.data;
	if (!data?.snapshot_id || typeof data.snapshot_id !== "string") return undefined;
	const rawTree = data.tree ?? data.matches ?? data.match;
	const elements = collectElements(rawTree);
	const treeState = formatted ?? formatDesktopTree(rawTree);
	binding.snapshotId = data.snapshot_id;
	binding.spent = false;
	binding.app = typeof data.app === "string" ? data.app : binding.app;
	binding.surface = surface;
	if (snapshotArgs) binding.lastSnapshotArgs = snapshotArgs;
	binding.lastTree = {
		orderedKeys: treeState.orderedKeys,
		linesByLocalRef: treeState.linesByLocalRef,
	};
	binding.elements = indexElements(elements);
	const snapshotRecord = buildSnapshotRecord(data, surface, binding.app, extraSurfaces);
	if (snapshotRecord) recordSnapshotLineage(binding, snapshotRecord);
	return snapshotRecord;
}

const EPHEMERAL_OVERLAY_SURFACES = new Set(["menu", "sheet", "popover", "alert", "dialog", "modal"]);
const OBSERVE_ONLY_VALUE_FLAGS = new Set(["app", "surface", "window-id", "max-depth", "wait-timeout"]);
const OBSERVE_ONLY_BOOL_FLAGS = new Set(["interactive-only", "compact"]);

function stripSurfaceFlag(args: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--surface") {
			i++;
			continue;
		}
		if (token.startsWith("--surface=")) continue;
		out.push(token);
	}
	return out;
}

/**
 * Split `--target` invocation args into snapshot observation flags (used to
 * poll for the target element) and action flags (forwarded to `click`/`type`/...).
 */
function splitDeferredTargetArgs(
	args: readonly string[],
	binding: DesktopThreadBinding | undefined,
): { observeArgs: string[]; actionArgs: string[]; observeSurface?: string; waitTimeoutMs?: number } {
	const observeArgs: string[] = [];
	const actionArgs: string[] = [];
	let observeSurface: string | undefined;
	let waitTimeoutMs: number | undefined;
	let hasAppFlag = false;

	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "-i") {
			observeArgs.push(token);
			continue;
		}
		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			const name = token.slice(2, eq === -1 ? undefined : eq);
			if (OBSERVE_ONLY_BOOL_FLAGS.has(name)) {
				observeArgs.push(token);
				continue;
			}
			if (OBSERVE_ONLY_VALUE_FLAGS.has(name)) {
				const value = eq === -1 ? args[++i] : token.slice(eq + 1);
				if (name === "wait-timeout") {
					const parsed = Number(value);
					if (Number.isFinite(parsed) && parsed > 0) waitTimeoutMs = Math.round(parsed);
					continue;
				}
				if (name === "app") hasAppFlag = true;
				if (name === "surface") observeSurface = value;
				if (value !== undefined) observeArgs.push(`--${name}`, value);
				continue;
			}
		}
		actionArgs.push(token);
	}

	if (!hasAppFlag) {
		if (binding?.app) {
			observeArgs.push("--app", binding.app);
		} else if (binding?.lastSnapshotArgs) {
			for (let i = 0; i < binding.lastSnapshotArgs.length; i++) {
				const token = binding.lastSnapshotArgs[i]!;
				if (token === "--app" && binding.lastSnapshotArgs[i + 1]) {
					observeArgs.push("--app", binding.lastSnapshotArgs[i + 1]!);
					break;
				}
				if (token.startsWith("--app=")) {
					observeArgs.push(token);
					break;
				}
			}
		}
	}
	if (!observeArgs.includes("-i") && !observeArgs.includes("--interactive-only")) {
		observeArgs.push("-i");
	}
	if (!observeArgs.includes("--compact")) {
		observeArgs.push("--compact");
	}

	return { observeArgs, actionArgs, observeSurface, waitTimeoutMs };
}

function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

const SCREENSHOT_VALUE_FLAGS = new Set(["app", "window-id", "screen", "session", "agent-id", "timeout-ms"]);

function hasPositionalPath(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (!token.startsWith("--")) return true;
		const name = token.slice(2).split("=")[0]!;
		if (!token.includes("=") && SCREENSHOT_VALUE_FLAGS.has(name)) i++;
	}
	return false;
}

function timeoutFor(subcommand: string, args: string[]): number {
	let requested: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "--timeout-ms" || token === "--wait-timeout") {
			const value = Number(args[i + 1]);
			if (Number.isFinite(value)) requested = value;
		}
	}
	if (subcommand === "wait") return Math.min(180_000, (requested ?? 30_000) + 15_000);
	if (subcommand === "snapshot" || subcommand === "find" || subcommand === "screenshot") return 90_000;
	return Math.min(120_000, (requested ?? 15_000) + 20_000);
}

async function ensureSession(cwd: string, signal: AbortSignal | undefined): Promise<{ record: DesktopSessionRecord; sessionId: string } | { error: string }> {
	return updateDesktopSession(cwd, async (record) => {
		if (record.sessionId) return { record, sessionId: record.sessionId };
		const name = `pizza-${record.workspaceKey.slice(0, 20)}`;
		const run = await runAgentDesktop(["session", "start", "--name", name, "--no-trace"], {
			cwd,
			signal,
			timeout: 20_000,
		});
		const envelope = parseEnvelope(run.stdout);
		const sessionId = envelope?.data?.session_id;
		if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) {
			return { error: envelope?.error?.message ?? (run.stderr.trim() || "agent-desktop session start failed") };
		}
		record.sessionId = sessionId;
		return { record, sessionId };
	});
}

function forgetSession(cwd: string): void {
	const record = loadDesktopSession(cwd);
	record.sessionId = undefined;
	record.threads = {};
	saveDesktopSession(record);
}

export const desktopBuiltinCommand: CliCommandDefinition<DesktopParams> = {
	name: DESKTOP_COMMAND_NAME,
	description: "Control native windows. Use snapshot --app for named apps. Group predictable low-risk actions, including opening a menu and choosing a named item, as separate cli calls in one response.",
	usage: "_desktop <snapshot|click|type|press|...> [flags]",
	help: helpText(),
	executionMode: "sequential",
	promptGuidelines: desktopGuidelines,
	isAvailable: () => isAgentDesktopEnabled(activeCwd ?? process.cwd()),
	unavailableReason:
		"agent-desktop is disabled or its CLI is missing. It ships with Pizza and is on by default; check /desktop status and Accessibility permission.",
	parseArguments(args, heredoc) {
		const params = parseDesktopInvocation(args, heredoc);
		const refNames = lookupRefNames(extractRefs(params.args));
		const merged = [...params.targetNames];
		for (const name of refNames) {
			if (!merged.includes(name)) merged.push(name);
		}
		params.targetNames = merged;
		return params;
	},
	classify: (params) => ({ ...classifyDesktopCommand(params), stopOnError: true }),
	async execute(_toolCallId, params, signal, _onUpdate, ctx) {
		const subcommand = params.subcommand.toLowerCase();
		if (subcommand === "help" || params.args.includes("--help") || params.args.includes("-h")) {
			return result(helpText(), { action: "help", outcome: "ok" });
		}
		if (!isAgentDesktopEnabled(ctx.cwd)) {
			return blocked(
				ctx,
				subcommand,
				"NOT_ENABLED",
				"agent-desktop is disabled. Re-enable with `pizza builtin enable agent-desktop`, then grant Accessibility (`/desktop permissions`) before use.",
			);
		}
		if (isRejectedCommand(subcommand)) {
			return blocked(
				ctx,
				subcommand,
				"INVALID_ARGS",
				`_desktop ${subcommand} is not available. Use a separate cli call for each supported action so Pizza can check it individually.`,
			);
		}
		if (subcommand === "invalidate") {
			const threadId = threadIdFrom(ctx);
			const session = await updateDesktopSession(ctx.cwd, (record) => {
				const binding = threadBinding(record, threadId);
				binding.snapshotId = undefined;
				binding.surface = undefined;
				binding.lastSnapshotArgs = undefined;
				binding.lastTree = undefined;
				binding.elements = {};
				clearSnapshotLineage(binding);
				binding.spent = false;
				binding.generation += 1;
				return record.sessionId;
			});
			if (session) {
				await runAgentDesktop(["invalidate", "--session", session], { cwd: ctx.cwd, signal, timeout: 2_000 });
			}
			const details: DesktopAudit = { action: "invalidate", outcome: "ok", reason: "user_or_agent_invalidation" };
			audit(ctx, details);
			return result(
				JSON.stringify({ ok: true, command: "invalidate", note: "Snapshot dropped. Run _desktop snapshot before the next action." }, null, 2),
				details,
			);
		}

		const threadId = threadIdFrom(ctx);
		let current = loadDesktopSession(ctx.cwd);
		let binding = current.threads[threadId];
		// Carry the active surface onto rooted snapshot/find follow-ups when not repeated.
		const carrySurface =
			(subcommand === "snapshot" || subcommand === "find") &&
			params.args.some((token) => token === "--root" || token.startsWith("--root="));
		let requestArgs = carrySurface ? argsWithSurface(params.args, binding?.surface) : [...params.args];

		const needsGrant = !["status", "permissions", "version", "skills", "help"].includes(subcommand);
		if (needsGrant) {
			const permissions = await readPermissions(ctx.cwd, signal);
			if ("missing" in permissions) {
				return blocked(ctx, subcommand, "CLI", permissions.message, "error");
			}
			if (!permissions.accessibility) {
				const caveat = platformCaveat();
				return blocked(
					ctx,
					subcommand,
					"PERM_DENIED",
					`Accessibility permission is not granted. On macOS run /desktop permissions (or \`agent-desktop permissions --guide\`) and enable Accessibility for the app that launches Pizza.${caveat ? ` ${caveat}` : ""}`,
				);
			}
			if (subcommand === "screenshot" && !permissions.screen) {
				return blocked(
					ctx,
					subcommand,
					"PERM_DENIED",
					"Screen Recording is not granted. Enable it for the app that launches Pizza, then retry _desktop screenshot.",
				);
			}
		}

		let sessionId: string | undefined;
		const ensureDesktopSession = async (): Promise<{ ok: true; sessionId: string } | { ok: false; result: Awaited<ReturnType<typeof blocked>> }> => {
			if (sessionId) return { ok: true, sessionId };
			const ensured = await ensureSession(ctx.cwd, signal);
			if ("error" in ensured) {
				return { ok: false, result: await blocked(ctx, subcommand, "SESSION", ensured.error, "error") };
			}
			sessionId = ensured.sessionId;
			return { ok: true, sessionId };
		};

		let regroundTrace: RegroundTrace | undefined;
		let targetTrace: TargetResolveTrace | undefined;
		const deferredTargetRaw = params.options?.target;

		if (deferredTargetRaw !== undefined) {
			if (!isElementCommand(subcommand)) {
				return blocked(
					ctx,
					subcommand,
					"INVALID_ARGS",
					`--target is only supported on element commands (click, type, set-value, ...), not "${subcommand}".`,
				);
			}
			const spec = parseTargetSpec(deferredTargetRaw);
			if (!spec) {
				return blocked(ctx, subcommand, "INVALID_ARGS", "Invalid --target selector. Use `--target \"role:Name\"` or `--target \"Name\"`.");
			}
			const ensured = await ensureDesktopSession();
			if (!ensured.ok) return ensured.result;

			const { observeArgs, actionArgs, observeSurface, waitTimeoutMs } = splitDeferredTargetArgs(requestArgs, binding);
			const timeoutMs = Math.min(30_000, params.options?.targetTimeoutMs ?? waitTimeoutMs ?? 3_000);
			const startedAt = Date.now();
			const deadline = startedAt + timeoutMs;
			let attempts = 0;
			let delayMs = 40;
			let lastErrorMessage = `Timed out after ${timeoutMs}ms waiting for target "${spec.raw}".`;
			let resolvedTargetRef: string | undefined;

			while (true) {
				attempts += 1;
				const snapRun = await runAgentDesktop(["snapshot", ...observeArgs, "--session", ensured.sessionId], {
					cwd: ctx.cwd,
					signal,
					timeout: Math.min(10_000, Math.max(1_500, deadline - Date.now() + 1_000)),
					cacheMaxAgeMs: 0,
				});
				const snapEnvelope = parseEnvelope(snapRun.stdout);
				if (snapEnvelope?.ok === true && snapEnvelope.data?.snapshot_id) {
					const redactedSnap = redactEnvelope(snapEnvelope, undefined) as DesktopEnvelope;
					const formattedSnap = formatDesktopTree(redactedSnap.data?.tree ?? redactedSnap.data?.matches ?? redactedSnap.data?.match);
					let liveRecord: DesktopSnapshotRecord | undefined;
					const priorWindowArgs = binding?.lastSnapshotArgs;
					const priorSurface = binding?.surface;
					const isEphemeralSurface = observeSurface !== undefined && EPHEMERAL_OVERLAY_SURFACES.has(observeSurface.toLowerCase());
					const followupSnapshotArgs = isEphemeralSurface
						? (priorWindowArgs && priorWindowArgs.length > 0 ? priorWindowArgs : stripSurfaceFlag(observeArgs))
						: observeArgs;
					await updateDesktopSession(ctx.cwd, (record) => {
						const next = threadBinding(record, threadId);
						liveRecord = applyObservation(next, snapEnvelope, observeSurface, followupSnapshotArgs, formattedSnap);
						if (isEphemeralSurface) {
							// Keep the window surface as default for post-click auto-observe
							// because clicking a menu/popover item typically dismisses it.
							next.surface = priorSurface && !EPHEMERAL_OVERLAY_SURFACES.has(priorSurface.toLowerCase()) ? priorSurface : undefined;
						}
					});
					current = loadDesktopSession(ctx.cwd);
					binding = current.threads[threadId];
					if (liveRecord) {
						const resolved = resolveTargetInSnapshot(spec, liveRecord);
						if (resolved.ok) {
							resolvedTargetRef = resolved.resolvedRef;
							break;
						}
						lastErrorMessage = resolved.message;
						if (!resolved.retryable) {
							return blocked(ctx, subcommand, resolved.code, resolved.message, "blocked");
						}
					}
				} else if (snapEnvelope?.error) {
					lastErrorMessage = snapEnvelope.error.message ?? lastErrorMessage;
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				const okToContinue = await sleepWithSignal(Math.min(delayMs, remaining), signal);
				if (!okToContinue) {
					return blocked(ctx, subcommand, "ABORTED", `Aborted while waiting for target "${spec.raw}".`, "error");
				}
				delayMs = Math.min(delayMs + 30, 150);
			}

			if (!resolvedTargetRef) {
				return blocked(
					ctx,
					subcommand,
					"TIMEOUT",
					`${lastErrorMessage} (waited ${Date.now() - startedAt}ms over ${attempts} observation${attempts === 1 ? "" : "s"}).`,
					"error",
				);
			}

			requestArgs = [resolvedTargetRef, ...actionArgs];
			targetTrace = {
				selector: spec.raw,
				resolvedRef: resolvedTargetRef,
				attempts,
				waitMs: Date.now() - startedAt,
			};
		} else if (subcommand !== "snapshot" && subcommand !== "find") {
			const freshness = checkRefFreshness(subcommand, requestArgs, binding);
			if (!freshness.ok) {
				const refs = extractRefs(requestArgs);
				const oldRef = refs.length === 1 ? refs[0] : undefined;
				const oldSnapshotId = oldRef ? snapshotIdOfRef(oldRef) : undefined;
				const originalSnapshot = findSnapshotRecord(binding, oldSnapshotId);

				if (freshness.code === "STALE_REF" && isElementCommand(subcommand) && oldRef && originalSnapshot) {
					const originalElement = originalSnapshot.elements[oldRef];
					const alreadyActed = !params.options?.reground && isRefAlreadyActedFor(originalSnapshot, oldRef, subcommand);
					const overLimit = originalSnapshot.regroundCount >= MAX_REGROUND_CHAIN;
					const destructive =
						originalElement !== undefined &&
						isDestructiveAction(subcommand, { args: requestArgs, targetNames: originalElement.name ? [originalElement.name] : [] });

					if (alreadyActed || overLimit || destructive) {
						const reasonMsg = destructive
							? `Destructive action on "${originalElement?.name ?? oldRef}" cannot be automatically re-grounded. Run _desktop snapshot and use the fresh ref.`
							: overLimit
								? `Exceeded the maximum of ${MAX_REGROUND_CHAIN} consecutive re-grounded actions from snapshot ${originalSnapshot.snapshotId}. Run _desktop snapshot to refresh.`
								: freshness.message ?? "Ref is stale.";
						return blocked(ctx, subcommand, "STALE_REF", reasonMsg, "stale");
					}

					// Obtain a live post-action snapshot: reuse the unspent auto-observe
					// snapshot when available (zero extra IPC), or refresh locally if
					// the previous step used --no-observe.
					let freshSnapshot: DesktopSnapshotRecord | undefined;
					if (binding?.snapshotId && !binding.spent && binding.snapshotId !== oldSnapshotId) {
						freshSnapshot = latestSnapshotRecord(binding);
					} else if (binding?.lastSnapshotArgs && binding.lastSnapshotArgs.length > 0) {
						const ensured = await ensureDesktopSession();
						if (!ensured.ok) return ensured.result;
						const refreshRun = await runAgentDesktop(["snapshot", ...binding.lastSnapshotArgs, "--session", ensured.sessionId], {
							cwd: ctx.cwd,
							signal,
							timeout: 5_000,
							cacheMaxAgeMs: 0,
						});
						const refreshEnvelope = parseEnvelope(refreshRun.stdout);
						if (refreshEnvelope?.ok === true && refreshEnvelope.data?.snapshot_id) {
							const redactedRefresh = redactEnvelope(refreshEnvelope, undefined) as DesktopEnvelope;
							const formattedRefresh = formatDesktopTree(redactedRefresh.data?.tree ?? redactedRefresh.data?.matches ?? redactedRefresh.data?.match);
							await updateDesktopSession(ctx.cwd, (record) => {
								const next = threadBinding(record, threadId);
								freshSnapshot = applyObservation(next, refreshEnvelope, binding?.surface, binding?.lastSnapshotArgs, formattedRefresh);
							});
							current = loadDesktopSession(ctx.cwd);
							binding = current.threads[threadId];
						}
					}

					if (!freshSnapshot) {
						return blocked(ctx, subcommand, "STALE_REF", freshness.message ?? "Ref is stale.", "stale");
					}

					const regrounded = regroundRef({
						subcommand,
						args: requestArgs,
						oldRef,
						originalSnapshot,
						freshSnapshot,
						explicitReground: params.options?.reground,
					});
					if (!regrounded.ok) {
						return blocked(
							ctx,
							subcommand,
							regrounded.code,
							regrounded.message,
							regrounded.code === "STALE_REF" ? "stale" : "blocked",
						);
					}
					requestArgs = replaceRefInArgs(requestArgs, oldRef, regrounded.resolvedRef);
					regroundTrace = {
						fromRef: oldRef,
						toRef: regrounded.resolvedRef,
						tier: regrounded.tier,
						originalSnapshotId: originalSnapshot.snapshotId,
					};
				} else {
					return blocked(ctx, subcommand, freshness.code ?? "STALE_REF", freshness.message ?? "Ref is stale.", freshness.code === "STALE_REF" ? "stale" : "blocked");
				}
			}
		} else {
			const rooted = params.args.some((token, index) => token === "--root" || token.startsWith("--root=") || (index > 0 && params.args[index - 1] === "--root"));
			if (rooted) {
				const freshness = checkRefFreshness(subcommand, params.args, binding);
				if (!freshness.ok) {
					return blocked(ctx, subcommand, freshness.code ?? "STALE_REF", freshness.message ?? "Ref is stale.", "stale");
				}
			}
		}

		if (needsDesktopSession(subcommand)) {
			const ensured = await ensureDesktopSession();
			if (!ensured.ok) return ensured.result;
		}

		const args = [...requestArgs];
		let artifact: string | undefined;
		if (subcommand === "screenshot" && !hasPositionalPath(args)) {
			mkdirSync(artifactDir(ctx.cwd), { recursive: true });
			artifact = join(artifactDir(ctx.cwd), `screen-${Date.now()}.png`);
			args.push(artifact);
		}
		if (subcommand === "list-apps" && !params.options?.all) {
			// Signal FFI dispatcher to route through CLI when presentation metadata is needed
			// to filter background helper daemons (only if not already filtered).
			// Note: agent-desktop CLI does not accept a --foreground flag, so we keep args clean.
		}
		if (sessionId) args.push("--session", sessionId);
		const secret = secretText(params.secretRef);
		if (params.secretRef !== undefined && secret === undefined) {
			return blocked(
				ctx,
				subcommand,
				"SECRET_EXPIRED",
				"The typed text is no longer available (secrets expire after 15 minutes). Re-issue the command with the text.",
				"error",
			);
		}
		if (secret !== undefined) args.push("--stdin");

		// A disconnected or older worker might not have received invalidate.
		// The first snapshot after dropping a binding must always be live.
		const cacheMaxAgeMs = !binding?.snapshotId ? 0 : params.options?.freshMs;
		const runOnce = () =>
			runAgentDesktop([subcommand, ...args], {
				cwd: ctx.cwd,
				signal,
				timeout: timeoutFor(subcommand, args),
				input: secret,
				...(subcommand === "snapshot" && cacheMaxAgeMs !== undefined ? { cacheMaxAgeMs } : {}),
			});

		let run = await runOnce();
		let envelope = parseEnvelope(run.stdout);
		if (envelope?.error?.details?.kind === "session_ended" && sessionId) {
			forgetSession(ctx.cwd);
			const retried = await ensureSession(ctx.cwd, signal);
			if (!("error" in retried)) {
				const rebound = args.map((token, index) => (args[index - 1] === "--session" ? retried.sessionId : token));
				sessionId = retried.sessionId;
				run = await runAgentDesktop([subcommand, ...rebound], {
					cwd: ctx.cwd,
					signal,
					timeout: timeoutFor(subcommand, rebound),
					input: secret,
				});
				envelope = parseEnvelope(run.stdout);
			}
		}

		if (!envelope) {
			const message = run.stderr.trim() || run.stdout.trim() || `agent-desktop exited ${run.code}. Reinstall Pizza if its bundled CLI is missing.`;
			return blocked(ctx, subcommand, "CLI", message, "error");
		}

		let snapshotId: string | undefined;
		let autoObserve: AutoObserveResult | undefined;
		let verification: ActionVerification | undefined;

		if (envelope.ok === true && (subcommand === "snapshot" || subcommand === "find")) {
			mkdirSync(artifactDir(ctx.cwd), { recursive: true });
			snapshotId = typeof envelope.data?.snapshot_id === "string" ? envelope.data.snapshot_id : undefined;
			if (snapshotId) {
				artifact = join(artifactDir(ctx.cwd), `${snapshotId}.json`);
				const stored = redactEnvelope(envelope, secret);
				writeFileSync(artifact, `${JSON.stringify(stored, null, 2)}\n`);
			}
			const nextSnapshotArgs = subcommand === "snapshot" ? snapshotArgsForFollowup(requestArgs) : binding?.lastSnapshotArgs;
			const redactedData = (redactEnvelope(envelope, secret) as DesktopEnvelope).data;
			const formatted = formatDesktopTree(redactedData?.tree ?? redactedData?.matches ?? redactedData?.match);
			await updateDesktopSession(ctx.cwd, (record) => {
				const next = threadBinding(record, threadId);
				applyObservation(next, envelope!, surfaceName(requestArgs), nextSnapshotArgs, formatted);
			});
		} else if (envelope.ok === true && isMutating(subcommand)) {
			const shouldAutoObserve =
				!params.options?.noObserve &&
				AUTO_OBSERVE_ACTIONS.has(subcommand) &&
				binding?.lastSnapshotArgs &&
				binding.lastSnapshotArgs.length > 0 &&
				sessionId !== undefined;

			const executedRefs = extractRefs(requestArgs);
			// Surfaces reported directly by the mutating action (e.g. a newly
			// opened macOS sheet/alert) must be carried onto the post-action
			// snapshot record even if the follow-up window snapshot omits them.
			const actionSurfaces = extractSurfaceTokens(envelope.data?.surfaces);
			if (shouldAutoObserve) {
				const followArgs = ["snapshot", ...binding!.lastSnapshotArgs!, "--session", sessionId!];
				const followRun = await runAgentDesktop(followArgs, {
					cwd: ctx.cwd,
					signal,
					timeout: 5_000,
					cacheMaxAgeMs: 0,
				}).catch(() => undefined);
				const followEnvelope = followRun ? parseEnvelope(followRun.stdout) : undefined;
				const followId = typeof followEnvelope?.data?.snapshot_id === "string" ? followEnvelope.data.snapshot_id : undefined;
				if (followEnvelope?.ok === true && followId) {
					const redactedFollow = redactEnvelope(followEnvelope, secret) as DesktopEnvelope;
					const followData = redactedFollow.data ?? {};
					const formatted = formatDesktopTree(followData.tree ?? followData.matches ?? followData.match);
					const diff = diffDesktopSnapshots(binding?.lastTree, formatted, followId);
					mkdirSync(artifactDir(ctx.cwd), { recursive: true });
					const followArtifact = join(artifactDir(ctx.cwd), `${followId}.json`);
					writeFileSync(followArtifact, `${JSON.stringify(redactedFollow, null, 2)}\n`);
					await updateDesktopSession(ctx.cwd, (record) => {
						const next = threadBinding(record, threadId);
						for (const acted of executedRefs) {
							markRefActed(next, snapshotIdOfRef(acted), acted, false, subcommand);
						}
						if (regroundTrace) {
							markRefActed(next, regroundTrace.originalSnapshotId, regroundTrace.fromRef, true, subcommand);
						}
						applyObservation(next, followEnvelope, binding?.surface, binding?.lastSnapshotArgs, formatted, actionSurfaces);
					});
					snapshotId = followId;
					const followSurfaces = extractSurfaceTokens(followData.surfaces);
					const mergedSurfaces = [...new Set([...followSurfaces, ...actionSurfaces])];
					autoObserve = {
						snapshotId: followId,
						app: typeof followData.app === "string" ? followData.app : binding?.app,
						refCount: typeof followData.ref_count === "number" ? followData.ref_count : formatted.orderedKeys.length,
						diff,
						artifact: followArtifact,
						surfaces: mergedSurfaces.length > 0 ? mergedSurfaces : undefined,
					};
				}
			}

			if (!autoObserve) {
				await updateDesktopSession(ctx.cwd, (record) => {
					const next = threadBinding(record, threadId);
					for (const acted of executedRefs) {
						markRefActed(next, snapshotIdOfRef(acted), acted, false, subcommand);
					}
					if (regroundTrace) {
						markRefActed(next, regroundTrace.originalSnapshotId, regroundTrace.fromRef, true, subcommand);
					}
					if (next.snapshotId) next.spent = true;
				});
			}

			const disposition = (envelope.data?.disposition as { delivery?: string } | undefined)?.delivery;
			const postStateValue =
				typeof (envelope.data?.post_state as { value?: unknown } | undefined)?.value === "string"
					? ((envelope.data?.post_state as { value: string }).value)
					: undefined;
			verification = verifyDesktopAction(
				subcommand,
				disposition,
				postStateValue,
				autoObserve?.diff.kind,
				subcommand === "type" || subcommand === "set-value" ? secret : undefined,
			);
		} else if (envelope.ok !== true && (envelope.error?.code === "STALE_REF" || envelope.error?.code === "SNAPSHOT_NOT_FOUND")) {
			await updateDesktopSession(ctx.cwd, (record) => {
				const next = threadBinding(record, threadId);
				next.snapshotId = undefined;
				next.surface = undefined;
				next.lastTree = undefined;
				next.elements = {};
				clearSnapshotLineage(next);
				next.spent = false;
			});
		} else if (envelope.ok !== true && isMutating(subcommand)) {
			await stopSnapshotChain(ctx);
		}

		// For screenshots, return an inline resized image alongside metadata so the
		// model does not spend an extra turn calling `_read` on the artifact path.
		let inlineImage: { data: string; mimeType: string } | undefined;
		let imageNote: string | undefined;
		const shotPath = typeof envelope.data?.path === "string" ? envelope.data.path : artifact;
		if (
			subcommand === "screenshot" &&
			envelope.ok === true &&
			shotPath &&
			existsSync(shotPath) &&
			!SettingsManager.create(ctx.cwd).getBlockImages()
		) {
			try {
				const rawBytes = readFileSync(shotPath);
				const base64 = rawBytes.toString("base64");
				const maxEdge = params.options?.maxEdge ?? 1600;
				const resized = await resizeImage(
					{ type: "image", data: base64, mimeType: "image/png" },
					{
						maxWidth: maxEdge,
						maxHeight: maxEdge,
						jpegQuality: params.options?.quality ?? 80,
						maxBytes: params.options?.format === "jpeg" ? 512 * 1024 : undefined,
					},
				);
				if (resized) {
					inlineImage = { data: resized.data, mimeType: resized.mimeType };
					imageNote = formatDimensionNote(resized);
				} else {
					inlineImage = { data: base64, mimeType: "image/png" };
				}
			} catch {
				// Fall back to artifact path only if reading/resizing fails.
			}
		}

		const refs = extractRefs(requestArgs);
		const details: DesktopAudit = {
			action: subcommand,
			outcome: envelope.ok === true ? "ok" : envelope.error?.code === "STALE_REF" ? "stale" : "error",
			app: typeof envelope.data?.app === "string" ? envelope.data.app : binding?.app,
			snapshot_id: snapshotId ?? (typeof envelope.data?.snapshot_id === "string" ? envelope.data.snapshot_id : binding?.snapshotId),
			ref: refs[0],
			artifact: autoObserve?.artifact ?? artifact,
			reason: envelope.ok === true ? undefined : envelope.error?.code,
			session_id: sessionId,
		};
		audit(ctx, details);
		let text = present(
			envelope,
			subcommand,
			secret,
			artifact,
			binding,
			params.options,
			autoObserve,
			verification,
			regroundTrace,
			targetTrace,
		);
		if (imageNote) {
			text = `${text}\n${imageNote}`;
		}
		const caveat = platformCaveat();
		if (subcommand === "status" && caveat) {
			const body = JSON.parse(text) as Record<string, unknown>;
			body.platform_note = caveat;
			text = JSON.stringify(body, null, 2);
		}
		return result(text, details, inlineImage);
	},
};

export function desktopWorkspaceKey(cwd: string): string {
	return workspaceKey(cwd);
}
