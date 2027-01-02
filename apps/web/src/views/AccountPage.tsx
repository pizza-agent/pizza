import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Camera, ChartColumn, Check, Cloud, CloudOff, Laptop, LogOut, Pencil, RefreshCw, Smartphone } from "lucide-react";
import type { AccountRequest, AccountSnapshot, AccountUsage, AccountUser } from "@tomsun28/pizza-protocol";
import { AccountSignIn, PrivacyLink, WaitingActions } from "@/components/AccountSignIn";
import { AccountAvatar } from "@/components/AccountAvatar";
import { avatarFromFile, readAvatar, writeAvatar } from "@/lib/account-avatar";
import { Button, Card, MiniSwitch } from "@/components/ui";
import { requestAccount } from "@/lib/transport";
import { summarizeUsage, tokens, type UsageRange } from "@/lib/account-usage";
import { cn } from "@/lib/utils";
import { confirmDialog } from "@/lib/confirm";

const inputStyle = "h-10 w-full rounded-lg border border-border bg-bg px-3 text-sm text-fg outline-none focus:border-accent focus:ring-2 focus:ring-accent/15";
const linkStyle = "inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-fg/75 transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-50";
const headingStyle = "text-[15px] font-semibold tracking-tight text-fg";
type Action = (request: AccountRequest) => Promise<boolean>;
type FormProps = { submit: Action; busy: boolean; error: string };

function Profile({ user, mobile, submit, busy, error }: FormProps & { user: AccountUser; mobile?: AccountSnapshot["mobile"] }) {
	const { t, i18n } = useTranslation();
	const [edit, setEdit] = useState<"profile" | "delete" | null>(null);
	const [nameDraft, setNameDraft] = useState<string | null>(null);
	const name = nameDraft ?? user.displayName;
	const [photo, setPhoto] = useState(() => readAvatar(user.id));
	const [draft, setDraft] = useState(photo);
	const [reading, setReading] = useState(false);
	const [photoError, setPhotoError] = useState("");
	const [saved, setSaved] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);
	const disabled = busy || reading;
	const startEdit = () => {
		setEdit("profile");
		setSaved(false);
		setPhotoError("");
		setNameDraft(null);
		setDraft(photo);
	};

	const choosePhoto = async (file: File) => {
		if (!edit) startEdit();
		setReading(true);
		setPhotoError("");
		try {
			setDraft(await avatarFromFile(file));
		} catch {
			setPhotoError(t("account.invalidPhoto"));
		} finally {
			setReading(false);
		}
	};

	const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		if (disabled) return;
		if (edit === "delete") {
			if (await confirmDialog({ title: t("account.remove"), message: t("account.removeHint"), confirmLabel: t("account.removeConfirm"), danger: true })) {
				await submit({ op: "delete", userId: user.id });
			}
			return;
		}
		const displayName = name.trim();
		if (!displayName) return;
		if (displayName !== user.displayName && !await submit({ op: "rename", userId: user.id, displayName })) return;
		if (draft !== photo) {
			try {
				writeAvatar(user.id, draft);
				setPhoto(draft);
			} catch {
				setPhotoError(t("account.photoFailed"));
				return;
			}
		}
		setSaved(true);
		setEdit(null);
	};

	return (
		<Card className="rounded-2xl p-5">
			<div className="flex flex-wrap items-center justify-between gap-4">
				<div className="flex min-w-0 max-w-full items-center gap-4">
					<button type="button" title={t("account.changePhoto")} aria-label={t("account.changePhoto")}
						className="group relative inline-flex shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
						disabled={disabled || edit === "delete"}
						onClick={() => fileInput.current?.click()}>
						<AccountAvatar large name={edit === "profile" ? name.trim() || user.displayName : user.displayName}
							photo={(edit === "profile" ? draft : photo) ?? user.avatar} />
						{edit !== "delete" && <span className="absolute -right-1 -bottom-0.5 grid size-6 place-items-center rounded-full border border-border bg-bg text-fg/70 shadow-sm group-hover:text-fg">
							<Camera size={13} />
						</span>}
					</button>
					<input hidden type="file" ref={fileInput} accept="image/png,image/jpeg,image/webp"
						onChange={e => {
							const file = e.currentTarget.files?.[0];
							e.currentTarget.value = "";
							if (file) void choosePhoto(file);
						}} />
					<div className="min-w-0">
						{edit === "profile" ? <>
							<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
								<button type="button" disabled={disabled} onClick={() => fileInput.current?.click()} className="font-medium text-accent hover:underline">
									{t(reading ? "account.loading" : "account.changePhoto")}
								</button>
								{draft && <button type="button" disabled={disabled} className="text-fg/70 hover:text-fg" onClick={() => { setDraft(null); setPhotoError(""); }}>
									{t(user.avatar ? "account.restorePhoto" : "account.resetPhoto")}
								</button>}
							</div>
							<p className="mt-1.5 text-xs leading-5 text-fg/65">{t("account.photoHint")}</p>
						</> : <>
							<h2 className="truncate text-lg font-semibold tracking-tight" title={user.displayName} dir="auto">{user.displayName}</h2>
							<p className="mt-1 text-xs text-fg/65">{t("account.joined", { date: new Date(user.createdAt).toLocaleDateString(i18n.language, { dateStyle: "medium" }) })} · <PrivacyLink /></p>
						</>}
					</div>
				</div>
				{!edit && <div className="flex flex-wrap gap-2">
					<button type="button" className={cn(linkStyle, "border border-border bg-bg px-3 py-2 text-fg")} disabled={busy} onClick={startEdit}><Pencil size={14} />{t("account.edit")}</button>
					<button type="button" className={linkStyle} disabled={busy} onClick={() => void submit({ op: "logout", userId: user.id })}><LogOut size={14} />{t("account.logout")}</button>
				</div>}
			</div>
			{edit && <form onSubmit={onSubmit} className="mt-5 space-y-4 border-t border-border pt-4">
				{edit === "profile" ? (
					<label className="block max-w-md text-[13px] font-medium">{t("account.name")}
						<input name="displayName" autoComplete="nickname" required maxLength={48} value={name} onChange={e => setNameDraft(e.target.value)}
							className={cn(inputStyle, "mt-1.5")} />
					</label>
				) : <p className="text-xs leading-5 text-fg/75">{t("account.removeHint")}</p>}
				{photoError && <p role="alert" className="text-xs text-danger">{photoError}</p>}
				<div className="flex flex-wrap gap-2">
					<Button type="submit" tone={edit === "delete" ? "danger" : "accent"} variant="solid"
						disabled={disabled || (edit === "profile" && (!name.trim() || (name.trim() === user.displayName && draft === photo)))}>
						{t(edit === "delete" ? "account.remove" : "account.save")}
					</Button>
					<Button type="button" disabled={disabled} onClick={() => setEdit(null)}>{t("account.cancel")}</Button>
					{edit === "profile" && <button type="button" disabled={disabled} onClick={() => { setEdit("delete"); setPhotoError(""); }}
						className={cn(linkStyle, "ml-auto text-danger")}>{t("account.remove")}</button>}
				</div>
			</form>}
			{error ? <p role="alert" className="mt-3 text-xs text-danger">{error}</p>
				: saved && <p role="status" className="mt-3 flex items-center gap-1.5 text-xs text-accent"><Check size={14} />{t("account.saved")}</p>}
			{mobile && <div className="mt-5 flex items-center gap-4 border-t border-border pt-4">
				<div className="hidden w-16 shrink-0 place-items-center @min-[420px]:grid">
					<span className="grid size-10 place-items-center rounded-xl bg-surface-2 text-fg/75">
						<Smartphone size={21} strokeWidth={1.75} />
					</span>
				</div>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<h3 className={headingStyle}>{t("account.mobile")}</h3>
						{mobile.enabled && <span role="status" className="inline-flex items-center gap-1.5 text-xs text-fg/65">
							<span className={cn("size-1.5 rounded-full", mobile.connected ? "bg-success" : "bg-amber-500")} />
							{t(mobile.connected ? "account.mobileReady" : "account.mobileWaiting")}
						</span>}
					</div>
					<p className="mt-1 text-xs leading-5 text-fg/65">{t("account.mobileHint")}</p>
				</div>
				<MiniSwitch aria-label={t("account.mobile")} checked={mobile.enabled} disabled={disabled}
					onChange={enabled => void submit({ op: "mobile", enabled, userId: user.id })} />
			</div>}
		</Card>
	);
}

const tokenColors = {
	input: "bg-accent", output: "bg-sky-500", cacheRead: "bg-violet-400", cacheWrite: "bg-amber-400",
};
const tokenKeys = ["input", "output", "cacheRead", "cacheWrite"] as const;

function UsageDashboard({ usage, local, range, setRange }: {
	usage: AccountUsage; local: boolean; range: UsageRange; setRange: (range: UsageRange) => void;
}) {
	const { t, i18n } = useTranslation();
	const [hover, setHover] = useState("");
	const { total, days, models } = summarizeUsage(usage, range);
	const includesPizza = models.some(m => m.provider === "pizza-api");
	const direct = models.some(m => m.provider !== "pizza-api");
	const active = days.find(d => d.day === hover) ?? days[days.length - 1];
	const max = Math.max(1, ...days.map(tokens));
	const number = (n: number) => n.toLocaleString(i18n.language);
	const cost = (n: number) => n > 0 && n < 0.0001 ? "<$0.0001" : "$" + n.toLocaleString(i18n.language, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
	const date = (day: string) => day.slice(5).replace("-", "/");
	const dayText = (d: typeof active) => t("account.day", { date: date(d.day), tokens: number(tokens(d)), calls: number(d.calls), count: d.calls, cost: cost(d.cost) });
	return (
		<>
			<Card className="overflow-hidden bg-bg p-0">
				<div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-4">
					<h3 className={headingStyle}>{t("account.trend")}</h3>
					<div role="group" aria-label={t("account.period")} className="flex rounded-lg bg-surface-2 p-0.5">
						{([1, 7, 30] as const).map(n => <button type="button" key={n} aria-pressed={range === n}
							className={cn("rounded-md px-2.5 py-1 text-xs", range === n ? "bg-bg font-medium shadow-sm" : "text-fg/65 hover:text-fg")}
							onClick={() => { setRange(n); setHover(""); }}>{n === 1 ? t("account.today") : t("account.range", { n })}</button>)}
					</div>
				</div>
				<dl className="grid grid-cols-2 gap-3 px-5 py-5 tabular-nums @min-[460px]:grid-cols-3">
					{[[t("account.tokens"), number(tokens(total))], [t("account.calls"), number(total.calls)], [t(includesPizza ? "pool.directEstimate" : "account.cost"), includesPizza && !direct ? "—" : cost(total.cost)]].map(([label, value]) => (
						<div key={label} className="first:col-span-2 @min-[460px]:first:col-span-1">
							<dt className="text-xs text-fg/65">{label}</dt>
							<dd className="mt-1 break-all text-lg font-semibold tracking-tight @min-[620px]:text-2xl">{value}</dd>
						</div>
					))}
				</dl>
				{total.calls ? <>
					{range === 1 ? <div className="px-5">
						<div className="flex items-center justify-between gap-2 text-[11px] text-fg/70">
							<span>{t("account.composition")}</span>
							<span>{t("account.sinceMidnight", { date: date(usage.today) })}</span>
						</div>
						<div aria-hidden="true" className="mt-2 flex h-2 overflow-hidden rounded-full bg-surface-2">
							{tokenKeys.map(key => <span key={key} className={tokenColors[key]}
								style={{ width: (100 * total[key] / Math.max(1, tokens(total))) + "%" }} />)}
						</div>
					</div> : <div className="px-5">
						<div className="flex flex-wrap justify-between gap-1 text-[11px] text-fg/70 tabular-nums">
							<span>{t("account.daily")}</span><span>{dayText(active)}</span>
						</div>
						<div className="relative mt-3 flex h-32 items-stretch gap-0.5 border-y border-border/70 sm:gap-1" onMouseLeave={() => setHover("")}>
							<div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-border" />
							{days.map(d => (
								<button key={d.day} aria-label={dayText(d)}
									onMouseEnter={() => setHover(d.day)} onFocus={() => setHover(d.day)} onBlur={() => setHover("")} onClick={() => setHover(d.day)}
									className="relative flex min-w-0 flex-1 items-end justify-center rounded-t hover:bg-surface">
									<span className={cn("w-full max-w-12 rounded-t-[3px]", d === active ? "bg-accent" : "bg-accent/50")}
										style={{ height: tokens(d) ? Math.max(2, tokens(d) / max * 100) + "%" : "0" }} />
								</button>
							))}
						</div>
						<div className="mt-2 flex gap-0.5 text-center text-[10px] text-fg/65 sm:gap-1 sm:text-[11px]">
							{days.map((d, i) => <span className="relative h-4 min-w-0 flex-1" key={d.day}>
								{(range === 7 || [0, 7, 14, 21, 29].includes(i)) && (
									<span className={cn("absolute whitespace-nowrap", range === 30 && i === 0 ? "left-0" : range === 30 && i === 29 ? "right-0" : "left-1/2 -translate-x-1/2")}>
										{date(d.day)}
									</span>
								)}
							</span>)}
						</div>
					</div>}
					<dl className="mt-5 grid grid-cols-2 gap-3 rounded-b-xl border-t border-border bg-surface/50 px-5 py-4 text-xs @min-[560px]:grid-cols-4">
						{tokenKeys.map(key => (
							<div key={key}>
								<dt className="flex items-center gap-1.5 text-fg/65">
									{range === 1 && <span aria-hidden="true" className={cn("size-2 rounded-full", tokenColors[key])} />}
									{t(`account.${key}`)}
								</dt>
								<dd className="mt-1 font-medium tabular-nums">{number(total[key])}</dd>
							</div>
						))}
					</dl>
				</> : <div className="flex flex-col items-center gap-2 border-t border-border px-5 py-8 text-center">
					<ChartColumn size={24} className="text-fg/50" />
					<p className="text-sm font-medium">{t("account.empty")}</p>
					<p className="text-xs leading-5 text-fg/65">{t(local ? "account.localEmptyHint" : "account.emptyHint")}</p>
				</div>}
			</Card>
			{models.length > 0 && <div className="mt-6">
				<h3 className={cn(headingStyle, "mb-3")}>{t("account.breakdown")}</h3>
				<div className="overflow-x-auto rounded-xl border border-border">
					<table className="w-full text-right text-xs tabular-nums [&_td]:whitespace-nowrap">
						<thead className="bg-surface text-fg/70"><tr>
							{["model", "calls", "tokens", "cost"].map(key => <th key={key} scope="col" className={cn("whitespace-nowrap px-3 py-3 font-medium first:text-left @min-[480px]:px-4",
								key === "calls" && "hidden @min-[480px]:table-cell")}>{t(`account.${key}`)}</th>)}
						</tr></thead>
						<tbody className="divide-y divide-border">
							{models.map(row => <tr key={JSON.stringify([row.provider, row.model])}>
								<th scope="row" className="min-w-28 break-all px-3 py-3 text-left font-medium @min-[480px]:px-4">
									{row.model}<div className="mt-0.5 text-[11px] font-normal text-fg/65">{row.provider === "pizza-api" ? "Pizza API" : row.provider}</div>
									<div className="mt-1 text-[11px] font-normal text-fg/65 @min-[480px]:hidden">{t("account.calls")} · {number(row.calls)}</div>
								</th>
								<td className="hidden px-4 @min-[480px]:table-cell">{number(row.calls)}</td>
								<td className="px-3 @min-[480px]:px-4">{number(tokens(row))}</td>
								<td className="px-3 @min-[480px]:px-4">{row.provider === "pizza-api" ? "—" : cost(row.cost)}</td>
							</tr>)}
						</tbody>
					</table>
				</div>
			</div>}
			{usage.legacyDates && <p className="mt-3 text-xs leading-5 text-fg/75">{t("account.legacyDates")}</p>}
			<p className="mt-3 text-xs leading-5 text-fg/65">{t(local ? "account.localEstimate" : "account.cloudEstimate")} {t("account.estimate")}</p>
			{includesPizza && <p className="mt-1 text-xs leading-5 text-fg/65">{t("pool.usage")}</p>}
		</>
	);
}

export function AccountPage() {
	const { t, i18n } = useTranslation();
	const [state, setState] = useState<AccountSnapshot>();
	const [localUsage, setLocalUsage] = useState<AccountSnapshot["localUsage"]>();
	const [range, setRange] = useState<UsageRange>(7);
	const [view, setView] = useState<"local" | "cloud">("cloud");
	const local = !state?.user || view === "local";
	const [busy, setBusy] = useState(false);
	const [readingUsage, setReadingUsage] = useState(false);
	const [error, setError] = useState("");
	const revision = useRef(0);
	const retryDelay = useRef(2000);
	const active = useRef<string>();
	const deleting = useRef<string>();
	const invalidate = useCallback(() => {
		revision.current++;
		if (active.current) void requestAccount({ op: "cancel", attempt: active.current }).catch(() => {});
		active.current = undefined;
	}, []);
	const submit = useCallback(async (request: AccountRequest) => {
		const current = ++revision.current;
		setBusy(true);
		setReadingUsage(request.op === "refresh");
		if (request.op !== "poll") setError("");
		try {
			let next = await requestAccount(request);
			if (revision.current !== current) {
				if (next.authorization) void requestAccount({ op: "cancel", attempt: next.authorization.id }).catch(() => {});
				return false;
			}
			if (request.op === "delete") deleting.current = request.userId;
			if (request.op === "login" || request.op === "cancel") deleting.current = undefined;
			if (request.op === "finish" && !next.user && deleting.current) {
				try { writeAvatar(deleting.current, null); } catch { /* storage may be unavailable */ }
				deleting.current = undefined;
			}
			active.current = next.authorization?.id;
			setState(next);
			if (next.authorization) return true;
			if (request.op === "finish") setError("");
			if (request.op === "logout" && next.offline) setError(t("account.localLogout"));
			if (["status", "finish", "logout"].includes(request.op)) {
				setReadingUsage(true);
				next = await requestAccount({ op: "refresh", local: !next.user });
				if (revision.current !== current) return false;
				setState(next);
			}
			if (next.localUsage) setLocalUsage(next.localUsage);
			if (!next.user) setView("cloud");
			return true;
		} catch (e) {
			if (revision.current !== current) return false;
			const code = e instanceof Error ? e.message : "";
			if (active.current) {
				void requestAccount({ op: "cancel", attempt: active.current }).catch(() => {});
				active.current = undefined;
				setState(prev => prev ? { ...prev, authorization: undefined } : prev);
			}
			if (code === "expired" || code === "changed") {
				setState({ user: null });
				setView("cloud");
				const device = await requestAccount({ op: "refresh", local: true }).catch(() => undefined);
				if (revision.current !== current) return false;
				setLocalUsage(device?.localUsage);
			}
			setError(t(`account.errors.${code}`, { defaultValue: t("account.errors.unavailable") }));
			return false;
		} finally {
			if (revision.current === current) {
				setBusy(false);
				setReadingUsage(false);
			}
		}
	}, [t]);

	useEffect(() => {
		void submit({ op: "status" });
		return invalidate;
	}, [submit, invalidate]);

	useEffect(() => {
		if (!state?.mobile?.enabled || busy || state.authorization) return;
		const version = revision.current;
		const timer = window.setInterval(() => {
			if (document.hidden) return;
			void requestAccount({ op: "status" }).then(next => {
				if (version === revision.current && (next.user?.id !== state.user?.id ||
					next.mobile?.connected !== state.mobile?.connected || !next.mobile?.enabled)) setState(next);
			}).catch(() => {});
		}, 5000);
		return () => clearInterval(timer);
	}, [busy, state]);

	useEffect(() => {
		if (busy) return;
		if (state?.authorization) {
			const attempt = state.authorization.id;
			// The ready render removes Cancel before the sidecar can perform
			// the irreversible operation. Unmounting before this effect cancels it.
			if (state.authorization.ready) {
				void submit({ op: "finish", attempt });
				return;
			}
			const timer = window.setTimeout(() => void submit({ op: "poll", attempt }), 1000);
			return () => clearTimeout(timer);
		}
		if (!state) return;
		const refresh = () => { void submit({ op: "refresh", local }); };
		// A first sign-in has no cached dashboard. Retry transient failures
		// promptly, backing off to the normal poll rate if still disconnected.
		const firstSync = !local && state.offline && !state.usage;
		if (!firstSync) retryDelay.current = 2000;
		const delay = firstSync ? retryDelay.current : !local && state.pending && !state.offline ? 3000 : 60_000;
		const timer = window.setInterval(() => {
			if (document.hidden || document.activeElement?.matches("input")) return;
			if (firstSync) retryDelay.current = Math.min(60_000, delay * 4);
			refresh();
		}, delay);
		const midnight = new Date();
		midnight.setHours(24, 0, 0, 0);
		const rollover = window.setTimeout(refresh, Math.max(1, midnight.getTime() - Date.now()));
		window.addEventListener("online", refresh);
		window.addEventListener("focus", refresh);
		return () => {
			clearInterval(timer);
			clearTimeout(rollover);
			window.removeEventListener("online", refresh);
			window.removeEventListener("focus", refresh);
		};
	}, [busy, local, state, submit]);

	if (!state) return error ? <div role="alert" className="text-sm text-danger">{error} <button className={linkStyle} onClick={() => void submit({ op: "status" })}>{t("account.retry")}</button></div>
		: <div role="status" className="h-32 rounded-xl bg-surface p-5 text-sm text-fg/65">{t("account.loading")}</div>;
	const cancel = () => {
		if (state.authorization) void submit({ op: "cancel", attempt: state.authorization.id });
	};
	if (state.authorization?.ready) return <Card>
		<p role="status" className="flex items-center gap-2 text-sm">
			<RefreshCw size={15} className="motion-safe:animate-spin" />
			{t(deleting.current ? "account.deleting" : "account.signingIn")}
		</p>
	</Card>;
	if (state.user && state.authorization) return <Card>
		<h2 className={headingStyle}>{t("account.remove")}</h2>
		<p role="status" className="my-3 text-sm">{t("account.confirmDelete")}</p>
		<WaitingActions authorization={state.authorization} cancel={cancel} />
		{error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
	</Card>;
	const usage = local ? localUsage : state.usage;
	const refresh = t(local ? "account.localRefresh" : "account.refresh");
	const disabled = busy || !!state.authorization;
	return (
		<div key={state.user?.id ?? "device"} className="@container">
			{state.user ? <Profile user={state.user} mobile={state.mobile} submit={submit} busy={busy && !readingUsage} error={error} />
				: <AccountSignIn authorization={state.authorization} login={() => void submit({ op: "login" })} cancel={cancel} busy={busy} error={error} />}
			<div className="mb-3 mt-6 flex flex-wrap items-center justify-between gap-2">
				{state.user ? (
					<div className="flex gap-0.5 rounded-lg bg-surface-2 p-0.5" role="group" aria-label={t("account.usage")}>
						{([["cloud", Cloud], ["local", Laptop]] as const).map(([source, Icon]) => (
							<button key={source} type="button" aria-pressed={view === source} disabled={disabled && !readingUsage}
								onClick={() => {
									if (source === view) return;
									setView(source);
									void submit({ op: "refresh", local: source === "local" });
								}}
								className={cn("inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px]",
									view === source ? "bg-bg font-medium shadow-sm" : "text-fg/65 hover:text-fg")}>
								<Icon size={14} />{t(`account.${source}`)}
							</button>
						))}
					</div>
				) : <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
					<Laptop size={17} />{t("account.localUsage")}
				</h2>}
				<button type="button" className={linkStyle} disabled={disabled} onClick={() => void submit({ op: "refresh", local })} title={refresh} aria-label={refresh}>
					<RefreshCw size={14} className={busy && !state.authorization ? "motion-safe:animate-spin" : ""} />
					{local ? refresh : busy ? t("account.syncing") : state.syncedAt ? t("account.synced", { time: new Date(state.syncedAt).toLocaleString(i18n.language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) }) : refresh}
				</button>
			</div>
			{local && localUsage?.partial && <p role="status" className="mb-3 text-xs leading-5 text-fg/75">{t("account.localPartial")}</p>}
			{!local && (state.offline || !!state.pending) && <p role="status" className="mb-3 flex items-center gap-2 text-xs leading-5 text-fg/75">
				{state.offline && <CloudOff size={15} />}{state.offline && t("account.offline")} {state.pending ? t("account.pending", { n: state.pending }) : ""}
			</p>}
			{usage ? <UsageDashboard usage={usage} local={local} range={range} setRange={setRange} /> :
				<Card><p role="status" className="text-sm text-fg/70">{t(busy ? "account.loading" : local ? "account.localRetryHint" : "account.retryHint")}</p></Card>}
		</div>
	);
}
