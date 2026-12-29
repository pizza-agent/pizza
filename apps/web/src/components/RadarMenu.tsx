import { lazy, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ArrowLeft, CheckCircle2, FileText, GitPullRequest, History, Plus, Workflow, X } from "lucide-react";
import type { RadarIncident, RadarPull, RadarPreview, RadarRequest, RadarResponse, RadarRule, RadarSnapshot, RadarSpec, RadarSuggestions } from "@tomsun28/pizza-protocol";
import { OpenWorkspaceContext } from "@/lib/open-workspace-context";
import { suggestedSpec } from "@/lib/radar";
import { isTracking, pullDraft, pullLink, visiblePulls, type RadarFeed } from "@/lib/radar-pulls";
import { repairPlan } from "@/lib/radar-repair";
import { saveDraft } from "@/lib/composer-drafts";
import { isTauri } from "@/lib/platform";
import { gitWorktreeCreate, gitWorktreeList, sendCommandAwait, subscribeEvents } from "@/lib/transport";
import { Z } from "@/lib/z-index";
import { cn } from "@/lib/utils";
import { Button, MiniSwitch } from "./ui";
import { ErrorText } from "./radar/shared";

const PullList = lazy(() => import("./radar/PullList"));
const Records = lazy(() => import("./radar/Records"));
const WatchForm = lazy(() => import("./radar/WatchForm"));

type Page = "overview" | "track" | "history";
type Action = Exclude<RadarRequest, { op: "suggest" | "list" }>;
type Notice = { key: "enabled" | "updated" | "checkedNow" } | { key: "mutedHint"; id: string } | { key: "stopped"; url: string };

function DraftPreview({ text, close }: { text: string; close: () => void }) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState(false);
	const field = useRef<HTMLTextAreaElement>(null);
	return <div className="mt-2 space-y-2 rounded-lg bg-surface-2 p-2 text-xs">
		<div className="flex items-center gap-3">
			<span className="flex-1">{t("radar.keptDraft")}</span>
			<Button size="sm" variant="outline" onClick={async () => {
				try {
					await navigator.clipboard.writeText(text);
					setCopied(true);
				} catch {
					field.current?.select();
				}
			}}>{t(copied ? "common.copied" : "mainAgent.copyDraft")}</Button>
			<button type="button" aria-label={t("radar.closeNotice")} onClick={close}><X size={14} /></button>
		</div>
		<textarea ref={field} className="w-full resize-none rounded-md bg-transparent leading-5" readOnly rows={3}
			aria-label={t("mainAgent.copyDraft")} value={text} onFocus={e => e.currentTarget.select()} />
	</div>;
}

function TrackForm({ disabled, busy, onTrack }: {
	disabled: boolean;
	busy: boolean;
	onTrack: (url: string) => void;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const [url, setUrl] = useState("");
	return <form className="space-y-2 p-2" onSubmit={e => {
		e.preventDefault();
		if (!disabled && url.trim()) onTrack(url.trim());
	}}>
		<input autoFocus type="url" required spellCheck={false} value={url} disabled={busy}
			className="h-9 w-full min-w-0 rounded-lg border border-border bg-bg px-2.5 text-xs outline-none focus:border-accent"
			aria-label={t("prLink")} placeholder={t("prLink")} onChange={e => setUrl(e.target.value)} />
		<div className="flex flex-wrap items-center gap-2">
			<p className="min-w-36 flex-1 text-[11px] leading-relaxed text-muted">{t("pullHint")}</p>
			<Button type="submit" size="sm" tone="accent" loading={busy} disabled={disabled || !url.trim()}>{t("track")}</Button>
		</div>
	</form>;
}

export function RadarMenu({ workspace, disabled, analyze, onFeed, streaming, open, onOpenChange: setOpen }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onFeed?: (feed: RadarFeed) => void;
	streaming?: boolean;
	workspace: string;
	disabled: boolean;
	analyze: (text: string) => boolean;
}) {
	const workspaceId = workspace;
	const { t, i18n } = useTranslation(undefined, { keyPrefix: "radar" });
	const wrapper = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const scroll = useRef<HTMLDivElement>(null);
	const panelId = useId();
	const [data, setData] = useState<RadarSnapshot>();
	const [draftText, setDraftText] = useState("");
	const preparing = useRef<AbortController>();
	useEffect(() => () => preparing.current?.abort(), []);
	const [focus, setFocus] = useState<string>();
	const [page, setPage] = useState<Page>("overview");
	const [spec, setSpec] = useState<RadarSpec>();
	const editingWatch = !!spec;
	const [local, setLocal] = useState<RadarSuggestions>();
	const untouched = useRef(false);
	const rulesRef = useRef<RadarRule[]>([]);
	const [editing, setEditing] = useState<RadarRule>();
	const [preview, setPreview] = useState<RadarPreview>();
	const [pending, setPending] = useState<Action | "repair">();
	const [error, setError] = useState("");
	const [loadError, setLoadError] = useState("");
	const [notice, setNotice] = useState<Notice>();
	const openWorkspace = useContext(OpenWorkspaceContext);
	const busy = !!pending;
	const latestList = useRef<AbortController>();
	const request = useCallback(async (payload: RadarRequest) => {
		const res = await sendCommandAwait<RadarResponse>({ type: "radar", workspaceId, request: payload }, 50000);
		if (!res.success || !res.data) throw new Error(res.error ?? "Radar unavailable");
		// A gateway may still be serving the previous version during a desktop update.
		if ("rules" in res.data && !Array.isArray(res.data.pulls)) {
			return { ...res.data, pulls: [], pullHealth: {}, autoTrack: false };
		}
		return res.data;
	}, [workspaceId]);

	const refresh = useCallback(async () => {
		latestList.current?.abort();
		const current = new AbortController();
		latestList.current = current;
		try {
			const snapshot = await request({ op: "list" });
			if (current.signal.aborted || !("rules" in snapshot)) return;
			rulesRef.current = snapshot.rules;
			setData(snapshot);
			setLoadError("");
		} catch (e) {
			if (!current.signal.aborted) setLoadError(e instanceof Error ? e.message : String(e));
		}
	}, [request]);

	const cancelList = useCallback(() => latestList.current?.abort(), []);
	useEffect(() => {
		if (disabled || busy) return;
		void refresh();
		const timer = setInterval(() => void refresh(), open ? 10000 : 60000);
		const unsub = subscribeEvents(event => {
			if (event.type === "RADAR_CHANGED") void refresh();
		});
		return () => {
			clearInterval(timer);
			cancelList();
			void unsub.then(stop => stop()).catch(() => {});
		};
	}, [disabled, busy, open, refresh, cancelList]);

	useEffect(() => {
		if (!open || disabled || !editingWatch) return;
		let stale = false;
		void request({ op: "suggest" }).then(result => {
			if (!stale && "workflows" in result) {
				setLocal(result);
				// Do not overwrite manual input or a draft from chat.
				if (untouched.current) setSpec(suggestedSpec(result, rulesRef.current));
			}
		}).catch(() => { /* Manual entry is always available. */ });
		return () => { stale = true; };
	}, [open, disabled, request, editingWatch]);

	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(undefined), 6500);
		return () => clearTimeout(timer);
	}, [notice]);

	useLayoutEffect(() => {
		if (scroll.current && (notice || draftText || error)) scroll.current.scrollTop = 0;
	}, [notice, draftText, error]);

	const lastUnread = useRef(new Set<string>());
	useEffect(() => {
		if (!data) return;
		const unread = [...data.items.filter(i => i.state === "open" && !i.read), ...data.pulls.filter(p => !p.read && isTracking(p))];
		if (unread.some(i => !lastUnread.current.has(i.id)) && typeof BroadcastChannel !== "undefined") {
			const channel = new BroadcastChannel("pizza-radar");
			channel.postMessage({ unread: unread.length });
			channel.close();
		}
		lastUnread.current = new Set(unread.map(i => i.id));
	}, [data]);

	const goTo = useCallback((target: Page | "new", draft?: RadarSpec, id?: string) => {
		setDraftText("");
		setFocus(id);
		setError("");
		setNotice(undefined);
		setPreview(undefined);
		untouched.current = target === "new" && !draft;
		setEditing(undefined);
		setSpec(target === "new" ? draft ?? suggestedSpec(local, rulesRef.current) : undefined);
		setPage(target === "new" ? "overview" : target);
	}, [local]);

	const showPull = useCallback((id: string) => {
		const pull = data?.pulls.find(p => p.id === id);
		goTo(pull && !isTracking(pull) ? "history" : "overview", undefined, id);
		setOpen(true);
	}, [data, goTo, setOpen]);
	useEffect(() => {
		if (data && !streaming && !disabled) onFeed?.({ workspace, pulls: data.pulls, open: showPull });
	}, [onFeed, workspace, data, streaming, disabled, showPull]);

	useLayoutEffect(() => {
		if (open) return;
		preparing.current?.abort();
		goTo("overview");
	}, [open, goTo]);
	const dismiss = useCallback(() => setOpen(false), [setOpen]);
	const home = page === "overview" && !spec;
	useEffect(() => {
		if (!open) return;
		const outside = (e: Event) => {
			if (!wrapper.current?.contains(e.target as Node)) dismiss();
		};
		const escape = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.isComposing) return;
			e.preventDefault();
			e.stopPropagation();
			if (draftText) setDraftText("");
			else if (!home && !busy) goTo("overview");
			else dismiss();
			trigger.current?.focus();
		};
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("focusin", outside, true);
		document.addEventListener("keydown", escape, true);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("focusin", outside, true);
			document.removeEventListener("keydown", escape, true);
		};
	}, [open, home, busy, draftText, goTo, dismiss]);

	// Keep the menu anchored to the composer as the window or side panes resize.
	useLayoutEffect(() => {
		const anchor = wrapper.current;
		const menu = panel.current;
		if (!open || !anchor || !menu) return;
		const fit = () => {
			const rect = anchor.getBoundingClientRect();
			menu.style.left = Math.min(0, window.innerWidth - rect.left - menu.offsetWidth - 12) + "px";
			menu.style.maxHeight = Math.max(100, rect.top - 20) + "px";
		};
		fit();
		const resize = new ResizeObserver(fit);
		resize.observe(menu);
		if (anchor.parentElement?.parentElement) resize.observe(anchor.parentElement.parentElement);
		window.addEventListener("resize", fit);
		return () => {
			resize.disconnect();
			window.removeEventListener("resize", fit);
		};
	}, [open]);

	const history = page === "history";
	const pulls = open ? visiblePulls(data?.pulls ?? [], history, focus) : [];
	const unread = (data?.pulls.filter(p => !p.read && isTracking(p)).length ?? 0) +
		(data?.items.filter(i => i.state === "open" && !i.read).length ?? 0);
	const degraded = Object.values(data?.health ?? {}).some(h => h.error) ||
		data?.pulls.some(p => isTracking(p) && data.pullHealth[p.id]?.error);
	const locked = disabled || busy || !data?.owner || !!loadError;

	async function act(action: Action) {
		if (locked) return false;
		const controller = new AbortController();
		preparing.current = controller;
		setPending(action);
		setError("");
		setNotice(undefined);
		try {
			const result = await request(action);
			if (controller.signal.aborted) return false;
			if ("ticket" in result) {
				untouched.current = false;
				setSpec(result.spec);
				setPreview(result);
			} else if ("rules" in result) {
				rulesRef.current = result.rules;
				setData(result);
				if (action.op === "check" && result.health[action.ruleId]?.checked && !result.health[action.ruleId].error) {
					setNotice({ key: "checkedNow" });
				}
				if (action.op === "enable" || action.op === "updateDelay") {
					goTo("overview");
					setNotice({ key: action.op === "enable" ? "enabled" : "updated" });
				}
				if (action.op === "trackPull") {
					const url = action.url.trim().replace(/\/$/, "").toLowerCase();
					const pull = result.pulls.find(p => pullLink(p) === url);
					goTo(pull && !isTracking(pull) ? "history" : "overview", undefined, pull?.id);
				}
				if (action.op === "stopPull") {
					const pull = result.pulls.find(p => p.id === action.id);
					if (pull) setNotice({ key: "stopped", url: pullLink(pull) });
				}
				if (action.op === "mute") setNotice({ key: "mutedHint", id: action.incidentId });
			}
			return true;
		} catch (e) {
			if (controller.signal.aborted) return false;
			setError(e instanceof Error ? e.message : String(e));
			if (action.op === "enable" || action.op === "updateDelay") setPreview(undefined);
			return false;
		} finally {
			setPending(undefined);
		}
	}

	function fillDraft(text: string) {
		if (analyze(text)) dismiss();
		else setDraftText(text);
	}

	async function preparePull(pull: RadarPull, fix: boolean) {
		if (locked) return;
		const controller = new AbortController();
		preparing.current = controller;
		setDraftText("");
		const action = { op: "refreshPull", id: pull.id } as const;
		setPending(action);
		setError("");
		try {
			const current = await request(action);
			if (controller.signal.aborted) return;
			if (!("rules" in current)) throw new Error(t("changed"));
			setData(current);
			const latest = current.pulls.find(p => p.id === pull.id);
			if (!latest || latest.updated !== pull.updated || latest.sha !== pull.sha || latest.baseSha !== pull.baseSha ||
				latest.stopped || latest.state === "merged" || latest.state === "closed" ||
				(latest.merge !== "conflict" && latest.ci !== "failed")) throw new Error(t("pullChanged"));
			fillDraft(pullDraft(latest, fix, i18n.language.startsWith("zh")));
		} catch (e) {
			if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
		} finally {
			setPending(undefined);
		}
	}

	async function repair(item: RadarIncident) {
		if (!workspace || !openWorkspace || locked) return;
		setPending("repair");
		setError("");
		try {
			const { input, ...plan } = repairPlan(item, i18n.language.startsWith("zh"));
			const latest = await request({ op: "list" });
			if (!("rules" in latest) || !latest.items.some(i => i.id === item.id && i.state === "open" &&
				i.last.id === item.last.id && i.last.attempt === item.last.attempt)) throw new Error(t("changed"));
			const trees = await gitWorktreeList(workspace);
			const existing = trees.find(tree => tree.branch === plan.branch);
			if (existing) {
				if (!existing.managed || existing.head !== plan.baseRef) throw new Error(t("mismatch"));
				await openWorkspace(existing.path);
			} else {
				const created = await gitWorktreeCreate({ repoCwd: workspace, ...plan });
				const checkout = (await gitWorktreeList(workspace)).find(tree => tree.branch === plan.branch);
				if (!checkout?.managed || checkout.head !== plan.baseRef) throw new Error(t("unexpected", { path: created.path }));
				saveDraft(created.path, { input, images: [], files: [] });
				await openWorkspace(created.path);
			}
			dismiss();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setPending(undefined);
		}
	}

	const title = t(spec ? editing ? "editDelay" : "setup" : history ? "history" : page === "track" ? "track" : "title");
	const checking = pending && pending !== "repair" ? pending : undefined;
	const empty = !pulls.length && !data?.rules.length && !data?.draft;
	return <div className="relative" ref={wrapper}>
		<button type="button" ref={trigger} title={t("title")} aria-label={t("title")}
			aria-description={unread ? t("unreadCount", { n: unread }) : undefined} aria-expanded={open}
			aria-controls={open ? panelId : undefined} disabled={disabled}
			className={cn("flex size-8 items-center justify-center rounded-full transition-colors disabled:opacity-40",
				open ? "bg-surface text-fg" : "text-muted hover:bg-surface hover:text-fg")}
			onClick={() => open ? dismiss() : setOpen(true)}>
			<GitPullRequest className="size-4" />
			{unread ? <span className="absolute right-0.5 top-0.5 size-2 rounded-full bg-danger" title={t("unreadCount", { n: unread })} />
				: (degraded || data?.draft) && <span className={cn("absolute right-0.5 top-0.5 size-2 rounded-full", degraded ? "bg-warning" : "bg-accent")} />}
		</button>
		{open && <div ref={panel} id={panelId} role="dialog" aria-label={title} aria-busy={busy}
			className={cn("absolute bottom-full left-0 mb-2 flex max-w-[calc(100vw-1.5rem)] flex-col rounded-xl border border-border bg-surface p-1 text-xs text-fg shadow-xl",
				Z.menu, spec ? "w-[32rem]" : "w-96")}>
			<div className="flex shrink-0 items-center gap-2 px-2 py-1.5">
				{home ? <GitPullRequest className="size-3.5 shrink-0 text-accent" /> :
					<button type="button" className="-ml-1 rounded p-1 text-muted hover:bg-surface-2 hover:text-fg" aria-label={t("back")}
						disabled={busy} onClick={() => goTo("overview")}><ArrowLeft size={14} /></button>}
				<h3 className="shrink-0 font-medium">{title}</h3>
				{home && <>
					<span className="hidden rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted min-[410px]:block">
						{i18n.t("schedule.scopeWorkspace")}
					</span>
					<button type="button" className="ml-auto flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted hover:bg-surface-2 hover:text-fg"
						disabled={busy} onClick={() => goTo("history")}><History size={13} />{t("history")}</button>
				</>}
			</div>
			<div ref={scroll} key={spec ? "new" : page} className={cn("min-h-0 overflow-y-auto overscroll-contain", !spec && "max-h-[26rem]")}>
				{draftText && <DraftPreview key={draftText} text={draftText} close={() => setDraftText("")} />}
				{(error || loadError) && <div role="alert" className="mx-1 my-1 flex items-center gap-2 rounded-lg bg-danger/10 p-2 text-xs">
					<AlertTriangle size={14} className="shrink-0 text-danger" />
					<div className="min-w-0 flex-1 break-words"><ErrorText error={error || loadError} /></div>
					{loadError && <Button size="sm" onClick={refresh}>{t("retryLoad")}</Button>}
				</div>}
				{data && (disabled || !data.owner || data.offline) && <p role="status" className="px-2 py-1 text-warning">{t(disabled ? "disconnected" : data.offline ? "offline" : "owner")}</p>}
				{notice && <div role="status" className="mx-1 my-1 flex items-center gap-2 rounded-lg bg-accent/10 px-2 py-1.5 text-[11px]">
					<CheckCircle2 size={14} className="shrink-0 text-accent" /><span className="flex-1">{t(notice.key)}</span>
					{notice.key === "mutedHint" && <button type="button" disabled={locked} className="text-accent underline" onClick={() => act({ op: "unmute", incidentId: notice.id })}>{t("undo")}</button>}
					{notice.key === "stopped" && <button type="button" disabled={locked || data?.offline} className="text-accent underline" onClick={() => act({ op: "trackPull", url: notice.url })}>{t("undo")}</button>}
					<button type="button" aria-label={t("closeNotice")} onClick={() => setNotice(undefined)}><X size={14} /></button>
				</div>}
				{!data && !loadError && <p role="status" className="px-2 py-3 text-muted">{t("loading")}</p>}
				{home && data?.draft && <button type="button" disabled={locked} className="flex w-full items-center gap-2 rounded-lg p-2 text-left text-accent hover:bg-surface-2" onClick={() => goTo("new", data.draft)}>
					<FileText size={14} />{t("draft")} · {data.draft.repo}
				</button>}
				<Suspense fallback={<p role="status" className="px-2 py-3 text-muted">{t("loading")}</p>}>
					{data && (spec ? <WatchForm spec={spec} editing={editing} suggestions={local} rules={data.rules} preview={preview} busy={busy}
						locked={locked || data.offline} onEdit={value => {
							untouched.current = false;
							setError("");
							setSpec(value);
							if (!preview || preview.spec.repo !== value.repo || preview.spec.workflow !== value.workflow ||
								preview.spec.branch !== value.branch) setPreview(undefined);
						}}
						onPreview={value => act({ op: "preview", spec: value })} onEnable={ticket => act(editing
							? { op: "updateDelay", ticket, ruleId: editing.id, revision: editing.revision }
							: { op: "enable", ticket })} />
						: page === "track" ? <TrackForm disabled={locked || data.offline} busy={busy} onTrack={url => act({ op: "trackPull", url })} />
						: <>
							{history && !pulls.length && !data.items.length && <p className="px-2 py-3 text-muted">{t("historyHint")}</p>}
							{history && !!pulls.length && <h4 className="px-2 pt-2 text-[11px] text-muted">{t("pastPulls")}</h4>}
							{!!pulls.length && <PullList key={focus} data={data} pulls={pulls} focus={focus} locked={locked}
								checking={checking?.op === "refreshPull" ? checking.id : undefined} act={act} prepare={preparePull} />}
							{(data.items.length > 0 || data.rules.length > 0) && <Records data={data} page={page} locked={locked}
								checking={checking?.op === "check" ? checking.ruleId : undefined}
								act={act} editDelay={rule => {
									const { repo, workflow, branch, waitMinutes } = rule;
									goTo("new", { repo, workflow, branch, waitMinutes });
									setEditing(rule);
								}} repair={isTauri() && openWorkspace ? repair : undefined} analyze={fillDraft} />}
						</>)}
				</Suspense>
				{home && data && <>
					<div className={cn("mx-1 flex items-center gap-3 px-1.5 py-2", !empty && "border-t border-border/60")}>
						<div className="min-w-0 flex-1">
							<span>{t("automatic")}</span>
							<p className="mt-0.5 text-[10px] leading-4 text-muted">{t(data.autoTrack ? "automaticOn" : "automaticOff")}</p>
						</div>
						<MiniSwitch tone="accent" checked={data.autoTrack} disabled={locked}
							aria-label={t("automatic")} onChange={enabled => void act({ op: "autoTrack", enabled })} />
					</div>
					<div className={cn("mx-1 border-t border-border/60 pt-1", !empty && "flex flex-wrap")}>
						{(["track", "new"] as const).map(target => {
							const Icon = target === "track" ? Plus : Workflow;
							return <button type="button" key={target} disabled={locked} title={t(target === "track" ? "trackHint" : "workflowHint")} onClick={() => goTo(target)}
								className={cn("flex items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-surface-2 disabled:opacity-40",
									empty ? "w-full" : "flex-1 justify-center whitespace-nowrap")}>
								<Icon size={14} className="mt-px shrink-0 text-muted" />
								<span>{t(target)}{empty && <span className="mt-0.5 block text-[10px] leading-4 text-muted">
									{t(target === "track" ? "trackHint" : "workflowHint")}
								</span>}</span>
							</button>;
						})}
					</div>
				</>}
			</div>
		</div>}
	</div>;
}
