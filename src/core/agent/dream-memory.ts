import { marked } from "marked";
import { safeLine, statedByUser } from "./dream-content.js";
import { type DreamFiles, type RemovedLine, INDEX, PROFILE } from "./dream-files.js";
import { DREAM_NOTES } from "./main-profile.js";
import { parseTopic } from "./memory-index.js";

interface Entry {
	sourceId: string;
	row: number;
	section: string;
	text: string;
}

interface Evidence {
	turn: number;
	quote: string;
}

interface Curation {
	memories: Evidence[];
	merges: { keep: number; drop: number }[];
	revisions: (Evidence & { id: number; action: "replace" | "forget" })[];
	conflicts: { turn: number; message: string }[];
}

function key(text: string): string {
	// Keep internal punctuation and case: C, C# and C++ are different facts.
	return text.normalize("NFC").trim().replace(/\s+/gu, " ").replace(/[。.]$/, "");
}

const pinned = /📌|\[(?:pin(?:ned)?|keep|置顶|保留|永久)\]|<!--\s*(?:pin|keep)\b/i;
const generatedDate = /^## \d{4}-\d{2}-\d{2}$/;

// Work only on top-level, standalone list items. Verify raw lines against
// the source because Markdown lexers can normalize line endings and spacing.
function bullets(sourceId: string, content: string): Entry[] {
	const lines = content.split(/\r?\n/);
	if (lines[0]?.trim() === "---" && lines.indexOf("---", 1) < 0) return [];
	const frontmatter = lines[0]?.trim() === "---" ? lines.indexOf("---", 1) : -1;
	const entries: Entry[] = [];
	let row = 0;
	let section = "";
	const breaks = (s: string) => s.split("\n").length - 1;
	for (const token of marked.lexer(content)) {
		if (token.type === "heading") section = token.text;
		if (token.type === "list" && !token.ordered && !pinned.test(section)) {
			let pos = row;
			for (const item of token.items) {
				const raw = item.raw.trimEnd();
				const match = /^[-*+] +(\S.*)$/.exec(raw);
				if (pos > frontmatter && match && lines[pos]?.trimEnd() === raw && !item.task && !pinned.test(raw)) {
					entries.push({ sourceId, row: pos, section, text: match[1] });
				}
				pos += breaks(item.raw);
			}
		}
		row += breaks(token.raw);
	}
	return entries;
}

function expired(text: string, date: string): boolean {
	if (/\[(?:expired|obsolete|已过期|已失效)\]$/iu.test(text)) return true;
	const until = /\[(?:expires|有效期至|到期)[:：]\s*(\d{4}-\d{2}-\d{2})\]$/iu.exec(text)?.[1];
	if (!until || until > date) return false;
	const time = Date.parse(until);
	return Number.isFinite(time) && new Date(time).toISOString().startsWith(until);
}

// An automatic correction needs a shared subject, not merely an instruction
// to change "something" somewhere in the conversation.
function related(a: string, b: string): boolean {
	const terms = (s: string) => s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
	const words = new Set(terms(a).filter(t => !/^(the|and|for|now|was|are|have|use|prefer|like|from|that|this)$/.test(t)));
	if (terms(b).some(t => words.has(t))) return true;
	for (const part of a.matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
		if (!/^(我喜|喜欢|我想|想要|需要|我用|默认|现在|以后|之前|使用|偏好)$/.test(part[1]) && b.includes(part[1])) return true;
	}
	return false;
}

function safeMerge(keep: Entry, drop: Entry): boolean {
	if (keep === drop || (drop.sourceId !== DREAM_NOTES && keep.sourceId !== drop.sourceId)) return false;
	if (keep.sourceId === drop.sourceId && drop.sourceId !== DREAM_NOTES && keep.section !== drop.section) return false;
	const negation = /不|没|无|禁止|\b(?:not|never|no|avoid|without|don’t|don't)\b/iu;
	const numbers = (s: string) => s.match(/[+-]?\d+(?:\.\d+)?/g)?.join(",") ?? "";
	return related(keep.text, drop.text) && numbers(keep.text) === numbers(drop.text) &&
		negation.test(keep.text) === negation.test(drop.text);
}

/** A review edits identified lines from one snapshot. The model never
 * supplies paths, offsets, arbitrary replacement text or shell commands. */
export class DreamMemory {
	private readonly changes = new Map<Entry, string | null>();
	private readonly retiredSources = new Set<string>();
	private readonly candidates: Entry[];
	private readonly index: Entry[];
	private merged = 0;
	private forgotten = 0;

	constructor(private files: DreamFiles, private date: string) {
		const { sources } = files;
		this.index = bullets(INDEX, sources.get(INDEX)?.content ?? "");
		const retained = new Map<string, Entry>();
		const entries: Entry[] = [];
		const ids = [...sources.keys()].filter(id => id !== files.journalId && id !== INDEX && id !== DREAM_NOTES);
		if (sources.has(DREAM_NOTES)) ids.push(DREAM_NOTES);
		for (const id of ids) {
			const seen = new Set<string>();
			for (const entry of bullets(id, sources.get(id)!.content)) {
				const { text, section } = entry;
				if (!safeLine(text) || text.length > 512) continue;
				if (expired(text, date)) {
					this.remove(entry, "forget");
					continue;
				}
				const fact = key(text);
				const local = id === DREAM_NOTES ? fact : section + "\0" + fact;
				const prior = retained.get(fact);
				// The same short label in two unrelated topics need not be the same fact.
				const duplicate = prior && prior.sourceId !== id && (id === DREAM_NOTES ||
					(fact.length >= 6 && (prior.sourceId === PROFILE || prior.section === section)));
				if (seen.has(local) || duplicate) {
					this.remove(entry, "merge");
					continue;
				}
				seen.add(local);
				if (!prior) retained.set(fact, entry);
				if (text.length <= 240 && !/\[(?:expires|有效期至|到期)[:：]/i.test(text)) entries.push(entry);
			}
		}
		// Spend a fixed budget on existing facts, including earlier dates.
		const offset = Math.floor(Date.parse(date) / 86400000) * 17 % (entries.length || 1);
		const ordered = entries.length <= 48 ? entries : entries.slice(offset).concat(entries.slice(0, offset));
		let budget = 4800;
		this.candidates = ordered.slice(0, 48).filter(entry => (budget -= entry.text.length) >= 0);
	}

	get inventory() {
		return this.candidates.map(({ sourceId, text, section }, id) => ({
			id, text, source: sourceId === PROFILE ? "profile" : sourceId === DREAM_NOTES ? "dream" : "topic",
			section: safeLine(section) ? section.slice(0, 60) : "",
		}));
	}

	private remove(entry: Entry, reason: "merge" | "forget"): void {
		this.changes.set(entry, null);
		if (reason === "merge") this.merged++;
		else {
			this.retiredSources.add(entry.sourceId);
			this.forgotten++;
		}
	}

	private reconcileIndex(): void {
		const seen = new Set<string>();
		const outdated = new Set([...this.retiredSources].map(id => id.slice("memory/".length).normalize("NFC")));
		for (const entry of this.index.slice().reverse()) {
			const parsed = parseTopic("- " + entry.text);
			if (!parsed || !safeLine(entry.text)) continue;
			const [name, summary] = parsed;
			if (seen.has(name)) this.remove(entry, "merge");
			else if (!this.files.filenames.has(name)) this.remove(entry, "forget");
			else if (summary && outdated.has(name)) {
				// Don't keep injecting a summary describing a forgotten fact.
				// Retain the topic link. Main can read it and refresh the summary.
				this.changes.set(entry, entry.text.slice(0, -summary.length).replace(/[\s—–:-]+$/, ""));
			}
			seen.add(name);
		}
	}

	private review(report: Curation, users: string[]): string[] {
		const blocked = new Set(report.conflicts.map(c => c.turn));
		const verified = ({ turn, quote }: Evidence) => !blocked.has(turn) && statedByUser(users[turn], quote);
		const kept = new Set<Entry>();
		for (const revision of report.revisions) {
			const { id, action, quote } = revision;
			const entry = this.candidates[id];
			if (!entry || this.changes.has(entry) || !verified(revision) || !related(entry.text, quote)) continue;
			if (action === "forget") {
				if (!/忘掉|忘记|删掉|删除|作废|不再|已失效|已过期|\b(?:forget|remove|delete|invalid|outdated|expired|no longer)\b/iu.test(quote)) continue;
				if (/不要|没有|别删|别忘|勿删|未失效|未过期|\b(?:don['’]t|do not|never|not)\b/iu.test(quote)) continue;
				this.remove(entry, "forget");
			} else {
				if (!/改用|改成|现在|目前|搬到|已经|以后|更正|取代|\b(?:now|instead|moved|changed|switched|correction|replaced)\b/iu.test(quote)) continue;
				if (key(entry.text) === key(quote)) continue;
				this.changes.set(entry, quote);
				this.retiredSources.add(entry.sourceId);
				this.forgotten++;
			}
		}
		for (const pair of report.merges) {
			const keep = this.candidates[pair.keep];
			const drop = this.candidates[pair.drop];
			if (!keep || !drop || kept.has(drop) || this.changes.has(keep) || this.changes.has(drop) || !safeMerge(keep, drop)) continue;
			this.remove(drop, "merge");
			kept.add(keep);
		}
		// Include prose, protected bullets and entries outside the model window
		// when checking for repeats, including facts just retired this night.
		const seen = new Set(report.revisions.map(candidate => key(candidate.quote)));
		for (const doc of this.files.sources.values()) {
			if (doc.sourceId === this.files.journalId) continue;
			for (const line of doc.content.split(/\r?\n/)) seen.add(key(line.replace(/^[-*+] +/, "")));
		}
		const additions: string[] = [];
		for (const memory of report.memories) {
			const fact = key(memory.quote);
			if (!verified(memory) || fact.length < 3 || seen.has(fact) || expired(memory.quote, this.date)) continue;
			if (/忘记|删除|忘掉|不要记|请记住|\b(?:forget|remember|remove|delete)\b/iu.test(memory.quote)) continue;
			seen.add(fact);
			additions.push("- " + memory.quote);
		}
		return additions;
	}

	plan(report: Curation | undefined, users: string[], zh: boolean) {
		const additions = report ? this.review(report, users) : [];
		this.reconcileIndex();
		const edits = new Map<string, string>();
		const removed: RemovedLine[] = [];
		const byFile = new Map<string, Map<number, string | null>>();
		for (const [entry, replacement] of this.changes) {
			let rows = byFile.get(entry.sourceId);
			if (!rows) {
				rows = new Map();
				byFile.set(entry.sourceId, rows);
			}
			rows.set(entry.row, replacement);
		}
		for (const [id, rows] of byFile) {
			const original = this.files.sources.get(id)!;
			const lines = original.content.split(/(?<=\n)/);
			for (const [row, replacement] of rows) {
				const text = lines[row];
				removed.push({ sourceId: id, line: row + 1, text });
				lines[row] = replacement == null ? "" : text.replace(/^([-*+] +)[^\r\n]*/, (_, prefix) => prefix + replacement);
			}
			if (id === DREAM_NOTES) {
				// Drop empty date sections created by previous dreams, leaving
				// any manually added text and non-date headings intact.
				let empty = true;
				for (let i = lines.length - 1; i >= 0; i--) {
					const line = lines[i].trim();
					if (generatedDate.test(line)) {
						if (empty) lines[i] = "";
						empty = true;
					} else if (line) empty = false;
				}
			}
			edits.set(id, lines.join(""));
		}
		if (additions.length) {
			const current = edits.get(DREAM_NOTES) ?? this.files.sources.get(DREAM_NOTES)?.content;
			const heading = current || (zh ? "# 梦境笔记" : "# Dream notes");
			const eol = heading.includes("\r\n") ? "\r\n" : "\n";
			const gap = heading.endsWith(eol) ? eol : eol + eol;
			edits.set(DREAM_NOTES, [heading + gap + "## " + this.date, "", ...additions, ""].join(eol));
		}
		return { edits, removed, counts: { noteCount: additions.length, mergedCount: this.merged, forgottenCount: this.forgotten } };
	}
}
