/**
 * Best-effort PowerShell lexer for the shell policy's first-command checks.
 *
 * This is intentionally small and inspectable, like the POSIX parser it
 * complements. It handles the common command separators (; | && || newline),
 * PowerShell quoting/backtick escapes, call-operator `&`, comments, and
 * nested script blocks / `$()` subexpressions. It is NOT a PowerShell parser
 * and must not be treated as a security boundary; dynamic execution such as
 * Invoke-Expression is outside its scope.
 */

const CONTROL_WORDS = new Set([
	"if", "elseif", "else", "foreach", "for", "while", "do", "switch",
	"try", "catch", "finally", "begin", "process", "end", "param",
	"return", "throw", "function", "filter", "trap", "class", "using",
]);

function isWhitespace(char: string): boolean {
	return /\s/.test(char);
}

function isVariableToken(token: string): boolean {
	return token.startsWith("$");
}

/** Find the matching close delimiter while respecting PowerShell quotes. */
function findMatching(source: string, openIndex: number, open: string, close: string): number {
	let depth = 0;
	let quote: "'" | '"' | undefined;
	for (let i = openIndex; i < source.length; i++) {
		const char = source[i];
		const next = source[i + 1];
		if (quote === "'") {
			if (char === "'" && next === "'") { i++; continue; }
			if (char === "'") quote = undefined;
			continue;
		}
		if (quote === '"') {
			if (char === "`" && next !== undefined) { i++; continue; }
			if (char === '"') quote = undefined;
			continue;
		}
		if (char === "'" || char === '"') { quote = char; continue; }
		if (char === "`" && next !== undefined) { i++; continue; }
		if (char === open) depth++;
		else if (char === close && --depth === 0) return i;
	}
	return -1;
}

/** Find command-bearing nested regions: {...}, $(...), @(...). */
function nestedCommandRegions(source: string): string[] {
	const regions: string[] = [];
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < source.length; i++) {
		const char = source[i];
		const next = source[i + 1];
		if (quote === "'") {
			if (char === "'" && next === "'") { i++; continue; }
			if (char === "'") quote = undefined;
			continue;
		}
		if (quote === '"') {
			if (char === "`" && next !== undefined) { i++; continue; }
			if (char === '"') quote = undefined;
			continue;
		}
		if (char === "'" || char === '"') { quote = char; continue; }
		if (char === "`" && next !== undefined) { i++; continue; }
		if (char === "#") { while (i < source.length && source[i] !== "\n") i++; continue; }
		const startsSubexpression = char === "$" || char === "@";
		let openIndex = -1;
		let open = "";
		let close = "";
		if (startsSubexpression && next === "(") { openIndex = i + 1; open = "("; close = ")"; }
		else if (char === "{") { openIndex = i; open = "{"; close = "}"; }
		if (openIndex < 0) continue;
		const end = findMatching(source, openIndex, open, close);
		if (end < 0) continue;
		const body = source.slice(openIndex + 1, end);
		regions.push(body);
		i = end;
	}
	return regions;
}

/** Split on top-level PowerShell command separators; single & is the call operator. */
export function splitPowerShellSegments(command: string): string[] {
	const segments: string[] = [];
	let start = 0;
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < command.length; i++) {
		const char = command[i];
		const next = command[i + 1];
		if (quote === "'") {
			if (char === "'" && next === "'") { i++; continue; }
			if (char === "'") quote = undefined;
			continue;
		}
		if (quote === '"') {
			if (char === "`" && next !== undefined) { i++; continue; }
			if (char === '"') quote = undefined;
			continue;
		}
		if (char === "'" || char === '"') { quote = char; continue; }
		if (char === "`") { i++; continue; }
		if (char === "#") { while (i < command.length && command[i] !== "\n") i++; i--; continue; }
		const two = (char === "&" || char === "|") && next === char;
		if (two || char === ";" || char === "|" || char === "\n") {
			segments.push(command.slice(start, i));
			i += two ? 1 : 0;
			start = i + 1;
		}
	}
	segments.push(command.slice(start));
	return segments;
}

/** PowerShell-aware word splitter (quotes/backticks; enough for first-word policy). */
export function splitPowerShellWords(input: string): string[] {
	const words: string[] = [];
	let current = "";
	let inWord = false;
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < input.length; i++) {
		const char = input[i];
		const next = input[i + 1];
		if (quote === "'") {
			if (char === "'" && next === "'") { current += "'"; i++; continue; }
			if (char === "'") { quote = undefined; continue; }
			current += char;
			continue;
		}
		if (quote === '"') {
			if (char === "`" && next !== undefined) { current += next; i++; continue; }
			if (char === '"') { quote = undefined; continue; }
			current += char;
			continue;
		}
		if (char === "`" && next !== undefined) { current += next; i++; inWord = true; continue; }
		if (char === "'" || char === '"') { quote = char; inWord = true; continue; }
		if (char === "#") { while (i < input.length && input[i] !== "\n") i++; i--; continue; }
		if (isWhitespace(char)) {
			if (inWord) { words.push(current); current = ""; inWord = false; }
			continue;
		}
		current += char;
		inWord = true;
	}
	if (inWord) words.push(current);
	return words;
}

/**
 * First command words PowerShell may execute in this command line. Returns
 * the command token for each top-level segment and recursively for script
 * blocks / subexpressions, skipping control keywords and bare variables.
 */
export function powerShellCommandFirstWords(command: string): string[] {
	const words: string[] = [];
	const visit = (source: string, depth: number): void => {
		if (depth > 12) return;
		for (const segment of splitPowerShellSegments(source)) {
			const tokens = splitPowerShellWords(segment);
			let i = 0;
			// Assignment prefix: $x = Get-ChildItem
			while (i + 1 < tokens.length && isVariableToken(tokens[i]!) && tokens[i + 1] === "=") i += 2;
			// Invocation operators: & command / . script
			while (i < tokens.length && (tokens[i] === "&" || tokens[i] === ".")) i++;
			const first = tokens[i];
			const literal = /^(?:[-+]?\d+(?:\.\d+)?|true|false|null)$/i.test(first ?? "");
			if (first && !isVariableToken(first) && !literal && !CONTROL_WORDS.has(first.toLowerCase()) && first !== "{" && first !== "(") {
				words.push(first);
			}
			for (const nested of nestedCommandRegions(segment)) visit(nested, depth + 1);
		}
	};
	visit(command, 0);
	return words;
}
