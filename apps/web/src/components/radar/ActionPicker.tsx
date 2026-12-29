import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Bell, Bot } from "lucide-react";
import type { WatchAction } from "@tomsun28/pizza-protocol";
import { cn } from "@/lib/utils";

const inputClass = "w-full min-w-0 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs text-fg placeholder:text-fg/55 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15";

export function ActionPicker({ action, sessionId, defaultPrompt, disabled, submitted, onChange }: {
	action: WatchAction;
	sessionId?: string;
	defaultPrompt?: string;
	disabled?: boolean;
	submitted?: boolean;
	onChange: (next: WatchAction) => void;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "radar" });
	const id = useId();
	const isAgent = action.kind === "agent";
	const promptInvalid = submitted && isAgent && !action.prompt.trim();
	const pinnedUnavailable = !sessionId;

	function selectMode(kind: "notify" | "agent") {
		if (kind === "notify") {
			onChange({ kind: "notify" });
			return;
		}
		if (action.kind === "agent") return;
		onChange({
			kind: "agent",
			prompt: defaultPrompt ?? "",
			sessionTarget: sessionId
				? { kind: "pinned", sessionId }
				: { kind: "new", purpose: "" },
		});
	}

	return <div className="space-y-2">
		<div className="flex items-center gap-1.5 text-xs font-medium">
			<Bot size={14} />{t("actionLabel")}
		</div>
		<div role="group" aria-label={t("actionLabel")} className="grid grid-cols-2 gap-1.5">
			<button type="button" disabled={disabled} aria-pressed={!isAgent}
				className="flex items-start gap-2 rounded-lg border border-border px-2.5 py-2 text-left text-xs transition-colors hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10"
				onClick={() => selectMode("notify")}>
				<Bell size={14} className={cn("mt-0.5 shrink-0", !isAgent ? "text-accent" : "text-muted")} />
				<span className="min-w-0">
					<span className={cn("block font-medium", !isAgent && "text-accent")}>{t("actionNotify")}</span>
					<span className="mt-0.5 block text-[10px] leading-4 text-muted">{t("actionNotifyHint")}</span>
				</span>
			</button>
			<button type="button" disabled={disabled} aria-pressed={isAgent}
				className="flex items-start gap-2 rounded-lg border border-border px-2.5 py-2 text-left text-xs transition-colors hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10"
				onClick={() => selectMode("agent")}>
				<Bot size={14} className={cn("mt-0.5 shrink-0", isAgent ? "text-accent" : "text-muted")} />
				<span className="min-w-0">
					<span className={cn("block font-medium", isAgent && "text-accent")}>{t("actionAgent")}</span>
					<span className="mt-0.5 block text-[10px] leading-4 text-muted">{t("actionAgentHint")}</span>
				</span>
			</button>
		</div>
		{isAgent && <div className="space-y-2 rounded-lg border border-border/80 bg-surface-2/60 p-2.5">
			<div>
				<label htmlFor={id + "prompt"} className="mb-1 block text-[11px] font-medium text-fg/80">
					{t("actionPrompt")}
				</label>
				<textarea id={id + "prompt"} rows={2} disabled={disabled} value={action.prompt}
					aria-invalid={promptInvalid}
					placeholder={t("actionPromptPlaceholder")}
					className={cn(inputClass, "resize-none leading-5 aria-invalid:border-danger")}
					onChange={e => onChange({ ...action, prompt: e.target.value })} />
				{promptInvalid && <p className="mt-1 text-[11px] text-danger">{t("invalid_actionPrompt")}</p>}
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<span className="text-[11px] text-muted">{t("actionTarget")}</span>
				<div className="flex gap-1">
					<button type="button" disabled={disabled || pinnedUnavailable}
						aria-pressed={action.sessionTarget.kind === "pinned"}
						className="rounded-md border border-border px-2 py-1 text-[11px] hover:bg-surface disabled:opacity-40 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
						onClick={() => sessionId && onChange({ ...action, sessionTarget: { kind: "pinned", sessionId } })}>
						{t("targetCurrentSession")}
					</button>
					<button type="button" disabled={disabled}
						aria-pressed={action.sessionTarget.kind === "new"}
						className="rounded-md border border-border px-2 py-1 text-[11px] hover:bg-surface aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
						onClick={() => onChange({
							...action,
							sessionTarget: {
								kind: "new",
								purpose: action.sessionTarget.kind === "new" ? action.sessionTarget.purpose : "",
							},
						})}>
						{t("targetNewSession")}
					</button>
				</div>
				{action.sessionTarget.kind === "new" && <input type="text" disabled={disabled}
					value={action.sessionTarget.purpose}
					placeholder={t("targetNewPurpose")}
					className={cn(inputClass, "h-7 flex-1 text-[11px]")}
					onChange={e => onChange({
						...action,
						sessionTarget: { kind: "new", purpose: e.target.value },
					})} />}
			</div>
		</div>}
	</div>;
}
