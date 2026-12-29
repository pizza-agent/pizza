import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, GitPullRequest, CheckCircle2, FileText, History, Inbox, Plus, Radar, Radio, ShieldCheck, X } from "lucide-react";
import type { RadarIncident, RadarPull, RadarPreview, RadarRequest, RadarResponse, RadarRule, RadarSnapshot, RadarSpec, RadarSuggestions } from "@tomsun28/pizza-protocol";
import { OpenWorkspaceContext } from "@/lib/open-workspace-context";
import { suggestedSpec } from "@/lib/radar";
import { pullDraft, type RadarFeed } from "@/lib/radar-pulls";
import { repairPlan } from "@/lib/radar-repair";
import { saveDraft } from "@/lib/composer-drafts";
import { isTauri } from "@/lib/platform";
import { gitWorktreeCreate, gitWorktreeList, sendCommandAwait, subscribeEvents } from "@/lib/transport";
import { resolveScheduleScope } from "@/lib/schedule-scope";
import { cn } from "@/lib/utils";
import { Button, Modal } from "./ui";
import type { RadarPage } from "./radar/Records";
import { ErrorText } from "./radar/shared";

const PullList = lazy(() => import("./radar/PullList"));
const Records = lazy(() => import("./radar/Records"));
const WatchForm = lazy(() => import("./radar/WatchForm"));

const pages = { inbox: Inbox, pulls: GitPullRequest, rules: Radio, history: History };
type Action = Exclude<RadarRequest, { op: "suggest" | "list" }>;
type Notice = { key: "enabled" | "updated" | "checkedNow" } | { key: "mutedHint"; id: string };

function DraftPreview({ text, close }: { text: string; close: () => void }) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState(false);
	const field = useRef<HTMLTextAreaElement>(null);
	return <div className="mt-2 space-y-2 rounded-lg bg-surface p-3 text-xs">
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

export function RadarMenu({ workspace, disabled, analyze, onFeed, streaming }: {
	onFeed?: (feed: RadarFeed) => void;
	streaming?: boolean;
	workspace?: string | null;
	disabled: boolean;
	analyze: (text: string) => boolean;
}) {
	const workspaceId = resolveScheduleScope(workspace).scope === "workspace" ? workspace : undefined;
	const supported = Boolean(workspaceId && !workspaceId.startsWith("remote://"));
	const { t, i18n } = useTranslation(undefined, { keyPrefix: "radar" });
	const [open, setOpen] = useState(false);
	const [data, setData] = useState<RadarSnapshot>();
	const [draftText, setDraftText] = useState("");
	const preparing = useRef<AbortController>();
	useEffect(() => () => preparing.current?.abort(), []);
	const [focus, setFocus] = useState<string>();
	const [page, setPage] = useState<RadarPage>("inbox");
	const [spec, setSpec] = useState<RadarSpec>();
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
		if (disabled || !supported || busy) return;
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
	}, [disabled, supported, busy, open, refresh, cancelList]);

	useEffect(() => {
		if (!open || disabled) return;
		let stale = false;
		void request({ op: "suggest" }).then(result => {
			if (!stale && "workflows" in result) {
				setLocal(result);
				// Do not overwrite manual input or a draft from chat.
				if (untouched.current) setSpec(suggestedSpec(result, rulesRef.current));
			}
		}).catch(() => { /* Manual entry is always available. */ });
		return () => { stale = true; };
	}, [open, disabled, request]);

	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(undefined), 6500);
		return () => clearTimeout(timer);
	}, [notice]);

	const lastUnread = useRef(new Set<string>());
	useEffect(() => {
		if (!data) return;
		const unread = [...data.items.filter(i => i.state === "open" && !i.read), ...data.pulls.filter(p => !p.read && p.until > Date.now())];
		if (unread.some(i => !lastUnread.current.has(i.id)) && typeof BroadcastChannel !== "undefined") {
			const channel = new BroadcastChannel("pizza-radar");
			channel.postMessage({ unread: unread.length });
			channel.close();
		}
		lastUnread.current = new Set(unread.map(i => i.id));
	}, [data]);

	const showPull = useCallback((id: string) => {
		setSpec(undefined);
		setPreview(undefined);
		setEditing(undefined);
		setError("");
		setNotice(undefined);
		setPage("pulls");
		setFocus(id);
		setOpen(true);
	}, []);
	useEffect(() => {
		if (workspaceId && data && !streaming && !disabled) {
			onFeed?.({ workspace: workspaceId, pulls: data.pulls, open: showPull });
		}
	}, [onFeed, workspaceId, data, streaming, disabled, showPull]);

	if (!supported) return null;
	const pullUnread = data?.pulls.filter(p => !p.read && p.until > Date.now()).length ?? 0;
	const inboxUnread = data?.items.filter(i => i.state === "open" && !i.read).length ?? 0;
	const unread = inboxUnread + pullUnread;
	const degraded = Object.values(data?.health ?? {}).some(h => h.error);
	const locked = disabled || busy || !data?.owner || !!loadError;

	function goTo(target: RadarPage | "new", draft?: RadarSpec) {
		setDraftText("");
		setFocus(undefined);
		setError("");
		setNotice(undefined);
		setPreview(undefined);
		untouched.current = target === "new" && !draft;
		setEditing(undefined);
		setSpec(target === "new" ? draft ?? suggestedSpec(local, data?.rules) : undefined);
		if (target !== "new") setPage(target);
	}

	async function act(action: Action) {
		if (locked) return false;
		setPending(action);
		setError("");
		setNotice(undefined);
		try {
			const result = await request(action);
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
					goTo("rules");
					setNotice({ key: action.op === "enable" ? "enabled" : "updated" });
				}
				if (action.op === "mute") setNotice({ key: "mutedHint", id: action.incidentId });
			}
			return true;
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
			if (action.op === "enable" || action.op === "updateDelay") setPreview(undefined);
			return false;
		} finally {
			setPending(undefined);
		}
	}

	function fillDraft(text: string) {
		if (analyze(text)) setOpen(false);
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
			setError(e instanceof Error ? e.message : String(e));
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
			setOpen(false);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setPending(undefined);
		}
	}

	return <>
		<button type="button" title="Pizza Radar" aria-label="Pizza Radar" aria-haspopup="dialog" aria-expanded={open}
			disabled={disabled} className="relative rounded-full p-1.5 text-muted hover:bg-surface hover:text-fg"
			onClick={() => {
				if (!spec && (unread || data?.pulls.length)) goTo(pullUnread || !inboxUnread ? "pulls" : "inbox");
				setOpen(true);
			}}>
			<Radar className="size-4" />
			{unread > 0 ? <span className="absolute -right-1 -top-1 min-w-3.5 rounded-full bg-danger px-0.5 text-center text-[10px] leading-[14px] text-white">{unread > 9 ? "9+" : unread}</span>
				: (degraded || data?.draft) && <span className={cn("absolute right-0 top-0 size-2 rounded-full", degraded ? "bg-warning" : "bg-accent")} />}
		</button>
		<Modal open={open} onClose={() => {
			preparing.current?.abort();
			setDraftText("");
			setOpen(false);
		}} title="Pizza Radar" size="lg">
			<div className="flex max-h-[calc(100dvh-8rem)] min-w-0 flex-col text-sm text-fg" aria-busy={busy}>
				{!spec && data && <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
					<nav className="flex flex-wrap gap-1" aria-label="Radar">
						{(Object.keys(pages) as RadarPage[]).map(key => {
							const Icon = pages[key];
							return <button key={key} type="button" disabled={busy} aria-pressed={page === key}
								className="flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-fg/65 transition-colors hover:bg-surface aria-pressed:bg-surface-2 aria-pressed:text-fg"
								onClick={() => goTo(key)}>
								<Icon size={15} />{t(key)}
								{key === "inbox" && inboxUnread > 0 && <span className="text-xs text-danger">{inboxUnread}</span>}
								{key === "pulls" && pullUnread > 0 && <span className="text-xs text-danger">{pullUnread}</span>}
								{key === "rules" && <span className="text-xs text-fg/60">{data.rules.length}</span>}
							</button>;
						})}
					</nav>
					<Button size="sm" tone="accent" disabled={locked} iconLeft={<Plus size={14} />} onClick={() => goTo("new")}>{t("new")}</Button>
				</div>}
				{draftText && <DraftPreview key={draftText} text={draftText} close={() => setDraftText("")} />}
				{(error || loadError) && <div role="alert" className="my-2 flex items-center gap-2 rounded-lg bg-danger/10 p-3 text-xs">
					<AlertTriangle size={16} className="shrink-0 text-danger" />
					<div className="min-w-0 flex-1 break-words"><ErrorText error={error || loadError} /></div>
					{loadError && <Button size="sm" onClick={refresh}>{t("retryLoad")}</Button>}
				</div>}
				{data && (disabled || !data.owner || data.offline) && <p role="status" className="my-2 text-xs text-warning">{t(disabled ? "disconnected" : data.offline ? "offline" : "owner")}</p>}
				{notice && <div role="status" className="mt-2 flex items-center gap-2 rounded-lg bg-accent/10 px-3 py-2 text-xs">
					<CheckCircle2 size={15} className="shrink-0 text-accent" /><span className="flex-1">{t(notice.key)}</span>
					{notice.key === "mutedHint" && <button type="button" disabled={locked} className="text-accent underline" onClick={() => act({ op: "unmute", incidentId: notice.id })}>{t("undo")}</button>}
					<button type="button" aria-label={t("closeNotice")} onClick={() => setNotice(undefined)}><X size={14} /></button>
				</div>}
				<div className="min-h-0 overflow-y-auto overscroll-contain px-0.5" key={spec ? "new" : page}>
					{!data && !loadError && <p role="status" className="py-12 text-center text-fg/70">{t("loading")}</p>}
					{!spec && degraded && page !== "rules" && <button type="button" className="mt-3 flex items-center gap-2 text-xs text-fg" onClick={() => goTo("rules")}>
						<AlertTriangle size={15} className="text-warning" />{t("degraded")}
					</button>}
					{!spec && data?.draft && <button type="button" className="mt-3 flex w-full items-center gap-2 rounded-lg bg-accent/10 p-3 text-left text-xs text-accent" onClick={() => goTo("new", data.draft)}>
						<FileText size={15} />{t("draft")} · {data.draft.repo}
					</button>}
					<Suspense fallback={<p role="status" className="py-12 text-center">{t("loading")}</p>}>
					{data && (spec ? <WatchForm spec={spec} editing={editing} suggestions={local} rules={data.rules} preview={preview} busy={busy}
						locked={locked || data.offline} onEdit={value => {
							untouched.current = false;
							setError("");
							setSpec(value);
							if (!preview || preview.spec.repo !== value.repo || preview.spec.workflow !== value.workflow ||
								preview.spec.branch !== value.branch) setPreview(undefined);
						}}
						onBack={() => goTo(page)} onPreview={value => act({ op: "preview", spec: value })} onEnable={ticket => act(editing
							? { op: "updateDelay", ticket, ruleId: editing.id, revision: editing.revision }
							: { op: "enable", ticket })} />
						: page === "pulls" ? <PullList key={focus} data={data} focus={focus} locked={locked} act={act} prepare={preparePull} />
						: <Records data={data} page={page} locked={locked} checking={pending && pending !== "repair" && pending.op === "check" ? pending.ruleId : undefined}
							act={act} goTo={goTo} editDelay={rule => {
								const { repo, workflow, branch, waitMinutes } = rule;
								goTo("new", { repo, workflow, branch, waitMinutes });
								setEditing(rule);
							}} repair={isTauri() && openWorkspace ? repair : undefined} analyze={fillDraft} />)}
					</Suspense>
				</div>
				{!spec && <p className="flex items-center gap-1.5 border-t border-border pt-3 text-[11px] text-fg/65">
					<ShieldCheck size={14} />{t("noModel")}
				</p>}
			</div>
		</Modal>
	</>;
}
