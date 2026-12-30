import { lazy, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	AlertTriangle, ArrowLeft, CheckCheck, CheckCircle2, FileText, GitPullRequest,
	Globe, History, Plus, Radio, RefreshCw, Search, Terminal, Workflow, X,
} from "lucide-react";
import type {
	RadarIncident, RadarPull, RadarPreview, RadarRequest, RadarResponse,
	RadarRule, RadarSnapshot, RadarSpec, RadarSuggestions,
	WatchPreview, WatchRule, WatchSpec,
} from "@tomsun28/pizza-protocol";
import { OpenWorkspaceContext } from "@/lib/open-workspace-context";
import { defaultWatchSpec, searchWatchHistory, suggestedSpec } from "@/lib/radar";
import { isTracking, pullDraft, pullLink, visiblePulls, type RadarFeed } from "@/lib/radar-pulls";
import { repairPlan } from "@/lib/radar-repair";
import { saveDraft } from "@/lib/composer-drafts";
import { isTauri } from "@/lib/platform";
import { gitWorktreeCreate, gitWorktreeList, sendCommandAwait, subscribeEvents } from "@/lib/transport";
import { Z } from "@/lib/z-index";
import { cn } from "@/lib/utils";
import { Button, MiniSwitch } from "./ui";
import { ErrorText } from "./radar/shared";
import { WatchIncidentRow, WatchRow } from "./radar/WatchRecords";

const PullList = lazy(() => import("./radar/PullList"));
const Records = lazy(() => import("./radar/Records"));
const WatchForm = lazy(() => import("./radar/WatchForm"));
const GenericWatchForm = lazy(() => import("./radar/GenericWatchForm"));

type Page = "overview" | "pick" | "watch" | "github_pr" | "github_actions" | "history";
type Action = Exclude<RadarRequest, { op: "suggest" | "list" }>;
type Notice =
	| { key: "enabled" | "updated" | "checkedNow" | "resolvedNotice" }
	| { key: "mutedHint"; id: string; generic?: boolean }
	| { key: "stopped"; url: string };

function normalizeSnapshot(raw: RadarSnapshot): RadarSnapshot {
	return {
		...raw,
		watches: Array.isArray(raw.watches) ? raw.watches : [],
		watchEvents: Array.isArray(raw.watchEvents) ? raw.watchEvents : [],
		watchHealth: raw.watchHealth ?? {},
		pulls: Array.isArray(raw.pulls) ? raw.pulls : [],
		pullHealth: raw.pullHealth ?? {},
		autoTrack: raw.autoTrack ?? false,
	};
}

function DraftPreview({ text, close }: { text: string; close: () => void }) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState(false);
	const field = useRef<HTMLTextAreaElement>(null);
	return <div className="mx-1 mt-1 space-y-2 rounded-lg bg-surface-2 p-2 text-xs">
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

function PullTrackForm({ disabled, busy, autoTrack, onTrack, onAutoTrack }: {
	disabled: boolean;
	busy: boolean;
	autoTrack: boolean;
	onTrack: (url: string) => void;
	onAutoTrack: (enabled: boolean) => void;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const [url, setUrl] = useState("");
	return <div className="space-y-3 p-2">
		<form className="space-y-2" onSubmit={e => {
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
		</form>
		<div className="flex items-center gap-3 rounded-lg border border-border/70 bg-surface-2/60 px-2.5 py-2">
			<div className="min-w-0 flex-1">
				<span className="font-medium">{t("automatic")}</span>
				<p className="mt-0.5 text-[10px] leading-4 text-muted">{t(autoTrack ? "automaticOn" : "automaticOff")}</p>
			</div>
			<MiniSwitch tone="accent" checked={autoTrack} disabled={busy}
				aria-label={t("automatic")} onChange={onAutoTrack} />
		</div>
	</div>;
}

function SourcePicker({ autoTrack, offline, onPick }: {
	autoTrack: boolean;
	offline: boolean;
	onPick: (kind: "command" | "http" | "github_pr" | "github_actions") => void;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const sources = [
		{ kind: "command" as const, icon: Terminal, badge: t("sourceTagLocal"), disabled: false },
		{ kind: "http" as const, icon: Globe, badge: t("sourceTagNetwork"), disabled: offline },
		{ kind: "github_pr" as const, icon: GitPullRequest, badge: autoTrack ? t("autoOnTag") : undefined, disabled: false },
		{ kind: "github_actions" as const, icon: Workflow, badge: "GitHub", disabled: offline },
	];
	return <div className="space-y-2 p-2">
		<p className="px-0.5 text-[11px] leading-relaxed text-muted">{t("pickSourceHint")}</p>
		<div className="grid grid-cols-1 gap-1.5">
			{sources.map(({ kind, icon: Icon, badge, disabled }) => (
				<button key={kind} type="button" disabled={disabled} onClick={() => onPick(kind)}
					className="flex w-full items-start gap-2.5 rounded-lg border border-border/70 bg-bg/50 px-2.5 py-2 text-left transition-colors hover:border-accent/60 hover:bg-surface-2 disabled:opacity-45">
					<span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-accent">
						<Icon size={15} />
					</span>
					<span className="min-w-0 flex-1">
						<span className="flex items-center gap-1.5">
							<span className="font-medium text-fg">{t("source_" + kind)}</span>
							{badge && <span className="rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted">{badge}</span>}
						</span>
						<span className="mt-0.5 block text-[11px] leading-4 text-muted">{t("sourceDesc_" + kind)}</span>
					</span>
				</button>
			))}
		</div>
	</div>;
}

export function RadarMenu({ workspace, workspaceId, isMainAgent, sessionId, disabled, analyze, onFeed, streaming, open, onOpenChange: setOpen }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onFeed?: (feed: RadarFeed) => void;
	streaming?: boolean;
	workspace?: string | null;
	workspaceId: string;
	isMainAgent?: boolean;
	sessionId?: string;
	disabled: boolean;
	analyze: (text: string) => boolean;
}) {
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
	// GitHub Actions watch form state
	const [ghSpec, setGhSpec] = useState<RadarSpec>();
	const [editingGh, setEditingGh] = useState<RadarRule>();
	const [ghPreview, setGhPreview] = useState<RadarPreview>();
	// Generic Command/HTTP watch form state
	const [watchSpec, setWatchSpec] = useState<WatchSpec>();
	const [editingWatch, setEditingWatch] = useState<WatchRule>();
	const [watchPreview, setWatchPreview] = useState<WatchPreview>();
	// History search for generic watch events
	const [historyQuery, setHistoryQuery] = useState("");
	const [historyState, setHistoryState] = useState("");

	const [local, setLocal] = useState<RadarSuggestions>();
	const untouched = useRef(false);
	const rulesRef = useRef<RadarRule[]>([]);
	const [pending, setPending] = useState<Action | "repair" | "refresh">();
	const [error, setError] = useState("");
	const [loadError, setLoadError] = useState("");
	const [notice, setNotice] = useState<Notice>();
	const openWorkspace = useContext(OpenWorkspaceContext);
	const busy = !!pending;
	const latestList = useRef<AbortController>();

	const request = useCallback(async (payload: RadarRequest) => {
		const res = await sendCommandAwait<RadarResponse>({ type: "radar", workspaceId, request: payload }, 50000);
		if (!res.success || !res.data) throw new Error(res.error ?? "Event watches unavailable");
		if ("rules" in res.data) return normalizeSnapshot(res.data);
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
		if (!open || disabled || page !== "github_actions") return;
		let stale = false;
		void request({ op: "suggest" }).then(result => {
			if (!stale && "workflows" in result) {
				setLocal(result);
				if (untouched.current) setGhSpec(suggestedSpec(result, rulesRef.current));
			}
		}).catch(() => { /* Manual entry is always available. */ });
		return () => { stale = true; };
	}, [open, disabled, request, page]);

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
		const unread = [
			...data.watchEvents.filter(i => i.state === "open" && !i.read),
			...data.items.filter(i => i.state === "open" && !i.read),
			...data.pulls.filter(p => !p.read && isTracking(p)),
		];
		if (unread.some(i => !lastUnread.current.has(i.id)) && typeof BroadcastChannel !== "undefined") {
			const channel = new BroadcastChannel("pizza-radar");
			channel.postMessage({ unread: unread.length });
			channel.close();
		}
		lastUnread.current = new Set(unread.map(i => i.id));
	}, [data]);

	const goToOverview = useCallback((id?: string) => {
		setDraftText("");
		setFocus(id);
		setError("");
		setNotice(undefined);
		setGhPreview(undefined);
		setGhSpec(undefined);
		setEditingGh(undefined);
		setWatchPreview(undefined);
		setWatchSpec(undefined);
		setEditingWatch(undefined);
		untouched.current = false;
		setPage("overview");
	}, []);

	const openGenericForm = useCallback((spec: WatchSpec, existing?: WatchRule) => {
		setDraftText("");
		setError("");
		setNotice(undefined);
		setWatchPreview(undefined);
		setEditingWatch(existing);
		setWatchSpec(spec);
		setPage("watch");
	}, []);

	const openGithubActionsForm = useCallback((draft?: RadarSpec, existing?: RadarRule) => {
		setDraftText("");
		setError("");
		setNotice(undefined);
		setGhPreview(undefined);
		setEditingGh(existing);
		untouched.current = !draft && !existing;
		setGhSpec(draft ?? suggestedSpec(local, rulesRef.current));
		setPage("github_actions");
	}, [local]);

	const showPull = useCallback((id: string) => {
		const pull = data?.pulls.find(p => p.id === id);
		goToOverview(id);
		if (pull && !isTracking(pull)) setPage("history");
		setOpen(true);
	}, [data, goToOverview, setOpen]);

	useEffect(() => {
		if (data && !streaming && !disabled) onFeed?.({ workspace: workspaceId, pulls: data.pulls, open: showPull });
	}, [onFeed, workspaceId, data, streaming, disabled, showPull]);

	useLayoutEffect(() => {
		if (open) return;
		preparing.current?.abort();
		goToOverview();
	}, [open, goToOverview]);

	const dismiss = useCallback(() => setOpen(false), [setOpen]);
	const home = page === "overview";
	const wideForm = page === "watch" || page === "github_actions";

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
			else if (!home && !busy) goToOverview();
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
	}, [open, home, busy, draftText, goToOverview, dismiss]);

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
	}, [open, wideForm]);

	const history = page === "history";
	const pulls = open ? visiblePulls(data?.pulls ?? [], history, focus) : [];
	const activeWatchEvents = (data?.watchEvents ?? []).filter(i => i.state === "open")
		.concat((data?.watchEvents ?? []).filter(i => i.state === "observing"));
	const historyWatchEvents = history ? searchWatchHistory(data?.watchEvents ?? [], historyQuery, historyState) : [];
	const unreadWatchEvents = (data?.watchEvents ?? []).filter(i => i.state === "open" && !i.read).length;
	const unreadGhItems = (data?.items ?? []).filter(i => i.state === "open" && !i.read).length;
	const unreadPulls = (data?.pulls ?? []).filter(p => !p.read && isTracking(p)).length;
	const unread = unreadWatchEvents + unreadGhItems + unreadPulls;
	const degraded = Object.values(data?.watchHealth ?? {}).some(h => h.error)
		|| Object.values(data?.health ?? {}).some(h => h.error)
		|| data?.pulls.some(p => isTracking(p) && data.pullHealth[p.id]?.error);
	const hasDraft = Boolean(data?.watchDraft || data?.draft);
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
			if ("probe" in result && "ticket" in result) {
				setWatchSpec(result.spec);
				setWatchPreview(result);
			} else if ("ticket" in result && "runs" in result) {
				untouched.current = false;
				setGhSpec(result.spec);
				setGhPreview(result);
			} else if ("rules" in result) {
				rulesRef.current = result.rules;
				setData(result);
				if (action.op === "check" && result.health[action.ruleId]?.checked && !result.health[action.ruleId].error) {
					setNotice({ key: "checkedNow" });
				}
				if (action.op === "checkWatch" && result.watchHealth[action.watchId]?.checked && !result.watchHealth[action.watchId].error) {
					setNotice({ key: "checkedNow" });
				}
				if (action.op === "enable" || action.op === "updateDelay" || action.op === "createWatch" || action.op === "updateWatch") {
					goToOverview();
					setNotice({ key: action.op === "enable" || action.op === "createWatch" ? "enabled" : "updated" });
				}
				if (action.op === "trackPull") {
					const url = action.url.trim().replace(/\/$/, "").toLowerCase();
					const pull = result.pulls.find(p => pullLink(p) === url);
					goToOverview(pull?.id);
					if (pull && !isTracking(pull)) setPage("history");
				}
				if (action.op === "stopPull") {
					const pull = result.pulls.find(p => p.id === action.id);
					if (pull) setNotice({ key: "stopped", url: pullLink(pull) });
				}
				if (action.op === "mute") setNotice({ key: "mutedHint", id: action.incidentId });
				if (action.op === "muteWatchEvent") setNotice({ key: "mutedHint", id: action.incidentId, generic: true });
				if (action.op === "resolveWatchEvent") setNotice({ key: "resolvedNotice" });
			}
			return true;
		} catch (e) {
			if (controller.signal.aborted) return false;
			setError(e instanceof Error ? e.message : String(e));
			if (action.op === "enable" || action.op === "updateDelay") setGhPreview(undefined);
			if (action.op === "createWatch" || action.op === "updateWatch") setWatchPreview(undefined);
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

	const title = (() => {
		if (page === "pick") return t("newWatch");
		if (page === "watch") return t(editingWatch ? "editWatchTitle" : watchSpec?.source.kind === "http" ? "source_http" : "source_command");
		if (page === "github_pr") return t("source_github_pr");
		if (page === "github_actions") return t(editingGh ? "editDelay" : "source_github_actions");
		if (page === "history") return t("history");
		return t("title");
	})();

	const checking = pending && typeof pending === "object" ? pending : undefined;
	const totalWatches = (data?.watches.length ?? 0) + pulls.length + (data?.rules.length ?? 0);
	const empty = totalWatches === 0 && activeWatchEvents.length === 0 && !data?.items.some(i => i.state === "open" || i.state === "observing") && !hasDraft;
	const hasHistory = Boolean(pulls.length || data?.items.length || data?.watchEvents.length);

	return <div className="relative" ref={wrapper}>
		<button type="button" ref={trigger} title={t("title")} aria-label={t("title")}
			aria-description={unread ? t("unreadCount", { n: unread }) : undefined} aria-expanded={open}
			aria-controls={open ? panelId : undefined} disabled={disabled}
			className={cn("flex size-8 items-center justify-center rounded-full transition-colors disabled:opacity-40",
				open ? "bg-surface text-fg" : "text-muted hover:bg-surface hover:text-fg")}
			onClick={() => open ? dismiss() : setOpen(true)}>
			<Radio className="size-4" />
			{unread ? <span className="absolute right-0.5 top-0.5 size-2 rounded-full bg-danger" title={t("unreadCount", { n: unread })} />
				: (degraded || hasDraft) && <span className={cn("absolute right-0.5 top-0.5 size-2 rounded-full", degraded ? "bg-warning" : "bg-accent")} />}
		</button>
		{open && <div ref={panel} id={panelId} role="dialog" aria-label={title} aria-busy={busy}
			className={cn("absolute bottom-full left-0 mb-2 flex max-w-[calc(100vw-1.5rem)] flex-col rounded-xl border border-border bg-surface p-1 text-xs text-fg shadow-xl",
				Z.menu, wideForm ? "w-[34rem]" : "w-96")}>
			<div className="flex shrink-0 items-center gap-2 px-2 py-1.5">
				{home ? <Radio className="size-3.5 shrink-0 text-accent" /> :
					<button type="button" className="-ml-1 rounded p-1 text-muted hover:bg-surface-2 hover:text-fg" aria-label={t("back")}
						disabled={busy} onClick={() => {
							if ((page === "watch" && !editingWatch) || page === "github_pr" || (page === "github_actions" && !editingGh)) {
								setError("");
								setWatchPreview(undefined);
								setGhPreview(undefined);
								setPage("pick");
							} else goToOverview();
						}}>
						<ArrowLeft size={14} />
					</button>}
				<h3 className="shrink-0 font-medium">{title}</h3>
				{home && <>
					<span className="hidden rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted min-[410px]:block">
						{i18n.t(isMainAgent ? "schedule.scopeMain" : "schedule.scopeWorkspace")}
					</span>
					<span className="ml-auto flex shrink-0 items-center gap-0.5">
						<button type="button" className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
							disabled={busy} title={i18n.t("schedule.refresh")} onClick={() => { setPending("refresh"); void refresh().finally(() => setPending(undefined)); }}>
							<RefreshCw size={12} className={pending === "refresh" ? "animate-spin" : ""} />
						</button>
						<button type="button" className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted hover:bg-surface-2 hover:text-fg"
							disabled={busy} onClick={() => setPage("history")}><History size={13} />{t("history")}</button>
					</span>
				</>}
			</div>

			<div ref={scroll} key={page} className={cn("min-h-0 overflow-y-auto overscroll-contain", !wideForm && "max-h-[26rem]")}>
				{draftText && <DraftPreview key={draftText} text={draftText} close={() => setDraftText("")} />}
				{(error || loadError) && <div role="alert" className="mx-1 my-1 flex items-center gap-2 rounded-lg bg-danger/10 p-2 text-xs">
					<AlertTriangle size={14} className="shrink-0 text-danger" />
					<div className="min-w-0 flex-1 break-words"><ErrorText error={error || loadError} /></div>
					{loadError && <Button size="sm" onClick={refresh}>{t("retryLoad")}</Button>}
				</div>}
				{data && (disabled || !data.owner || data.offline) && <p role="status" className="px-2 py-1 text-warning">{t(disabled ? "disconnected" : data.offline ? "offline" : "owner")}</p>}
				{notice && <div role="status" className="mx-1 my-1 flex items-center gap-2 rounded-lg bg-accent/10 px-2 py-1.5 text-[11px]">
					<CheckCircle2 size={14} className="shrink-0 text-accent" /><span className="flex-1">{t(notice.key)}</span>
					{notice.key === "mutedHint" && <button type="button" disabled={locked} className="text-accent underline"
						onClick={() => act(notice.generic ? { op: "unmuteWatchEvent", incidentId: notice.id } : { op: "unmute", incidentId: notice.id })}>{t("undo")}</button>}
					{notice.key === "stopped" && <button type="button" disabled={locked || data?.offline} className="text-accent underline"
						onClick={() => act({ op: "trackPull", url: notice.url })}>{t("undo")}</button>}
					<button type="button" aria-label={t("closeNotice")} onClick={() => setNotice(undefined)}><X size={14} /></button>
				</div>}
				{!data && !loadError && <p role="status" className="px-2 py-3 text-muted">{t("loading")}</p>}

				{home && data?.watchDraft && <button type="button" disabled={locked}
					className="flex w-full items-center gap-2 rounded-lg p-2 text-left text-accent hover:bg-surface-2"
					onClick={() => openGenericForm(data.watchDraft!)}>
					<FileText size={14} />{t("draft")} · {data.watchDraft.name}
				</button>}
				{home && data?.draft && <button type="button" disabled={locked}
					className="flex w-full items-center gap-2 rounded-lg p-2 text-left text-accent hover:bg-surface-2"
					onClick={() => openGithubActionsForm(data.draft)}>
					<FileText size={14} />{t("draft")} · {data.draft.repo}
				</button>}

				<Suspense fallback={<p role="status" className="px-2 py-3 text-muted">{t("loading")}</p>}>
					{data && (
						page === "pick" ? <SourcePicker autoTrack={data.autoTrack} offline={data.offline} onPick={kind => {
							if (kind === "command" || kind === "http") openGenericForm(defaultWatchSpec(kind));
							else if (kind === "github_pr") setPage("github_pr");
							else openGithubActionsForm();
						}} />
						: page === "watch" && watchSpec ? <GenericWatchForm
							spec={watchSpec}
							editing={editingWatch}
							preview={watchPreview}
							sessionId={sessionId}
							busy={busy}
							locked={locked || (watchSpec.source.kind === "http" && data.offline)}
							onEdit={next => {
								setError("");
								setWatchSpec(next);
								setWatchPreview(undefined);
							}}
							onTest={value => void act({ op: "testWatch", spec: value })}
							onSave={ticket => void act(editingWatch
								? { op: "updateWatch", ticket, watchId: editingWatch.id, revision: editingWatch.revision }
								: { op: "createWatch", ticket })}
						/>
						: page === "github_pr" ? <PullTrackForm
							disabled={locked || data.offline}
							busy={busy}
							autoTrack={data.autoTrack}
							onTrack={url => void act({ op: "trackPull", url })}
							onAutoTrack={enabled => void act({ op: "autoTrack", enabled })}
						/>
						: page === "github_actions" && ghSpec ? <WatchForm
							spec={ghSpec}
							editing={editingGh}
							suggestions={local}
							rules={data.rules}
							preview={ghPreview}
							sessionId={sessionId}
							busy={busy}
							locked={locked || data.offline}
							onEdit={value => {
								untouched.current = false;
								setError("");
								setGhSpec(value);
								if (!ghPreview || ghPreview.spec.repo !== value.repo || ghPreview.spec.workflow !== value.workflow ||
									ghPreview.spec.branch !== value.branch ||
									JSON.stringify(ghPreview.spec.action ?? { kind: "notify" }) !== JSON.stringify(value.action ?? { kind: "notify" })) {
									setGhPreview(undefined);
								}
							}}
							onPreview={value => void act({ op: "preview", spec: value })}
							onEnable={ticket => void act(editingGh
								? { op: "updateDelay", ticket, ruleId: editingGh.id, revision: editingGh.revision }
								: { op: "enable", ticket })}
						/>
						: history ? <>
							{!hasHistory && <p className="px-2 py-3 text-muted">{t("historyHint")}</p>}
							{data.watchEvents.length > 0 && <>
								<h4 className="px-2 pt-2 text-[11px] text-muted">{t("watchEventHistory")}</h4>
								<div className="m-2 flex flex-wrap gap-1.5">
									<label className="flex min-w-40 flex-1 items-center gap-2 rounded-lg border border-border px-2.5 focus-within:border-accent">
										<Search size={14} className="shrink-0 text-fg/60" />
										<input type="search" className="h-7 min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-fg/60"
											aria-label={t("searchEvents")} placeholder={t("searchEvents")}
											value={historyQuery} onChange={e => setHistoryQuery(e.target.value)} />
									</label>
									<select className="h-7 rounded-lg border border-border bg-bg px-2 text-xs"
										aria-label={t("all")} value={historyState} onChange={e => setHistoryState(e.target.value)}>
										<option value="">{t("all")}</option>
										{(["open", "observing", "resolved", "muted", "cancelled", "expired"] as const).map(s => (
											<option key={s} value={s}>{t("watchState_" + s, { defaultValue: t(s) })}</option>
										))}
									</select>
								</div>
								{historyWatchEvents.length === 0 ? <p className="py-3 text-center text-xs text-muted">{t("noMatch")}</p>
									: <div className="divide-y divide-border/60">
										{historyWatchEvents.map(item => (
											<WatchIncidentRow key={item.id + "-" + item.state + "-" + item.triggers}
												item={item} locked={locked} history act={req => void act(req)} analyze={fillDraft} />
										))}
									</div>}
							</>}
							{!!pulls.length && <>
								<h4 className="px-2 pt-2 text-[11px] text-muted">{t("pastPulls")}</h4>
								<PullList key={focus} data={data} pulls={pulls} focus={focus} locked={locked}
									checking={checking?.op === "refreshPull" ? checking.id : undefined} act={act} prepare={preparePull} />
							</>}
							{data.items.length > 0 && <Records data={data} page="history" locked={locked}
								act={req => void act(req)} editDelay={rule => {
									const { repo, workflow, branch, waitMinutes, action } = rule;
									openGithubActionsForm({ repo, workflow, branch, waitMinutes, action }, rule);
								}} repair={isTauri() && openWorkspace ? repair : undefined} analyze={fillDraft} />}
						</>
						: <>
							{empty && <div className="px-2.5 py-3 text-xs leading-relaxed text-muted">{t("emptyDescription")}</div>}

							{activeWatchEvents.length > 0 && <>
								<div className="flex items-center justify-between px-2 pt-1.5">
									<h4 className="text-[11px] font-medium text-muted">{t("activeEvents")}</h4>
									{unreadWatchEvents + unreadGhItems > 1 && <Button size="sm" variant="ghost" disabled={locked}
										iconLeft={<CheckCheck size={13} />} onClick={() => void act({ op: "readAll" })}>{t("allRead")}</Button>}
								</div>
								<div className="divide-y divide-border/60">
									{activeWatchEvents.map(item => (
										<WatchIncidentRow key={item.id + "-" + item.state + "-" + item.triggers}
											item={item} locked={locked} history={false} act={req => void act(req)} analyze={fillDraft} />
									))}
								</div>
							</>}

							{data.watches.length > 0 && <>
								<h4 className="px-2 pt-2 text-[11px] text-muted">{t("watchesSection")} · {data.watches.length}</h4>
								<div className="divide-y divide-border/60">
									{data.watches.map(watch => (
										<WatchRow key={watch.id + "-" + watch.revision} data={data} watch={watch} locked={locked}
											checking={checking?.op === "checkWatch" && checking.watchId === watch.id}
											act={req => void act(req)}
											onEdit={w => openGenericForm({
												name: w.name, source: w.source, intervalSeconds: w.intervalSeconds,
												waitMinutes: w.waitMinutes, action: w.action,
											}, w)} />
									))}
								</div>
							</>}

							{!!pulls.length && <>
								<h4 className="px-2 pt-2 text-[11px] text-muted">{t("pullsSection")} · {pulls.length}</h4>
								<PullList key={focus} data={data} pulls={pulls} focus={focus} locked={locked}
									checking={checking?.op === "refreshPull" ? checking.id : undefined} act={act} prepare={preparePull} />
							</>}

							{(data.items.length > 0 || data.rules.length > 0) && <Records data={data} page="overview" locked={locked}
								checking={checking?.op === "check" ? checking.ruleId : undefined}
								act={req => void act(req)} editDelay={rule => {
									const { repo, workflow, branch, waitMinutes, action } = rule;
									openGithubActionsForm({ repo, workflow, branch, waitMinutes, action }, rule);
								}} repair={isTauri() && openWorkspace ? repair : undefined} analyze={fillDraft} />}
						</>
					)}
				</Suspense>
			</div>

			{home && data && <>
				<div className="my-1 border-t border-border/60" />
				<button type="button" disabled={locked} onClick={() => setPage("pick")}
					className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors hover:bg-surface-2 disabled:opacity-40">
					<Plus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
					<span className="min-w-0 flex-1">
						<span className="block text-fg">{t("newWatch")}</span>
						<span className="block text-[10px] text-muted">{t("newWatchHint")}</span>
					</span>
				</button>
			</>}
		</div>}
	</div>;
}
