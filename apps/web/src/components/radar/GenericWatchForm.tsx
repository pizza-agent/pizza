import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, Check, CheckCircle2, CircleAlert, Clock3, Globe, Play, Tag, Terminal } from "lucide-react";
import {
	WATCH_INTERVAL_PRESETS,
	WATCH_WAIT_PRESETS,
	watchFieldError,
	type CommandWatchCondition,
	type HttpWatchCondition,
	type WatchPreview,
	type WatchRule,
	type WatchSpec,
} from "@tomsun28/pizza-protocol";
import { deriveWatchName, formatInterval } from "@/lib/radar";
import { cn } from "@/lib/utils";
import { Button } from "../ui";
import { ActionPicker } from "./ActionPicker";

const controls = "h-8 w-full min-w-0 rounded-lg border border-border bg-bg px-2.5 text-xs text-fg placeholder:text-fg/55 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 aria-invalid:border-danger";
const label = "mb-1 flex items-center gap-1.5 text-xs font-medium";

const COMMAND_CONDITIONS: CommandWatchCondition[] = ["exit_nonzero", "output_match", "output_change"];
const HTTP_CONDITIONS: HttpWatchCondition[] = ["status_error", "body_missing", "body_change"];

export default function GenericWatchForm({ spec, editing, preview, sessionId, busy, locked, onEdit, onTest, onSave }: {
	spec: WatchSpec;
	editing?: WatchRule;
	preview?: WatchPreview;
	sessionId?: string;
	busy: boolean;
	locked: boolean;
	onEdit: (next: WatchSpec) => void;
	onTest: (spec: WatchSpec) => void;
	onSave: (ticket: string) => void;
}) {
	const { t, i18n } = useTranslation(undefined, { keyPrefix: "radar" });
	const zh = i18n.language.startsWith("zh");
	const id = useId();
	const [submitted, setSubmitted] = useState(false);
	const [customInterval, setCustomInterval] = useState(!WATCH_INTERVAL_PRESETS.includes(spec.intervalSeconds));
	const footer = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (preview) footer.current?.scrollIntoView({ block: "nearest" });
	}, [preview]);

	const normalized: WatchSpec = {
		...spec,
		name: deriveWatchName(spec),
	};
	const invalid = watchFieldError(normalized);
	const expired = Boolean(preview && preview.expires <= Date.now());
	const ready = Boolean(preview && !expired);
	const isCommand = spec.source.kind === "command";

	function patch(partial: Partial<WatchSpec>) {
		onEdit({ ...spec, ...partial });
	}

	function patchSource(partial: Record<string, unknown>) {
		onEdit({ ...spec, source: { ...spec.source, ...partial } as WatchSpec["source"] });
	}

	const defaultAgentPrompt = isCommand
		? (zh ? "排查命令探针异常原因，定位问题并汇报最小修复方案。" : "Investigate why this command watch triggered and report the root cause.")
		: (zh ? "排查该接口健康检查异常原因，定位问题并给出建议。" : "Investigate why this HTTP check triggered and suggest next steps.");

	return <form className="space-y-3 p-2" noValidate onSubmit={e => {
		e.preventDefault();
		if (busy || locked) return;
		setSubmitted(true);
		if (invalid) {
			document.getElementById(id + invalid)?.focus();
			return;
		}
		if (ready && preview) onSave(preview.ticket);
		else onTest(normalized);
	}}>
		<fieldset disabled={busy} className="space-y-3">
			<div className="min-w-0">
				<label className={label} htmlFor={id + "name"}><Tag size={13} />{t("watchName")}</label>
				<input id={id + "name"} className={controls} value={spec.name}
					placeholder={t(isCommand ? "watchNameCmdPlaceholder" : "watchNameHttpPlaceholder")}
					aria-invalid={submitted && invalid === "name"}
					onChange={e => patch({ name: e.target.value })} />
			</div>

			{spec.source.kind === "command" ? <>
				<div className="min-w-0">
					<label className={label} htmlFor={id + "command"}><Terminal size={13} />{t("commandLabel")}</label>
					<input id={id + "command"} className={cn(controls, "font-mono")} value={spec.source.command}
						placeholder={t("commandPlaceholder")} autoCapitalize="none" spellCheck={false}
						aria-invalid={submitted && invalid === "command"}
						onChange={e => patchSource({ command: e.target.value })} />
				</div>
				<div>
					<div className={label}>{t("conditionLabel")}</div>
					<div role="group" aria-label={t("conditionLabel")} className="flex flex-wrap gap-1.5">
						{COMMAND_CONDITIONS.map(cond => <button type="button" key={cond}
							aria-pressed={spec.source.condition === cond}
							className="min-h-7 flex-1 whitespace-nowrap rounded-lg border border-border px-2 py-1 text-[11px] hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
							onClick={() => patchSource({ condition: cond })}>
							{t("cond_" + cond)}
						</button>)}
					</div>
				</div>
				{spec.source.condition === "output_match" && <div className="min-w-0">
					<label className={label} htmlFor={id + "pattern"}>{t("patternLabel")}</label>
					<input id={id + "pattern"} className={cn(controls, "font-mono")} value={spec.source.pattern ?? ""}
						placeholder={t("patternCmdPlaceholder")} spellCheck={false}
						aria-invalid={submitted && invalid === "pattern"}
						onChange={e => patchSource({ pattern: e.target.value })} />
				</div>}
			</> : <>
				<div className="grid min-w-0 gap-2 sm:grid-cols-[5.5rem_1fr_6rem]">
					<div>
						<label className={label} htmlFor={id + "method"}>{t("httpMethod")}</label>
						<select id={id + "method"} className={controls} value={spec.source.method ?? "GET"}
							onChange={e => patchSource({ method: e.target.value as "GET" | "HEAD" })}>
							<option value="GET">GET</option>
							<option value="HEAD">HEAD</option>
						</select>
					</div>
					<div className="min-w-0">
						<label className={label} htmlFor={id + "url"}><Globe size={13} />{t("httpUrl")}</label>
						<input id={id + "url"} type="url" className={cn(controls, "font-mono")} value={spec.source.url}
							placeholder="https://api.example.com/health" spellCheck={false}
							aria-invalid={submitted && invalid === "url"}
							onChange={e => patchSource({ url: e.target.value })} />
					</div>
					<div>
						<label className={label} htmlFor={id + "expectStatus"}>{t("httpStatus")}</label>
						<input id={id + "expectStatus"} type="number" min={100} max={599} className={controls}
							value={spec.source.expectStatus ?? ""} placeholder="2xx"
							aria-invalid={submitted && invalid === "expectStatus"}
							onChange={e => {
								const raw = e.target.value.trim();
								patchSource({ expectStatus: raw ? Number(raw) : undefined });
							}} />
					</div>
				</div>
				<div>
					<div className={label}>{t("conditionLabel")}</div>
					<div role="group" aria-label={t("conditionLabel")} className="flex flex-wrap gap-1.5">
						{HTTP_CONDITIONS.map(cond => <button type="button" key={cond}
							aria-pressed={spec.source.condition === cond}
							className="min-h-7 flex-1 whitespace-nowrap rounded-lg border border-border px-2 py-1 text-[11px] hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
							onClick={() => patchSource({ condition: cond })}>
							{t("cond_" + cond)}
						</button>)}
					</div>
				</div>
				{spec.source.condition === "body_missing" && <div className="min-w-0">
					<label className={label} htmlFor={id + "pattern"}>{t("patternBodyLabel")}</label>
					<input id={id + "pattern"} className={cn(controls, "font-mono")} value={spec.source.pattern ?? ""}
						placeholder={t("patternHttpPlaceholder")} spellCheck={false}
						aria-invalid={submitted && invalid === "pattern"}
						onChange={e => patchSource({ pattern: e.target.value })} />
				</div>}
			</>}

			<div className="grid gap-3 sm:grid-cols-2">
				<div>
					<div className={label}><Clock3 size={13} />{t("intervalLabel")}</div>
					<div className="flex flex-wrap gap-1">
						{[...WATCH_INTERVAL_PRESETS, 0].map(sec => <button type="button" key={sec}
							aria-pressed={sec ? !customInterval && spec.intervalSeconds === sec : customInterval}
							className="min-h-7 flex-1 whitespace-nowrap rounded-lg border border-border px-1.5 py-1 text-[11px] hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
							onClick={() => { setCustomInterval(!sec); if (sec) patch({ intervalSeconds: sec }); }}>
							{sec ? formatInterval(sec, zh) : t("custom")}
						</button>)}
					</div>
					{customInterval && <div className="mt-1.5 flex items-center gap-1.5 text-[11px]">
						<input id={id + "intervalSeconds"} type="number" min={15} max={86400} step={1}
							className={cn(controls, "max-w-24")} value={spec.intervalSeconds || ""}
							onChange={e => patch({ intervalSeconds: Number(e.target.value) })} />
						<span className="text-muted">{t("secondsUnit")}</span>
					</div>}
				</div>
				<div>
					<div className={label}><Clock3 size={13} />{t("debounceLabel")}</div>
					<div className="flex flex-wrap gap-1">
						{WATCH_WAIT_PRESETS.map(min => <button type="button" key={min}
							aria-pressed={spec.waitMinutes === min}
							className="min-h-7 flex-1 whitespace-nowrap rounded-lg border border-border px-1.5 py-1 text-[11px] hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
							onClick={() => patch({ waitMinutes: min })}>
							{min === 0 ? t("immediate") : t("minutes", { n: min })}
						</button>)}
					</div>
				</div>
			</div>

			<ActionPicker action={spec.action} sessionId={sessionId} defaultPrompt={defaultAgentPrompt}
				disabled={busy} submitted={submitted} onChange={action => patch({ action })} />
		</fieldset>

		{invalid && submitted && <p role="alert" className="text-xs text-danger">{t("invalid_" + invalid, { defaultValue: t("invalidField") })}</p>}
		{expired && <p role="status" className="text-xs text-warning">{t("expires")}</p>}

		{ready && preview?.probe && <section aria-live="polite" className="space-y-1.5 rounded-lg bg-surface-2 p-2.5 text-xs">
			<div className="flex flex-wrap items-center gap-2">
				{preview.probe.triggered
					? <span className="inline-flex items-center gap-1 font-medium text-danger"><CircleAlert size={14} />{t("probeTriggered")}</span>
					: <span className="inline-flex items-center gap-1 font-medium text-accent"><CheckCircle2 size={14} />{t("probeHealthy")}</span>}
				<span className="text-[11px] tabular-nums text-muted">{preview.probe.durationMs}ms</span>
				<span className="ml-auto truncate font-mono text-[11px] text-fg/80">{preview.probe.summary}</span>
			</div>
			{preview.probe.snippet && <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md bg-bg/70 p-2 font-mono text-[11px] text-fg/80">
				{preview.probe.snippet}
			</pre>}
		</section>}

		<div ref={footer} className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
			<p className="min-w-40 flex-1 text-[11px] leading-relaxed text-muted">
				{ready ? t("watchReadyHint") : t("watchTestHint")}
			</p>
			{ready && <Button type="button" size="sm" variant="ghost" disabled={busy || locked}
				iconLeft={<Play size={12} />} onClick={() => onTest(normalized)}>{t("retest")}</Button>}
			<Button type="submit" size="sm" tone="accent" disabled={busy || locked} loading={busy}
				iconRight={ready ? <Check size={14} /> : <ArrowRight size={14} />}>
				{ready ? t(editing ? "save" : "confirm") : busy ? t("testing") : t("testWatch")}
			</Button>
		</div>
	</form>;
}
