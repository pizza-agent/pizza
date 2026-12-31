/**
 * Built-in extension: agent-desktop
 *
 * Optional native desktop control for Pizza, backed by Vercel Labs
 * agent-desktop (Apache-2.0, https://github.com/vercel-labs/agent-desktop).
 * It is an execution tool, not a second agent: Pizza keeps planning, retry,
 * pause, resume, and approval. The model calls `_desktop` through the single
 * `cli` tool.
 *
 * On by default; disable with `pizza builtin disable agent-desktop`.
 * Requires OS accessibility permission. Prefer `_browser` for web pages.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getAgentDir } from "../../config.js";
import { SettingsManager } from "../../core/config/settings-manager.js";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionFactory } from "../../core/extensions/types.js";
import { registerCommandRedactor } from "../../core/tools/command-redaction.js";
import {
	AGENT_DESKTOP_EXTENSION_ID,
	desktopBuiltinCommand,
	isAgentDesktopEnabled,
	resetDesktopPermissionCache,
	setActiveDesktopCwd,
} from "./cli-command.js";
import { platformCaveat, redactDesktopCommandLine } from "./policy.js";
import { resolveAgentDesktop, type AgentDesktopSource } from "./resolve-binary.js";
import { parseEnvelope, runAgentDesktop } from "./runner.js";

export { AGENT_DESKTOP_EXTENSION_ID };

let redactorRegistered = false;

interface DesktopAvailability {
	installed: boolean;
	version?: string;
	source?: AgentDesktopSource;
}

export async function checkAgentDesktopInstalled(_cwd: string): Promise<DesktopAvailability> {
	const resolved = await resolveAgentDesktop();
	if (!resolved) return { installed: false };
	return { installed: true, version: resolved.version, source: resolved.source };
}

const BUNDLED_MISSING =
	"This Pizza install does not include its agent-desktop binary. Reinstall Pizza. A separate global install is not required.";

function permissionRows(accessibility: boolean, screen: boolean) {
	return [
		{
			kind: "accessibility" as const,
			label: "Accessibility",
			description: "Allows agent-desktop to read native controls and to click or type in approved app windows.",
			granted: accessibility,
			required: true,
		},
		{
			kind: "screenRecording" as const,
			label: "Screen Recording",
			description: "Required only for _desktop screenshot (and trace screenshots). Ordinary snapshots use the accessibility tree.",
			granted: screen,
			required: false,
		},
	];
}

async function permissionState(cwd: string, installed: boolean) {
	const caveat = platformCaveat();
	if (!installed) {
		return {
			supported: process.platform === "darwin" || process.platform === "win32" || process.platform === "linux",
			installed: false,
			ready: false,
			message: `${BUNDLED_MISSING}${caveat ? ` ${caveat}` : ""}`,
			permissions: [],
		};
	}
	const run = await runAgentDesktop(["permissions"], { cwd, timeout: 20_000 });
	const envelope = parseEnvelope(run.stdout);
	const data = envelope?.data as
		| {
				accessibility?: { state?: string };
				screen_recording?: { state?: string };
		  }
		| undefined;
	const accessibilityState = data?.accessibility?.state;
	if (run.code !== 0 || envelope?.ok === false || !accessibilityState || accessibilityState === "unknown") {
		return {
			supported: true,
			installed: true,
			ready: false,
			message: "Could not verify permissions. Run /desktop status to check again.",
			permissions: [],
		};
	}
	const accessibility = accessibilityState === "granted";
	const screenState = data?.screen_recording?.state;
	const screen = screenState === "granted" || screenState === "not_required";
	const ready = accessibility;
	const base = ready
		? "Accessibility is granted."
		: process.platform === "darwin"
			? "Grant Accessibility to the app that launches Pizza (Terminal, the Pizza app, or agent-desktop). Screen Recording is only needed for screenshots."
			: "Accessibility is not granted.";
	return {
		supported: true,
		installed: true,
		ready,
		message: [base, caveat].filter(Boolean).join(" "),
		permissions: permissionRows(accessibility, screen),
	};
}

export async function getAgentDesktopPermissionStatus(cwd: string) {
	const installed = (await checkAgentDesktopInstalled(cwd)).installed;
	return permissionState(cwd, installed);
}

export async function recheckAgentDesktopPermissionStatus(cwd: string) {
	resetDesktopPermissionCache();
	return getAgentDesktopPermissionStatus(cwd);
}

export async function openAgentDesktopPermissionSettings(cwd: string, kind: "accessibility" | "screenRecording") {
	if (!(await checkAgentDesktopInstalled(cwd)).installed) {
		return { ok: false, message: BUNDLED_MISSING };
	}
	if (process.platform !== "darwin") {
		return {
			ok: false,
			message: platformCaveat() ?? "Permission settings are only opened automatically on macOS.",
		};
	}
	// The bundled guide always chooses the first missing permission. A user
	// selecting Screen Recording must land on that pane even when AX is off.
	const pane = kind === "screenRecording" ? "Privacy_ScreenCapture" : "Privacy_Accessibility";
	try {
		await promisify(execFile)("/usr/bin/open", [`x-apple.systempreferences:com.apple.preference.security?${pane}`], { timeout: 5000 });
		return { ok: true, message: "Opened Privacy & Security. Enable the permission for Pizza and recheck." };
	} catch {
		return { ok: false, message: "Open System Settings → Privacy & Security manually." };
	}
}

function persistDisabled(cwd: string, disabled: boolean): void {
	SettingsManager.create(cwd, getAgentDir()).setBuiltinExtensionDisabled(AGENT_DESKTOP_EXTENSION_ID, disabled);
}

function notify(ctx: ExtensionCommandContext, message: string, type?: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type ?? "info");
	else console.log(message);
}

const USAGE = `Usage:
  /desktop status       Permission and enablement status (the CLI ships with Pizza)
  /desktop permissions  Open macOS Accessibility settings (add screen for Screen Recording)
  /desktop enable       Enable this built-in (also: pizza builtin enable agent-desktop)
  /desktop disable      Disable this built-in
  /desktop help         Show this help`;

export const createAgentDesktopExtension: ExtensionFactory = (pizza: ExtensionAPI) => {
	if (!redactorRegistered) {
		redactorRegistered = true;
		registerCommandRedactor(redactDesktopCommandLine);
	}
	pizza.registerCliCommand(desktopBuiltinCommand);
	pizza.on("session_start", (_event, ctx) => {
		setActiveDesktopCwd(ctx.cwd);
	});
	pizza.registerCommand("desktop", {
		description: "Manage the agent-desktop native desktop automation CLI.",
		async handler(args, ctx) {
			const subcommand = (args.trim().split(/\s+/)[0] || "help").toLowerCase();
			const cwd = ctx.cwd;
			switch (subcommand) {
				case "status": {
					const available = await checkAgentDesktopInstalled(cwd);
					const permissions = await permissionState(cwd, available.installed);
					const enabled = isAgentDesktopEnabled(cwd);
					const cli = !available.installed
						? "missing from this Pizza install"
						: available.source === "path"
							? `on PATH${available.version ? ` (${available.version})` : ""}`
							: `bundled with Pizza${available.version ? ` (${available.version})` : ""}`;
					notify(
						ctx,
						[
							`agent-desktop: ${enabled ? "enabled" : "disabled (pizza builtin enable agent-desktop)"}`,
							`CLI: ${cli}`,
							permissions.permissions.length ? `Accessibility: ${permissions.ready ? "granted" : "missing"}` : "",
							permissions.message ?? "",
						]
							.filter(Boolean)
							.join("\n"),
						permissions.ready && enabled ? "info" : "warning",
					);
					return;
				}
				case "permissions": {
					const kind = args.trim().split(/\s+/)[1] === "screen" ? "screenRecording" : "accessibility";
					const result = await openAgentDesktopPermissionSettings(cwd, kind);
					notify(ctx, result.message, result.ok ? "info" : "warning");
					return;
				}
				case "enable":
					persistDisabled(cwd, false);
					setActiveDesktopCwd(cwd);
					notify(ctx, "agent-desktop enabled. Grant Accessibility with /desktop permissions before the first action. Prefer /browser for web pages.", "info");
					return;
				case "disable":
					persistDisabled(cwd, true);
					notify(ctx, "agent-desktop disabled. It stays off until you enable it again.", "info");
					return;
				default:
					notify(ctx, USAGE, "info");
			}
		},
	});
};
