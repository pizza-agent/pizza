import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";
import { Box, ChevronRight, Info, Pause, Receipt, RefreshCw, Search, Settings2 } from "lucide-react";
import type { InferenceProtocol, InferenceReceipt, ModelOffer, NodeConfig } from "@tomsun28/pizza-protocol";
import { BrandIcon } from "@/components/BrandIcon";
import { ProviderMark } from "@/components/ProviderMark";
import { Button, Card, Modal } from "@/components/ui";
import { choosePizza, isReadyModel, usePool } from "@/lib/inference";
import { KeyForm } from "./ProviderSetup";

import { cn } from "@/lib/utils";

const protocolName: Record<InferenceProtocol, string> = {
	"openai-completions": "Chat Completions",
	"openai-responses": "OpenAI Responses",
	"openai-codex-responses": "Codex Responses",
	"anthropic-messages": "Anthropic Messages",
};

const muted = "text-xs leading-5 text-fg/65";
const row = "flex flex-wrap items-center justify-between gap-3";
const hitRate = (read: number, input: number) => (input ? read / input : 0).toLocaleString(undefined,
	{ style: "percent", maximumFractionDigits: 1 });
const points = (units: number) => (units / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 });

function PoolStatus({ state, pending, request, providing }: ReturnType<typeof usePool>) {
	const { t } = useTranslation();
	const error = !providing && state?.pool ? undefined : state?.error;
	return <div className={cn(row, muted)}>
		<span role="status">{error ? t(`pool.error.${error}`) : !state ? t("account.loading") : t("pool.preview")}</span>
		{error === "signedOut"
			? <Link className="font-medium text-accent" to="/settings?page=account">{t("account.signIn")}</Link>
			: <button type="button" className="inline-flex items-center gap-1 hover:text-fg" disabled={pending}
				onClick={() => void request()}><RefreshCw size={13} className={cn(pending && "animate-spin")} />{t("account.localRefresh")}</button>}
	</div>;
}

function Totals({ items }: { items: [string, string | number][] }) {
	return <dl className="grid grid-cols-3 divide-x divide-border rounded-xl bg-surface py-4">
		{items.map(([label, amount]) => <div key={label} className="min-w-0 px-3 sm:px-5">
			<dt className={muted}>{label}</dt>
			<dd className="mt-1 break-all text-base font-semibold tabular-nums sm:text-xl">{amount}</dd>
		</div>)}
	</dl>;
}

function Receipts({ rows, earnings = false }: { rows: InferenceReceipt[]; earnings?: boolean }) {
	const { t } = useTranslation();
	const input = rows.reduce((sum, r) => sum + r.input, 0);
	const read = rows.reduce((sum, r) => sum + (r.cacheRead ?? 0), 0);
	return <div>
		<div className={cn(row, "mb-3")}>
			<h3 className="text-sm font-medium">{t(earnings ? "pool.orders" : "pool.spending")}</h3>
			{rows.length > 0 && <span className={muted}>{t("pool.latest", { count: rows.length })} · {t("pool.hitRate", { rate: hitRate(read, input) })}</span>}
		</div>
		<Card className="divide-y divide-border bg-bg py-1">
			{!rows.length && <p className={cn(muted, "py-6 text-center")}>{t(earnings ? "pool.noEarnings" : "pool.noSpending")}</p>}
			{rows.map(r => <details key={r.id} className="group py-3 text-xs">
				<summary className={cn(row, "cursor-pointer list-none")}>
					<span className="min-w-0 flex-1 break-all text-sm font-medium">{r.name || r.model}
						<span className={cn(muted, "block font-normal")}>{new Date(r.at).toLocaleString()}</span>
					</span>
					<span className={cn(muted, "text-right tabular-nums")}>{(r.input + r.output).toLocaleString()} Token
						{!!r.cacheRead && <span className="block text-green-700 dark:text-green-400">
							{t("pool.hitRate", { rate: hitRate(r.cacheRead, r.input) })}
						</span>}
					</span>
					<span className={cn("font-medium tabular-nums", earnings && "text-blue-600 dark:text-blue-400")}>
						{earnings ? "+" : "−"}{points(r.units)} {t("pool.points")}
					</span>
					<ChevronRight size={15} className="group-open:rotate-90" />
				</summary>
				<div className={cn(muted, "mt-2 break-all rounded-lg bg-surface p-3")}>
					{t("pool.detail", { input: r.input, output: r.output })}
					{!!r.reasoning && <div>{t("pool.reasoningDetail", { count: r.reasoning })}</div>}
					{r.protocol && <div>{protocolName[r.protocol]}</div>}
					<div>{t("pool.cacheDetail", { read: r.cacheRead ?? 0, write: r.cacheWrite ?? 0,
						normal: r.input - (r.cacheRead ?? 0) - (r.cacheWrite ?? 0) })}</div>
					{r.rates && <div>{t("pool.cachePrices", { ...r.rates })}</div>}
					{r.firstTokenMs != null && <div>{t("pool.firstToken", { seconds: (r.firstTokenMs / 1000).toFixed(2),
						wait: ((r.waitMs ?? 0) / 1000).toFixed(2) })}</div>}
					{earnings && <div>{t("pool.fee", { fee: points(r.fee ?? (r.charged ?? r.input + 4 * r.output) - r.units) })}</div>}
					<div>{r.model} · {t("pool.orderId")} · {r.id}</div>
				</div>
			</details>)}
		</Card>
	</div>;
}

export function PizzaAccess({ onSelected, status }: { onSelected?: () => void; status: ReturnType<typeof usePool> }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { state, request, pending } = status;
	const [panel, setPanel] = useState<"pricing" | "spending" | "closed">("closed");
	const [switching, setSwitching] = useState(false);
	const [failed, setFailed] = useState(false);
	const pool = state?.pool;
	const available = pool?.models.filter(isReadyModel) ?? [];
	const unavailable = pool?.models.filter(m => !isReadyModel(m)) ?? [];
	const error = state?.error;
	async function select(id: string) {
		if (!state) return;
		setFailed(false);
		setSwitching(true);
		try {
			if (await choosePizza(state, id)) { onSelected?.(); navigate("/", { replace: true }); }
		} catch { setFailed(true); void request(); }
		finally { setSwitching(false); }
	}
	return <section className="space-y-3">
		<Card className="overflow-hidden bg-bg p-0">
			<div className={cn(row, "p-5")}>
				<span className="inline-grid size-11 shrink-0 place-items-center rounded-xl border border-amber-500/20 bg-amber-500/5"><BrandIcon size={32} /></span>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2"><h2 className="text-base font-semibold">Pizza API</h2>
						{pool?.enabled && <span className="text-xs font-medium text-green-700 dark:text-green-400">● {t("pool.enabled")}</span>}</div>
					<p className={muted} role="status">{!pool && error && error !== "signedOut" ? t(`pool.error.${error}`) : t("pool.apiHint")}</p>
				</div>
				{pool?.enabled ? <div className="text-right"><p className={muted}>{t("pool.balance")}</p>
					<b className="text-lg tabular-nums">{points(pool.balance)}</b></div>
					: pool && state?.owner ? <Button size="sm" tone="success" disabled={pending} onClick={() => void request({ op: "enable", owner: state.owner! })}>{t("pool.enable")}</Button>
					: error === "signedOut" ? <Link className="text-xs font-medium text-accent" to="/settings?page=account">{t("account.signIn")}</Link>
					: <Button size="sm" disabled={pending} onClick={() => void request()}>
						{pending && <RefreshCw size={13} className="motion-safe:animate-spin" />}
						{t(error ? "account.retry" : "pool.details")}
					</Button>}
			</div>
			{pool && <div className="flex divide-x divide-border border-t border-border bg-surface text-[13px]">
				{(["pricing", "spending"] as const).map(key => key === "spending" && !pool.enabled ? null :
					<button type="button" key={key} aria-expanded={panel === key}
						onClick={() => { setPanel(panel === key ? "closed" : key); if (key !== panel) void request(); }}
						className="flex flex-1 items-center gap-2 px-5 py-3 hover:bg-surface-2">
						{key === "pricing" ? <Box size={16} /> : <Receipt size={16} />}{t(`pool.${key}`)}
						<ChevronRight size={15} className={cn("ml-auto", panel === key && "rotate-90")} />
					</button>)}
			</div>}
			{pool && panel === "spending" && pool.enabled && <div className="space-y-4 p-4">
				<p className={muted}>{t("pool.spendHint", { count: pool.week.purchases, amount: points(pool.week.spent) })}</p>
				<Receipts rows={pool.spending} />
			</div>}
			{pool && panel === "pricing" && <div className="divide-y divide-border border-t border-border">
				<div className={cn(muted, "px-5 py-3")}>
					<p>{t("pool.rate")}</p>
					{!available.length && <p role="status" className="text-warning">
						{t(unavailable.some(m => m.availability === "lowBalance") ? "pool.lowBalance" : "pool.noCapacity")}
					</p>}
				</div>
				{available.map(m => <div key={m.id} className={cn(row, "px-5 py-3")}>
					<div><b className="break-all text-sm">{m.name || m.id}</b>
						<p className={muted}>{t("pool.contextWindow", { size: m.native.contextWindow.toLocaleString() })}</p>
						{m.rates && <p className={muted}>{t("pool.cachePrices", { ...m.rates })}</p>}
					</div>
					{pool.enabled && <Button size="sm" tone="success" disabled={switching || pending}
						onClick={() => void select(m.id)}>{t("pool.select")}</Button>}
				</div>)}
				{unavailable.length > 0 && <details className={cn(muted, "group px-5 py-3")}>
					<summary className="flex cursor-pointer list-none items-center gap-1">
						<ChevronRight size={14} className="group-open:rotate-90" />{t("pool.unavailableModels", { count: unavailable.length })}
					</summary>
					<ul className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
						{unavailable.map(m => <li key={m.id} className="break-all">{m.name || m.id}</li>)}
					</ul>
				</details>}
			</div>}
		</Card>
		{pool && <PoolStatus {...status} />}
		{failed && <p role="alert" className="text-xs text-danger">{t("pool.selectFailed")}</p>}
	</section>;
}

const blue = "text-blue-600 dark:text-blue-400";
const field = "rounded-lg border border-border bg-bg px-2.5 py-2 text-xs text-fg";
const smallAction = "inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium disabled:opacity-50";
const keyOf = (o: ModelOffer) => JSON.stringify([o.provider, o.model]);

function OfferDialog({ offer, status, close }: {
	offer: ModelOffer; status: ReturnType<typeof usePool>; close: () => void;
}) {
	const { t } = useTranslation();
	const { state, request, pending } = status;
	const [allowed, setAllowed] = useState(false);
	const [limit, setLimit] = useState(offer.limit);
	const [error, setError] = useState<string>();
	const { model, provider, revision, serving, name, providerName } = offer;
	const rates = state?.pool?.models.find(m => m.id === model)?.rates;
	const personal = offer.native?.protocol === "openai-codex-responses";
	const current = state?.offers?.find(o => keyOf(o) === keyOf(offer));
	const changed = current?.revision !== revision || current?.serving !== serving;
	const disabled = changed || pending || !state?.pool || !state.owner || !revision || (!serving && !allowed);
	const save = async () => {
		if (disabled || !state?.owner || !revision) return;
		const config: NodeConfig = { provider, model, limit };
		const args = { owner: state.owner, config, revision };
		const next = await request(serving ? { ...args, op: "update" } : { ...args, op: "start", authorized: true });
		if (next?.offers?.some(o => keyOf(o) === keyOf(offer) && o.serving) && !next.error) close();
		else setError(next?.error ?? "connection");
	};
	return <Modal open title={t(serving ? "pool.edit" : personal ? "pool.verifyCodex" : "pool.configure")} size="md" onClose={() => !pending && close()}>
		<form className="max-h-[calc(100dvh-8rem)] space-y-4 overflow-y-auto text-fg" onSubmit={e => { e.preventDefault(); void save(); }}>
			<div className="flex items-center gap-3"><ProviderMark id={provider} name={providerName} />
				<div className="min-w-0"><b className="break-all text-sm">{name}</b>
					<div className={muted}>{providerName} · {personal ? t("pool.subscription") : "API Key"} {offer.keySuffix && "•••• " + offer.keySuffix}</div>
				</div>
			</div>
			<p className={muted}>{t(personal ? "pool.privateCodex" : "pool.forward", { provider: providerName })}</p>
			{offer.codex && !personal && <p className={muted}>{t("pool.codexBilling")}</p>}
			<div className="grid grid-cols-[1.4fr_1fr_1fr] gap-y-2 rounded-xl bg-surface p-4 text-right text-xs tabular-nums">
				<span className="text-left text-fg/65">{t("pool.unit")}</span><span>{t("pool.buyerPays")}</span><span>{t("pool.youEarn")}</span>
				<span className="text-left">{t("pool.input")}</span><b>1</b><b className={blue}>0.9</b>
				{rates && <>
					<span className="text-left">{t("pool.cacheRead")}</span><b>{rates.read}</b><b className={blue}>{points(rates.read * 900)}</b>
					<span className="text-left">{t("pool.cacheWrite")}</span><b>{rates.write}</b><b className={blue}>{points(rates.write * 900)}</b>
				</>}
				<span className="text-left">{t("pool.output")}</span><b>4</b><b className={blue}>3.6</b>
			</div>
			<div className="flex items-center justify-between gap-3">
				<label htmlFor="offer-concurrency" className="text-sm font-medium">{t("pool.limit")}</label>
				<select id="offer-concurrency" className={cn(field, "min-w-28")} value={limit} disabled={pending}
					onChange={e => setLimit(Number(e.target.value))}>
					{[1, 2, 3, 4].map(count => <option key={count} value={count}>{t("pool.concurrentRequests", { count })}</option>)}
				</select>
			</div>
			<div className="flex gap-2 rounded-lg bg-amber-500/10 p-3 text-xs leading-5 text-amber-800 dark:text-amber-300">
				<Info className="mt-0.5 size-4 shrink-0" />{t(personal ? "pool.privateCost" : "pool.cost", { provider: providerName })}
			</div>
			{!serving && <label className="flex items-start gap-2 text-xs leading-5">
				<input className="mt-1 accent-blue-600" type="checkbox" checked={allowed} onChange={e => setAllowed(e.target.checked)} />
				{t(personal ? "pool.privateConfirm" : "pool.permission", { model: name })}
			</label>}
			{(error || changed) && <p role="alert" className="text-xs text-danger">
				{t(`pool.error.${error || "changed"}`)}
			</p>}
			<div className="flex justify-end gap-2">
				<Button type="button" size="sm" disabled={pending} onClick={close}>{t("common.cancel")}</Button>
				<button type="submit" className={cn(smallAction, "bg-blue-600 text-white hover:bg-blue-700")} disabled={disabled}>
					{t(serving ? "pool.save" : "pool.start")}
				</button>
			</div>
		</form>
	</Modal>;
}

export function ProvideModels({ source }: { source?: string }) {
	const { t } = useTranslation();
	const status = usePool(true);
	const { state, request, pending } = status;
	const [income, setIncome] = useState(false);
	const [editing, setEditing] = useState<ModelOffer>();
	const [search, setSearch] = useState(source === "openai-codex" ? "Codex" : source ?? "");
	const [connecting, setConnecting] = useState(false);
	const [savingKey, setSavingKey] = useState(false);
	const [filter, setFilter] = useState("all");
	const { pool, offers = [], serving } = state ?? {};
	const q = search.trim().toLowerCase();
	const codexAPI = offers.filter(o => o.provider === "openai" && o.codex);
	const paired = offers.some(o => o.native?.protocol === "openai-codex-responses");
	const hasCodexLogin = offers.some(o => o.provider === "openai-codex" && o.codex);
	const showCodex = (hasCodexLogin || codexAPI.length > 0) && (!q || "openai codex".includes(q) ||
		offers.some(o => o.codex && (o.name.toLowerCase().includes(q) || o.model.toLowerCase().includes(q))));
	const filtered = offers.filter(o => {
		// The personal login remains available in the self-only filter. Never
		// attach an API key to the OAuth entry or silently substitute credentials.
		if (o.codex && o.provider === "openai-codex" && o.disabled === "subscription" && filter !== "self" &&
			(showCodex || codexAPI.some(api => api.model === o.model))) return false;
		const kind = o.disabled ? "self" : o.serving ? "on" : "off";
		return (filter === "all" || filter === kind) && [o.providerName, o.provider, o.name, o.model,
			o.codex ? "Codex" : ""].join(" ").toLowerCase().includes(q);
	});
	const tab = (value: boolean) => { setIncome(value); if (!pending) void request(); };
	return <div className="space-y-5">
		<div className={row}>
			<div className="min-w-0 flex-1">
				<h1 className="text-xl font-semibold tracking-tight">{t("pool.provide")}</h1>
				<p className={cn(muted, "mt-1")}>{t(income ? "pool.incomeHint" : "pool.provideHint")}</p>
			</div>
			{serving && !income && <button type="button" className={cn(smallAction, blue, "border border-border hover:bg-surface")}
				onClick={() => void request({ op: "pause" })}><Pause size={14} />{t("pool.pause")}</button>}
		</div>
		<div className="flex items-center gap-6 border-b border-border text-[13px]">
			{[false, true].map(value => <button key={String(value)} type="button" aria-pressed={income === value}
				onClick={() => tab(value)} className={cn("-mb-px border-b-2 pb-2.5",
					income === value ? "border-blue-500 font-semibold" : "border-transparent text-fg/60 hover:text-fg")}>
				{t(value ? "pool.earnings" : "pool.service")}
			</button>)}
		</div>
		{!pool && <PoolStatus {...status} />}
		{income ? pool && <div className="space-y-4">
			<Totals items={[[t("pool.weekIncome"), points(pool.week.earned)], [t("pool.ordersCount"), pool.week.orders],
				[t("pool.fees"), points(pool.week.fees)]]} />
			<p className={muted}>{t("pool.earnHint")}</p><Receipts rows={pool.earnings} earnings />
		</div> : <>
			{showCodex && filter === "all" && <Card className="flex flex-wrap items-center gap-3 bg-bg p-4">
				<ProviderMark id="openai" name="OpenAI" />
				<div className="min-w-44 flex-1">
					<h2 className="text-sm font-semibold">Codex</h2>
					<p className={muted}>{t(paired ? "pool.privateCodex" : codexAPI.length ? "pool.codexBilling" : "pool.codexSetup")}</p>
				</div>
				{paired || codexAPI.length ? <button type="button" className={cn(smallAction, blue, "hover:bg-surface")}
					onClick={() => setSearch(q === "codex" ? "" : "Codex")}>
					{t(q === "codex" ? "pool.filters.all" : "pool.codexFilter")}<ChevronRight size={14} />
				</button> : state?.canConnectCodex ? <Button size="sm" onClick={() => setConnecting(true)}>{t("pool.connectOpenAI")}</Button>
					: <Link className={cn(smallAction, blue)} to="/settings?page=provider">{t("pool.goUse")}</Link>}
			</Card>}
			{state?.offers && (offers.length === 0 ? <Card className="space-y-3 bg-bg py-9 text-center">
				<Box className="mx-auto size-8 text-muted" /><h2 className="text-sm font-semibold">{t("pool.empty")}</h2>
				<p className={muted}>{t("pool.emptyHint")}</p>
				<Link to="/settings?page=provider" className={cn(smallAction, "bg-blue-600 text-white")}>{t("pool.goUse")}</Link>
			</Card> : <section>
				<div className={cn(row, "mb-3")}>
					<h2 className="text-sm font-semibold">{t("pool.connectedModels")}</h2>
					<div className="flex items-center gap-2">
						<label className="relative"><Search className="absolute left-2 top-2 size-3.5 text-muted" />
							<input type="search" className={cn(field, "w-36 py-1.5 pl-7")} value={search} onChange={e => setSearch(e.target.value)}
								placeholder={t("pool.search")} aria-label={t("pool.search")} /></label>
						<select className={cn(field, "py-1.5")} value={filter} onChange={e => setFilter(e.target.value)} aria-label={t("pool.filter")}>
							{["all", "on", "off", "self"].map(k => <option key={k} value={k}>{t(`pool.filters.${k}`)}</option>)}
						</select>
					</div>
				</div>
				<Card className="divide-y divide-border overflow-hidden bg-bg p-0">
					{filtered.map(o => {
						const locked = pending || !pool || !o.revision || !!o.disabled;
						const subtitle = o.provider === "openai-codex" || o.disabled === "subscription" ? t("pool.subscription") : "API Key";
						const help = o.disabled ? t(`pool.reason.${o.disabled}`) : o.error ? t(`pool.error.${o.error}`) : "";
						const toggle = () => o.serving ? void request({ op: "pause", target: { provider: o.provider, model: o.model } }) : setEditing(o);
						return <div key={keyOf(o)} className={cn("flex items-center gap-2 px-3 py-3.5 sm:gap-3 sm:px-4", o.serving && "bg-blue-500/5")}>
							<button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left" disabled={locked} onClick={() => setEditing(o)}>
								<ProviderMark id={o.provider} name={o.providerName} />
								<span className="min-w-0">
									<span className="flex flex-wrap items-center gap-x-2 gap-y-1">
										<span className="break-all text-sm font-semibold">{o.name}</span>
										{o.serving && <span className={cn(blue, "text-xs")}>● {t("pool.online")}</span>}
										{o.disabled && <span className="rounded border border-border px-1 text-[11px] text-muted">{t("pool.filters.self")}</span>}
									</span>
									<span className={cn(muted, "block break-words")}>{o.codex && o.provider === "openai" && "Codex · "}{o.providerName} · {subtitle}
										{o.serving && " · " + t("pool.busy", { used: o.busy, total: o.limit })}</span>
									{help && <span className={cn("block text-xs leading-5", o.error ? "text-warning" : "text-muted")}>{help}</span>}
								</span>
							</button>
							{!o.disabled && <button type="button" aria-label={t("pool.edit") + " " + o.name} disabled={locked} onClick={() => setEditing(o)}
								className="rounded-md p-1.5 text-muted hover:bg-surface-2 disabled:opacity-50"><Settings2 size={16} /></button>}
							<button type="button" role="switch" aria-checked={o.serving} aria-label={t("pool.share", { model: o.name })}
								disabled={!o.serving && locked} onClick={toggle}
								className={cn("relative h-[22px] w-9 shrink-0 rounded-full transition-colors disabled:opacity-45", o.serving ? "bg-blue-600" : "bg-fg/25")}>
								<span className={cn("absolute left-0.5 top-0.5 size-[18px] rounded-full bg-white shadow-sm transition-transform", o.serving && "translate-x-3.5")} />
							</button>
						</div>;
					})}
					{!filtered.length && (showCodex && !paired && filter === "all" && !codexAPI.length
						? <button type="button" className={cn(smallAction, blue, "w-full justify-center py-4")} onClick={() => setFilter("self")}>
							{t("pool.showPersonalCodex")}<ChevronRight size={14} />
						</button>
						: <p className={cn(muted, "p-6 text-center")}>{t("pool.noMatch")}</p>)}
				</Card>
				<div className={cn(muted, "mt-3 flex items-start gap-1.5")}><Info className="mt-0.5 size-3.5 shrink-0" />{t("pool.independent")}</div>
			</section>)}
			{pool && offers.length > 0 && <section>
				<div className={cn(row, "mb-3")}><h2 className="text-sm font-semibold">{t("pool.today")}</h2>
					<button className={cn(blue, "inline-flex items-center gap-1 text-xs font-medium")} onClick={() => tab(true)}>{t("pool.earnings")}<ChevronRight size={14} /></button>
				</div>
				<Totals items={[[t("pool.online"), state?.activeCount ?? 0], [t("pool.completed"), pool.today.calls], [t("pool.net"), points(pool.today.earned)]]} />
			</section>}
		</>}
		{pool && <PoolStatus {...status} />}
		{connecting && state?.canConnectCodex && <Modal open size="md" title={t("pool.connectOpenAI")} onClose={() => !savingKey && setConnecting(false)}>
			<div className="space-y-4">
				<p className={muted}>{t("pool.codexKeyHint")}</p>
				<KeyForm provider={{ id: "openai", name: "OpenAI" }} onBusy={setSavingKey} onSaved={() => {
					setConnecting(false);
					setSearch("Codex");
					setFilter("all");
					void request({ op: "local" }).then(next => { if (next?.owner) void request(); });
				}} />
			</div>
		</Modal>}
		{editing && <OfferDialog offer={editing} status={status} close={() => setEditing(undefined)} />}
	</div>;
}
