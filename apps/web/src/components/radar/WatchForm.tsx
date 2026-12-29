import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, Check, CircleAlert, Clock3, GitBranch, Github, Workflow } from "lucide-react";
import { RADAR_WAIT_PRESETS as presets, radarFieldError, type RadarPreview, type RadarRule, type RadarSpec, type RadarSuggestions } from "@tomsun28/pizza-protocol";
import { repositoryInput, runLink } from "@/lib/radar";
import { openExternal } from "@/lib/transport";
import { cn } from "@/lib/utils";
import { SourceLine } from "./shared";
import { Button } from "../ui";
import { ActionPicker } from "./ActionPicker";

const controls = "h-8 w-full min-w-0 rounded-lg border border-border bg-bg px-3 text-[13px] text-fg placeholder:text-fg/55 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 aria-invalid:border-danger";
const label = "mb-1.5 flex items-center gap-1.5 text-xs font-medium";

function Sample({ preview }: { preview: RadarPreview }) {
	const { t, i18n } = useTranslation(undefined, { keyPrefix: "radar" });
	const colors = { failure: "bg-danger", success: "bg-accent", other: "bg-muted/60", pending: "bg-warning" };
	const recent = preview.recent ?? [];
	return <section aria-live="polite" className="space-y-2.5 rounded-lg bg-surface-2 p-3">
		{preview.runs ? <>
			<div className="flex flex-wrap items-baseline justify-between gap-1">
				<strong className="text-sm">{t("estimate", { n: preview.alerts })}</strong>
				<span className="text-xs text-fg/70">{t("sample", { total: preview.runs, failed: preview.failures })}</span>
			</div>
			<div className="flex gap-1" role="group" aria-label={t("recent", { n: recent.length })}>
				{recent.map(run => {
					const title = "#" + run.id + " · " + t("run_" + run.result) + " · " + new Date(run.at).toLocaleString(i18n.language);
					return <button type="button" key={run.id + "-" + run.attempt} title={title} aria-label={title}
						className={cn("h-5 min-w-0 max-w-8 flex-1 rounded-sm hover:opacity-70", colors[run.result])}
						onClick={() => void openExternal(runLink(preview.spec.repo, run.id, run.attempt))} />;
				})}
			</div>
			<div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-fg/75">
				{!!recent.length && <span className="mr-auto">{t("recent", { n: recent.length })}</span>}
				{Array.from(new Set(recent.map(run => run.result))).map(status =>
					<span key={status} className="inline-flex items-center gap-1"><span className={cn("size-2 rounded-sm", colors[status])} />{t("run_" + status)}</span>)}
			</div>
			<p className="text-xs text-fg/70">{recent.length > 0 && t("inspect")} {t("coverage")}</p>
		</> : <p className="flex items-start gap-2 text-[13px]"><CircleAlert size={16} className="shrink-0 text-warning" />{t("emptyPreview")}</p>}
	</section>;
}

export default function WatchForm({ spec, editing, suggestions, rules, preview, sessionId, busy, locked, onEdit, onPreview, onEnable }: {
	spec: RadarSpec;
	editing?: RadarRule;
	suggestions?: RadarSuggestions;
	rules: RadarRule[];
	preview?: RadarPreview;
	sessionId?: string;
	busy: boolean;
	locked: boolean;
	onEdit: (next: RadarSpec) => void;
	onPreview: (spec: RadarSpec) => void;
	onEnable: (ticket: string) => void;
}) {
	const { t, i18n } = useTranslation(undefined, { keyPrefix: "radar" });
	const zh = i18n.language.startsWith("zh");
	const id = useId();
	const [manual, setManual] = useState(false);
	const [custom, setCustom] = useState(!presets.includes(spec.waitMinutes));
	const [submitted, setSubmitted] = useState(false);
	const footer = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (preview) footer.current?.scrollIntoView({ block: "nearest" });
	}, [preview]);
	const normalized = { ...spec, repo: repositoryInput(spec.repo), workflow: spec.workflow.trim(), branch: spec.branch.trim() };
	const local = suggestions?.repo && normalized.repo === suggestions.repo ? suggestions : undefined;
	const choices = local?.workflows ?? [];
	const useSelect = !manual && choices.length > 0 && (!spec.workflow || choices.includes(spec.workflow));
	const invalid = radarFieldError(normalized);
	const duplicate = rules.some(r => r.id !== editing?.id && r.repo === normalized.repo && r.branch === normalized.branch && r.workflow === normalized.workflow);
	const expired = preview && preview.expires <= Date.now();
	const choice = preview?.options?.find(option => option.waitMinutes === spec.waitMinutes)
		?? (preview?.spec.waitMinutes === spec.waitMinutes ? preview : undefined);
	const ready = preview && choice && !expired && JSON.stringify(preview.spec.action ?? { kind: "notify" }) === JSON.stringify(spec.action ?? { kind: "notify" });
	const unchanged = editing?.waitMinutes === spec.waitMinutes && JSON.stringify(editing?.action ?? { kind: "notify" }) === JSON.stringify(spec.action ?? { kind: "notify" });
	function edit(patch: Partial<RadarSpec>) {
		onEdit({ ...spec, ...patch });
	}
	return <form className="space-y-3 p-2" noValidate onSubmit={e => {
		e.preventDefault();
		if (busy || locked || duplicate) return;
		setSubmitted(true);
		if (invalid) {
			document.getElementById(id + invalid)?.focus();
			return;
		}
		if (ready && !unchanged) onEnable(choice.ticket);
		else onPreview(normalized);
	}}>
		<fieldset disabled={busy} className="grid min-w-0 gap-3 sm:grid-cols-[3fr_2fr]">
			{editing ? <div className="space-y-1 sm:col-span-2"><strong className="break-all">{spec.workflow}</strong>
				<SourceLine spec={spec} /></div> : <>
			<div className="min-w-0">
				<label className={label} htmlFor={id+"repo"}><Github size={15} />{t("repo")}</label>
				<input className={controls} value={spec.repo} id={id+"repo"} placeholder="owner/repo" autoCapitalize="none"
					aria-invalid={submitted && invalid === "repo"} onChange={e => edit({ repo: e.target.value })} />
			</div>
			<div className="min-w-0">
				<label className={label} htmlFor={id+"branch"}><GitBranch size={15} />{t("branch")}</label>
				<input className={controls} value={spec.branch} id={id+"branch"} placeholder="main"
					aria-invalid={submitted && invalid === "branch"} onChange={e => edit({ branch: e.target.value })} />
			</div>
			<div className="min-w-0 sm:col-span-2">
				<label className={label} htmlFor={id+"workflow"}><Workflow size={15} />{t("workflow")}</label>
				{useSelect ? <select className={controls} id={id+"workflow"} value={spec.workflow} aria-invalid={submitted && invalid === "workflow"}
					onChange={e => {
						if (e.target.value === "*") { setManual(true); edit({ workflow: "" }); }
						else edit({ workflow: e.target.value });
					}}>
					<option value="" disabled>{t("selectWorkflow")}</option>
					{choices.map(file => <option key={file} value={file}>{file}</option>)}
					<option value="*">{t("manual")}</option>
				</select> : <>
					<input className={controls} id={id+"workflow"} value={spec.workflow} placeholder="ci.yaml"
						aria-invalid={submitted && invalid === "workflow"} onChange={e => edit({ workflow: e.target.value })} />
					{!!choices.length && <button type="button" className="mt-1 text-xs text-accent" onClick={() => { setManual(false); edit({ workflow: "" }); }}>{t("selectWorkflow")}</button>}
				</>}
			</div>
			</>}
			<div className="sm:col-span-2">
				<div className={label} id={id+"delay"}><Clock3 size={15} />{t("wait")}</div>
				<div role="group" aria-labelledby={id+"delay"} className="flex flex-wrap gap-1.5">
					{[...presets, 0].map(n => {
						const estimate = preview?.runs && !expired ? preview.options?.find(option => option.waitMinutes === n) : undefined;
						const name = n ? t("minutes", { n }) : t("custom");
						return <button type="button" key={n} aria-label={name}
							aria-pressed={n ? !custom && spec.waitMinutes === n : custom}
							aria-describedby={estimate ? id + "count" + n : undefined}
							className="min-h-8 flex-1 whitespace-nowrap rounded-lg border border-border px-2 py-1.5 text-xs hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
							onClick={() => { setCustom(!n); if (n) edit({ waitMinutes: n }); }}>
							{name}
							{estimate && <span className="mt-0.5 block text-[11px] tabular-nums text-fg/70" id={id + "count" + n}>
								{t("alertCount", { count: estimate.alerts })}
							</span>}
						</button>;
					})}
				</div>
				{custom && <div className="mt-2 flex items-center gap-2 text-xs">
					<input type="number" min="1" max="720" step="1" id={id+"waitMinutes"} aria-labelledby={id+"delay"}
						className={cn(controls, "max-w-24")} value={spec.waitMinutes || ""} aria-invalid={submitted && invalid === "waitMinutes"}
						onChange={e => edit({ waitMinutes: Number(e.target.value) })} />{t("unit")}
				</div>}
			</div>
			<div className="sm:col-span-2">
				<ActionPicker
					action={spec.action ?? { kind: "notify" }}
					sessionId={sessionId}
					defaultPrompt={zh ? "分析该 CI 持续失败的根因，并给出最小修复建议。" : "Analyze this persistent CI failure and suggest a minimal fix."}
					disabled={busy}
					submitted={submitted}
					onChange={action => edit({ action })}
				/>
			</div>
		</fieldset>
		{invalid && submitted && <p role="alert" className="text-xs text-danger">{t("invalid_" + invalid)}</p>}
		{duplicate && <p role="alert" className="text-xs text-warning">{t("already")}</p>}
		{expired && <p role="status" className="text-xs text-warning">{t("expires")}</p>}
		{ready && <Sample preview={{ ...preview, alerts: choice.alerts }} />}
		<div ref={footer} className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
			<p className="min-w-44 flex-1 break-words text-xs leading-relaxed text-fg/70">{ready ? t("summary", { branch: spec.branch, n: spec.waitMinutes }) : t("scope")}</p>
			<Button type="submit" size="sm" tone="accent" disabled={locked || duplicate || busy || (!!ready && unchanged)} loading={busy} iconRight={ready ? <Check size={15} /> : <ArrowRight size={15} />}>
				{ready ? t(editing ? "save" : "confirm") : busy ? t("previewing") : t("preview")}
			</Button>
		</div>
	</form>;
}
