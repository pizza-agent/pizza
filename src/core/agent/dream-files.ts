import { lstat, mkdir, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MainAgentDocument } from "../../../packages/protocol/index.js";
import type { MainAgentRoots } from "../session/session-facade.js";
import { appendDreamDocument, DREAM_NOTES, optionalDocument, writeMainDocument } from "./main-profile.js";

export const PROFILE = "memory/user-profile.md";
export const INDEX = "memory/_index.md";

export interface DreamFiles {
	journal: MainAgentDocument | null;
	journalId: string;
	sources: Map<string, MainAgentDocument>;
	filenames: Set<string>;
}

export interface RemovedLine {
	sourceId: string;
	line: number;
	text: string;
}

// Keep recovery copies outside the memory tree. Never offer them to the model
// or to the indexer, even if the user edits the active notebook afterwards.
async function recoveryDirectory(roots: MainAgentRoots): Promise<string> {
	const dir = join(await realpath(roots.mainDir), ".dream-recovery");
	if ((await lstat(dir)).isSymbolicLink() || await realpath(dir) !== dir) throw new Error("Invalid recovery directory");
	return dir;
}

async function pruneRecovery(roots: MainAgentRoots, date: string): Promise<void> {
	let dir: string;
	try { dir = await recoveryDirectory(roots); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const cutoff = new Date(date + "T00:00:00Z");
	cutoff.setUTCDate(cutoff.getUTCDate() - 7);
	const last = cutoff.toISOString().slice(0, 10);
	for (const file of await readdir(dir, { withFileTypes: true })) {
		if (file.isFile() && /^review-\d{4}-\d{2}-\d{2}\.json$/.test(file.name) && file.name.slice(7, 17) <= last) {
			await unlink(join(dir, file.name));
		}
	}
}

export async function loadDreamFiles(roots: MainAgentRoots, date: string, signal: AbortSignal): Promise<DreamFiles> {
	await pruneRecovery(roots, date);
	const root = await realpath(roots.memoryDir);
	const entries = await readdir(root, { withFileTypes: true });
	for (const dir of ["journal", "dreams"]) {
		const existing = entries.find(e => e.name === dir);
		if (existing && !existing.isDirectory()) throw new Error("Invalid dream directory");
	}
	const filenames = new Set(entries.map(e => e.name.normalize("NFC")));
	const topics = entries
		.filter(e => e.isFile() && !e.name.startsWith(".") && e.name.endsWith(".md") && !/^(?:SOUL|AGENTS|README)\.md$/i.test(e.name))
		.map(e => "memory/" + e.name).filter(id => id !== PROFILE && id !== INDEX).sort();
	// Rotate across large collections. Never interpret an omitted file as missing.
	const start = topics.length > 24 ? (Math.floor(Date.parse(date) / 86400000) * 24) % topics.length : 0;
	const sources = new Map<string, MainAgentDocument>();
	const journalId = `memory/journal/${date}.md`;
	const selected = topics.slice(start).concat(topics.slice(0, start)).slice(0, 24);
	for (const id of [journalId, PROFILE, INDEX, DREAM_NOTES, ...selected]) {
		signal.throwIfAborted();
		const doc = await optionalDocument(roots, id).catch(error => {
			if (selected.includes(id)) return null; // Unreadable or oversize topic.
			throw error;
		});
		if (!doc) continue;
		if (doc.path !== join(root, id.slice("memory/".length))) throw new Error("Refusing aliased memory file");
		sources.set(id, doc);
	}
	return { journal: sources.get(journalId) ?? null, journalId, sources, filenames };
}

/** Recheck the entire read set, including the retained side of a merge.
 * Each replacement then runs through the editor's serialized revision check. */
export async function saveDreamFiles(
	roots: MainAgentRoots, files: DreamFiles, date: string, edits: Map<string, string>,
	removed: RemovedLine[], journalSection: string, signal: AbortSignal,
): Promise<void> {
	if (edits.has(INDEX)) {
		const names = (await readdir(roots.memoryDir)).map(name => name.normalize("NFC"));
		if (names.length !== files.filenames.size || names.some(name => !files.filenames.has(name))) {
			throw new Error("Memory folder changed during review");
		}
	}
	for (const id of new Set([...files.sources.keys(), ...edits.keys(), files.journalId])) {
		signal.throwIfAborted();
		const current = await optionalDocument(roots, id);
		const original = files.sources.get(id);
		if (current?.path !== original?.path || current?.revision !== original?.revision) throw new Error("Memory changed during review");
	}
	if (removed.length) {
		await mkdir(join(roots.mainDir, ".dream-recovery"), { recursive: true, mode: 0o700 });
		const dir = await recoveryDirectory(roots);
		signal.throwIfAborted();
		await writeFile(join(dir, `review-${date}.json`), JSON.stringify(removed, null, 2), { mode: 0o600, flag: "wx" });
	}
	signal.throwIfAborted();
	await appendDreamDocument(roots, files.journalId, files.journal, journalSection, signal);
	for (const [id, content] of edits) {
		const original = files.sources.get(id);
		signal.throwIfAborted();
		if (original) {
			await writeMainDocument(roots, original.sourceId, content, original.revision, signal, original.path);
		} else if (id === DREAM_NOTES) {
			await appendDreamDocument(roots, DREAM_NOTES, null, content.trimEnd(), signal);
		}
	}
}
