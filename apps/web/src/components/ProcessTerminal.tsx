import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { useTheme, useThemeId } from "@/lib/theme";
import { disposeTerminal, xtermTheme } from "@/lib/terminal-theme";
import { message, processRequest } from "@/lib/processes";

export default function ProcessTerminal({ workspaceId, id, interactive, control }: {
	workspaceId: string; id: string; interactive: boolean; control: boolean;
}) {
	const { t } = useTranslation(undefined, { keyPrefix: "processes" });
	const container = useRef<HTMLDivElement>(null);
	const terminal = useRef<Terminal>();
	const theme = useTheme();
	const themeId = useThemeId();
	const [error, setError] = useState("");
	const [trimmed, setTrimmed] = useState(false);
	const [ready, setReady] = useState(false);
	const [reconnect, setReconnect] = useState(0);
	const input = useRef(false);

	useEffect(() => {
		const el = container.current;
		if (!el) return;
		setError("");
		setReady(false);
		setTrimmed(false);
		input.current = false;
		const term = new Terminal({
			fontSize: 12, fontFamily: '"JetBrains Mono Variable", ui-monospace, Menlo, monospace',
			lineHeight: 1.18, scrollback: 5000, disableStdin: true,
			convertEol: !interactive, minimumContrastRatio: 4.5, theme: xtermTheme(theme),
		});
		terminal.current = term;
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(el);
		let disposed = false;
		let timer: number | undefined;
		let cursor = 0;
		let pending = Promise.resolve();
		const report = (e: unknown) => { if (!disposed) setError(message(e)); };
		const onInput = term.onData(text => {
			// Replaying old output must never send terminal replies into a live shell.
			if (!input.current || document.activeElement !== term.textarea) return;
			pending = pending.then(async () => {
				if (!disposed) await processRequest(workspaceId, { op: "input", id, text });
			}).catch(report);
		});
		const onResize = term.onResize(({ cols, rows }) => {
			if (interactive) void processRequest(workspaceId, { op: "resize", id, cols, rows }).catch(report);
		});
		const fitViewport = () => {
			if (!disposed && el.clientWidth > 0 && el.clientHeight > 0) fit.fit();
		};
		// WKWebView can suspend animation frames while the window is covered.
		// Redraw even if the command finished while hidden and no more data is due.
		const onVisibility = () => {
			if (document.hidden || disposed) return;
			fitViewport();
			term.refresh(0, term.rows - 1);
		};
		const observer = new ResizeObserver(fitViewport);
		observer.observe(el);
		fitViewport();
		document.addEventListener("visibilitychange", onVisibility);

		const read = async () => {
			try {
				const result = await processRequest(workspaceId, { op: "read", id, cursor });
				if (disposed || !("cursor" in result)) return;
				cursor = result.cursor;
				if (result.truncated) {
					setTrimmed(true);
					term.reset();
				}
				if (result.text) await new Promise<void>(resolve => term.write(result.text, resolve));
				if (disposed) return;
				const catchingUp = result.text.length >= 65535;
				if (!catchingUp || result.done) setReady(true);
				if (!result.done) timer = window.setTimeout(read, catchingUp ? 0 : input.current ? 75 : 400);
			} catch (e) { report(e); }
		};
		void read();
		return () => {
			disposed = true;
			window.clearTimeout(timer);
			observer.disconnect();
			document.removeEventListener("visibilitychange", onVisibility);
			onInput.dispose();
			onResize.dispose();
			disposeTerminal(term);
			terminal.current = undefined;
		};
		// Theme updates are applied in place below.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [workspaceId, id, interactive, reconnect]);

	useEffect(() => {
		if (terminal.current) terminal.current.options.theme = xtermTheme(theme);
	}, [theme, themeId]);

	useEffect(() => {
		const term = terminal.current;
		if (!term) return;
		input.current = control && interactive && ready && !error;
		term.options.disableStdin = !input.current;
		term.options.cursorBlink = input.current;
		if (input.current) term.focus();
	}, [control, interactive, ready, error]);

	return <div className="flex min-h-0 flex-1 flex-col px-3 py-1 @[560px]:py-2">
		{trimmed && <span className="mb-1 text-[11px] text-muted">{t("trimmed")}</span>}
		{error && <p role="alert" className="mb-1 text-xs text-danger">{error} <button className="underline" onClick={() => setReconnect(n => n + 1)}>{t("retry")}</button></p>}
		<div ref={container} className="min-h-0 flex-1 overflow-hidden" aria-label={t("log")} />
	</div>;
}
