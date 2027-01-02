import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Check, ChevronRight, CircleUserRound, Eye, EyeOff, KeyRound, Plus, Search, X } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { ProviderMark } from "@/components/ProviderMark";
import { normalizeAuthLoginAnswer } from "@/lib/auth-login";
import { providerChoices, type ProviderFilter } from "@/lib/provider-picker";
import {
	listAuthLoginOptions, oauthLogin, oauthLoginAnswer, oauthLoginCancel, onAuthLoginEvent, openExternal,
	saveCustomProvider, setProviderApiKey, testCustomProvider,
	type AuthLoginEvent, type AuthLoginOption, type CustomProviderInput, type CustomProviderTestResult, type ProviderInfo,
} from "@/lib/transport";
import type { ModelInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

const field = "w-full min-w-0 rounded-lg border border-border bg-bg px-3 py-2 text-[13px] text-fg placeholder:text-muted focus:border-green-600 focus:outline-none focus:ring-2 focus:ring-green-600/10";
const primary = "rounded-lg bg-green-700 px-4 py-2 text-[13px] font-medium text-white hover:bg-green-800 disabled:cursor-not-allowed disabled:opacity-50";
const action = "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:border-green-600/50 hover:bg-green-600/5 focus-visible:outline-accent disabled:opacity-50";

type Method = { kind: "account" | "apiKey"; id: string; name: string } | { kind: "custom" };
type Completed = (id: string) => void;

function ApiKeyField({ value, onChange, placeholder, focus, disabled }: {
	value: string;
	onChange: (key: string) => void;
	placeholder: string;
	focus?: boolean;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const [visible, setVisible] = useState(false);
	const toggle = t(visible ? "settings.provider.hide" : "settings.provider.show");
	return <div className="relative">
		<input autoFocus={focus} type={visible ? "text" : "password"} value={value} autoComplete="off" disabled={disabled}
			spellCheck={false} autoCapitalize="none" aria-label="API Key" placeholder={placeholder}
			className={cn(field, "pr-10 font-mono")} onChange={e => onChange(e.target.value)} />
		<button type="button" onClick={() => setVisible(!visible)} aria-label={toggle} title={toggle}
			className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-muted hover:text-fg">
			{visible ? <EyeOff size={16} /> : <Eye size={16} />}
		</button>
	</div>;
}

export function KeyForm({ provider, onSaved, onBusy }: {
	provider: { id: string; name: string };
	onSaved: Completed;
	onBusy: (busy: boolean) => void;
}) {
	const { t } = useTranslation();
	// PixelModal moves its children into a portal after the first render.
	// Expose the password field only after mount so a fast paste survives.
	const [mounted, setMounted] = useState(false);
	useEffect(() => { setMounted(true); }, []);
	const [value, setValue] = useState("");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	if (!mounted) return null;
	async function save() {
		if (!value.trim() || saving) return;
		setError("");
		setSaving(true);
		onBusy(true);
		try {
			await setProviderApiKey(provider.id, value.trim());
			onSaved(provider.id);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
			onBusy(false);
		}
	}
	return <form className="space-y-4" onSubmit={e => { e.preventDefault(); void save(); }}>
		<div className="space-y-1.5">
			<div className="text-xs font-medium text-fg">API Key</div>
			<ApiKeyField focus disabled={saving} value={value} onChange={v => { setValue(v); setError(""); }}
				placeholder={t("settings.provider.enterKey", { label: provider.name })} />
			{error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
		</div>
		<div className="flex justify-end">
			<button type="submit" className={primary} disabled={saving || !value.trim()}>
				{t(saving ? "settings.provider.saving" : "settings.provider.save")}
			</button>
		</div>
	</form>;
}

export function ProviderSetup({ providers, models, onSaved, onManage, onClose }: {
	providers: ProviderInfo[];
	models: ModelInfo[];
	onSaved: Completed;
	onManage: (id: string) => void;
	onClose?: () => void;
}) {
	const { t } = useTranslation();
	const [options, setOptions] = useState<AuthLoginOption[]>();
	const [filter, setFilter] = useState<ProviderFilter>("all");
	const [query, setQuery] = useState("");
	const [selection, setSelection] = useState<Method>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const search = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const modal = !!onClose;
	useEffect(() => {
		let active = true;
		void listAuthLoginOptions().then(result => {
			if (active) setOptions(result);
		}).catch(() => { if (active) setOptions([]); });
		return () => { active = false; };
	}, [attempt]);
	useEffect(() => {
		if (selection || !modal) return;
		const frame = requestAnimationFrame(() => search.current?.focus({ preventScroll: true }));
		return () => cancelAnimationFrame(frame);
	}, [selection, modal]);
	useEffect(() => { if (list.current) list.current.scrollTop = 0; }, [filter, query]);

	const choices = providerChoices(providers, options, models, filter, query);
	const labels = { all: t("settings.provider.all"), account: t("settings.provider.accountMethod"), apiKey: "API Key" };
	const back = () => setSelection(undefined);
	const custom = t("settings.provider.customConnection");
	const content = <div className={cn("text-fg", modal && "max-h-[calc(100dvh-8rem)] overflow-y-auto")}>
		<div hidden={!!selection}>
			<div className="relative">
				<Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" size={16} />
				<input ref={search} autoFocus={modal} className={cn(field, "px-9")} value={query} onChange={e => setQuery(e.target.value)}
					placeholder={t("settings.provider.search")} aria-label={t("settings.provider.search")} spellCheck={false} />
				{query && <button type="button" className="absolute inset-y-0 right-0 px-3 text-muted hover:text-fg"
					aria-label={t("settings.provider.clear")} onClick={() => { setQuery(""); search.current?.focus(); }}><X size={15} /></button>}
			</div>
			<div className="mt-3 flex items-center gap-1 border-b border-border pb-3">
				{(["all", "account", "apiKey"] as const).map(id => <button key={id} type="button" aria-pressed={filter === id}
					onClick={() => setFilter(id)} className={cn("rounded-md px-3 py-1.5 text-xs font-medium",
						filter === id ? "bg-surface-2 text-fg" : "text-muted hover:bg-surface hover:text-fg")}>{labels[id]}</button>)}
			</div>
			{options?.length === 0 && <div className="flex items-center justify-between gap-2 py-2 text-xs text-muted" role="status">
				{t("settings.provider.loginUnavailable")}
				<button type="button" className="text-accent" onClick={() => { setOptions(undefined); setAttempt(n => n + 1); }}>{t("account.localRefresh")}</button>
			</div>}
			{error && <p role="alert" className="break-words pt-3 text-xs text-danger">{error}</p>}
			<div ref={list} className="h-[min(23rem,calc(100dvh-19rem))] min-h-32 divide-y divide-border/65 overflow-y-auto overscroll-contain">
				{!options || !choices.length ? <div className="flex h-full items-center justify-center text-sm text-muted" role="status">
					{t(!options ? "settings.provider.loading" : "settings.provider.noMatch")}
				</div> : choices.map(p => {
					const subtitle = p.match || (p.count ? t("settings.provider.modelCount", { count: p.count }) : undefined);
					const select = (kind: AuthLoginOption["kind"]) => { setError(""); setSelection({ kind, id: p.id, name: p.name }); };
					return <div key={p.id} className="flex min-h-15 items-center gap-3 py-2.5 pr-1">
						<ProviderMark id={p.id} name={p.name} />
						<div className="min-w-0 flex-1">
							<div className="truncate text-sm font-medium" title={p.name}>{p.name}</div>
							{subtitle && <div className="mt-0.5 truncate text-xs text-muted" title={subtitle}>{subtitle}</div>}
						</div>
						<div className="flex shrink-0 items-center gap-2">
							{p.connected ? <button type="button" onClick={() => onManage(p.id)}
								className="inline-flex items-center gap-1 text-xs font-medium text-green-700 hover:underline dark:text-green-400">
								<Check size={14} />{t("settings.provider.alreadyAdded")}<ChevronRight size={14} />
							</button> : <>
								{p.account && filter !== "apiKey" && <button type="button" onClick={() => select("account")}
									className={action} aria-label={p.name + " · " + labels.account} title={p.account}>
									<CircleUserRound size={14} />{labels.account}
								</button>}
								{p.apiKey && filter !== "account" && <button type="button" onClick={() => select("apiKey")}
									className={action} aria-label={p.name + " · API Key"}>
									<KeyRound size={14} />API Key
								</button>}
							</>}
						</div>
					</div>;
				})}
			</div>
			<button type="button" onClick={() => { setError(""); setSelection({ kind: "custom" }); }}
				className="flex w-full items-center gap-3 border-t border-border pr-1 pt-4 text-left hover:text-green-700 dark:hover:text-green-400">
				<span className="grid size-10 shrink-0 place-items-center rounded-xl border border-dashed border-border bg-surface"><Plus size={18} /></span>
				<span className="flex-1 text-sm font-medium">{custom}
					<span className="mt-0.5 block text-xs font-normal text-muted">{t("settings.provider.customHint")}</span>
				</span>
				<ChevronRight size={16} className="text-muted" />
			</button>
		</div>
		{selection && <div className="space-y-4">
			<button type="button" onClick={back} disabled={busy} className="inline-flex items-center gap-1 text-xs text-muted hover:text-fg">
				<ArrowLeft size={14} />{t("settings.provider.backToList")}
			</button>
			{selection.kind === "custom" ? <>
				<h3 className="text-base font-semibold">{custom}</h3>
				<CustomProviderForm existingIds={new Set(providers.map(p => p.id))} onSaved={onSaved} onBusy={setBusy} />
			</> : <>
				<div className="flex items-center gap-3">
					<ProviderMark id={selection.id} name={selection.name} />
					<div>
						<h3 className="text-base font-semibold">{selection.name}</h3>
						<p className="text-xs text-muted">{t(selection.kind === "account" ? "settings.provider.loginHint" : "settings.provider.keyHint")}</p>
					</div>
				</div>
				{selection.kind === "apiKey" ? <KeyForm provider={selection} onSaved={onSaved} onBusy={setBusy} />
					: <AccountLogin provider={selection.id} onDone={(ok, message) => {
						if (ok) onSaved(selection.id);
						else { setError(message || t("settings.provider.loginFailed")); back(); }
					}} />}
			</>}
		</div>}
	</div>;
	return onClose ? <Modal open size="lg" title={t("settings.provider.addProvider")} onClose={() => { if (!busy) onClose(); }}>
		{content}
	</Modal> : content;
}

/**
 * Model provider sign-in dialog — drives the CLI OAuth flow
 * (`pizza auth login --mode jsonl`) via bridge events.
 */
function AccountLogin({
	provider,
	onDone,
}: {
	provider: string;
	onDone: (ok: boolean, message?: string) => void;
}) {
	const { t } = useTranslation();
	const [status, setStatus] = useState("");
	const [authUrl, setAuthUrl] = useState("");
	const [instructions, setInstructions] = useState("");
	const [deviceCode, setDeviceCode] = useState("");
	const [copied, setCopied] = useState(false);
	const [prompt, setPrompt] = useState<AuthLoginEvent | null>(null);
	const [answer, setAnswer] = useState("");
	const [busy, setBusy] = useState(true);

	useEffect(() => {
		let active = true;
		const dispose = onAuthLoginEvent((event) => {
			if (!active) return;
			if (event.type === "prompt") {
				setPrompt(event);
				setAnswer("");
				setBusy(false);
			} else if (event.type === "event") {
				const e = event.event;
				if (e.type === "auth_url" && e.url) {
					setAuthUrl(e.url);
					setDeviceCode("");
					if (e.instructions) setInstructions(e.instructions);
					void openExternal(e.url);
				} else if (e.type === "device_code" && e.verificationUri) {
					setAuthUrl(e.verificationUri);
					setDeviceCode(e.userCode ?? "");
					setInstructions("");
					void openExternal(e.verificationUri);
				} else if (e.message) {
					setStatus(e.message);
				}
			} else if (event.type === "done") {
				setBusy(false);
				onDone(event.ok, event.error);
			}
		});
		void oauthLogin(provider).catch((e) => {
			if (!active) return;
			setBusy(false);
			onDone(false, e instanceof Error ? e.message : String(e));
		});
		return () => {
			active = false;
			dispose();
			void oauthLoginCancel().catch(() => {});
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [provider]);

	const submitAnswer = useCallback(async (override?: string) => {
		if (!prompt || prompt.type !== "prompt") return;
		// Select-option clicks pass the value explicitly — reading `answer`
		// state here would race with setState and submit the previous (often
		// empty) value, instantly killing flows whose first prompt is a
		// select (e.g. openai-codex "Browser vs device code").
		const value = normalizeAuthLoginAnswer(prompt.prompt.type, override ?? answer);
		if (value === null) return;
		setBusy(true);
		setPrompt(null);
		try {
			await oauthLoginAnswer(value);
		} catch (e) {
			setBusy(false);
			onDone(false, e instanceof Error ? e.message : String(e));
		}
	}, [answer, prompt, onDone]);

	return (
		<div className="space-y-3">
			{authUrl && (
				<div className="flex min-w-0 flex-col items-start gap-2">
					<a href={authUrl} target="_blank" rel="noreferrer" className="block max-w-full truncate text-xs text-link underline">
						{authUrl}
					</a>
					<Button size="sm" tone="neutral" onClick={() => void openExternal(authUrl)}>
						{t("interaction.openAuth")}
					</Button>
					{deviceCode && (
						<div className="space-y-2 rounded-lg border border-border bg-surface p-4">
							<p className="text-sm text-muted">{t("settings.provider.loginDeviceCodeHint")}</p>
							<p
								className="select-all font-mono text-2xl font-semibold tracking-widest text-fg"
								aria-label={t("settings.provider.loginDeviceCode")}
							>
								{deviceCode}
							</p>
							<Button
								size="sm"
								tone="neutral"
								onClick={() => {
									void navigator.clipboard.writeText(deviceCode).then(() => {
										setCopied(true);
										window.setTimeout(() => setCopied(false), 1500);
									}).catch(() => {});
								}}
							>
								{copied ? t("common.copied") : t("common.copy")}
							</Button>
						</div>
					)}
					{instructions && <p className="text-xs text-muted">{instructions}</p>}
				</div>
			)}
			{status && <p className="mb-3 text-xs text-muted">{status}</p>}
			{prompt?.type === "prompt" ? (
				<div className="space-y-2">
					{prompt.prompt.message && (
						<p className="text-xs text-muted">{prompt.prompt.message}</p>
					)}
					{prompt.prompt.options ? (
						<div className="space-y-1">
							{prompt.prompt.options.map((o) => (
								<button
									key={o.id}
									onClick={() => void submitAnswer(o.id)}
									className="block w-full rounded-md border border-border bg-surface px-3 py-1.5 text-left text-xs text-fg hover:border-accent"
								>
									{o.label}
								</button>
							))}
						</div>
					) : (
						<div className="flex items-center gap-2">
							<input
								autoFocus
								type={prompt.prompt.type === "secret" ? "password" : "text"}
								value={answer}
								onChange={(e) => setAnswer(e.target.value)}
								placeholder={prompt.prompt.placeholder ?? prompt.prompt.message}
								className="flex-1 rounded-md border border-border bg-surface px-3 py-1.5 font-mono text-xs text-fg placeholder:text-muted focus:border-accent focus:outline-none"
								onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && void submitAnswer()}
							/>
							<Button size="sm" onClick={() => void submitAnswer()} disabled={busy}>
								{t("common.continue")}
							</Button>
						</div>
					)}
				</div>
			) : (
				<p className="font-mono text-[10px] text-muted">
					{busy ? t("settings.provider.loginWaiting") : t("settings.provider.loginIdle")}
				</p>
			)}
		</div>
	);
}

function slugifyProviderStem(value: string): string {
	const slug = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_.-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "provider";
}

function randomProviderSuffix(): string {
	const bytes = new Uint8Array(3);
	if (globalThis.crypto?.getRandomValues) {
		globalThis.crypto.getRandomValues(bytes);
		return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	}
	return Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
}

function generateCustomProviderId(name: string, existingIds: Set<string>): string {
	const stem = slugifyProviderStem(name);
	for (let attempt = 0; attempt < 12; attempt++) {
		const id = `custom-${stem}-${randomProviderSuffix()}`;
		if (!existingIds.has(id)) return id;
	}
	return `custom-${stem}-${Date.now().toString(36)}`;
}

type CustomProviderTestState =
	| { status: "idle" }
	| { status: "running"; model: string }
	| { status: "success"; result: CustomProviderTestResult }
	| { status: "error"; result?: CustomProviderTestResult; error?: string };

export function CustomProviderForm({
	initial,
	existingIds,
	onSaved,
	onCancel,
	onBusy,
}: {
	/** When set, the form edits this provider: fixed id, key optional. */
	initial?: ProviderInfo;
	existingIds: Set<string>;
	onSaved: (providerId: string) => void;
	onCancel?: () => void;
	onBusy?: (busy: boolean) => void;
}) {
	const { t } = useTranslation();
	const editing = initial !== undefined;
	const [keyValue, setKeyValue] = useState("");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [customName, setCustomName] = useState(editing ? initial.name ?? "" : "");
	const [customProtocol, setCustomProtocol] = useState<"openai" | "anthropic">(
		editing && initial.protocol === "anthropic" ? "anthropic" : "openai",
	);
	const [customBaseUrl, setCustomBaseUrl] = useState(editing ? initial.base_url ?? "" : "");
	const [customModels, setCustomModels] = useState(editing ? (initial.models ?? []).join("\n") : "");
	const [testState, setTestState] = useState<CustomProviderTestState>({ status: "idle" });

	const protocolOptions = [
		{ value: "openai", label: t("settings.provider.protocolOpenAI") },
		{ value: "anthropic", label: t("settings.provider.protocolAnthropic") },
	];

	const buildCustomProviderInput = useCallback((): CustomProviderInput | null => {
		const name = customName.trim();
		const ids = customModels.split(/[\n,，]/).map(id => id.trim()).filter(Boolean);
		const models = [...new Set(ids)].map(id => ({ id, name: id }));
		if (!name) {
			setError(t("settings.provider.customNameEmpty"));
			return null;
		}
		if (!customBaseUrl.trim()) {
			setError(t("settings.provider.baseUrlEmpty"));
			return null;
		}
		// Editing keeps the stored credential when the key field is left
		// blank — the key is only mandatory for a brand-new provider.
		if (!editing && !keyValue.trim()) {
			setError(t("settings.provider.keyEmpty"));
			return null;
		}
		if (models.length === 0) {
			setError(t("settings.provider.modelsEmpty"));
			return null;
		}
		setError("");
		return {
			id: editing ? initial.id : generateCustomProviderId(name, existingIds),
			name,
			protocol: customProtocol,
			base_url: customBaseUrl.trim(),
			api_key: keyValue.trim(),
			models,
		};
	}, [customName, customModels, customBaseUrl, keyValue, t, existingIds, customProtocol, editing, initial]);

	const handleTest = useCallback(async () => {
		const input = buildCustomProviderInput();
		if (!input) return;
		setTestState({ status: "running", model: input.models[0]?.id ?? "" });
		try {
			const result = await testCustomProvider(input);
			setTestState(result.ok ? { status: "success", result } : { status: "error", result });
		} catch (e) {
			setTestState({ status: "error", error: e instanceof Error ? e.message : String(e) });
		}
	}, [buildCustomProviderInput]);

	const handleSave = useCallback(async () => {
		const input = buildCustomProviderInput();
		if (!input) return;
		setSaving(true);
		onBusy?.(true);
		setError("");
		try {
			await saveCustomProvider(input);
			onSaved(input.id);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
			onBusy?.(false);
		}
	}, [buildCustomProviderInput, onSaved, onBusy]);

	const testing = testState.status === "running";
	const result = testState.status === "success" || testState.status === "error" ? testState.result : undefined;
	const label = "block min-w-0 space-y-1.5 text-xs font-medium text-fg";
	return <form className="mt-3 space-y-4" onSubmit={e => {
		e.preventDefault();
		if (!testing && !saving) void handleSave();
	}}>
		<fieldset disabled={testing || saving} className="min-w-0 space-y-3" onChange={() => { setError(""); setTestState({ status: "idle" }); }}>
			<div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
				<label className={label}>
					<span>{t("settings.provider.name")}</span>
					<input autoFocus={!editing} value={customName} onChange={e => setCustomName(e.target.value)}
						className={field} placeholder={t("settings.provider.customNamePlaceholder")} />
				</label>
				<label className={label}>
					<span>{t("settings.provider.protocol")}</span>
					<select className={cn(field, "h-[38px]")} value={customProtocol}
						onChange={e => setCustomProtocol(e.target.value as "openai" | "anthropic")}>
						{protocolOptions.map(o => <option value={o.value} key={o.value}>{o.label}</option>)}
					</select>
				</label>
			</div>
			<label className={label}>
				<span>Base URL</span>
				<input value={customBaseUrl} onChange={e => setCustomBaseUrl(e.target.value)} spellCheck={false}
					className={cn(field, "font-mono")} placeholder={customProtocol === "anthropic" ? "https://api.example.com" : "https://api.example.com/v1"} />
			</label>
			<div className={label}>
				<div>API Key</div>
				<ApiKeyField value={keyValue} onChange={setKeyValue} placeholder={editing ? t("settings.provider.editKeyPlaceholder")
					: t("settings.provider.enterKey", { label: customName.trim() || t("settings.provider.customProvider") })} />
			</div>
			<label className={label}>
				<span>{t("settings.provider.modelsLabel")}</span>
				<textarea className={cn(field, "block resize-y font-mono")} rows={3} spellCheck={false}
					value={customModels} onChange={e => setCustomModels(e.target.value)} placeholder={t("settings.provider.modelsPlaceholder")} />
			</label>
		</fieldset>
		{error && <p className="break-words text-xs text-danger" role="alert">{error}</p>}
		{testState.status !== "idle" && <div className="select-text rounded-lg bg-surface px-3 py-2 text-xs leading-5" role="status">
			<p className={cn("break-words", testState.status === "success" ? "text-success" : testing ? "text-muted" : "text-danger")}>
				{testing ? t("settings.provider.testConnecting") : testState.status === "success"
					? t("settings.provider.testConnected") : testState.result?.message || testState.error || t("settings.provider.testFailed")}
				{result?.duration_ms != null && <span className="ml-2 text-muted">{t("settings.provider.testDuration", { ms: result.duration_ms })}</span>}
			</p>
			<p className="break-all text-muted">{t("settings.provider.testModel", { model: testing ? testState.model : result?.model || customModels.split(/[\n,，]/)[0] })}</p>
			{result?.response && <details className="mt-1 text-muted">
				<summary className="cursor-pointer">{t("settings.provider.responseDetails")}</summary>
				<p className="whitespace-pre-wrap break-words">{result.response}</p>
			</details>}
		</div>}
		<div className="flex items-center justify-between gap-3">
			<button className={action} type="button" onClick={handleTest} disabled={testing || saving}>
				{t(testing ? "settings.provider.testing" : "settings.provider.testConnection")}
			</button>
			<div className="flex items-center gap-3">
				{onCancel && <button type="button" disabled={saving} className="text-xs text-muted hover:text-fg" onClick={onCancel}>{t("common.cancel")}</button>}
				<button type="submit" className={primary} disabled={saving || testing}>{t(saving ? "settings.provider.saving" : "settings.provider.save")}</button>
			</div>
		</div>
	</form>;
}
