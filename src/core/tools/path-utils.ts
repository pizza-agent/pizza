import { accessSync, constants, readdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";
function normalizeUnicodeSpaces(str: string): string {
	return str.replace(UNICODE_SPACES, " ");
}

function tryMacOSScreenshotPath(filePath: string): string {
	return filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
}

function tryNFDVariant(filePath: string): string {
	// macOS stores filenames in NFD (decomposed) form, try converting user input to NFD
	return filePath.normalize("NFD");
}

function tryCurlyQuoteVariant(filePath: string): string {
	// macOS uses U+2019 (right single quotation mark) in screenshot names like "Capture d'écran"
	// Users typically type U+0027 (straight apostrophe)
	return filePath.replace(/'/g, "\u2019");
}

function fileExists(filePath: string): boolean {
	try {
		accessSync(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function normalizeAtPrefix(filePath: string): string {
	return filePath.startsWith("@") ? filePath.slice(1) : filePath;
}

function isWindowsPath(filePath: string): boolean {
	return /^[a-z]:[\\/]/i.test(filePath) || /^\\\\/.test(filePath) || /^\/\/[^/]/.test(filePath);
}

export function expandPath(filePath: string): string {
	const normalized = normalizeUnicodeSpaces(normalizeAtPrefix(filePath));
	if (normalized === "~") {
		return os.homedir();
	}
	// Both separators are accepted for the home shorthand. Windows users and
	// PowerShell examples commonly type `~\Documents` rather than `~/Documents`.
	if (normalized.startsWith("~/") || normalized.startsWith("~\\")) {
		return os.homedir() + normalized.slice(1);
	}
	return normalized;
}

/**
 * Try the actual on-disk casing of a Windows path component by component.
 * Windows file APIs are case-insensitive in most configurations, but long
 * paths (`\\?\...`) and per-directory case-sensitive volumes can reject a
 * case-mismatched path. This walks real directory entries and returns the
 * existing spelling, or undefined when there is no match.
 */
export function tryWindowsCaseInsensitivePath(
	filePath: string,
	options: { platform?: NodeJS.Platform; readdir?: (directory: string) => string[] } = {},
): string | undefined {
	if ((options.platform ?? process.platform) !== "win32" && !isWindowsPath(filePath)) return undefined;
	const parsed = path.win32.parse(filePath);
	if (!parsed.root) return undefined;
	const segments = filePath.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let current = parsed.root;
	for (const segment of segments) {
		if (segment === ".") continue;
		if (segment === "..") {
			current = path.win32.dirname(current);
			continue;
		}
		let entries: string[];
		try {
			entries = (options.readdir ?? ((directory) => readdirSync(directory)))(current);
		} catch {
			return undefined;
		}
		const exact = entries.find((entry) => entry === segment);
		const match = exact ?? entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
		if (!match) return undefined;
		current = path.win32.join(current, match);
	}
	return current;
}

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
	const expanded = expandPath(filePath);
	const windowsPath = isWindowsPath(expanded) || isWindowsPath(cwd) || process.platform === "win32";
	const pathApi = windowsPath ? path.win32 : path.posix;
	if (pathApi.isAbsolute(expanded)) {
		return expanded;
	}
	return pathApi.resolve(cwd, expanded);
}

export function resolveReadPath(filePath: string, cwd: string): string {
	const resolved = resolveToCwd(filePath, cwd);

	if (fileExists(resolved)) {
		return resolved;
	}

	// Windows can be case-sensitive per directory / on long paths; find the
	// real on-disk casing before falling back to POSIX screenshot variants.
	const windowsCaseVariant = tryWindowsCaseInsensitivePath(resolved);
	if (windowsCaseVariant && fileExists(windowsCaseVariant)) {
		return windowsCaseVariant;
	}

	// Try macOS AM/PM variant (narrow no-break space before AM/PM)
	const amPmVariant = tryMacOSScreenshotPath(resolved);
	if (amPmVariant !== resolved && fileExists(amPmVariant)) {
		return amPmVariant;
	}

	// Try NFD variant (macOS stores filenames in NFD form)
	const nfdVariant = tryNFDVariant(resolved);
	if (nfdVariant !== resolved && fileExists(nfdVariant)) {
		return nfdVariant;
	}

	// Try curly quote variant (macOS uses U+2019 in screenshot names)
	const curlyVariant = tryCurlyQuoteVariant(resolved);
	if (curlyVariant !== resolved && fileExists(curlyVariant)) {
		return curlyVariant;
	}

	// Try combined NFD + curly quote (for French macOS screenshots like "Capture d'écran")
	const nfdCurlyVariant = tryCurlyQuoteVariant(nfdVariant);
	// Compare against nfdVariant (not resolved): if curly-quote substitution was a
	// no-op, nfdCurlyVariant === nfdVariant and fileExists() was already tried at
	// the NFD branch above — skip the redundant accessSync.
	if (nfdCurlyVariant !== nfdVariant && fileExists(nfdCurlyVariant)) {
		return nfdCurlyVariant;
	}

	return resolved;
}
