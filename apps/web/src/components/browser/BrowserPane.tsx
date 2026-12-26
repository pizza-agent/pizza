import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Camera, Check, Chrome, Copy, FileText, Link2, RefreshCw, ShieldAlert, Sparkles, Table2, Unplug } from "lucide-react";
import type { RpcBrowserState } from "@tomsun28/pizza-protocol";
import { isRemoteWorkspaceKey } from "@/lib/platform";
import { sendCommandAwait } from "@/lib/transport";
import { prefillComposer } from "@/lib/composer-prefill";
import { IconButton, Spinner, StatusDot } from "@/components/ui";
import { cn } from "@/lib/utils";

const CHROME_DEBUG_URL = "chrome://inspect/#remote-debugging";

export default function BrowserPane({ workspace }: { workspace?: string | null }) {
	const { t } = useTranslation();
	if (isRemoteWorkspaceKey(workspace)) return <p className="p-4 text-xs text-muted">{t("browser.localOnly")}</p>;
	return <ChromePanel key={workspace} workspace={workspace ?? ""} />;
}

function ChromePanel({ workspace }: { workspace: string }) {
	const { t } = useTranslation();
	const [info, setInfo] = useState<RpcBrowserState>();
	const [busy, setBusy] = useState(false);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState("");
	const [offline, setOffline] = useState(false);
	const [copiedUrl, setCopiedUrl] = useState(false);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => () => {
		if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
	}, []);

	const fetchState = useCallback(async () => {
		const result = await sendCommandAwait<RpcBrowserState>({ type: "browser_get_state" }, 5000);
		if (!result.success || !result.data) throw new Error();
		return result.data;
	}, []);

	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		async function poll() {
			try {
				const data = await fetchState();
				if (cancelled) return;
				setInfo(data);
				setOffline(false);
			} catch {
				if (!cancelled) setOffline(true);
			}
			if (!cancelled) timer = setTimeout(poll, 2000);
		}
		void poll();
		return () => { cancelled = true; clearTimeout(timer); };
	}, [fetchState]);

	async function manualRefresh() {
		setRefreshing(true);
		setError("");
		try {
			const data = await fetchState();
			setInfo(data);
			setOffline(false);
		} catch {
			setOffline(true);
		} finally {
			setRefreshing(false);
		}
	}

	async function act(action: "connect" | "stop") {
		if (!info) return;
		setBusy(true);
		setError("");
		try {
			if (action === "connect") {
				const response = await sendCommandAwait({ type: "browser_connect", session: info.session });
				if (!response.success) throw new Error(response.error || t("browser.error"));
			} else {
				const response = await sendCommandAwait({ type: "browser_emergency_stop" });
				if (!response.success) throw new Error(response.error || t("browser.error"));
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally { setBusy(false); }
	}

	const copyDebugUrl = () => {
		void navigator.clipboard?.writeText(CHROME_DEBUG_URL).then(() => {
			setCopiedUrl(true);
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
			copyTimerRef.current = setTimeout(() => setCopiedUrl(false), 1500);
		}).catch(() => {});
	};

	const connected = info?.state === "connected";
	const waiting = info?.state === "waiting";
	const dotTone = offline ? "danger" : connected ? "success" : waiting ? "warning" : "neutral";

	const quickActions = [
		{ icon: FileText, label: t("browser.quickReadPage"), prompt: t("browser.quickReadPagePrompt") },
		{ icon: Camera, label: t("browser.quickScreenshot"), prompt: t("browser.quickScreenshotPrompt") },
		{ icon: Table2, label: t("browser.quickExtractLinks"), prompt: t("browser.quickExtractLinksPrompt") },
	];

	return (
		<section className="flex h-full flex-col gap-3 overflow-auto p-3.5 text-xs leading-relaxed">
			{/* Connection status card */}
			<div className="rounded-xl border border-border bg-surface-2/40 p-3.5">
				<header className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2.5">
						<div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-fg">
							<Chrome className="h-4 w-4" />
						</div>
						<div className="min-w-0">
							<div className="truncate text-xs font-semibold text-fg">Google Chrome</div>
							<div role="status" className="mt-0.5 flex items-center gap-1.5 text-[11px]">
								<StatusDot tone={dotTone} />
								<span className={cn(connected ? "text-success" : waiting ? "text-warning" : offline ? "text-danger" : "text-muted")}>
									{offline ? t("browser.error") : !info ? t("browser.loading") : t(`browser.${info.state}`)}
								</span>
							</div>
						</div>
					</div>
					<IconButton onClick={() => void manualRefresh()} disabled={refreshing} title={t("browser.refresh")}>
						<RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
					</IconButton>
				</header>

				{!offline && !info && (
					<div className="mt-3 flex items-center justify-center py-2"><Spinner /></div>
				)}

				{!offline && info && !info.supported && (
					<p className="mt-3 text-muted">{t("browser.localOnly")}</p>
				)}

				{!offline && info && info.supported && (
					<div className="mt-3 flex flex-col gap-2">
						{!connected && (
							<button
								type="button"
								className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
								disabled={busy || waiting}
								onClick={() => void act("connect")}
							>
								<Link2 className="h-3.5 w-3.5" />
								<span>{waiting ? t("browser.waitingAction") : t("browser.connect")}</span>
							</button>
						)}
						{(connected || waiting) && (
							<button
								type="button"
								className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-xs font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
								disabled={busy}
								onClick={() => void act("stop")}
							>
								<Unplug className="h-3.5 w-3.5" />
								<span>{t("browser.stop")}</span>
							</button>
						)}
					</div>
				)}
			</div>

			{error && (
				<p role="alert" className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[11px] text-danger">
					{error}
				</p>
			)}

			{/* Permission warning card */}
			{!offline && info?.supported && !connected && info.permissionDenied && (
				<div className="rounded-xl border border-warning/40 bg-warning/10 p-3">
					<p className="flex items-center gap-1.5 text-xs font-medium text-warning">
						<ShieldAlert className="h-4 w-4 shrink-0" />
						<span>{t("browser.permTitle")}</span>
					</p>
					<p className="mt-1.5 text-[11px] text-muted">{t("browser.permHint")}</p>
					<button
						type="button"
						className="mt-2.5 rounded-md border border-warning/40 bg-surface px-2.5 py-1 text-[11px] font-medium text-fg transition-colors hover:bg-surface-2"
						onClick={() => {
							void sendCommandAwait({ type: "open_system_settings", pane: "Privacy_AllFiles" }).catch(() => undefined);
							window.open("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
						}}
					>
						{t("browser.permOpen")}
					</button>
				</div>
			)}

			{/* Quick Actions when connected */}
			{!offline && info?.supported && connected && (
				<div className="rounded-xl border border-border bg-surface-2/30 p-3">
					<div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-muted">
						<Sparkles className="h-3 w-3 text-accent" />
						<span>{t("browser.quickActionsTitle")}</span>
					</div>
					<div className="flex flex-col gap-1.5">
						{quickActions.map(({ icon: Icon, label, prompt }) => (
							<button
								key={label}
								type="button"
								onClick={() => prefillComposer(workspace, prompt)}
								className="flex items-center gap-2 rounded-lg border border-border/60 bg-surface px-2.5 py-2 text-left text-xs text-fg transition-colors hover:border-accent/40 hover:bg-surface-2"
							>
								<Icon className="h-3.5 w-3.5 shrink-0 text-accent" />
								<span className="truncate">{label}</span>
							</button>
						))}
					</div>
				</div>
			)}

			{/* Structured setup guide when not connected */}
			{!offline && info?.supported && !connected && (
				<div className="rounded-xl border border-border bg-surface-2/30 p-3">
					<h3 className="mb-2 text-[11px] font-semibold text-fg">{t("browser.setupStepsTitle")}</h3>
					<ol className="space-y-2 text-[11px] text-muted">
						<li className="space-y-1.5">
							<div>1. {t("browser.setupStep1")}</div>
							<div className="flex items-center gap-1.5 rounded-md border border-border bg-bg px-2 py-1 font-mono text-[10px] text-fg">
								<span className="min-w-0 flex-1 truncate select-all">{CHROME_DEBUG_URL}</span>
								<button
									type="button"
									onClick={copyDebugUrl}
									title={copiedUrl ? t("common.copied") : t("browser.copyDebugUrl")}
									className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-surface-2 hover:text-fg"
								>
									{copiedUrl ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
								</button>
							</div>
						</li>
						<li>2. {t("browser.setupStep2")}</li>
						<li>3. {t("browser.setupStep3")}</li>
					</ol>
				</div>
			)}

			{/* Scope note */}
			{!offline && info?.supported && (
				<p className="mt-auto text-[11px] leading-relaxed text-muted/80">{t("browser.scope")}</p>
			)}
		</section>
	);
}
