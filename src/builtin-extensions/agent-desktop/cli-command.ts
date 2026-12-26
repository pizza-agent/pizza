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
	isMutating,
	isRejectedCommand,
	needsDesktopSession,
	parseDesktopInvocation,
	platformCaveat,
	redactEnvelope,
	SECRET_NAME_KEY,
	secretText,
	type DesktopDisplayOptions,
	type DesktopParams,
} from "./policy.js";
import { parseEnvelope, runAgentDesktop, type DesktopEnvelope } from "./runner.js";
import {
	artifactDir,
	indexElements,
	loadDesktopSession,
	lookupRefNames,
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

function helpText(): string {
	const caveat = platformCaveat();
	return [
		"_desktop — observe and act on native desktop apps via agent-desktop",
		"",
		"Prefer `_browser` (agent-browser) for web pages. `_desktop` may also",
		"drive a browser window when needed. macOS (Accessibility / AX)",
		"is the supported path. Windows (UI Automation) and Linux (AT-SPI) run",
		"the same commands with the platform limits below.",
		caveat ? `\n${caveat}\n` : "",
		"The CLI ships with Pizza and is on by default. Grant Accessibility before",
		"the first action (`/desktop permissions`).",
		"",
		"Loop: snapshot -> act on @<snapshot>:eN (auto-observes updated tree diff).",
		"Refs belong to the current workspace and thread. After an action, use the",
		"returned updated snapshot refs (or pass --no-observe and call _desktop snapshot).",
		"If the user takes over the computer, run `_desktop invalidate` or `_desktop snapshot`.",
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
		"  _desktop click @s1:e1 [--headed]",
		"  _desktop type @s1:e2 \"hello\"",
		"  _desktop set-value @s1:e2 \"hello\"",
		"  _desktop press cmdorctrl+a   (cmdorctrl expands to cmd on macOS, ctrl elsewhere)",
		"  _desktop launch Notes",
		"  _desktop focus-window --app Notes",
		"",
		"Send, pay, delete, quit, notification actions, and account changes",
		"wait for Pizza's approval dialog. Held keys (key-down/key-up) and",
		"`batch` are refused so each action stays inside that dialog.",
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
	const projection = (ctx.sessionManager as { projection?: { getDescriptor?: () => { thread_id?: string } } }).projection;
	const raw = projection?.getDescriptor?.().thread_id ?? "thread";
	const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
	return cleaned || "thread";
}

function audit(ctx: ExtensionContext, payload: DesktopAudit): void {
	const store = ctx.sessionManager?.eventStore;
	if (!store?.append) return;
	const threadId = threadIdFrom(ctx);
	const clean = Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)) as DesktopAudit;
	try {
		store.append({
			actor_id: "runtime",
			type: "DESKTOP_ACTION",
			payload: clean,
			thread_id: threadId,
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
	return { content, details };
}

function blocked(ctx: ExtensionContext, command: string, code: string, message: string, outcome: DesktopAudit["outcome"] = "blocked") {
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
		body.snapshot_id = autoObserve.snapshotId;
		body.ref_count = autoObserve.refCount;
		body.tree_diff_kind = autoObserve.diff.kind;
		if (options?.json) {
			body.tree = autoObserve.diff.text;
			return JSON.stringify(body, null, 2);
		}
		return `${JSON.stringify(body)}\n${autoObserve.diff.text}`;
	}
	if (isMutating(command) && redacted.ok === true) {
		body.note = "Snapshot is now stale. Run _desktop snapshot before the next action.";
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
): string | undefined {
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
	return data.snapshot_id;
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
	description: "Observe and act on native desktop apps (agent-desktop). Prefer _browser for web pages.",
	usage: "_desktop <snapshot|click|type|press|...> [flags]",
	help: helpText(),
	executionMode: "sequential",
	promptGuidelines: [
		"Prefer _browser (agent-browser) for web pages. _desktop may also drive a browser window when needed.",
		"Call _desktop snapshot (use --skeleton or --query on large apps), act on @<snapshot>:eN refs. Actions automatically return an updated tree diff and fresh refs (pass --no-observe to skip).",
		"Send, pay, delete, quit, and account-setting actions wait for runtime approval. Do not batch desktop commands.",
	],
	isAvailable: () => isAgentDesktopEnabled(activeCwd ?? process.cwd()),
	unavailableReason:
		"agent-desktop is disabled or its CLI is missing. It ships with Pizza and is on by default; check /desktop status and Accessibility permission.",
	parseArguments(args, heredoc) {
		const params = parseDesktopInvocation(args, heredoc);
		params.targetNames = lookupRefNames(extractRefs(params.args));
		return params;
	},
	classify: classifyDesktopCommand,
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
				`_desktop ${subcommand} is not available. Issue one action at a time so Pizza can approve it. Held keys and batch are refused.`,
			);
		}
		if (subcommand === "invalidate") {
			const threadId = threadIdFrom(ctx);
			await updateDesktopSession(ctx.cwd, (record) => {
				const binding = threadBinding(record, threadId);
				binding.snapshotId = undefined;
				binding.surface = undefined;
				binding.lastSnapshotArgs = undefined;
				binding.lastTree = undefined;
				binding.elements = {};
				binding.spent = false;
				binding.generation += 1;
			});
			const details: DesktopAudit = { action: "invalidate", outcome: "ok", reason: "user_or_agent_invalidation" };
			audit(ctx, details);
			return result(
				JSON.stringify({ ok: true, command: "invalidate", note: "Snapshot dropped. Run _desktop snapshot before the next action." }, null, 2),
				details,
			);
		}

		const threadId = threadIdFrom(ctx);
		const current = loadDesktopSession(ctx.cwd);
		const binding = current.threads[threadId];
		// Carry the active surface onto rooted snapshot/find follow-ups when not repeated.
		const carrySurface =
			(subcommand === "snapshot" || subcommand === "find") &&
			params.args.some((token) => token === "--root" || token.startsWith("--root="));
		const requestArgs = carrySurface ? argsWithSurface(params.args, binding?.surface) : [...params.args];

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

		if (subcommand !== "snapshot" && subcommand !== "find") {
			const freshness = checkRefFreshness(subcommand, params.args, binding);
			if (!freshness.ok) {
				return blocked(ctx, subcommand, freshness.code ?? "STALE_REF", freshness.message ?? "Ref is stale.", freshness.code === "STALE_REF" ? "stale" : "blocked");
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

		let sessionId: string | undefined;
		if (needsDesktopSession(subcommand)) {
			const ensured = await ensureSession(ctx.cwd, signal);
			if ("error" in ensured) {
				return blocked(ctx, subcommand, "SESSION", ensured.error, "error");
			}
			sessionId = ensured.sessionId;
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

		const runOnce = () =>
			runAgentDesktop([subcommand, ...args], {
				cwd: ctx.cwd,
				signal,
				timeout: timeoutFor(subcommand, args),
				input: secret,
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

			if (shouldAutoObserve) {
				const followArgs = ["snapshot", ...binding!.lastSnapshotArgs!, "--session", sessionId!];
				const followRun = await runAgentDesktop(followArgs, {
					cwd: ctx.cwd,
					signal,
					timeout: 5_000,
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
						applyObservation(next, followEnvelope, binding?.surface, binding?.lastSnapshotArgs, formatted);
					});
					snapshotId = followId;
					autoObserve = {
						snapshotId: followId,
						app: typeof followData.app === "string" ? followData.app : binding?.app,
						refCount: typeof followData.ref_count === "number" ? followData.ref_count : formatted.orderedKeys.length,
						diff,
						artifact: followArtifact,
					};
				}
			}

			if (!autoObserve) {
				await updateDesktopSession(ctx.cwd, (record) => {
					const next = threadBinding(record, threadId);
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
				next.spent = false;
			});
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

		const refs = extractRefs(params.args);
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
		let text = present(envelope, subcommand, secret, artifact, binding, params.options, autoObserve, verification);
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
