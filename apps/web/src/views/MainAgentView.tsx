import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight, BookOpen, Brain, Check, ChevronRight, Copy, FileText, MessageSquare, Moon, PenLine, RefreshCw, Search, UserRound, X } from "lucide-react";
import { MainDocumentEditor } from "@/components/MainDocumentEditor";
import { MainAgentDelegations } from "@/components/MainAgentDelegations";
import { Markdown } from "@/components/Markdown";
import { PET_SETTINGS_PATH } from "@/lib/pet";
import { PetFigure } from "@/components/PetFigure";
import { MiniSwitch, Spinner } from "@/components/ui";
import { getMainDocument, getMainJournals, setMainDreaming, type MainAgentDocument, type MainAgentProfileState, type MainJournalPage } from "@/lib/main-agent-profile";
import { prefillComposer } from "@/lib/composer-prefill";
import { cn } from "@/lib/utils";

type Page = "overview" | "memories" | "journal";

export default function MainAgentView({ workspace, data, running, connected }: {
	workspace: string;
	data: MainAgentProfileState;
	running: boolean;
	connected: boolean;
}) {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();
	const { profile, error, loading, refresh, pet: petState } = data;
	const { pet } = petState;
	const [page, setPage] = useState<Page>("overview");
	const [query, setQuery] = useState("");
	const [sourceId, setSourceId] = useState<string | null>(null);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [document, setDocument] = useState<MainAgentDocument | null>(null);
	const [documentError, setDocumentError] = useState("");
	const [documentLoading, setDocumentLoading] = useState(false);
	const [documentVersion, setDocumentVersion] = useState(0);
	const [copiedPath, setCopiedPath] = useState(false);
	const [savedNotice, setSavedNotice] = useState(false);
	const [journal, setJournal] = useState<MainJournalPage>({ entries: [] });
	const [journalLoading, setJournalLoading] = useState(false);
	const [journalError, setJournalError] = useState("");
	const [dreamSaving, setDreamSaving] = useState(false);
	const [dreamError, setDreamError] = useState(false);
	async function toggleDreaming(enabled: boolean) {
		setDreamSaving(true);
		setDreamError(false);
		try {
			await setMainDreaming(enabled);
			await refresh();
		} catch {
			setDreamError(true);
		} finally {
			setDreamSaving(false);
		}
	}
	const scroll = useRef<HTMLDivElement>(null);
	const savedScroll = useRef(0);
	const journalGeneration = useRef(0);
	const copyPathTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const savedNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (copyPathTimer.current) clearTimeout(copyPathTimer.current);
		if (savedNoticeTimer.current) clearTimeout(savedNoticeTimer.current);
	}, []);
	useEffect(() => {
		setJournal(profile?.journal ?? { entries: [] });
		journalGeneration.current++;
		setJournalLoading(false); setJournalError("");
	}, [profile?.journal]);
	useEffect(() => () => { journalGeneration.current++; }, []);
	useEffect(() => {
		if (!connected || page !== "journal" || profile?.dreaming?.status !== "running") return;
		const id = window.setInterval(() => void refresh(), 10_000);
		return () => window.clearInterval(id);
	}, [connected, page, profile?.dreaming?.status, refresh]);
	useEffect(() => {
		let cancelled = false;
		setDocument(null); setDocumentError("");
		if (!sourceId) return;
		setDocumentLoading(true);
		void getMainDocument(sourceId).then((result) => {
			if (!cancelled) setDocument(result);
		}).catch((e) => { if (!cancelled) setDocumentError(String(e)); })
			.finally(() => { if (!cancelled) setDocumentLoading(false); });
		return () => { cancelled = true; };
	}, [sourceId, workspace, documentVersion]);
	useEffect(() => {
		if (!sourceId || editingId) return;
		const focus = () => { setDocumentVersion((value) => value + 1); };
		window.addEventListener("focus", focus);
		return () => window.removeEventListener("focus", focus);
	}, [sourceId, editingId]);
	const open = (id: string) => {
		savedScroll.current = scroll.current?.scrollTop ?? 0;
		setSourceId(id); setEditingId(null);
		if (scroll.current) scroll.current.scrollTop = 0;
	};
	const back = () => {
		setSourceId(null); setEditingId(null);
		requestAnimationFrame(() => { if (scroll.current) scroll.current.scrollTop = savedScroll.current; });
	};
	const editor = (id: string, label: string) => <MainDocumentEditor key={`${workspace}:${id}`} workspace={workspace} sourceId={id} label={label}
		onCommitted={() => {
			void refresh();
			setSavedNotice(true);
			if (savedNoticeTimer.current) clearTimeout(savedNoticeTimer.current);
			savedNoticeTimer.current = setTimeout(() => setSavedNotice(false), 2000);
		}} onCancel={() => setEditingId(null)} onSaved={(saved) => { setEditingId(null); if (sourceId === id) setDocument(saved); }} />;
	const copySourcePath = (path: string) => {
		void navigator.clipboard?.writeText(path).then(() => {
			setCopiedPath(true);
			if (copyPathTimer.current) clearTimeout(copyPathTimer.current);
			copyPathTimer.current = setTimeout(() => setCopiedPath(false), 1500);
		}).catch(() => {});
	};

	const moreJournal = async () => {
		if (!journal.nextBefore || journalLoading) return;
		const request = ++journalGeneration.current;
		setJournalLoading(true); setJournalError("");
		try {
			const next = await getMainJournals(journal.nextBefore);
			if (request === journalGeneration.current) setJournal((old) => ({ entries: [...old.entries, ...next.entries], nextBefore: next.nextBefore }));
		} catch (e) { if (request === journalGeneration.current) setJournalError(String(e)); }
		finally { if (request === journalGeneration.current) setJournalLoading(false); }
	};
	const name = profile?.soul.name?.trim() || t("layout.agent");
	const editAppearance = t("mainAgent.editAppearance");
	const avatar = <div className="group/avatar relative h-12 w-12 shrink-0">
		<button type="button" onClick={() => navigate(PET_SETTINGS_PATH)} aria-label={editAppearance} title={editAppearance}
			className="flex h-12 w-12 items-center justify-center overflow-hidden rounded-xl bg-surface-2/60 transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent">
			<PetFigure mood={petState.activity?.mood ?? pet?.mood ?? (running ? "thinking" : "idle")} size={44} halo={false} />
		</button>
		<span aria-hidden="true" className="pointer-events-none absolute -bottom-1 -right-1 flex h-[18px] w-[18px] items-center justify-center rounded-full border-2 border-surface bg-fg text-bg shadow-sm transition-transform group-hover/avatar:scale-110">
			<PenLine className="h-2.5 w-2.5" strokeWidth={2.2} />
		</span>
	</div>;
	const action = "inline-flex items-center gap-1 rounded text-[11px] text-muted transition-colors hover:text-accent focus-visible:outline-2 focus-visible:outline-accent";
	const sectionTitle = (label: string, target?: Page, editableSource?: string) => <div className="mb-3 flex items-center justify-between gap-2"><h3 className="text-xs font-semibold text-fg">{label}</h3>{editableSource && editingId !== editableSource && <button className={action} aria-label={`${t("mainAgent.edit")} ${label}`} onClick={() => setEditingId(editableSource)}><PenLine className="h-3 w-3" />{t("mainAgent.edit")}</button>}{target && <button className={action} onClick={() => { setPage(target); if (scroll.current) scroll.current.scrollTop = 0; }}>{t("mainAgent.viewAll")}<ArrowRight className="h-3 w-3" /></button>}</div>;
	const empty = (text: string, prompt: string) => <div className="rounded-xl border border-dashed border-border px-4 py-4 text-xs leading-relaxed text-muted"><p>{text}</p><button className={cn(action, "mt-3 text-accent")} onClick={() => prefillComposer(workspace, prompt)}>{t("mainAgent.startInChat")}<ArrowRight className="h-3 w-3" /></button></div>;
	const memories = (profile?.memories ?? []).filter((entry) => `${entry.title} ${entry.summary} ${entry.sourceId}`.toLowerCase().includes(query.toLowerCase()));
	const profileMatches = !query || `${t("mainAgent.userProfileMemory")} ${profile?.userProfile?.summary ?? ""}`.toLowerCase().includes(query.toLowerCase());
	const userProfileRow = profile?.userProfile && profileMatches ? <button key={profile.userProfile.sourceId} onClick={() => open(profile.userProfile!.sourceId)} className="group flex w-full items-start gap-3 border-b border-border/60 py-3.5 text-left hover:text-accent">
		<UserRound className="mt-0.5 h-4 w-4 shrink-0 text-accent" strokeWidth={1.5} /><span className="min-w-0 flex-1"><span className="flex items-center gap-2 text-xs font-medium">{t("mainAgent.userProfileMemory")}<span className="rounded bg-accent/10 px-1.5 py-0.5 text-[9px] font-normal text-accent">{t("mainAgent.userProfileBadge")}</span></span>{profile.userProfile.summary && <span className="mt-1 line-clamp-2 block text-[11px] leading-relaxed text-muted">{profile.userProfile.summary}</span>}</span><ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted/60" />
	</button> : null;
	const memoryRows = (items: typeof memories) => items.map((entry) => <button key={entry.sourceId} disabled={entry.status === "stale" || entry.status === "unavailable"} onClick={() => open(entry.sourceId)} className="group flex w-full items-start gap-3 border-b border-border/60 py-3.5 text-left last:border-b-0 hover:text-accent disabled:cursor-not-allowed disabled:opacity-60">
		<FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted" strokeWidth={1.5} /><span className="min-w-0 flex-1"><span className="block break-words text-xs font-medium">{entry.title}</span>{entry.summary && <span className="mt-1 line-clamp-2 block text-[11px] leading-relaxed text-muted">{entry.summary}</span>}{entry.status !== "indexed" && <span className="mt-1 block text-[10px] text-muted">{t(`mainAgent.memoryStatus.${entry.status}`)}</span>}</span><ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted/60" />
	</button>);
	const renderJournal = (entries: MainJournalPage["entries"], groupByMonth = false) => {
		if (!groupByMonth) {
			return entries.map((entry) => <button key={entry.sourceId} onClick={() => open(entry.sourceId)} className="block w-full rounded-lg py-3 text-left hover:bg-surface-2/40">
				<span className="text-[10px] tabular-nums text-muted">{new Date(`${entry.date}T12:00:00`).toLocaleDateString(i18n.language, { year: "numeric", month: "short", day: "numeric" })}</span>
				<span className="mt-1.5 block text-xs font-medium">{entry.title}</span><span className="mt-1.5 line-clamp-3 block text-[11px] leading-relaxed text-muted">{entry.preview}</span>
			</button>);
		}
		const groups: Array<{ monthKey: string; label: string; items: MainJournalPage["entries"] }> = [];
		for (const entry of entries) {
			const monthKey = entry.date.slice(0, 7);
			let group = groups.find((g) => g.monthKey === monthKey);
			if (!group) {
				const label = new Date(`${entry.date}T12:00:00`).toLocaleDateString(i18n.language, { year: "numeric", month: "long" });
				group = { monthKey, label, items: [] };
				groups.push(group);
			}
			group.items.push(entry);
		}
		return groups.map((group) => (
			<div key={group.monthKey} className="mb-4 last:mb-0">
				<div className="mb-1 text-[10px] font-medium text-muted">{group.label}</div>
				{group.items.map((entry) => <button key={entry.sourceId} onClick={() => open(entry.sourceId)} className="block w-full rounded-lg py-3 text-left hover:bg-surface-2/40">
					<span className="text-[10px] tabular-nums text-muted">{new Date(`${entry.date}T12:00:00`).toLocaleDateString(i18n.language, { month: "short", day: "numeric" })}</span>
					<span className="mt-1.5 block text-xs font-medium">{entry.title}</span><span className="mt-1.5 line-clamp-3 block text-[11px] leading-relaxed text-muted">{entry.preview}</span>
				</button>)}
			</div>
		));
	};
	const agentMood = petState.activity?.mood ?? pet?.mood ?? "idle";
	const statusDotClass = !connected
		? "bg-muted"
		: agentMood === "sad"
			? "bg-danger"
			: running || petState.activity?.busy
				? agentMood === "waiting"
					? "bg-warning"
					: "bg-accent animate-pulse motion-reduce:animate-none"
				: "bg-success";
	const documentHeading = sourceId
		? sourceId === profile?.soul.sourceId
			? t("mainAgent.identity")
			: sourceId === profile?.userProfile?.sourceId
				? t("mainAgent.userProfileMemory")
				: (profile?.memories.find((m) => m.sourceId === sourceId)?.title ?? sourceId.split("/").pop()?.replace(/\.md$/, "") ?? sourceId)
		: "";
	return (
		<div className="flex h-full min-w-0 flex-col bg-surface" data-main-agent-profile>
			<div className="flex min-h-12 shrink-0 items-center justify-between gap-2 px-5 py-2">
				{sourceId || page !== "overview" ? <button className={cn(action, "text-xs")} onClick={() => sourceId ? back() : setPage("overview")}><ArrowLeft className="h-3.5 w-3.5" />{t("mainAgent.back")}</button> : <h2 className="text-sm font-semibold">{t("mainAgent.profileTitle")}</h2>}
				<div className="flex items-center gap-2">
					{savedNotice && <span role="status" className="inline-flex items-center gap-1 text-[11px] text-success"><Check className="h-3 w-3" />{t("mainAgent.saved")}</span>}
					<button className="rounded-md p-1.5 text-muted hover:bg-surface-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50" disabled={editingId !== null} aria-label={t("mainAgent.refresh")} title={editingId !== null ? t("mainAgent.refreshDisabledEditing") : t("mainAgent.refresh")} onClick={() => { void refresh(); if (sourceId) setDocumentVersion((v) => v + 1); }}><RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin motion-reduce:animate-none")} /></button>
				</div>
			</div>
			{error && <div role="alert" className="mx-5 mb-3 rounded-lg border border-danger/20 bg-danger/5 p-3 text-[11px] text-danger"><p>{t("mainAgent.loadError")}</p><p className="mt-1 break-words opacity-80">{error}</p><button className="mt-2 underline" onClick={() => { void refresh(); }}>{t("mainAgent.retry")}</button></div>}
			<div ref={scroll} className="scrollbar-hide min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-6">
				{sourceId ? <div>
					<div className="mb-4 space-y-1.5">
						<div className="flex items-start justify-between gap-2">
							<h3 className="min-w-0 break-words text-sm font-semibold text-fg">{documentHeading}</h3>
							<div className="flex shrink-0 items-center gap-2">
								{document && editingId !== sourceId && (
									<button
										type="button"
										className={action}
										onClick={() => prefillComposer(workspace, t("mainAgent.discussDocumentPrompt", { title: documentHeading, path: sourceId }))}
									>
										<MessageSquare className="h-3 w-3" />
										{t("mainAgent.discussInChat")}
									</button>
								)}
								{document && editingId !== sourceId && <button className={cn(action, "shrink-0")} onClick={() => setEditingId(sourceId)}><PenLine className="h-3 w-3" />{t("mainAgent.edit")}</button>}
							</div>
						</div>
						<div className="flex items-center gap-1.5 text-[10px] text-muted">
							<span className="min-w-0 truncate font-mono" title={sourceId}>{sourceId}</span>
							<button type="button" onClick={() => copySourcePath(sourceId)} className="shrink-0 rounded p-0.5 text-muted hover:bg-surface-2 hover:text-fg" title={t(copiedPath ? "common.copied" : "mainAgent.copyPath")} aria-label={t(copiedPath ? "common.copied" : "mainAgent.copyPath")}>
								{copiedPath ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
							</button>
						</div>
					</div>
					{editingId === sourceId ? editor(sourceId, t("mainAgent.documentContent")) : documentLoading ? <div className="flex justify-center py-10"><Spinner /></div> : documentError ? <div role="alert" className="break-words text-xs text-danger">{documentError}<button className="ml-2 underline" onClick={() => setDocumentVersion((v) => v + 1)}>{t("mainAgent.retry")}</button></div> : document && <div className="break-words text-xs"><Markdown>{document.content}</Markdown></div>}
				</div> : !profile ? loading ? <div aria-label={t("mainAgent.loading")} className="animate-pulse space-y-6 motion-reduce:animate-none"><div className="h-20 rounded-xl bg-surface-2" /><div className="h-32 rounded-xl bg-surface-2" /><div className="h-40 rounded-xl bg-surface-2" /></div> : null : page === "memories" ? <div>
					<div className="mb-4 flex items-baseline justify-between gap-2">
						<h3 className="text-sm font-semibold">{t("mainAgent.memories")}</h3>
						{query && <span className="font-mono text-[10px] text-muted">{memories.length + (userProfileRow ? 1 : 0)}/{(profile.memories?.length ?? 0) + (profile.userProfile ? 1 : 0)}</span>}
					</div>
					<label className="mb-2 flex items-center gap-2 rounded-lg border border-border bg-bg px-3">
						<Search className="h-3.5 w-3.5 shrink-0 text-muted" />
						<input className="min-w-0 flex-1 bg-transparent py-2 text-xs outline-none" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); } }} placeholder={t("mainAgent.searchMemories")} aria-label={t("mainAgent.searchMemories")} />
						{query && <button type="button" onClick={() => setQuery("")} aria-label={t("history.clearSearch")} className="rounded p-0.5 text-muted hover:bg-surface-2 hover:text-fg"><X className="h-3 w-3" /></button>}
					</label>
					{userProfileRow}{memories.length ? memoryRows(memories) : !userProfileRow && <p className="py-6 text-xs text-muted">{t(query ? "mainAgent.noMatches" : "mainAgent.noMemories")}</p>}{profile.memoriesTruncated && <p className="mt-3 text-[11px] text-muted">{t("mainAgent.memoryLimit")}</p>}
				</div> : page === "journal" ? <div>
					<h3 className="mb-3 text-sm font-semibold">{t("mainAgent.journal")}</h3>
					{profile.dreaming && <section className="mb-4 rounded-lg border border-border/70 bg-surface-2/40 px-3 py-2.5">
						<div className="flex items-center justify-between gap-3">
							<h4 className="flex items-center gap-2 text-xs font-medium"><Moon className="h-3.5 w-3.5 text-accent" />{t("mainAgent.dreaming")}</h4>
							<MiniSwitch checked={profile.dreaming.enabled} onChange={(value) => void toggleDreaming(value)}
								disabled={!connected || dreamSaving} tone="accent" aria-label={t("mainAgent.dreaming")} />
						</div>
						<p className="mt-1 text-[11px] leading-relaxed text-muted">{t("mainAgent.dreamHint")}</p>
						{profile.dreaming.status && <p className="mt-1.5 text-[11px] text-fg/80">
							{profile.dreaming.date} · {t(`mainAgent.dreamStatus.${profile.dreaming.status}`)}
						</p>}
						{profile.dreaming.status === "completed" && profile.dreaming.noteCount != null && <>
							<p className="mt-1 text-[11px] tabular-nums text-fg/80">{t("mainAgent.dreamCounts", {
								added: profile.dreaming.noteCount, merged: profile.dreaming.mergedCount ?? 0, forgotten: profile.dreaming.forgottenCount ?? 0,
							})}</p>
							{Boolean(profile.dreaming.mergedCount || profile.dreaming.forgottenCount) &&
								<p className="mt-1 break-words text-[11px] text-muted">{t("mainAgent.dreamRecovery")}</p>}
						</>}
						{dreamError && <p role="alert" className="mt-1 text-xs text-danger">{t("mainAgent.dreamError")}</p>}
					</section>}
					{journal.entries.length ? renderJournal(journal.entries, true) : empty(t("mainAgent.noJournal"), t("mainAgent.journalPrompt"))}
					{journalError && <p role="alert" className="my-2 text-xs text-danger">{journalError}</p>}{journal.nextBefore && <button className={cn(action, "mt-4")} disabled={journalLoading} onClick={() => { void moreJournal(); }}>{t(journalLoading ? "mainAgent.loading" : "mainAgent.loadMore")}</button>}
				</div> : <>
					<section className="pb-4 pt-1">
						<div className="flex items-center gap-3">
							{avatar}
							<div className="min-w-0">
								<h3 className="truncate text-lg font-semibold">{name}</h3>
								<p className="mt-1 flex items-center gap-1.5 text-[10px] text-muted">
									<span className={cn("h-1.5 w-1.5 rounded-full", statusDotClass)} />
									{t(!connected ? "mainAgent.disconnected" : running ? "mainAgent.working" : "mainAgent.idle")}
									<span className="text-border">·</span>
									{t("layout.agentSubtitle")}
								</p>
							</div>
						</div>
						<div className="mt-3.5 grid grid-cols-2 gap-2">
							<button
								type="button"
								onClick={() => { setPage("memories"); if (scroll.current) scroll.current.scrollTop = 0; }}
								className="flex items-center gap-2 rounded-lg border border-border/70 bg-surface-2/40 px-3 py-2 text-left transition-colors hover:border-accent/40 hover:bg-surface-2"
							>
								<Brain className="h-3.5 w-3.5 shrink-0 text-accent" />
								<span className="min-w-0 truncate text-[11px] font-medium text-fg">
									{t("mainAgent.memoriesCount", { count: profile.memories.length })}
								</span>
							</button>
							<button
								type="button"
								onClick={() => { setPage("journal"); if (scroll.current) scroll.current.scrollTop = 0; }}
								className="flex items-center gap-2 rounded-lg border border-border/70 bg-surface-2/40 px-3 py-2 text-left transition-colors hover:border-accent/40 hover:bg-surface-2"
							>
								<BookOpen className="h-3.5 w-3.5 shrink-0 text-accent" />
								<span className="min-w-0 truncate text-[11px] font-medium text-fg">
									{t("mainAgent.journalCount", { count: journal.entries.length })}
								</span>
							</button>
						</div>
					</section>
					<MainAgentDelegations />
					<section className="border-t border-border py-5">
						{sectionTitle(t("mainAgent.identity"), undefined, profile.soul.sourceId)}
						{editingId === profile.soul.sourceId ? editor(profile.soul.sourceId, t("mainAgent.identity")) : profile.soul.initialized ? <p className="whitespace-pre-line text-xs leading-relaxed text-fg/80">{profile.soul.summary}</p> : empty(t("mainAgent.noSoul"), t("mainAgent.soulPrompt"))}
					</section>
					<section className="border-t border-border py-5">
						{sectionTitle(t("mainAgent.aboutYou"), undefined, profile.userProfile?.sourceId)}
						{profile.userProfile && editingId === profile.userProfile.sourceId ? editor(profile.userProfile.sourceId, t("mainAgent.aboutYou")) : <><div className="mb-3 flex items-center gap-2 text-[11px] text-muted"><UserRound className="h-3.5 w-3.5" />{t("mainAgent.preferencesHint")}</div>{profile.userProfile?.summary ? <p className="line-clamp-5 whitespace-pre-line text-xs leading-relaxed text-fg/80">{profile.userProfile.summary}</p> : empty(t("mainAgent.noPreferences"), t("mainAgent.preferencesPrompt"))}</>}
					</section>
					<section className="border-t border-border py-5">{sectionTitle(t("mainAgent.memories"), "memories")}{profile.memories.length ? memoryRows(profile.memories.slice(0, 3)) : empty(t("mainAgent.noMemories"), t("mainAgent.preferencesPrompt"))}<p className="mt-2 text-[10px] leading-relaxed text-muted">{t("mainAgent.memoryHint")}</p></section>
					<section className="border-t border-border py-5">{sectionTitle(t("mainAgent.recentJournal"), "journal")}{profile.journal.entries.length ? renderJournal(profile.journal.entries.slice(0, 1)) : empty(t("mainAgent.noJournal"), t("mainAgent.journalPrompt"))}</section>
				</>}
			</div>
		</div>
	);
}
