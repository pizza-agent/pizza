import { Loader2, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ProcessInfo } from "@tomsun28/pizza-protocol";

export function StopProcessButton({ task, disabled, onStop }: {
	task: ProcessInfo; disabled: boolean; onStop: () => void;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "processes" });
	const stopping = task.state === "stopping";
	return (
		<button
			type="button"
			title={t(stopping ? "stopping" : "stop")}
			aria-label={stopping ? t("stopping") : t("stopCommand", { command: task.command })}
			disabled={disabled || stopping}
			onClick={onStop}
			className="flex size-7 shrink-0 items-center justify-center rounded-full text-fg/60 transition-colors hover:bg-danger/10 hover:text-danger focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
		>
			{stopping ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <Square size={11} fill="currentColor" />}
		</button>
	);
}
