import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Chrome, Link2, ShieldAlert, Unplug } from "lucide-react";
import type { RpcBrowserState } from "@tomsun28/pizza-protocol";
import { isRemoteWorkspaceKey } from "@/lib/platform";
import { sendCommandAwait } from "@/lib/transport";

export default function BrowserPane({ workspace }: { workspace?: string | null }) {
	const { t } = useTranslation();
	if (isRemoteWorkspaceKey(workspace)) return <p className="p-4 text-sm">{t("browser.localOnly")}</p>;
	return <ChromePanel key={workspace} />;
}

function ChromePanel() {
	const { t } = useTranslation();
	const [info, setInfo] = useState<RpcBrowserState>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [offline, setOffline] = useState(false);
	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		async function poll() {
			try {
				const result = await sendCommandAwait<RpcBrowserState>({ type: "browser_get_state" }, 5000);
				if (cancelled) return;
				if (!result.success || !result.data) throw new Error();
				setInfo(result.data);
				setOffline(false);
			} catch {
				if (!cancelled) setOffline(true);
			}
			if (!cancelled) timer = setTimeout(poll, 2000);
		}
		void poll();
		return () => { cancelled = true; clearTimeout(timer); };
	}, []);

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

	const connected = info?.state === "connected";
	const waiting = info?.state === "waiting";
	return (
		<section className="flex h-full flex-col gap-4 overflow-auto p-4 text-sm leading-relaxed">
			<header className="flex items-center gap-2 font-medium"><Chrome size={18} /> Google Chrome</header>
			{offline ? <p role="alert">{t("browser.error")}</p> : !info ? <p>{t("browser.loading")}</p> : !info.supported ? <p>{t("browser.localOnly")}</p> : <>
				<p role="status" className={connected ? "text-success" : "text-muted"}>{t(`browser.${info.state}`)}</p>
				{!connected && <>
					{info.permissionDenied && <div className="rounded-md border border-warning/40 bg-warning/10 p-3">
						<p className="flex items-center gap-2 font-medium text-warning"><ShieldAlert size={16} />{t("browser.permTitle")}</p>
						<p className="mt-1 text-muted">{t("browser.permHint")}</p>
						<button className="mt-2 rounded-md border border-border px-3 py-1.5" onClick={() => {
							void sendCommandAwait({ type: "open_system_settings", pane: "Privacy_AllFiles" }).catch(() => undefined);
							window.open("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
						}}>{t("browser.permOpen")}</button>
					</div>}
					<p className="text-muted">{t("browser.setupHint")}</p>
					<button className="flex items-center justify-center gap-2 rounded-md bg-accent p-2 text-accent-fg" disabled={busy || waiting} onClick={() => act("connect")}>
						<Link2 size={16} />{waiting ? t("browser.waitingAction") : t("browser.connect")}
					</button>
				</>}
				{(connected || waiting) && <button className="flex items-center justify-center gap-2 rounded-md border border-border p-2 text-danger" disabled={busy} onClick={() => act("stop")}>
					<Unplug size={16} />{t("browser.stop")}
				</button>}
				<p className="text-xs text-muted">{t("browser.scope")}</p>
			</>}
			{error && <p role="alert" className="text-danger">{error}</p>}
		</section>
	);
}
