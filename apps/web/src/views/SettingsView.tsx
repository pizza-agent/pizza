import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useLocation } from "react-router-dom";
import { Card, Badge, Button, MiniSwitch, Modal } from "@/components/ui";
import { CustomProviderForm, ProviderSetup } from "./ProviderSetup";
import { confirmDialog } from "@/lib/confirm";
import { Box, ArrowUpRight, HardDriveUpload, Mic, CircleUserRound } from "lucide-react";
import { usePool, useServingModels } from "@/lib/inference";
import { ProviderMark } from "@/components/ProviderMark";
import { PizzaAccess, ProvideModels } from "./ModelService";
import { AccountPage } from "@/views/AccountPage";
import { VoiceSettings } from "@/components/VoiceSettings";
import { cn, isTauri, hasMacTrafficLights, isRemoteWorkspaceKey } from "@/lib/utils";
import { PixelSelect } from "@pxlkit/ui-kit";
import {
	openExternal,
	sendCommandAwait,
	listProviders,
	setProviderApiKey,
	removeProviderApiKey,
	removeCustomProvider,
	checkAppUpdate,
	type AppUpdateInfo,
	getSchedulerPolicy,
	setSchedulerPolicy,
	getNetwork,
	setNetwork,
	gitCommitCoAuthor,
	getApprovalPolicy,
	setApprovalPolicy,
	getExtensionMenus,
	runExtensionMenuItem,
	type ExtensionMenuWire,
	type ApprovalPolicy,
	type ProviderInfo,
	getAvailableModels,
	testModel,
	scanDoctor,
	cleanDoctor,
} from "@/lib/transport";
import type { ModelInfo, ModelTestResult } from "@/lib/types";
import type { RpcSessionState } from "@/lib/types";
import { appUpdateProgressLabel, startAppUpdate, useAppUpdate } from "@/lib/app-update";
import { PluginsContent } from "@/views/PluginsView";
import { PetSettingsPage } from "@/components/PetSettingsPage";
import { Key, Trash2, Eye, EyeOff, Plus, ArrowLeft, ArrowRight, ChevronRight, ChevronDown, Download, Github, Globe, Info, SlidersHorizontal, Clock, Puzzle, Search, PawPrint, HardDrive } from "lucide-react";
import { setTheme, useThemeId, refreshCustomThemes, type CustomTheme } from "@/lib/theme";
import {
	SUPPORTED_LANGUAGES,
	DEFAULT_LANGUAGE,
	setStoredLanguage,
	type AppLanguage,
} from "@/i18n";

function providerLabel(provider: { id: string; name?: string }): string {
	return provider.name ?? provider.id;
}

/** Codex-style settings group: small heading + bordered card of rows. */
function SettingsSection({ title, description, children }: { title?: string; description?: string; children: ReactNode }) {
	return (
		<section className="mb-8">
			{title && <h2 className="mb-3 text-[15px] font-semibold tracking-tight text-fg">{title}</h2>}
			{/* No overflow-hidden: PixelSelect popups render inline and must
			    not be clipped at the rounded corners. */}
			<div className="divide-y divide-border/60 rounded-xl border border-border bg-surface">
				{children}
			</div>
			{description && <p className="mt-2 text-xs text-muted">{description}</p>}
		</section>
	);
}

/** Codex-style settings row: title + optional description on the left, control on the right. */
function SettingsRow({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
	return (
		<div className="flex items-center justify-between gap-6 px-4 py-3">
			<div className="min-w-0">
				<div className="text-[13px] font-medium text-fg">{title}</div>
				{description && <div className="mt-0.5 text-xs text-muted">{description}</div>}
			</div>
			<div className="flex shrink-0 items-center gap-2">{children}</div>
		</div>
	);
}

function GitSettings() {
	const { t } = useTranslation();
	const [enabled, setEnabled] = useState<boolean>();
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let active = true;
		gitCommitCoAuthor().then(value => {
			if (active) setEnabled(value);
		}).catch(() => { if (active) setFailed(true); });
		return () => { active = false; };
	}, []);
	async function save(value: boolean) {
		setSaving(true);
		setFailed(false);
		try {
			setEnabled(await gitCommitCoAuthor(value));
		} catch {
			setFailed(true);
		} finally {
			setSaving(false);
		}
	}
	const title = t("settings.general.gitCoAuthor");
	return (
		<SettingsSection title="Git">
			<SettingsRow title={title} description={t("settings.general.gitCoAuthorHint")}>
				<MiniSwitch aria-label={title} checked={enabled ?? true} disabled={saving || enabled === undefined}
					onChange={value => void save(value)} />
			</SettingsRow>
			{failed && <p role="alert" className="px-4 py-2 text-xs text-danger">{t("settings.general.gitCoAuthorError")}</p>}
		</SettingsSection>
	);
}

function GeneralPage() {
	const { t, i18n } = useTranslation();
	const themeId = useThemeId();
	const [customThemes, setCustomThemes] = useState<CustomTheme[]>([]);
	useEffect(() => {
		refreshCustomThemes().then(setCustomThemes).catch(() => {});
	}, []);
	// Approval policy (two states: "off" auto-runs everything; "auto"/gated
	// asks for unknown tools and dangerous commands).
	const [approvalPolicy, setApprovalPolicyState] = useState<ApprovalPolicy>("off");
	useEffect(() => {
		getApprovalPolicy().then(setApprovalPolicyState).catch(() => {});
	}, []);
	const handlePolicySelect = useCallback((policy: ApprovalPolicy) => {
		setApprovalPolicyState(policy);
		void setApprovalPolicy(policy).catch(() => {});
	}, []);

	// Proxy for channel adapters — "auto" (env/OS detection), "off" (direct),
	// or a custom URL. Edits write settings.json; the gateway watches the file
	// and respawns adapters so the change applies immediately.
	const [proxyMode, setProxyMode] = useState<string>("auto");
	const [proxyUrl, setProxyUrl] = useState("");
	const networkLoadedRef = useRef(false);
	useEffect(() => {
		getNetwork()
			.then((n) => {
				const p = n.proxy ?? "auto";
				if (p === "auto" || p === "off") {
					setProxyMode(p);
				} else {
					setProxyMode("custom");
					setProxyUrl(p);
				}
				networkLoadedRef.current = true;
			})
			.catch(() => {});
	}, []);
	const saveNetwork = useCallback((mode: string, url: string) => {
		if (!networkLoadedRef.current) return;
		const proxy = mode === "custom" ? url.trim() || "auto" : mode;
		void setNetwork({ proxy }).catch(() => {});
	}, []);

	const [language, setLanguage] = useState<AppLanguage>(
		(SUPPORTED_LANGUAGES.includes(i18n.language as AppLanguage) ? i18n.language : DEFAULT_LANGUAGE) as AppLanguage,
	);

	const handleLanguageChange = useCallback((value: string) => {
		const lang = (SUPPORTED_LANGUAGES.includes(value as AppLanguage) ? value : DEFAULT_LANGUAGE) as AppLanguage;
		setLanguage(lang);
		setStoredLanguage(lang);
		void i18n.changeLanguage(lang);
	}, [i18n]);

	const languageOptions = SUPPORTED_LANGUAGES.map((lang) => ({
		value: lang,
		label: t(`language.${lang}`),
	}));

	return (
		<>
			<SettingsSection title={t("settings.general.language")}>
				<SettingsRow title={t("settings.general.languageDescription")}>
					<div className="w-36">
						<PixelSelect
							value={language}
							options={languageOptions}
							onChange={handleLanguageChange}
							size="sm"
							tone="cyan"
						/>
					</div>
				</SettingsRow>
			</SettingsSection>

			<SettingsSection title={t("settings.general.theme")}>
				<SettingsRow title={t("settings.general.themeLabel")}>
					<div className="w-36">
						<PixelSelect
							value={themeId}
							options={[
								{ value: "light", label: t("theme.light") },
								{ value: "dark", label: t("theme.dark") },
								...customThemes.map((ct) => ({ value: ct.name, label: ct.label })),
							]}
							onChange={(value) => setTheme(value)}
							size="sm"
							tone="cyan"
						/>
					</div>
				</SettingsRow>
			</SettingsSection>

			<SettingsSection title={t("settings.general.approval.title")} description={t("settings.general.approval.subtitle")}>
				<SettingsRow title={t("settings.general.approval.policy")}>
					<div className="w-44">
						<PixelSelect
							value={approvalPolicy}
							options={[
								{ value: "off", label: t("composer.approvalOff") },
								{ value: "auto", label: t("composer.approvalGated") },
							]}
							onChange={(value) => handlePolicySelect(value as ApprovalPolicy)}
							size="sm"
							tone="cyan"
						/>
					</div>
				</SettingsRow>
			</SettingsSection>

			<GitSettings />

			<SettingsSection title={t("settings.network.title")} description={t("settings.network.subtitle")}>
				<SettingsRow title={t("settings.network.proxy")}>
					<div className="w-44">
						<PixelSelect
							value={proxyMode}
							options={[
								{ value: "auto", label: t("settings.network.proxyAuto") },
								{ value: "custom", label: t("settings.network.proxyCustom") },
								{ value: "off", label: t("settings.network.proxyOff") },
							]}
							onChange={(value) => {
								setProxyMode(value);
								saveNetwork(value, proxyUrl);
							}}
							size="sm"
							tone="cyan"
						/>
					</div>
				</SettingsRow>
				{proxyMode === "custom" && (
					<SettingsRow title={t("settings.network.proxyUrl")} description={t("settings.network.proxyUrlHint")}>
						<input
							type="text"
							value={proxyUrl}
							onChange={(e) => setProxyUrl(e.target.value)}
							onBlur={() => saveNetwork("custom", proxyUrl)}
							onKeyDown={(e) => {
								if (e.key === "Enter") saveNetwork("custom", proxyUrl);
							}}
							placeholder="http://127.0.0.1:7897"
							className="h-8 w-56 rounded-lg border border-border bg-bg px-2 font-mono text-sm text-fg outline-none focus:border-muted"
						/>
					</SettingsRow>
				)}
			</SettingsSection>
		</>
	);
}

function SchedulerPage() {
	const { t } = useTranslation();
	// Scheduler defaults — applied to new tasks. Loaded once on mount.
	const [schedulerPolicy, setSchedulerPolicyState] = useState<import("@/lib/types").SchedulerPolicy>({
		concurrency: "skip",
		timeoutMinutes: 0,
		defaultSessionTarget: { kind: "pinned" },
	});
	const schedulerLoadedRef = useRef(false);
	useEffect(() => {
		getSchedulerPolicy()
			.then((policy) => {
				setSchedulerPolicyState({
					...policy,
					defaultSessionTarget: policy.defaultSessionTarget.kind === "current"
						? { kind: "pinned" }
						: policy.defaultSessionTarget,
				});
				schedulerLoadedRef.current = true;
			})
			.catch(() => {});
	}, []);

	// Auto-save scheduler policy on every change (consistent with thinking/language
	// which also apply immediately). Skips the initial load to avoid clobbering
	// server-side defaults before we've fetched them.
	const updateScheduler = useCallback(async (next: import("@/lib/types").SchedulerPolicy) => {
		setSchedulerPolicyState(next);
		if (!schedulerLoadedRef.current) return;
		try {
			const saved = await setSchedulerPolicy(next);
			setSchedulerPolicyState(saved);
		} catch (e) {
			console.error("[settings] setSchedulerPolicy failed:", e);
		}
	}, []);

	return (
		<SettingsSection title={t("settings.scheduler.title")} description={t("settings.scheduler.subtitle")}>
			<SettingsRow title={t("settings.scheduler.defaultSessionTarget")}>
				<div className="w-40">
					<PixelSelect
						value={schedulerPolicy.defaultSessionTarget.kind === "new" ? "new" : "pinned"}
						options={[
							{ value: "pinned", label: t("schedule.sessionPinned") },
							{ value: "new", label: t("schedule.sessionNew") },
						]}
						onChange={(value) => updateScheduler({
							...schedulerPolicy,
							defaultSessionTarget: value === "pinned"
								? { kind: "pinned" }
								: { kind: "new", purpose: schedulerPolicy.defaultSessionTarget.kind === "new" ? schedulerPolicy.defaultSessionTarget.purpose : "" },
						})}
						size="sm"
						tone="cyan"
					/>
				</div>
			</SettingsRow>
			<SettingsRow title={t("settings.scheduler.defaultConcurrency")}>
				<div className="w-40">
					<PixelSelect
						value={schedulerPolicy.concurrency}
						options={(["skip", "queue", "preempt"] as const).map((p) => ({ value: p, label: t(`schedule.concurrency_${p}`) }))}
						onChange={(value) => updateScheduler({ ...schedulerPolicy, concurrency: value as import("@/lib/types").SchedulerPolicy["concurrency"] })}
						size="sm"
						tone="cyan"
					/>
				</div>
			</SettingsRow>
			<SettingsRow
				title={t("settings.scheduler.defaultTimeout")}
				description={`${t("schedule.minute")} (0 = ${t("schedule.timeoutNoLimit")})`}
			>
				<input
					type="number"
					min={0}
					max={1440}
					value={schedulerPolicy.timeoutMinutes}
					onChange={(e) => updateScheduler({ ...schedulerPolicy, timeoutMinutes: Math.max(0, Number(e.target.value || 0)) })}
					className="h-8 w-24 rounded-lg border border-border bg-bg px-2 text-sm text-fg outline-none focus:border-muted"
				/>
			</SettingsRow>
		</SettingsSection>
	);
}


function storageBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
	return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

function StoragePage() {
	const { t } = useTranslation();
	const [scan, setScan] = useState<import("@/lib/transport").DoctorScanResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [cleaning, setCleaning] = useState(false);
	const [armClean, setArmClean] = useState(false);
	const [cleanedCount, setCleanedCount] = useState<number | null>(null);

	const refresh = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			setScan(await scanDoctor());
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const handleClean = async () => {
		if (!armClean) {
			setArmClean(true);
			return;
		}
		setArmClean(false);
		setCleaning(true);
		setError(null);
		try {
			const removed = await cleanDoctor();
			setCleanedCount(removed);
			await refresh();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setCleaning(false);
		}
	};

	return (
		<SettingsSection title={t("settings.storage.title")} description={t("settings.storage.subtitle")}>
			{error && (
				<div className="mb-3 rounded-md border border-danger/30 bg-danger/5 px-2 py-1.5 text-[11px] text-danger">
					{error}
				</div>
			)}
			<SettingsRow title={t("settings.storage.scan")} description={scan ? scan.pizzaHome : undefined}>
				<div className="flex items-center gap-2">
					<button
						type="button"
						onClick={() => void refresh()}
						disabled={loading}
						className="flex h-8 items-center gap-1.5 rounded-lg border border-border bg-bg px-3 text-xs text-fg transition-colors hover:bg-surface-2 disabled:opacity-40"
					>
						{loading ? t("settings.storage.scanning") : t("settings.storage.rescan")}
					</button>
					{scan && scan.cleanableBytes > 0 && (
						<button
							type="button"
							onClick={() => void handleClean()}
							disabled={cleaning || loading}
							className={armClean
								? "flex h-8 items-center gap-1.5 rounded-lg border border-danger/40 bg-danger/15 px-3 text-xs text-danger transition-colors disabled:opacity-40"
								: "flex h-8 items-center gap-1.5 rounded-lg border border-border bg-bg px-3 text-xs text-fg transition-colors hover:bg-surface-2 disabled:opacity-40"}
						>
							{cleaning
								? t("settings.storage.cleaning")
								: armClean
									? t("settings.storage.cleanConfirm")
									: t("settings.storage.clean", { size: storageBytes(scan.cleanableBytes) })}
						</button>
					)}
				</div>
			</SettingsRow>

			{cleanedCount !== null && (
				<div className="mb-3 rounded-md border border-success/30 bg-success/5 px-2 py-1.5 text-[11px] text-success">
					{t("settings.storage.cleaned", { count: cleanedCount })}
				</div>
			)}

			{loading && !scan ? (
				<div className="px-2 py-3 text-xs text-muted">{t("settings.storage.scanning")}</div>
			) : scan && scan.categories.length === 0 ? (
				<div className="px-2 py-3 text-xs text-muted">{t("settings.storage.empty")}</div>
			) : scan ? (
				<div className="mt-2 space-y-1">
					{scan.categories.map((cat) => (
						<div key={cat.category} className="rounded-lg border border-border bg-surface-2/50 px-3 py-2">
							<div className="flex items-center gap-2">
								<span className="text-xs font-medium text-fg">
									{t(`settings.storage.categories.${cat.category}`, { defaultValue: cat.category })}
								</span>
								<span className="text-[10px] text-muted">
									{t("settings.storage.itemCount", { count: cat.count })}
								</span>
								<span className={cat.cleanable
									? "rounded-full bg-success/15 px-1.5 py-0.5 text-[10px] text-success"
									: "rounded-full bg-surface px-1.5 py-0.5 text-[10px] text-muted"}>
									{cat.cleanable ? t("settings.storage.cleanable") : t("settings.storage.reportOnly")}
								</span>
								<span className="ml-auto font-mono text-xs text-fg">{storageBytes(cat.bytes)}</span>
							</div>
							<div className="mt-1 text-[10px] text-muted">{cat.note}</div>
							{cat.samples.length > 0 && (
								<details className="mt-1">
									<summary className="cursor-pointer text-[10px] text-muted/80 hover:text-fg">
										{t("settings.storage.examples")}
									</summary>
									<ul className="mt-0.5 space-y-0.5 pl-3 font-mono text-[10px] text-muted">
										{cat.samples.map((p) => <li key={p} className="truncate">{p}</li>)}
									</ul>
								</details>
							)}
						</div>
					))}
					<div className="pt-1 text-right text-[11px] text-muted">
						{t("settings.storage.total", { size: storageBytes(scan.totalBytes) })}
					</div>
				</div>
			) : null}
		</SettingsSection>
	);
}

const PIZZA_REPO_URL = "https://github.com/pizza-agent/pizza";
const PIZZA_WEBSITE_URL = "https://pizza.hertzbeat.com/";

function AboutPage() {
	const { t } = useTranslation();
	// Desktop app update check (GitHub releases). Auto-runs once on mount;
	// when a newer release exists a single update button appears — there is
	// no manual "check now" control. Stays null outside Tauri.
	const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
	const update = useAppUpdate();
	useEffect(() => {
		let alive = true;
		void checkAppUpdate().then((info) => {
			if (alive) setUpdateInfo(info);
		});
		return () => {
			alive = false;
		};
	}, []);

	return (
		<SettingsSection>
			<SettingsRow title="Pizza" description={t("settings.about.tagline")}>
				<span className="shrink-0 font-mono text-[13px] text-muted">
					v{updateInfo?.currentVersion ?? "—"}
				</span>
			</SettingsRow>
			<SettingsRow title={t("settings.about.website")}>
				<button
					type="button"
					onClick={() => void openExternal(PIZZA_WEBSITE_URL)}
					className="flex items-center gap-1.5 text-[13px] text-link hover:underline"
				>
					<Globe className="h-3.5 w-3.5" />
					pizza.hertzbeat.com
				</button>
			</SettingsRow>
			<SettingsRow title={t("settings.about.repository")}>
				<button
					type="button"
					onClick={() => void openExternal(PIZZA_REPO_URL)}
					className="flex items-center gap-1.5 text-[13px] text-link hover:underline"
				>
					<Github className="h-3.5 w-3.5" />
					pizza-agent/pizza
				</button>
			</SettingsRow>
			<SettingsRow title={t("settings.about.license")}>
				<span className="text-[13px] text-muted">MIT</span>
			</SettingsRow>
			{updateInfo?.updateAvailable && (
				<SettingsRow
					title={t("settings.about.updateAvailable", { version: updateInfo.latestVersion })}
					description={update.status === "error" ? t("update.failed", { error: update.error }) : undefined}
				>
					<div className="flex shrink-0 items-center gap-2">
						{update.status === "error" && (
							<Button
								size="sm"
								variant="ghost"
								onClick={() => void openExternal(updateInfo.downloadUrl ?? updateInfo.releaseUrl)}
							>
								{t("update.manualDownload")}
							</Button>
						)}
						<Button
							size="sm"
							loading={update.status === "running"}
							disabled={update.status === "running"}
							iconLeft={<Download className="h-3.5 w-3.5" />}
							onClick={() => void startAppUpdate()}
						>
							{appUpdateProgressLabel(t, update) ??
								(update.status === "error"
									? t("update.retry")
									: t("settings.about.updateTo", { version: updateInfo.latestVersion }))}
						</Button>
					</div>
				</SettingsRow>
			)}
		</SettingsSection>
	);
}

type ModelTestState = { status: "running" } | { status: "done"; result: ModelTestResult };

function formatContextWindow(size: number | undefined): string {
	if (!size || size <= 0) return "";
	const k = Math.round(size / 1000);
	return `${k}k`;
}

/**
 * One configured provider. The header shows identity + auth state; expanding
 * it lists the provider's models (merged from the sidecar's live registry)
 * with a per-model connectivity test that goes through the real auth
 * pipeline, so what passes here is what will work in chat.
 */
function ProviderRow({
	provider,
	models,
	modelsAvailable,
	expanded,
	onToggle,
	onRefresh,
	inDialog,
	onSelected,
	provided,
}: {
	provided?: Set<string>;
	inDialog?: boolean;
	onSelected?: () => void;
	provider: ProviderInfo;
	models: ModelInfo[];
	modelsAvailable: boolean;
	expanded: boolean;
	onToggle: () => void;
	onRefresh: (expandId?: string) => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const selectForChat = async (modelId: string) => {
		try {
			await sendCommandAwait({ type: "set_model", provider: provider.id, modelId });
			onSelected?.();
			navigate("/", { replace: true });
		} catch (e) { setError(e instanceof Error ? e.message : String(e)); }
	};
	const [editing, setEditing] = useState(false);
	const [keyValue, setKeyValue] = useState("");
	const [showKey, setShowKey] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [testStates, setTestStates] = useState<Record<string, ModelTestState>>({});
	const [batchRunning, setBatchRunning] = useState(false);

	const handleSave = useCallback(async () => {
		if (!keyValue.trim()) {
			setError(t("settings.provider.keyEmpty"));
			return;
		}
		setSaving(true);
		setError("");
		try {
			await setProviderApiKey(provider.id, keyValue.trim());
			setEditing(false);
			setKeyValue("");
			setShowKey(false);
			// Expand so the model list and its test buttons are right there —
			// the natural next step after (re)entering a key.
			onRefresh(provider.id);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setSaving(false);
		}
	}, [keyValue, provider.id, onRefresh, t]);

	const handleRemove = useCallback(async () => {
		const ok = await confirmDialog({
			title: t("common.remove"),
			message: t("settings.provider.confirmRemove", { label: providerLabel(provider) }),
			confirmLabel: t("common.remove"),
			danger: true,
		});
		if (!ok) return;
		try {
			if (provider.is_custom) {
				await removeCustomProvider(provider.id);
			} else {
				await removeProviderApiKey(provider.id);
			}
			onRefresh();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [provider, onRefresh, t]);

	const runTest = useCallback(async (modelId: string) => {
		setTestStates((prev) => ({ ...prev, [modelId]: { status: "running" } }));
		try {
			const result = await testModel(provider.id, modelId);
			setTestStates((prev) => ({ ...prev, [modelId]: { status: "done", result } }));
		} catch (e) {
			setTestStates((prev) => ({
				...prev,
				[modelId]: {
					status: "done",
					result: {
						ok: false,
						provider: provider.id,
						modelId,
						error: e instanceof Error ? e.message : String(e),
						latencyMs: 0,
					},
				},
			}));
		}
	}, [provider.id]);

	const testableModels = models.filter((m) => m.hasAuth !== false);

	const runAllTests = useCallback(async () => {
		if (testableModels.length === 0) return;
		setBatchRunning(true);
		try {
			// Sequential — kinder to provider rate limits, and the progress is
			// readable top to bottom as each row settles.
			for (const m of testableModels) {
				await runTest(m.id);
			}
		} finally {
			setBatchRunning(false);
		}
	}, [testableModels, runTest]);

	const label = providerLabel(provider);
	const testResults = Object.values(testStates).filter((s) => s.status === "done");
	const passCount = testResults.filter((s) => s.result.ok).length;
	const anyRunning = batchRunning || Object.values(testStates).some((s) => s.status === "running");

	return (
		<div className="border-b border-border/60 py-3 last:border-0">
			<div className="flex items-center justify-between">
				<div className="flex min-w-0 items-center gap-2">
					{inDialog ? <ProviderMark id={provider.id} name={label} /> : <Key className={cn("h-4 w-4 shrink-0", provider.has_api_key ? "text-success" : "text-muted")} />}
					<span className="text-sm font-medium text-fg">{label}</span>
					{provider.has_api_key ? (
						<Badge tone={provider.auth_type === "oauth" ? "accent" : "success"}>
							{provider.auth_type === "oauth" ? t("settings.provider.oauth") : t("settings.provider.apiKey")}
						</Badge>
					) : (
						<Badge tone="neutral">{t("settings.provider.notConfigured")}</Badge>
					)}
					{provider.is_custom && (
						<Badge tone="accent">
							{provider.protocol === "anthropic"
								? t("settings.provider.protocolAnthropic")
								: t("settings.provider.protocolOpenAI")}
						</Badge>
					)}
					{!inDialog && models.length > 0 && (
						<button
							onClick={onToggle}
							className="flex items-center gap-0.5 font-mono text-[10px] text-muted transition-colors hover:text-fg"
							title={t("settings.provider.modelListTitle")}
						>
							<ChevronDown className={cn("h-3 w-3 transition-transform", expanded && "rotate-180")} />
							{t("settings.provider.modelCount", { count: models.length })}
						</button>
					)}
				</div>
				<div className="flex items-center gap-2">
					{!editing && provider.auth_type !== "oauth" && (
						<Button size="sm" tone="neutral" onClick={() => setEditing(true)}>
							{provider.has_api_key ? t("settings.provider.update") : t("settings.provider.configure")}
						</Button>
					)}
					{provider.auth_type === "oauth" && provider.has_api_key && (
						<Button size="sm" onClick={() => void handleRemove()}>{t("settings.provider.signOut")}</Button>
					)}
					{provider.has_api_key && provider.auth_type !== "oauth" && !editing && (
						<button
							onClick={handleRemove}
							className="text-muted hover:text-danger transition-colors"
							title={t("settings.provider.remove")}
						>
							<Trash2 className="h-3.5 w-3.5" />
						</button>
					)}
				</div>
			</div>
			{editing && !!provided?.size && <p className="mt-3 text-xs text-warning">{t("pool.changeKey")}</p>}
			{!editing && error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
			{expanded && !editing && (
				<div className="mt-2 rounded-lg border border-border/60 bg-bg/60 px-3 py-2">
					<div className="mb-1 flex items-center justify-between border-b border-border/40 pb-1.5">
						<span className="text-[11px] text-muted">
							{t("settings.provider.modelListTitle")}
							{testResults.length > 0 && (
								<span className={cn("ml-2", passCount === testResults.length ? "text-success" : "text-danger")}>
									{passCount}/{testResults.length}
								</span>
							)}
						</span>
						{testableModels.length > 0 && (
							<Button size="sm" tone="neutral" onClick={runAllTests} disabled={anyRunning}>
								{batchRunning ? t("settings.provider.testing") : t("settings.provider.testAll")}
							</Button>
						)}
					</div>
					{models.length === 0 ? (
						<p className="py-2 text-xs text-muted">
							{modelsAvailable
								? t("settings.provider.noModels")
								: t("settings.provider.modelsUnavailable")}
						</p>
					) : (
						<div className="divide-y divide-border/30">
							{models.map((m) => {
								const state = testStates[m.id];
								const running = state?.status === "running";
								const done = state?.status === "done" ? state.result : null;
								return (
									<div key={m.id} className="py-1.5">
										<div className="flex items-center justify-between gap-3">
											<div className="flex min-w-0 items-center gap-2">
												<span className="min-w-0">
													<span className="block truncate text-xs font-medium text-fg" title={m.name}>{inDialog ? m.name || m.id : m.id}</span>
													{inDialog && m.name !== m.id && <span className="block truncate font-mono text-[10px] text-muted">{m.id}</span>}
												</span>
												{provided?.has(m.id) && <span className="shrink-0 text-[11px] text-blue-600 dark:text-blue-400">● {t("pool.online")}</span>}
												{m.reasoning && (
													<span className="shrink-0 rounded border border-border px-1 py-px text-[9px] text-muted">
														{t("settings.provider.reasoning")}
													</span>
												)}
												{formatContextWindow(m.contextWindow) && (
													<span className="shrink-0 font-mono text-[10px] text-muted">
														{t("settings.provider.contextWindow", { size: formatContextWindow(m.contextWindow) })}
													</span>
												)}
												{m.hasAuth === false && (
													<span className="shrink-0 text-[10px] text-muted">{t("settings.provider.notConfigured")}</span>
												)}
											</div>
											<div className="flex shrink-0 items-center gap-2">
												{done && done.ok && (
													<span className="font-mono text-[10px] text-success">
														✓ {t("settings.provider.testDuration", { ms: done.latencyMs })}
													</span>
												)}
												{done && !done.ok && (
													<span className="font-mono text-[10px] text-danger">✗ {t("settings.provider.testFailedShort")}</span>
												)}
												{inDialog && m.hasAuth !== false && <button className="text-xs font-medium text-green-700 hover:underline dark:text-green-400"
													onClick={() => void selectForChat(m.id)}>{t("pool.chat")}</button>}
												{m.hasAuth !== false && (
													<Button size="sm" tone="neutral" onClick={() => runTest(m.id)} disabled={anyRunning}>
														{running ? t("settings.provider.testing") : t("settings.provider.testModelBtn")}
													</Button>
												)}
											</div>
										</div>
										{done && (done.response || done.error) && (
											<div
												className={cn(
													"select-text mt-1 break-all font-mono text-[10px] leading-4",
													done.ok ? "text-muted" : "text-danger/80",
												)}
											>
												{done.ok ? done.response : done.error}
											</div>
										)}
									</div>
								);
							})}
						</div>
					)}
				</div>
			)}
			{editing && provider.is_custom && provider.base_url != null ? (
				<CustomProviderForm
					initial={provider}
					existingIds={new Set()}
					onSaved={() => { setEditing(false); onRefresh(provider.id); }}
					onCancel={() => setEditing(false)}
				/>
			) : editing && (
				<div className="mt-3 space-y-2">
					<div className="flex items-center gap-2">
						<input
							type={showKey ? "text" : "password"}
							value={keyValue}
							onChange={(e) => setKeyValue(e.target.value)}
							placeholder={t("settings.provider.enterKey", { label })}
							className="flex-1 rounded-md border border-border bg-surface px-3 py-1.5 font-mono text-xs text-fg placeholder:text-muted focus:border-accent focus:outline-none"
							onKeyDown={(e) => e.key === "Enter" && handleSave()}
						/>
						<button
							onClick={() => setShowKey(!showKey)}
							className="text-muted hover:text-fg transition-colors"
							title={showKey ? t("settings.provider.hide") : t("settings.provider.show")}
						>
							{showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
						</button>
					</div>
					{error && <p className="text-xs text-danger">{error}</p>}
					<div className="flex items-center gap-2">
						<Button size="sm" onClick={handleSave} disabled={saving}>
							{saving ? t("settings.provider.saving") : t("settings.provider.save")}
						</Button>
						<Button size="sm" tone="neutral" onClick={() => { setEditing(false); setKeyValue(""); setShowKey(false); setError(""); }}>
							{t("settings.provider.cancel")}
						</Button>
					</div>
				</div>
			)}
		</div>
	);
}

function ProviderTab({
	isSetupMode = false,
	usingPizza = false,
	onConfigured,
	onSelected,
}: {
	usingPizza?: boolean;
	onSelected?: () => void;
	isSetupMode?: boolean;
	onConfigured?: () => void | Promise<void>;
}) {
	const { t } = useTranslation();
	const desktop = isTauri() && !isSetupMode;
	const navigate = useNavigate();
	const poolStatus = usePool(false, usingPizza);
	const [detail, setDetail] = useState<string | null>(null);
	const [providers, setProviders] = useState<ProviderInfo[]>([]);
	const [adding, setAdding] = useState(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	// Models merged from the sidecar's live registry, keyed per provider for
	// the expandable rows. `modelsLoaded` distinguishes "provider really has no
	// models" from "sidecar data unavailable (not ready yet)".
	const [models, setModels] = useState<ModelInfo[]>([]);
	const [modelsLoaded, setModelsLoaded] = useState(false);
	const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

	const refresh = useCallback(async () => {
		// The native provider list and the sidecar registry are independent.
		void getAvailableModels()
			.then((r) => {
				setModels(r.models);
				setModelsLoaded(true);
			})
			.catch(() => setModelsLoaded(false));
		try {
			const list = await listProviders();
			setProviders(list);
			setError("");
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		refresh();
	}, [refresh]);

	const expandProvider = useCallback((id: string) => {
		setExpandedIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
	}, []);
	const toggleExpanded = useCallback((id: string) => {
		setExpandedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);
	const modelsFor = useCallback((id: string) => models.filter((m) => m.provider === id), [models]);

	if ((loading || error) && !desktop) {
		return <div className="space-y-4">
			{isTauri() && <PizzaAccess status={poolStatus} onSelected={onSelected} />}
			<Card><div className={cn("text-sm", error ? "text-danger" : "text-muted")}>
				{error ? t("settings.provider.error", { error }) : t("settings.provider.loading")}
			</div></Card>
		</div>;
	}

	const configured = providers.filter(p => p.has_api_key && p.id !== "pizza-api");
	const selected = configured.find(p => p.id === detail);
	// Leave for chat only in the first-run setup flow. Everywhere else we stay
	// so the user can see the provider's model list and run connectivity tests;
	// the bridge's reload_providers broadcast keeps the sidecar registry fresh
	// without a restart.
	const showProvider = (id: string) => {
		setAdding(false);
		if (desktop) setDetail(id);
		else expandProvider(id);
	};
	const setup = (inline: boolean) => <ProviderSetup providers={providers} models={models}
		onClose={inline ? undefined : () => setAdding(false)}
		onManage={showProvider}
		onSaved={id => {
			showProvider(id);
			void refresh();
			if (desktop) void poolStatus.request({ op: "local" });
			if (isSetupMode) void onConfigured?.();
		}} />;

	return (
		<div className="space-y-6">
			{desktop && (
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div>
						<h1 className="text-xl font-semibold tracking-tight text-fg">{t("settings.tabs.provider")}</h1>
						<p className="mt-1 text-xs leading-5 text-fg/65">{t("pool.useHint")}</p>
					</div>
					<button type="button" disabled={loading || !!error} onClick={() => setAdding(true)}
						className="inline-flex items-center gap-1.5 rounded-lg bg-green-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-green-800 disabled:opacity-50">
						<Plus size={15} />{t("settings.provider.addProvider")}
					</button>
				</div>
			)}
			{isTauri() && <PizzaAccess status={poolStatus} onSelected={onSelected} />}
			{desktop && error && <div className="flex items-center justify-between gap-3 text-xs text-danger" role="alert">
				{t("settings.provider.error", { error })}
				<Button size="sm" onClick={() => void refresh()}>{t("account.localRefresh")}</Button>
			</div>}
			{desktop && loading && <p className="text-sm text-muted">{t("settings.provider.loading")}</p>}
			{desktop && !loading && !error && (
				<section className="space-y-3">
					<div className="flex items-center justify-between">
						<h2 className="text-sm font-semibold">{t("pool.direct")}</h2>
						<span className="text-xs text-muted">{t("pool.connectedCount", { count: configured.length })}</span>
					</div>
					<Card className="divide-y divide-border overflow-hidden bg-bg p-0">
						{!configured.length && <button type="button" className="w-full p-6 text-center text-sm text-muted hover:bg-surface"
							onClick={() => setAdding(true)}>{t("pool.addFirst")}</button>}
						{configured.map(p => {
							const entries = modelsFor(p.id);
							const suffix = poolStatus.state?.offers?.find(o => o.provider === p.id)?.keySuffix;
							const oauth = p.auth_type === "oauth";
							const invalid = poolStatus.state?.offers?.some(o => o.provider === p.id && o.disabled === "credential");
							const ready = !invalid && modelsLoaded && entries.some(m => m.hasAuth !== false);
							return <button key={p.id} onClick={() => setDetail(p.id)} type="button"
								className="flex w-full items-center gap-3 px-4 py-4 text-left transition-colors hover:bg-surface">
								<ProviderMark id={p.id} name={providerLabel(p)} />
								<span className="min-w-0 flex-1">
									<span className="block truncate text-sm font-semibold">{providerLabel(p)}</span>
									<span className="mt-0.5 block text-xs text-fg/65">
										{oauth ? t("pool.signedIn") : suffix ? "API Key · •••• " + suffix : t("settings.provider.apiKey")}
									</span>
								</span>
								{modelsLoaded && <span className="text-xs text-muted">{t("settings.provider.modelCount", { count: entries.length })}</span>}
								<span className={cn("hidden items-center gap-1.5 text-xs md:flex", ready ? "text-green-700 dark:text-green-400" : "text-muted")}>
									<span className="size-1.5 rounded-full bg-current" />{t(invalid ? "pool.reconnect" : ready ? "pool.connected" : "pool.configured")}
								</span>
								<ChevronRight className="size-4 text-muted" />
							</button>;
						})}
					</Card>
					<p className="flex gap-1.5 text-xs leading-5 text-fg/65"><Info className="mt-0.5 size-3.5 shrink-0" />{t("pool.directHint")}</p>
					{configured.length > 0 && <button type="button" onClick={() => navigate("/", { state: { pickModel: true } })}
						className="inline-flex items-center gap-1 py-2 text-xs font-medium text-green-700 hover:underline dark:text-green-400">
						{t("pool.switchChat")}<ArrowUpRight size={14} /></button>}
					{selected && <Modal open onClose={() => setDetail(null)} title={providerLabel(selected)} size="lg">
						<div className="max-h-[calc(100dvh-8rem)] overflow-y-auto">
							<ProviderRow key={selected.id} provider={selected} models={modelsFor(selected.id)} modelsAvailable={modelsLoaded}
								expanded onToggle={() => setDetail(null)} onSelected={onSelected} inDialog
								provided={new Set(poolStatus.state?.offers?.filter(o => o.provider === selected.id && o.serving).map(o => o.model))}
								onRefresh={id => { setDetail(id ?? null); void refresh(); void poolStatus.request({ op: "local" }); }} />
							<div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs">
								<button onClick={() => navigate("/settings?page=account")} className="text-muted hover:text-fg">{t("pool.seeUsage")}</button>
								{(selected.auth_type !== "oauth" || selected.id === "openai-codex") && <button type="button" className="inline-flex items-center gap-1 font-medium text-blue-600 dark:text-blue-400"
									onClick={() => navigate("/settings?page=supply&source=" + encodeURIComponent(selected.id))}>{t("pool.goSupply")}<ArrowUpRight size={14} /></button>}
							</div>
						</div>
					</Modal>}
				</section>
			)}
			{!desktop && (
				<section className="space-y-3">
					<div className="flex items-center justify-between gap-3">
						<h2 className="text-sm font-medium">{t("pool.direct")}</h2>
						{configured.length > 0 && <Button size="sm" iconLeft={<Plus size={14} />} onClick={() => setAdding(true)}>{t("settings.provider.addProvider")}</Button>}
					</div>
					{configured.length > 0 && <Card className="bg-bg py-1">
						{configured.map((p) => (
							<ProviderRow
								key={p.id}
								provider={p}
								models={modelsFor(p.id)}
								modelsAvailable={modelsLoaded}
								expanded={expandedIds.has(p.id)}
								onToggle={() => toggleExpanded(p.id)}
								onRefresh={(expandId) => {
									refresh();
									if (expandId) expandProvider(expandId);
								}}
							/>
						))}
					</Card>}
					<p className="text-xs leading-5 text-fg/65">{t("pool.directHint")}</p>
				</section>
			)}
			{adding && setup(false)}
			{!desktop && !configured.length && <Card>{setup(true)}</Card>}
		</div>
	);
}

function SetupBanner({ state }: { state: RpcSessionState | null }) {
	const { t } = useTranslation();
	const isSetup = !state || state.model === undefined;
	if (!isSetup) return null;
	return (
		<Card className="border-accent/40 bg-accent/5">
			<div className="flex items-start gap-3">
				<Key className="mt-0.5 h-5 w-5 text-accent" />
				<div className="flex-1 space-y-1">
					<div className="text-sm font-medium text-fg">{t("settings.setup.bannerTitle")}</div>
					<div className="text-xs text-muted">{t("settings.setup.bannerBody")}</div>
				</div>
			</div>
		</Card>
	);
}

/** Settings page for an extension-contributed menu: each item is a row that
 *  shows its live value and runs its command/uiCommand when picked. */
function ExtensionMenuPage({ menu, onAction }: { menu: ExtensionMenuWire; onAction: () => void }) {
	return (
		<SettingsSection title={menu.label} description={menu.description}>
			{menu.items.map((item) => {
				const actionable = Boolean(item.command || item.uiCommand);
				return (
					<SettingsRow key={item.id} title={item.label} description={item.description}>
						{item.value && <span className="text-xs text-muted">{item.value}</span>}
						{actionable && (
							<button
								type="button"
								onClick={() => {
									runExtensionMenuItem(item);
									onAction();
								}}
								title={item.description ?? item.label}
								className="flex h-7 w-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-fg"
							>
								<ChevronRight className="h-4 w-4" />
							</button>
						)}
					</SettingsRow>
				);
			})}
		</SettingsSection>
	);
}

type SettingsPageId = "supply" | "account" | "general" | "voice" | "pet" | "scheduler" | "about" | "provider" | "plugins" | "storage";
/** Static pages plus extension-contributed pages addressed as `ext:<menuId>`. */
type SettingsPage = SettingsPageId | `ext:${string}`;
const SETTINGS_PAGE_IDS: readonly SettingsPageId[] = ["supply", "account", "general", "voice", "pet", "scheduler", "about", "provider", "plugins", "storage"];
const EXT_PAGE_PREFIX = "ext:";

export default function SettingsView({
	state,
	workspace,
	onRestartSidecar,
	onRefreshState,
}: {
	state: RpcSessionState | null;
	workspace?: string;
	onRestartSidecar?: () => Promise<void> | void;
	onRefreshState?: () => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const location = useLocation();
	// Settings owns the full window (the app sidebar is hidden on this route),
	// so the top bar clears the macOS traffic lights directly.
	const serving = useServingModels();
	const macPad = hasMacTrafficLights();
	// First-run / unconfigured-key setup mode is signaled by ?setup=true in the
	// URL. App.tsx redirects there when the sidecar reports state.model === undefined.
	const query = new URLSearchParams(location.search);
	const isSetupMode = query.get("setup") === "true" && [null, "provider"].includes(query.get("page"));
	const isRemoteWorkspace = isRemoteWorkspaceKey(workspace);
	// The selected page lives in the URL (?page=) so refreshes, deep links and
	// the top bar's back/forward buttons all agree on what is shown.
	const pageParam = query.get("page");
	// "updates" is the pre-rename id for the About page; keep accepting it so
	// old deep links still land somewhere sensible.
	// "ext:pet" predates the pet becoming a core page.
	const normalizedPageParam = pageParam === "supply" && !isTauri() ? "general" : pageParam === "updates" ? "about" : pageParam === "ext:pet" ? "pet" : pageParam;
	const page: SettingsPage = SETTINGS_PAGE_IDS.includes(normalizedPageParam as SettingsPageId)
		? (normalizedPageParam as SettingsPageId)
		: normalizedPageParam?.startsWith(EXT_PAGE_PREFIX)
			? (normalizedPageParam as SettingsPage)
			: isSetupMode ? "provider" : "general";
	const [navSearch, setNavSearch] = useState("");
	const [restarting, setRestarting] = useState(false);
	const [restartError, setRestartError] = useState("");
	const handleConfigured = useCallback(async () => {
		// Prefer the sidecar-restart path (re-scans modelRegistry with the new key).
		// Fall back to "just go back to agent" if no restart callback was provided
		// (e.g. web/preview builds without Tauri).
		if (onRestartSidecar) {
			setRestarting(true);
			setRestartError("");
			try {
				await onRestartSidecar();
				navigate("/", { replace: true });
			} catch (e) {
				setRestartError(e instanceof Error ? e.message : String(e));
			} finally {
				setRestarting(false);
			}
		} else {
			navigate("/", { replace: true });
		}
	}, [onRestartSidecar, navigate]);

	// Track browser history position so we can enable/disable back/forward.
	// react-router v6 stores { idx, usr, key } on window.history.state.
	const histIdx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
	const maxIdxRef = useRef(histIdx);
	if (histIdx > maxIdxRef.current) maxIdxRef.current = histIdx;
	// Reset the forward ceiling whenever location changes to a fresh entry.
	useEffect(() => {
		if (histIdx > maxIdxRef.current) maxIdxRef.current = histIdx;
	}, [histIdx, location.key]);
	// Startup replaces the chat entry with setup. It may have no previous
	// entry, or an older copy of setup. Keep normal history inside settings.
	const backToApp = () => navigate("/", { replace: isSetupMode });
	const backFromSetup = isSetupMode && (!pageParam || histIdx === 0);
	const canBack = backFromSetup || histIdx > 0;
	const canForward = histIdx < maxIdxRef.current;

	// Extension-contributed menus surface as settings pages (`ext:<menuId>`) —
	// each registered menu becomes a nav entry whose items render as rows.
	const [extMenus, setExtMenus] = useState<ExtensionMenuWire[]>([]);
	const refreshExtMenus = useCallback(() => {
		void getExtensionMenus().then(setExtMenus).catch(() => {});
	}, []);
	useEffect(refreshExtMenus, [refreshExtMenus]);
	// Re-evaluate visible/getValue when an extension page is opened.
	useEffect(() => {
		if (page.startsWith(EXT_PAGE_PREFIX)) refreshExtMenus();
	}, [page, refreshExtMenus]);

	const navGroups: Array<{ label: string; items: Array<{ id: SettingsPage; icon: typeof Key; label: string }> }> = [
		{
			label: t("settings.tabs.general"),
			items: [
				{ id: "general", icon: SlidersHorizontal, label: t("settings.nav.general") },
				{ id: "account", icon: CircleUserRound, label: t("account.title") },
				{ id: "provider", icon: Box, label: t("settings.tabs.provider") },
				...(isTauri() ? [{ id: "supply" as const, icon: HardDriveUpload, label: t("pool.provide") }] : []),
				...(isTauri() ? [{ id: "voice" as const, icon: Mic, label: t("composer.voiceInput") }] : []),
				{ id: "pet", icon: PawPrint, label: t("settings.nav.pet") },
				{ id: "scheduler", icon: Clock, label: t("settings.nav.scheduler") },
				{ id: "storage", icon: HardDrive, label: t("settings.nav.storage") },
				{ id: "about", icon: Info, label: t("settings.about.title") },
			],
		},
		{
			label: t("settings.nav.groupIntegrations"),
			items: [
				{ id: "plugins", icon: Puzzle, label: t("layout.plugins") },
			],
		},
		...(extMenus.length > 0
			? [{
					label: t("settings.nav.groupExtensions"),
					items: extMenus.map((m) => ({
						id: `${EXT_PAGE_PREFIX}${m.id}` as SettingsPage,
						icon: Puzzle,
						label: m.label,
					})),
				}]
			: []),
	];
	// The search box filters nav entries (Codex settings pattern).
	const q = navSearch.trim().toLowerCase();
	const visibleGroups = navGroups
		.map((g) => ({ ...g, items: g.items.filter((i) => !q || i.label.toLowerCase().includes(q)
			|| (i.id === "provider" && ("provider pizza api " + t("settings.provider.title")).toLowerCase().includes(q))
			|| (i.id === "supply" && t("pool.earnings").toLowerCase().includes(q))) }))
		.filter((g) => g.items.length > 0);

	const activeExtMenu = page.startsWith(EXT_PAGE_PREFIX)
		? extMenus.find((m) => `${EXT_PAGE_PREFIX}${m.id}` === page)
		: undefined;

	const openPage = (id: SettingsPage) => {
		if (id === page) return;
		const next = new URLSearchParams(location.search);
		next.set("page", id);
		next.delete("source");
		navigate({ pathname: "/settings", search: next.toString() });
	};

	const pageTitle =
		page === "general" ? t("settings.nav.general")
		: page === "account" ? t("account.title")
		: page === "supply" ? t("pool.provide")
		: page === "voice" ? t("composer.voiceInput")
		: page === "pet" ? t("settings.nav.pet")
		: page === "scheduler" ? t("settings.nav.scheduler")
		: page === "storage" ? t("settings.nav.storage")
		: page === "about" ? t("settings.about.title")
		: page === "plugins" ? t("layout.plugins")
		: page === "provider" ? t("settings.tabs.provider")
		: (activeExtMenu?.label ?? t("settings.nav.groupExtensions"));

	return (
		<div className="flex h-full flex-col">
			{/* Top bar — sits next to the sidebar collapse button; holds back/forward nav */}
			<div
				data-tauri-drag-region="deep"
				className={cn(
					"flex h-11 shrink-0 items-center gap-1 border-b border-border bg-surface/80 pr-6 backdrop-blur transition-[padding] duration-150",
					macPad ? "pl-[76px]" : "pl-6",
				)}
			>
				<button
					data-no-drag
					data-tauri-drag-region="false"
					type="button"
					onClick={backFromSetup ? backToApp : () => navigate(-1)}
					disabled={!canBack}
					className={cn(
						"flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
						canBack ? "text-muted hover:bg-surface-2 hover:text-fg" : "text-muted/30",
					)}
					title={t("common.back")}
				>
					<ArrowLeft className="h-4 w-4" />
				</button>
				<button
					data-no-drag
					data-tauri-drag-region="false"
					type="button"
					onClick={() => navigate(1)}
					disabled={!canForward}
					className={cn(
						"flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
						canForward ? "text-muted hover:bg-surface-2 hover:text-fg" : "text-muted/30",
					)}
					title={t("common.forward")}
				>
					<ArrowRight className="h-4 w-4" />
				</button>
				<div className="ml-auto flex min-w-0 items-center gap-2 text-xs sm:hidden">
					<button type="button" className="shrink-0" onClick={backToApp}>{t("settings.nav.backToApp")}</button>
					<select aria-label={t("common.settings")} value={page} onChange={e => openPage(e.target.value as SettingsPage)}
						className="h-8 min-w-0 rounded-md border border-border bg-bg px-1.5">
						{navGroups.map(group => <optgroup key={group.label} label={group.label}>
							{group.items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
						</optgroup>)}
					</select>
				</div>
			</div>

			<div className="flex min-h-0 flex-1">
				{/* Settings nav — Codex-style: back to app, search, grouped entries */}
				<aside className="hidden w-48 shrink-0 overflow-y-auto border-r border-border/60 bg-surface px-2 py-3 sm:block md:w-60">
					<button
						type="button"
						onClick={backToApp}
						className="mb-2 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium text-fg transition-colors hover:bg-surface-2"
					>
						<ArrowLeft className="h-4 w-4 shrink-0 text-muted" />
						{t("settings.nav.backToApp")}
					</button>
					<div className="relative mb-3 mt-1 px-0.5">
						<Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
						<input
							value={navSearch}
							onChange={(e) => setNavSearch(e.target.value)}
							placeholder={t("settings.nav.search")}
							className="h-8 w-full rounded-lg border border-border bg-bg pl-8 pr-2 text-xs text-fg outline-none placeholder:text-muted focus:border-muted"
						/>
					</div>
					{visibleGroups.map((group) => (
						<div key={group.label} className="mb-3">
							<div className="px-2.5 pb-1 text-[11px] font-medium text-muted">{group.label}</div>
							{group.items.map((item) => {
								const active = page === item.id;
								return (
									<button
										key={item.id}
										type="button"
										onClick={() => openPage(item.id)}
										className={cn(
											"flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors",
											active ? "bg-surface-2 font-medium text-fg" : "text-fg/80 hover:bg-surface-2/60",
										)}
										title={item.label}
									>
										<item.icon className={cn("h-4 w-4 shrink-0", active ? "text-fg" : "text-muted")} />
										<span className="truncate">{item.label}</span>
										{item.id === "supply" && serving && <span className="ml-auto size-1.5 rounded-full bg-blue-500" />}
									</button>
								);
							})}
						</div>
					))}
				</aside>

				{/* Page content — centered column; the plugins page keeps the
				    wider card-grid layout it was designed for. */}
				<div data-settings-content className="scrollbar-hide min-h-0 min-w-0 flex-1 overflow-y-auto">
					<div className={cn("mx-auto px-5 pb-16 pt-8 lg:px-10", page === "plugins" ? "max-w-5xl" : "max-w-4xl")}>
						{page !== "supply" && !(page === "provider" && isTauri() && !isSetupMode && !isRemoteWorkspace) && <h1 className="mb-6 text-xl font-semibold tracking-tight text-fg">
							{isSetupMode && page === "provider" ? t("settings.setup.title") : pageTitle}
						</h1>}

						{isSetupMode && page === "provider" && (
							<div className="mb-6">
								<SetupBanner state={state} />
								{restarting && (
									<p className="mt-2 text-xs text-muted">
										{t("settings.setup.restarting")}
									</p>
								)}
								{restartError && (
									<p className="mt-2 text-xs text-danger">{restartError}</p>
								)}
							</div>
						)}

						{page === "account" && <AccountPage />}
						{page === "supply" && isTauri() && <ProvideModels key={query.get("source")} source={query.get("source") ?? undefined} />}
						{page === "general" && <GeneralPage />}
						{page === "scheduler" && <SchedulerPage />}
						{page === "storage" && <StoragePage />}
						{page === "about" && <AboutPage />}
						{page === "provider" && isRemoteWorkspace ? (
							<Card>
								<div className="text-sm font-medium text-fg">
									{t("settings.provider.remoteManagedTitle")}
								</div>
								<p className="mt-2 text-xs leading-relaxed text-muted">
									{t("settings.provider.remoteManagedDescription")}
								</p>
							</Card>
						) : page === "provider" ? (
							<div className="space-y-7">
								<ProviderTab onSelected={onRefreshState} usingPizza={state?.model?.api === "pizza-inference"}
									isSetupMode={isSetupMode} onConfigured={handleConfigured} />
							</div>
						) : null}
						{page === "plugins" && <PluginsContent />}
						{page === "voice" && isTauri() && <VoiceSettings />}
						{page === "pet" && <PetSettingsPage />}
						{activeExtMenu && <ExtensionMenuPage menu={activeExtMenu} onAction={refreshExtMenus} />}
					</div>
				</div>
			</div>
		</div>
	);
}
