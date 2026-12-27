/**
 * Shell diagnosis for `pizza --mode doctor`.
 *
 * This is read-only: it never installs a shell or changes settings. The goal is
 * to make Windows fallback behavior visible instead of leaving users with a
 * generic "no bash shell found" error.
 */
import {
	getShellDiagnostics,
	type ShellDiagnosticSource,
	type ShellDiagnostics,
	type ShellResolutionDeps,
} from "../utils/shell.js";

export type ShellDoctorReport = ShellDiagnostics;

const SOURCE_LABELS: Record<ShellDiagnosticSource, string> = {
	custom: "custom shellPath",
	"git-bash": "Git Bash (Program Files)",
	"bash-path": "bash on PATH",
	"powershell-program-files": "PowerShell 7 (Program Files)",
	"powershell-path": "PowerShell 7 on PATH",
	"unix-bash": "/bin/bash",
	"unix-path": "bash on PATH",
	"unix-sh": "sh fallback",
};

export function inspectShell(deps: ShellResolutionDeps = {}): ShellDoctorReport {
	return getShellDiagnostics(deps);
}

function availability(name: string, path: string | undefined): string {
	return path ? `${name}: found — ${path}` : `${name}: not found`;
}

/** Human-readable, secret-free report for the CLI doctor mode. */
export function formatShellReport(report: ShellDoctorReport): string {
	const lines: string[] = [];
	lines.push("Shell diagnostics");
	lines.push("");
	lines.push(`Platform: ${report.platform}`);
	lines.push(`Backend: ${report.backend === "none" ? "none" : report.backend === "powershell" ? "PowerShell 7" : "bash"}`);
	if (report.shell) lines.push(`Shell: ${report.shell}`);
	if (report.source) lines.push(`Source: ${SOURCE_LABELS[report.source]}`);
	if (report.platform === "win32") {
		lines.push(availability("Git Bash", report.gitBash));
		lines.push(availability("PowerShell 7", report.powerShell7));
		lines.push(`POSIX path shims: ${report.backend === "powershell" ? "skipped (PowerShell mode)" : report.backend === "bash" ? "active" : "unknown"}`);
	} else {
		lines.push(availability("Bash/POSIX shell", report.gitBash));
	}
	if (report.error) lines.push(`Error: ${report.error}`);
	if (report.backend === "none" && !report.error) lines.push("No usable shell detected.");
	return lines.join("\n");
}
