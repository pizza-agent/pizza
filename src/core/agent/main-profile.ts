/** File-backed projections of the main agent's existing identity and memories. */
import { lstat, mkdir, open, readdir, realpath, writeFile, rename, unlink, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { MainAgentDocument, MainAgentProfile, MainJournalPage, MainMemorySummary } from "../../../packages/protocol/index.js";
import type { MainAgentRoots } from "../session/session-facade.js";
import { loadPetSave } from "../pet/store.js";
import { parseMemoryIndex } from "./memory-index.js";
import { buildDefaultSoulTemplate, isMainGreetingMessage, SOUL_PLACEHOLDER_MARKER } from "./main-agent.js";
import type { InteractionRecord } from "../../../packages/protocol/interaction.js";
import type { EventStore } from "../event-store/store.js";
import type { UserMessageEvent } from "../event-store/events.js";

const MAX_DOCUMENT_BYTES = 512 * 1024;
const MAX_MEMORIES = 200;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function requireMain(roots?: MainAgentRoots): MainAgentRoots {
	if (!roots) throw new Error("Agent profile is available only in the main agent session");
	return roots;
}

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel);
}

export async function readMainDocument(roots: MainAgentRoots | undefined, sourceId: string): Promise<MainAgentDocument> {
	const { mainDir, memoryDir } = requireMain(roots);
	if (typeof sourceId !== "string" || sourceId.includes("\\") || sourceId.includes("\0")) throw new Error("Invalid document source");
	const soul = sourceId === "SOUL.md";
	const parts = sourceId.split("/");
	if (!soul && (parts[0] !== "memory" || parts.length < 2 || parts.some((part) => !part || part === "." || part === "..") || !sourceId.endsWith(".md"))) {
		throw new Error("Invalid document source");
	}
	const root = await realpath(soul ? mainDir : memoryDir);
	const path = await realpath(soul ? join(mainDir, "SOUL.md") : resolve(memoryDir, ...parts.slice(1)));
	if (!inside(root, path)) throw new Error("Document is outside the main agent's files");
	const handle = await open(path, "r");
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_DOCUMENT_BYTES) throw new Error("Document is not a readable Markdown file (limit 512 KiB)");
		// Bounded read even if a file grows after stat().
		const buffer = Buffer.alloc(MAX_DOCUMENT_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead > MAX_DOCUMENT_BYTES) throw new Error("Document exceeds 512 KiB");
		const content = buffer.subarray(0, bytesRead).toString("utf8");
		return { sourceId, path, content, revision: createHash("sha256").update(content).digest("hex") };
	} finally { await handle.close(); }
}

// Serialize writes to the same canonical file so two UI saves cannot both
// pass the revision check. Files remain the source of truth for external edits.
const writes = new Map<string, Promise<unknown>>();
export async function writeMainDocument(input: MainAgentRoots | undefined, sourceId: string, content: string, expectedRevision: string, signal?: AbortSignal, expectedPath?: string): Promise<MainAgentDocument> {
	const roots = requireMain(input);
	if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_DOCUMENT_BYTES) throw new Error("Document exceeds 512 KiB");
	if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new Error("A document revision is required to save changes");
	const initial = await readMainDocument(roots, sourceId);
	if (expectedPath && initial.path !== expectedPath) throw new Error("Document path changed");
	const previous = writes.get(initial.path) ?? Promise.resolve();
	const pending = previous.catch(() => {}).then(async () => {
		const current = await readMainDocument(roots, sourceId);
		if (current.path !== initial.path || current.revision !== expectedRevision) throw new Error("DOCUMENT_CONFLICT: This file changed elsewhere. Reload the source before saving again.");
		const temporary = join(dirname(current.path), `.agent-edit-${randomUUID()}.tmp`);
		try {
			const mode = (await stat(current.path)).mode & 0o777;
			await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode });
			// Recheck external changes and links just before the atomic replacement.
			const latest = await readMainDocument(roots, sourceId);
			if (latest.path !== current.path || latest.revision !== expectedRevision) throw new Error("DOCUMENT_CONFLICT: This file changed elsewhere. Your draft has not been saved.");
			signal?.throwIfAborted();
			await rename(temporary, current.path);
			return { ...current, content, revision: createHash("sha256").update(content).digest("hex") };
		} finally { await unlink(temporary).catch(() => {}); }
	});
	writes.set(initial.path, pending);
	try { return await pending; }
	finally { if (writes.get(initial.path) === pending) writes.delete(initial.path); }
}

/** Match the app's introduction, never a generic card with a field called name. */
export function isMainGreetingCard(store: EventStore, sessionId: string, record: InteractionRecord): boolean {
	const event = store.query({
		types: ["USER_MESSAGE"], session_id: sessionId, before: record.id, reverse: true, limit: 1,
	})[0] as UserMessageEvent | undefined;
	return event?.payload.interaction_origin === "requested" && isMainGreetingMessage(event.payload.content);
}

/** Persist an explicit option even if the next model call fails. Free text
 * and hand-edited identities need interpretation in the conversation. */
export async function saveMainGreetingChoice(
	roots: MainAgentRoots, store: EventStore, sessionId: string, record: InteractionRecord,
): Promise<void> {
	const { answer, card } = record;
	if (answer?.kind !== "submit" || card.fields?.length !== 1 || card.actions?.length) return;
	const field = card.fields[0];
	if (field.id !== "name" || field.type !== "select") return;
	const name = field.options?.find((option) => option.id === answer.values.name)?.label.trim();
	if (!name || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ·.'-]{0,39}$/u.test(name)) return;
	if (!isMainGreetingCard(store, sessionId, record)) return;
	const soul = await readMainDocument(roots, "SOUL.md");
	if (soul.content !== buildDefaultSoulTemplate()) return;
	await writeMainDocument(roots, "SOUL.md", "# Identity\n\nName: " + name + "\n", soul.revision);
}

/** Keep source prose, without trying to infer personality or user facts. */
function body(content: string): string {
	return content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
}
function title(content: string, fallback: string): string {
	return /^#{1,3}\s+(.+)$/m.exec(body(content))?.[1]?.trim() || fallback.replace(/\.md$/, "");
}
function preview(content: string, length = 220, keepLines = false): string {
	return body(content).split(/\r?\n/).filter((line) => !/^\s*#/.test(line) && !/^\s*\(empty\)\s*$/i.test(line) && line.trim() !== "Long-term, stable facts about the user. Update this as you learn more.")
		.join(keepLines ? "\n" : " ").replace(/<!--([\s\S]*?)-->/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*`]/g, "").replace(keepLines ? /[^\S\n]+/g : /\s+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, length);
}

function nameField(line: string): RegExpExecArray | null {
	return /^(?:[-*+]\s+)?(Nickname|Name|昵称|小名|名字|姓名|名称)\s*[:：]\s*(.*?)\s*$/i.exec(line.replace(/\*\*|__|`/g, "").trim());
}

/** Read a stated name, including the short standalone name used by existing SOUL files. */
function soulName(content: string): { name: string; line: string } | undefined {
	const lines = body(content).replace(/<!--[\s\S]*?-->/g, "").replace(/^\s*```[^\n]*\n[\s\S]*?^\s*```[^\n]*$/gm, "").split(/\r?\n/);
	const identity = lines.findIndex((line) => /^#{1,6}\s+(?:Identity|身份(?:设定)?|我是谁)\s*$/i.test(line.trim()));
	let section = identity < 0 ? lines : lines.slice(identity + 1);
	const nextHeading = section.findIndex((line) => /^#{1,6}\s/.test(line));
	if (identity >= 0 && nextHeading >= 0) section = section.slice(0, nextHeading);
	const normalize = (value: string) => {
		const name = value.replace(/\*\*|__|`/g, "").trim().replace(/[（(][^()（）]*[)）]\s*$/, "").trim().replace(/^["'“‘]|["'”’]$/g, "").trim();
		return !name || name.includes(SOUL_PLACEHOLDER_MARKER) || /^(?:\(empty\)|未设置|未命名|暂无|none|null)$/i.test(name) ? undefined : name.slice(0, 60);
	};
	// A nickname takes precedence when a document also contains a formal name.
	const fields = section.map((line) => ({ line, field: nameField(line) })).filter((entry) => entry.field);
	fields.sort((a, b) => Number(/^(?:Name|名字|姓名|名称)$/i.test(a.field![1])) - Number(/^(?:Name|名字|姓名|名称)$/i.test(b.field![1])));
	for (const { line, field } of fields) {
		const name = normalize(field![2]);
		if (name) return { name, line };
	}
	if (identity < 0) return undefined;
	const line = section.find((line) => line.trim());
	const name = line && normalize(line);
	// Prose, role descriptions and generic headings must not become display names.
	if (name && /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}_·'-]{0,29}$/u.test(name)
		&& !/^(?:Identity|身份|我是谁|我是|你是|这是|一个)/i.test(name) && !/(?:助理|助手|搭档|智能体)/.test(name)) return { name, line: line! };
	return undefined;
}

export async function optionalDocument(roots: MainAgentRoots, id: string): Promise<MainAgentDocument | null> {
	try { return await readMainDocument(roots, id); } catch (error) { if (missing(error)) return null; throw error; }
}

export const DREAM_NOTES = "memory/dreams/notes.md";

/** Only fixed destinations may be created by the nightly review. Reject
 * aliases even inside memory so a symlink cannot target a hand-written file. */
export async function appendDreamDocument(
	roots: MainAgentRoots, sourceId: string, original: MainAgentDocument | null, section: string, signal: AbortSignal,
): Promise<void> {
	if (sourceId !== DREAM_NOTES && !/^memory\/journal\/\d{4}-\d{2}-\d{2}\.md$/.test(sourceId)) throw new Error("Invalid dream destination");
	const root = await realpath(roots.memoryDir);
	const path = join(root, sourceId.slice("memory/".length));
	const dir = dirname(path);
	signal.throwIfAborted();
	await mkdir(dir, { recursive: true });
	if ((await lstat(dir)).isSymbolicLink() || await realpath(dir) !== dir) throw new Error("Invalid dream directory");
	if (original) {
		if (original.sourceId !== sourceId || original.path !== path) throw new Error("Invalid dream file");
		const content = original.content + (original.content ? "\n\n" : "") + section + "\n";
		await writeMainDocument(roots, sourceId, content, original.revision, signal);
	} else {
		signal.throwIfAborted();
		await writeFile(path, section + "\n", { flag: "wx", mode: 0o600 });
	}
}

function validDate(value: string): boolean {
	const date = new Date(`${value}T12:00:00Z`);
	return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function listMainJournals(input: MainAgentRoots | undefined, before?: string, limit = 20): Promise<MainJournalPage> {
	const roots = requireMain(input);
	if (before !== undefined && (typeof before !== "string" || !validDate(before))) throw new Error("Invalid journal cursor");
	if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Journal limit must be between 1 and 50");
	let names: string[];
	try {
		const root = await realpath(roots.memoryDir);
		const journal = await realpath(join(root, "journal"));
		if (!inside(root, journal)) throw new Error("Journal is outside memory");
		names = (await readdir(journal)).filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name) && validDate(name.slice(0, -3)) && (!before || name.slice(0, -3) < before)).sort().reverse();
	} catch (error) { if (missing(error)) return { entries: [] }; throw error; }
	const selected = names.slice(0, limit);
	const entries = await Promise.all(selected.map(async (name) => {
		const document = await readMainDocument(roots, `memory/journal/${name}`);
		return { sourceId: document.sourceId, date: name.slice(0, -3), title: title(document.content, name), preview: preview(document.content) };
	}));
	return { entries, ...(names.length > limit ? { nextBefore: selected.at(-1)!.slice(0, -3) } : {}) };
}

export async function loadMainProfile(input?: MainAgentRoots): Promise<MainAgentProfile> {
	const roots = requireMain(input);
	const [soul, index, user, journal] = await Promise.all([
		optionalDocument(roots, "SOUL.md"), optionalDocument(roots, "memory/_index.md"),
		optionalDocument(roots, "memory/user-profile.md"), listMainJournals(roots),
	]);
	let files: string[];
	try { files = (await readdir(roots.memoryDir, { withFileTypes: true })).filter((entry) => !entry.isDirectory() && entry.name.endsWith(".md") && entry.name !== "_index.md").map((entry) => entry.name); }
	catch (error) { if (!missing(error)) throw error; files = []; }
	// The nested notebook is visible in the profile but stays out of the
	// automatically injected top-level file list.
	try {
		if ((await lstat(join(roots.memoryDir, "dreams", "notes.md"))).isFile()) files.unshift("dreams/notes.md");
	} catch (error) { if (!missing(error)) throw error; }
	const indexed = parseMemoryIndex(index?.content ?? "");
	const onDisk = new Map(files.sort().map((file) => [file.normalize("NFC"), file]));
	// user-profile.md is a first-class document like SOUL.md: it is shown in
	// the dedicated "About you" section and injected into the prompt, so it
	// is excluded from the generic memory list to avoid showing it twice.
	const all = [...new Set([...onDisk.keys(), ...indexed.keys()])].filter(
		(file) => file !== "_index.md" && file !== "user-profile.md",
	);
	const memories: MainMemorySummary[] = await Promise.all(all.slice(0, MAX_MEMORIES).map(async (file) => {
		const sourceId = "memory/" + (onDisk.get(file) ?? file);
		const summary = indexed.get(file) ?? "";
		if (!onDisk.has(file)) return { sourceId, title: file.replace(/\.md$/, ""), summary, status: "stale" as const };
		try {
			const doc = await readMainDocument(roots, sourceId);
			return { sourceId, title: title(doc.content, file), summary: summary || preview(doc.content, 140), status: indexed.has(file) ? "indexed" as const : "unindexed" as const };
		} catch {
			return { sourceId, title: file.replace(/\.md$/, ""), summary, status: "unavailable" as const };
		}
	}));
	const initialized = Boolean(soul?.content.trim()) && !soul!.content.includes(SOUL_PLACEHOLDER_MARKER);
	const identityName = soul ? soulName(soul.content) : undefined;
	const summarySource = soul?.content.split(/\r?\n/).filter((line) => line !== identityName?.line && !nameField(line)).join("\n") ?? "";
	const pet = loadPetSave();
	return {
		soul: { initialized, name: identityName?.name, summary: initialized ? preview(summarySource, 220, true) : "", sourceId: "SOUL.md" },
		userProfile: user ? { sourceId: user.sourceId, summary: preview(user.content, 220, true) } : null,
		pet: pet ? { speciesId: pet.speciesId } : null,
		memories, memoriesTruncated: all.length > MAX_MEMORIES, journal,
	};
}
