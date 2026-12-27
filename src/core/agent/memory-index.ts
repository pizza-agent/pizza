import { estimateStringTokens } from "../compaction/token-estimation.js";

// Shared by the editable profile and the model-facing view. Only accept flat
// filenames at the start of bullets, never incidental mentions in prose.
export function parseTopic(line: string): [string, string] | undefined {
	const match = /^\s*[-*+]\s+(?:\[[^\]]+\]\(([^/\\]+\.md)\)|`([^/\\`]+\.md)`|([^/\\\s`]+?\.md))(?=$|[\s—–:-])\s*(?:[—–:-]\s*)?(.*)$/u.exec(line);
	if (!match) return undefined;
	return [(match[1] ?? match[2] ?? match[3]).normalize("NFC"), match[4].trim()];
}

export function parseMemoryIndex(content: string): Map<string, string> {
	const topics = new Map<string, string>();
	for (const line of content.split(/\r?\n/)) {
		const entry = parseTopic(line);
		if (entry) topics.set(...entry);
	}
	return topics;
}

function formatName(name: string): string {
	return /\s/.test(name) ? "`" + name + "`" : name;
}

/** Reconcile without changing the user's Markdown. Last summary wins for a
 * repeated filename. Keep non-entry lines and the user's preferred order. */
export function reconcileIndex(content: string, files: string[]): string {
	const disk = new Set(files.map((name) => name.normalize("NFC")));
	const listed = new Set<string>();
	const lines: string[] = [];
	for (const line of content.trimEnd().split(/\r?\n/).reverse()) {
		const entry = parseTopic(line);
		if (!entry) {
			lines.push(line);
			continue;
		}
		const [name, summary] = entry;
		if (listed.has(name) || name === "_index.md" || name === "user-profile.md") continue;
		listed.add(name);
		lines.push(disk.has(name) ? line : `- ${formatName(name)} (stale — listed but not found on disk) ${summary}`.trimEnd());
	}
	lines.reverse();
	const notes: string[] = [];
	for (const name of disk) {
		if (name !== "user-profile.md" && !listed.has(name)) notes.push(`- ${formatName(name)} (unindexed)`);
	}
	if (notes.length) lines.push("", "<!-- consistency check (auto-generated) -->", ...notes);
	const result = lines.join("\n").trimEnd();
	return result ? result + "\n" : "";
}

/** Budget the injected view only. Avoid splitting UTF-16 surrogate pairs. */
export function memoryExcerpt(content: string, tokens: number, notice: string): string {
	const text = content.trim();
	if (estimateStringTokens(text) <= tokens) return text;
	const available = Math.max(0, tokens - estimateStringTokens(notice) - 1);
	let end = Math.min(text.length, available * 4);
	let start = 0;
	while (start < end) {
		const mid = Math.ceil((start + end) / 2);
		if (estimateStringTokens(text.slice(0, mid)) <= available) start = mid;
		else end = mid - 1;
	}
	return text.slice(0, start).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "\n" + notice;
}

/** Prefer complete, searchable filenames over a truncated wall of summaries. */
export function compactMemoryIndex(content: string, budget = 500): string {
	if (estimateStringTokens(content) <= budget) return content.trim();
	const topics = parseMemoryIndex(content);
	const notice = "Index shortened. Read the full index or list the memory directory for other topics.";
	if (!topics.size) return memoryExcerpt(content, budget, notice);
	const lines: string[] = [];
	let remaining = budget - estimateStringTokens(notice);
	for (const [name, summary] of topics) {
		const status = summary.startsWith("(stale") ? " (stale)" : summary === "(unindexed)" ? " (unindexed)" : "";
		const line = `- ${name}${status}`;
		const cost = Math.max(8, estimateStringTokens(line + "\n"));
		if (cost > remaining) continue;
		lines.push(line);
		remaining -= cost;
	}
	return [...lines, notice].join("\n");
}
