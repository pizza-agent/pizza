import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { Check, Mic, Trash2 } from "lucide-react";
import { confirmDialog } from "@/lib/confirm";
import { readyProvider, voiceStatus, type VoiceStatus } from "@/lib/voice";

const button = "rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-surface-2 disabled:opacity-50";
const primary = "rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-50";
const mb = (size: number) => Math.round(size / 1e6) + " MB";

export function VoiceSettings({ close, start }: { close?: () => void; start?: () => void }) {
	const { t } = useTranslation();
	const [status, setStatus] = useState<VoiceStatus>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [choice, setChoice] = useState("");
	const dialog = useRef<HTMLDialogElement>(null);
	const refresh = useCallback(async () => {
		try { setStatus(await voiceStatus()); }
		catch (e) { setError(String(e)); }
	}, []);
	useEffect(() => {
		void refresh();
		const el = dialog.current;
		el?.showModal();
		return () => el?.close();
	}, [refresh]);
	useEffect(() => {
		if (!status?.active) return;
		const timer = setInterval(refresh, 500);
		return () => clearInterval(timer);
	}, [status?.active, refresh]);

	async function act(command: string, id?: string) {
		setBusy(true);
		setError("");
		try {
			await invoke(command, { id });
			await refresh();
		} catch (e) { setError(String(e)); }
		finally { setBusy(false); }
	}

	const selected = status && readyProvider(status);
	const active = status?.models.find(m => m.id === status.active);
	const locked = busy || !!active;
	const chosen = choice || status?.models.find(m => m.received > 0)?.id || "base";
	const local = status?.models.find(m => m.id === chosen);
	const providers = [
		...(status?.configured ? [{ id: "configured", name: t("voice.configured", { provider: status.configured }) }] : []),
		{ id: "openai", name: "OpenAI · Whisper" },
	];
	const content = <div className="space-y-4 text-sm text-fg">
		<p className="text-muted">{t("voice.privacy")}</p>
		{close && selected && !active && <p className="flex items-center gap-2"><Check size={16}/>{t("voice.ready")}</p>}
		{status && !active && !(close && selected) && <>
			{close ? <div className="space-y-2">
				<label className="block font-medium" htmlFor="voice-choice">{t("voice.method")}</label>
				<select className="w-full rounded-lg border border-border bg-surface p-2" id="voice-choice" value={chosen} onChange={e => setChoice(e.target.value)}>
					<optgroup label={t("voice.local")}>
						{status.models.map(m => <option key={m.id} value={m.id}>Whisper {t("voice." + m.id)} · {mb(m.size)}</option>)}
					</optgroup>
					{providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
				</select>
				<p className="text-xs text-muted">{t(local ? "voice.offline" : "voice.upload")}</p>
			</div> : <>
				<h3 className="font-medium">{t("voice.local")}</h3>
				<p className="text-xs text-muted">{t("voice.offline")}</p>
				<div className="divide-y divide-border rounded-xl border border-border bg-surface px-4">
					{status.models.map(m => <div key={m.id} className="flex items-center gap-3 py-3">
						<div className="flex-1">
							<div>Whisper {t("voice." + m.id)}</div>
							<div className="text-xs text-muted">{!m.installed && m.received > 0 && mb(m.received) + " / "}{mb(m.size)}</div>
						</div>
						{(m.installed || !!m.received) && (
							<button className="p-2 text-muted hover:text-danger" disabled={locked}
								aria-label={t("common.delete") + " Whisper " + m.id}
								onClick={async () => {
									const confirmed = await confirmDialog({
										message: t("voice.remove", { model: m.id }),
										danger: true,
										confirmLabel: t("common.delete"),
									});
									if (confirmed) void act("voice_delete", m.id);
								}}>
								<Trash2 size={15}/>
							</button>
						)}
						{selected === m.id ? (
							<span className="flex items-center gap-1 text-xs text-accent"><Check size={14}/>{t("voice.current")}</span>
						) : (
							<button className={button} disabled={locked}
								onClick={() => act(m.installed ? "voice_select" : "voice_download", m.id)}>
								{t(m.installed ? "voice.enable" : m.received ? "voice.resume" : "voice.download")}
							</button>
						)}
					</div>)}
				</div>
				<h3 className="font-medium">{t("voice.services")}</h3>
				<p className="text-xs text-muted">{t("voice.upload")}</p>
				{providers.map(p => <div className="flex items-center justify-between" key={p.id}>
					{p.name}
					{selected === p.id ? <span className="text-xs text-accent">{t("voice.current")}</span> : <button className={button} disabled={locked} onClick={() => act("voice_select", p.id)}>{t("voice.enable")}</button>}
				</div>)}
				<p className="text-xs text-muted">{t("voice.configHint")}</p>
			</>}
		</>}
		{active && <div className="space-y-2">
			<div className="flex justify-between"><span>Whisper {active.id}</span><span>{mb(active.received)} / {mb(active.size)}</span></div>
			<progress className="w-full accent-accent" max={active.size} value={active.received}/>
			<button className={button} disabled={busy} onClick={() => act("voice_cancel")}>{t("voice.cancel")}</button>
		</div>}
		{(error || status?.error) && <p role="alert" className="break-words text-xs text-danger">{error || status?.error}</p>}
		{close && <div className="flex items-center justify-end gap-2">
			<button className={button} onClick={close}>{t(active ? "voice.background" : "voice.later")}</button>
			{!active && status && (selected ? <button className={primary} onClick={start}>{t("voice.record")}</button> :
				<button className={primary} disabled={busy} onClick={() => act(local && !local.installed ? "voice_download" : "voice_select", chosen)}>{t(local && !local.installed ? local.received ? "voice.resume" : "voice.download" : "voice.enable")}</button>)}
		</div>}
	</div>;
	return close ? <dialog ref={dialog} aria-labelledby="voice-title" onCancel={close} className="m-auto w-[420px] max-w-[92vw] rounded-2xl border border-border bg-surface p-6 text-fg shadow-xl backdrop:bg-black/40">
		<h2 id="voice-title" className="mb-3 flex items-center gap-2 text-base font-semibold"><Mic size={18}/>{t("voice.setup")}</h2>
		{content}
	</dialog> : content;
}
