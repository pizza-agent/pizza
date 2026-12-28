import { createContext, useCallback, useEffect, useRef, useState } from "react";
import type { ProcessInfo, ProcessReply, ProcessRequest } from "@tomsun28/pizza-protocol";
import { sendCommandAwait, subscribeEvents } from "./transport";

// The composer and the full dock share one workspace snapshot and one event subscription.
export const ProcessContext = createContext<{
	model: ReturnType<typeof useProcesses>;
	online: boolean;
	show: (id: string) => void;
} | null>(null);

export const isLive = (task: ProcessInfo) => task.state === "running" || task.state === "stopping";
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function processRequest(workspaceId: string, request: ProcessRequest) {
	const response = await sendCommandAwait<ProcessReply>({ type: "process", workspaceId, request });
	if (!response.success || !response.data) throw new Error(response.error ?? "Task unavailable");
	return response.data;
}

export function useProcesses(workspaceId: string | undefined, open: boolean, connected: boolean) {
	const [snapshot, setSnapshot] = useState<{ workspaceId: string; tasks: ProcessInfo[] }>();
	// An explicit request from the composer also leaves the launch form, even
	// when the user opens the same command a second time.
	const [selection, select] = useState<{ id: string; fromChat?: boolean }>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [attention, setAttention] = useState(false);
	const generation = useRef(0);
	const invalidate = useCallback(() => { generation.current++; }, []);
	const tasks = snapshot?.workspaceId === workspaceId ? snapshot?.tasks ?? [] : [];
	const active = tasks.filter(isLive);
	const selected = tasks.find(task => task.id === selection?.id) ?? active[0] ?? tasks[0];

	const refresh = useCallback(async () => {
		if (!workspaceId || !connected) return;
		const current = ++generation.current;
		try {
			const result = await processRequest(workspaceId, { op: "list", metrics: open });
			if (current === generation.current && "tasks" in result) {
				setSnapshot({ workspaceId, tasks: result.tasks });
				setError("");
			}
		} catch (e) {
			if (current === generation.current) setError(message(e));
		}
	}, [workspaceId, open, connected]);

	useEffect(() => {
		setAttention(false);
		select(undefined);
		setError("");
		setBusy(false);
	}, [workspaceId]);

	useEffect(() => {
		if (!workspaceId || !connected || busy) return;
		if (open) setAttention(false);
		void refresh();
		const timer = window.setInterval(refresh, open ? 3000 : 30000);
		let disposed = false;
		const stop = subscribeEvents(event => {
			if (disposed || event.type !== "PROCESS_CHANGED" || event.workspace_id !== workspaceId) return;
			if (!open && (event.payload as { state?: string })?.state === "failed") setAttention(true);
			void refresh();
		});
		return () => {
			disposed = true;
			invalidate();
			window.clearInterval(timer);
			void stop.then(unsub => unsub()).catch(() => {});
		};
	}, [workspaceId, connected, open, refresh, busy, invalidate]);

	const context = useRef(workspaceId);
	context.current = workspaceId;
	const act = async (request: ProcessRequest) => {
		if (!workspaceId || busy || !connected) return;
		setBusy(true);
		try {
			const result = await processRequest(workspaceId, request);
			if (workspaceId !== context.current) return;
			if ("tasks" in result) {
				setSnapshot({ workspaceId, tasks: result.tasks });
				if (result.selectedId) select({ id: result.selectedId });
			}
			return true;
		} finally {
			if (workspaceId === context.current) setBusy(false);
		}
	};
	return { tasks, selected, selection, select, act, refresh, error, busy, attention, count: active.length };
}
