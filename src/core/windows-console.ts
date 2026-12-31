/**
 * Read-only Windows console diagnostics for doctor mode.
 *
 * The TUI assumes a UTF-8/VT-capable terminal. Legacy conhost sessions can
 * still have an OEM code page and no modern-terminal marker; report this
 * explicitly instead of leaving users with broken colors/glyphs.
 */
import { spawnSync } from "node:child_process";

export interface WindowsConsoleDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	isTTY?: boolean;
	codePage?: number;
}

export interface WindowsConsoleReport {
	platform: NodeJS.Platform;
	isTTY: boolean;
	codePage?: number;
	terminal?: string;
	modernTerminal: boolean;
	notice?: string;
}

export function parseWindowsCodePage(stdout: string): number | undefined {
	const matches = stdout.match(/\d{3,5}/g);
	if (!matches?.length) return undefined;
	const value = Number(matches[matches.length - 1]);
	return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function readWindowsCodePage(): number | undefined {
	const systemRoot = process.env.SystemRoot || process.env.windir;
	const command = systemRoot ? `${systemRoot}\\System32\\chcp.com` : "chcp.com";
	try {
		const result = spawnSync(command, [], {
			encoding: "utf-8",
			timeout: 2000,
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return result.status === 0 ? parseWindowsCodePage(result.stdout ?? "") : undefined;
	} catch {
		return undefined;
	}
}

function detectTerminal(env: NodeJS.ProcessEnv): string | undefined {
	if (env.WT_SESSION) return "Windows Terminal";
	if (env.ConEmuANSI) return "ConEmu";
	if (env.TERM_PROGRAM) return env.TERM_PROGRAM;
	if (env.TERM) return env.TERM;
	return undefined;
}

/** Environment hints only. These do not test the console's current VT mode. */
function hasModernTerminalMarker(env: NodeJS.ProcessEnv): boolean {
	if (env.WT_SESSION) return true;
	if (env.ConEmuANSI) return env.ConEmuANSI.toUpperCase() === "ON";
	return Boolean(env.TERM_PROGRAM || /256color|truecolor|vte|xterm/i.test(env.TERM ?? ""));
}

export function inspectWindowsConsole(deps: WindowsConsoleDeps = {}): WindowsConsoleReport {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const isTTY = deps.isTTY ?? Boolean(process.stdout.isTTY);
	const codePage = deps.codePage ?? (platform === "win32" ? readWindowsCodePage() : undefined);
	const terminal = detectTerminal(env);
	const modernTerminal = hasModernTerminalMarker(env);
	let notice: string | undefined;
	if (platform === "win32") {
		if (!isTTY) {
			notice = "stdout is not a TTY (interactive checks skipped)";
		} else if (codePage !== undefined && codePage !== 65001) {
			notice = `Console code page is ${codePage}. Run \`chcp 65001\` for UTF-8 output.`;
		} else if (terminal === "ConEmu" && env.ConEmuANSI?.toUpperCase() === "OFF") {
			notice = "ConEmu reports that ANSI processing is disabled. Enable ANSI support in ConEmu settings.";
		} else if (!modernTerminal) {
			notice = "If ANSI colors or input look wrong, try Windows Terminal.";
		}
	}
	return { platform, isTTY, ...(codePage !== undefined ? { codePage } : {}), ...(terminal ? { terminal } : {}), modernTerminal, ...(notice ? { notice } : {}) };
}

export function formatWindowsConsoleReport(report: WindowsConsoleReport): string {
	const lines = ["Windows console diagnostics", "", `Platform: ${report.platform}`];
	if (report.platform !== "win32") {
		lines.push("Not applicable (Windows only).");
		return lines.join("\n");
	}
	lines.push(`TTY: ${report.isTTY ? "yes" : "no"}`);
	lines.push(`Code page: ${report.codePage ?? "unknown"}`);
	lines.push(`Terminal: ${report.terminal ?? "unknown"}`);
	lines.push(`Modern terminal marker (environment hint): ${report.modernTerminal ? "detected" : "not detected"}`);
	if (report.notice) lines.push(`Notice: ${report.notice}`);
	return lines.join("\n");
}
