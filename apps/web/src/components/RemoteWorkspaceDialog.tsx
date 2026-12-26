/**
 * SSH workspace connection dialog & embeddable two-step form.
 *
 * Step 1 ("connection"): SSH host, credentials, and authentication.
 * Step 2 ("directory"): Remote directory browser, project path, label, and credential sync.
 */

import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUp, CheckCircle2, Eye, EyeOff, Folder, FolderSearch, HelpCircle, Home, Loader2, Server, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
	addRemoteWorkspace,
	browseRemoteDirectories,
	type RemoteDirectoryListing,
	type RemoteWorkspaceInput,
} from "@/lib/transport";
import type { WorkspaceMeta } from "@/lib/types";
import { Button, ErrorBanner, Field, Modal } from "@/components/ui";
import { Tooltip } from "@/components/Tooltip";
import { pathBasename } from "@/lib/utils";

type RemoteStep = "connection" | "directory";

export interface RemoteWorkspaceFormProps {
	open: boolean;
	onClose: () => void;
	onCreated: (workspace: WorkspaceMeta) => Promise<void> | void;
	onBack?: () => void;
	onBusyChange?: (busy: boolean) => void;
	/** Optional externally managed workspace name (shared across tabs). */
	externalLabel?: string;
	/** Hide the internal workspace-name field when rendered above the tabs. */
	hideLabelField?: boolean;
	/** Reports the inferred default workspace name (from remote path/host) to a shared name field. */
	onDefaultLabelChange?: (name: string) => void;
}

export function RemoteWorkspaceForm({
	open,
	onClose,
	onCreated,
	onBack,
	onBusyChange,
	externalLabel,
	hideLabelField = false,
	onDefaultLabelChange,
}: RemoteWorkspaceFormProps) {
	const { t } = useTranslation();
	const [step, setStep] = useState<RemoteStep>("connection");
	const [label, setLabel] = useState("");
	const [host, setHost] = useState("");
	const [username, setUsername] = useState("root");
	const [port, setPort] = useState("");
	const [identityFile, setIdentityFile] = useState("");
	const [password, setPassword] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [remotePath, setRemotePath] = useState("");
	const [syncCredentials, setSyncCredentials] = useState(true);
	const [directoryListing, setDirectoryListing] = useState<RemoteDirectoryListing | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [browsing, setBrowsing] = useState(false);
	const [connecting, setConnecting] = useState(false);

	useEffect(() => {
		if (!open) return;
		setStep("connection");
		setLabel("");
		setHost("");
		setUsername("root");
		setPort("");
		setIdentityFile("");
		setPassword("");
		setShowPassword(false);
		setRemotePath("");
		setSyncCredentials(true);
		setDirectoryListing(null);
		setError(null);
		setBrowsing(false);
		setConnecting(false);
	}, [open]);

	useEffect(() => {
		onBusyChange?.(connecting || browsing);
	}, [connecting, browsing, onBusyChange]);

	function buildSshTarget(): string {
		const rawHost = host.trim();
		if (!rawHost) return "";
		if (rawHost.includes("@")) return rawHost;
		const user = username.trim();
		return user ? `${user}@${rawHost}` : rawHost;
	}

	function parsedPort(): number | undefined {
		if (!port.trim()) return undefined;
		const value = Number.parseInt(port.trim(), 10);
		if (!Number.isInteger(value) || value <= 0 || value > 65_535) {
			throw new Error(t("remoteWorkspace.portInvalid"));
		}
		return value;
	}

	function resetRemoteSelection(): void {
		setDirectoryListing(null);
		setRemotePath("");
	}

	async function selectIdentityFile(): Promise<void> {
		try {
			const dialog = await import("@tauri-apps/plugin-dialog");
			const selected = await dialog.open({
				directory: false,
				multiple: false,
				title: t("remoteWorkspace.selectIdentityFile"),
			});
			if (typeof selected === "string") {
				setIdentityFile(selected);
				resetRemoteSelection();
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}

	async function browse(path?: string): Promise<void> {
		const target = buildSshTarget();
		if (!target) {
			setError(t("remoteWorkspace.sshTargetRequired"));
			return;
		}
		let portValue: number | undefined;
		try {
			portValue = parsedPort();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return;
		}
		setError(null);
		setBrowsing(true);
		try {
			const listing = await browseRemoteDirectories(
				{
					sshTarget: target,
					port: portValue,
					identityFile: identityFile.trim() || undefined,
					password: password || undefined,
				},
				path,
			);
			setDirectoryListing(listing);
			setStep("directory");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBrowsing(false);
		}
	}

	function skipBrowseToDirectoryStep(): void {
		const target = buildSshTarget();
		if (!target) {
			setError(t("remoteWorkspace.sshTargetRequired"));
			return;
		}
		try {
			parsedPort();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return;
		}
		setError(null);
		setStep("directory");
	}

	function chooseDirectory(): void {
		if (!directoryListing) return;
		setRemotePath(directoryListing.currentPath);
		setDirectoryListing(null);
		setError(null);
	}

	async function connect(): Promise<void> {
		if (connecting) return;
		const trimmedLabel = (hideLabelField ? externalLabel ?? "" : label).trim();
		const target = buildSshTarget();
		const trimmedPath = remotePath.trim();
		if (!target) {
			setError(t("remoteWorkspace.sshTargetRequired"));
			setStep("connection");
			return;
		}
		if (!trimmedPath) {
			setError(t("remoteWorkspace.remotePathRequired"));
			return;
		}
		const resolvedLabel = trimmedLabel || pathBasename(trimmedPath) || host.trim() || target;

		let portValue: number | undefined;
		try {
			portValue = parsedPort();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return;
		}

		const input: RemoteWorkspaceInput = {
			label: resolvedLabel,
			sshTarget: target,
			port: portValue,
			identityFile: identityFile.trim() || undefined,
			password: password || undefined,
			remotePath: trimmedPath,
			syncCredentials,
		};
		setError(null);
		setConnecting(true);
		try {
			const workspace = await addRemoteWorkspace(input);
			await onCreated(workspace);
			onClose();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setConnecting(false);
		}
	}

	const targetLabel = buildSshTarget();
	const defaultRemoteName = pathBasename(remotePath.trim()) || host.trim();
	const remoteNamePlaceholder = defaultRemoteName
		? t("createWorkspace.workspaceNameDefault", { name: defaultRemoteName })
		: t("createWorkspace.workspaceNameFolderFallback");

	useEffect(() => {
		onDefaultLabelChange?.(defaultRemoteName);
	}, [defaultRemoteName, onDefaultLabelChange]);

	return (
		<div>
			<div className="max-h-[54vh] space-y-3 overflow-y-auto pb-1 pr-1">
				{/* Step indicator */}
				<div className="flex items-center gap-2 text-xs">
					<button
						type="button"
						disabled={connecting}
						onClick={() => { setError(null); setStep("connection"); }}
						className={`flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors ${
							step === "connection"
								? "bg-surface-2 font-medium text-fg"
								: "text-muted hover:bg-surface-2/60 hover:text-fg"
						}`}
					>
						<span className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-current text-[10px]">
							{step === "directory" ? <CheckCircle2 className="h-3.5 w-3.5 text-success" /> : "1"}
						</span>
						<span>{t("remoteWorkspace.stepConnection")}</span>
					</button>
					<ArrowRight className="h-3 w-3 text-muted/60" />
					<span
						className={`flex items-center gap-1.5 rounded-md px-2 py-1 ${
							step === "directory" ? "bg-surface-2 font-medium text-fg" : "text-muted/70"
						}`}
					>
						<span className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-current text-[10px]">
							2
						</span>
						<span>{t("remoteWorkspace.stepDirectory")}</span>
					</span>
				</div>

				{error && <ErrorBanner message={error} />}

				{step === "connection" ? (
					<>
						<div className="flex items-center gap-2 rounded-lg border border-border/80 bg-surface-2/40 px-2.5 py-2 text-xs text-muted">
							<Server className="h-3.5 w-3.5 shrink-0 text-accent" />
							<span className="min-w-0 flex-1 truncate">{t("remoteWorkspace.description")}</span>
							<Tooltip label={t("remoteWorkspace.installPrerequisite")} align="end">
								<button
									type="button"
									aria-label={t("remoteWorkspace.requirementsSummary")}
									className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-fg focus:outline-none"
								>
									<HelpCircle className="h-3.5 w-3.5" />
								</button>
							</Tooltip>
						</div>

						<div className="grid grid-cols-[minmax(0,1fr)_92px_66px] gap-2">
							<Field label={t("remoteWorkspace.sshTarget")} hint={t("remoteWorkspace.sshTargetHint")}>
								<input
									type="text"
									value={host}
									onChange={(event) => {
										setHost(event.target.value);
										resetRemoteSelection();
									}}
									placeholder="example.com"
									autoFocus
									onKeyDown={(event) => {
										if (event.key === "Enter" && !browsing && !connecting) {
											event.preventDefault();
											void browse();
										}
									}}
									className="h-9 w-full rounded-lg border border-border bg-surface px-3 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none"
								/>
							</Field>
							<Field label={t("remoteWorkspace.username")} hint={t("remoteWorkspace.usernameHint")}>
								<input
									type="text"
									value={username}
									onChange={(event) => {
										setUsername(event.target.value);
										resetRemoteSelection();
									}}
									placeholder="root"
									onKeyDown={(event) => {
										if (event.key === "Enter" && !browsing && !connecting) {
											event.preventDefault();
											void browse();
										}
									}}
									className="h-9 w-full rounded-lg border border-border bg-surface px-3 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none"
								/>
							</Field>
							<Field label={t("remoteWorkspace.port")}>
								<input
									type="number"
									min={1}
									max={65535}
									value={port}
									onChange={(event) => {
										setPort(event.target.value);
										resetRemoteSelection();
									}}
									placeholder="22"
									onKeyDown={(event) => {
										if (event.key === "Enter" && !browsing && !connecting) {
											event.preventDefault();
											void browse();
										}
									}}
									className="h-9 w-full rounded-lg border border-border bg-surface px-3 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none"
								/>
							</Field>
						</div>

						<Field label={t("remoteWorkspace.identityFile")} hint={t("remoteWorkspace.identityFileHint")}>
							<div className="flex gap-2">
								<input
									type="text"
									value={identityFile}
									onChange={(event) => {
										setIdentityFile(event.target.value);
										resetRemoteSelection();
									}}
									placeholder="~/.ssh/id_ed25519"
									onKeyDown={(event) => {
										if (event.key === "Enter" && !browsing && !connecting) {
											event.preventDefault();
											void browse();
										}
									}}
									className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none"
								/>
								<Button
									tone="neutral"
									size="sm"
									iconLeft={<FolderSearch className="h-3.5 w-3.5" />}
									onClick={() => void selectIdentityFile()}
									className="h-9 shrink-0"
								>
									{t("remoteWorkspace.browse")}
								</Button>
							</div>
						</Field>

						<Field label={t("remoteWorkspace.password")} hint={t("remoteWorkspace.passwordHint")}>
							<div className="relative">
								<input
									type={showPassword ? "text" : "password"}
									value={password}
									onChange={(event) => {
										setPassword(event.target.value);
										resetRemoteSelection();
									}}
									placeholder={t("remoteWorkspace.passwordPlaceholder")}
									onKeyDown={(event) => {
										if (event.key === "Enter" && !browsing && !connecting) {
											event.preventDefault();
											void browse();
										}
									}}
									className="h-9 w-full rounded-lg border border-border bg-surface px-3 pr-10 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none"
								/>
								<button
									type="button"
									onClick={() => setShowPassword((value) => !value)}
									className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
									title={showPassword ? t("remoteWorkspace.hidePassword") : t("remoteWorkspace.showPassword")}
								>
									{showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
								</button>
							</div>
						</Field>
					</>
				) : (
					<>
						<div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/40 px-3 py-2">
							<div className="flex min-w-0 items-center gap-2">
								<Server className="h-3.5 w-3.5 shrink-0 text-accent" />
								<span className="truncate font-mono text-xs text-fg">
									{targetLabel}{port.trim() ? `:${port.trim()}` : ""}
								</span>
							</div>
							{!directoryListing && (
								<Button
									tone="neutral"
									variant="ghost"
									size="sm"
									loading={browsing}
									disabled={connecting}
									onClick={() => void browse(remotePath.trim() || undefined)}
								>
									{browsing ? t("remoteWorkspace.browsing") : t("remoteWorkspace.browseRemote")}
								</Button>
							)}
						</div>

						{directoryListing && (
							<div className="overflow-hidden rounded-lg border border-border bg-surface">
								<div className="flex items-center gap-2 border-b border-border bg-surface-2/60 px-3 py-2">
									<Folder className="h-3.5 w-3.5 shrink-0 text-accent" />
									<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg" title={directoryListing.currentPath}>
										{directoryListing.currentPath}
									</span>
									<button
										type="button"
										onClick={() => void browse(directoryListing.homePath)}
										className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
										title={t("remoteWorkspace.homeDirectory")}
									>
										<Home className="h-3.5 w-3.5" />
									</button>
									<button
										type="button"
										disabled={!directoryListing.parentPath}
										onClick={() => directoryListing.parentPath && void browse(directoryListing.parentPath)}
										className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-35"
										title={t("remoteWorkspace.parentDirectory")}
									>
										<ArrowUp className="h-3.5 w-3.5" />
									</button>
								</div>
								<div className="max-h-44 overflow-y-auto p-1">
									{directoryListing.entries.length === 0 ? (
										<p className="px-3 py-4 text-center text-xs text-muted">
											{t("remoteWorkspace.noDirectories")}
										</p>
									) : (
										directoryListing.entries.map((entry) => (
											<button
												key={entry.path}
												type="button"
												onClick={() => void browse(entry.path)}
												className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left font-mono text-xs text-fg hover:bg-surface-2"
											>
												<Folder className="h-3.5 w-3.5 shrink-0 text-muted" />
												<span className="truncate">{entry.name}</span>
											</button>
										))
									)}
								</div>
								<div className="flex items-center justify-end gap-2 border-t border-border px-2 py-2">
									<Button tone="neutral" variant="ghost" size="sm" onClick={() => setDirectoryListing(null)}>
										{t("remoteWorkspace.cancelBrowse")}
									</Button>
									<Button size="sm" onClick={chooseDirectory}>
										{t("remoteWorkspace.selectDirectory")}
									</Button>
								</div>
							</div>
						)}

						<Field label={t("remoteWorkspace.remotePath")} hint={t("remoteWorkspace.remotePathHint")}>
							<input
								type="text"
								value={remotePath}
								onChange={(event) => setRemotePath(event.target.value)}
								placeholder="/srv/projects/my-app"
								className="h-9 w-full rounded-lg border border-border bg-surface px-3 font-mono text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none"
							/>
						</Field>

						{!hideLabelField && (
							<div className="space-y-1.5">
								<div className="flex items-center justify-between gap-2">
									<label htmlFor="ws-remote-name" className="text-xs font-medium text-muted">
										{t("createWorkspace.workspaceNameLabel")}
									</label>
									<span className="text-[11px] leading-4 text-muted">
										{t("createWorkspace.optional")}
									</span>
								</div>
								<div className="relative">
									<input
										id="ws-remote-name"
										type="text"
										value={label}
										onChange={(event) => setLabel(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Enter" && !connecting && !browsing && remotePath.trim()) {
												event.preventDefault();
												void connect();
											}
										}}
										placeholder={remoteNamePlaceholder}
										className={`h-9 w-full rounded-lg border border-border bg-surface px-3 text-sm text-fg placeholder:text-muted focus:border-accent focus:outline-none ${label ? "pr-8" : ""}`}
									/>
									{label && !connecting && (
										<button
											type="button"
											onClick={() => setLabel("")}
											title={t("createWorkspace.resetWorkspaceName")}
											aria-label={t("createWorkspace.resetWorkspaceName")}
											className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted transition-colors hover:bg-surface-2 hover:text-fg"
										>
											<X className="h-3.5 w-3.5" />
										</button>
									)}
								</div>
							</div>
						)}

						<label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border px-3 py-2.5">
							<input
								type="checkbox"
								checked={syncCredentials}
								onChange={(event) => setSyncCredentials(event.target.checked)}
								className="mt-0.5 accent-accent"
							/>
							<span className="space-y-0.5">
								<span className="block text-xs font-medium text-fg">{t("remoteWorkspace.syncCredentials")}</span>
								<span className="block text-[11px] leading-relaxed text-muted">
									{t("remoteWorkspace.syncCredentialsHint")}
								</span>
							</span>
						</label>
					</>
				)}
			</div>

			{/* Footer matching Modal's footer spacing */}
			<div className="-mx-4 -mb-4 mt-4 flex flex-col gap-3 border-t border-border px-4 py-3">
				{connecting && (
					<div
						role="status"
						aria-live="polite"
						className="flex items-start gap-3 rounded-lg border border-accent/25 bg-accent/5 px-3 py-2.5"
					>
						<Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-accent" />
						<div className="space-y-0.5">
							<p className="text-xs font-medium text-fg">
								{t("remoteWorkspace.progressTitle")}
							</p>
							<p className="text-[11px] leading-relaxed text-muted">
								{t("remoteWorkspace.progressHint")}
							</p>
						</div>
					</div>
				)}
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5">
						{step === "directory" ? (
							<Button
								tone="neutral"
								variant="ghost"
								size="sm"
								iconLeft={<ArrowLeft className="h-3.5 w-3.5" />}
								disabled={connecting}
								onClick={() => { setError(null); setStep("connection"); }}
							>
								{t("createWorkspace.back")}
							</Button>
						) : onBack ? (
							<Button
								tone="neutral"
								variant="ghost"
								size="sm"
								iconLeft={<ArrowLeft className="h-3.5 w-3.5" />}
								disabled={browsing || connecting}
								onClick={onBack}
							>
								{t("createWorkspace.back")}
							</Button>
						) : (
							<Button tone="neutral" variant="ghost" size="sm" disabled={browsing || connecting} onClick={onClose}>
								{t("common.cancel")}
							</Button>
						)}
						{step === "connection" && (
							<button
								type="button"
								disabled={browsing || connecting}
								onClick={skipBrowseToDirectoryStep}
								className="rounded-md px-2 py-1 text-xs text-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-50"
							>
								{t("remoteWorkspace.enterPathManually")}
							</button>
						)}
					</div>
					<div className="flex items-center gap-2">
						{(step === "directory" || onBack) && (
							<Button tone="neutral" variant="ghost" size="sm" disabled={browsing || connecting} onClick={onClose}>
								{t("common.cancel")}
							</Button>
						)}
						{step === "connection" ? (
							<Button
								tone="accent"
								variant="solid"
								size="sm"
								iconLeft={browsing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Server className="h-3.5 w-3.5" />}
								disabled={browsing || connecting}
								onClick={() => void browse()}
							>
								{browsing ? t("remoteWorkspace.browsing") : t("remoteWorkspace.connectAndBrowse")}
							</Button>
						) : (
							<Button
								tone="accent"
								variant="solid"
								size="sm"
								iconLeft={connecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : undefined}
								disabled={connecting || browsing}
								onClick={() => void connect()}
								className="min-w-[92px]"
							>
								{connecting ? t("remoteWorkspace.connecting") : t("remoteWorkspace.connect")}
							</Button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}

interface RemoteWorkspaceDialogProps {
	open: boolean;
	onClose: () => void;
	onCreated: (workspace: WorkspaceMeta) => Promise<void> | void;
}

export function RemoteWorkspaceDialog({
	open,
	onClose,
	onCreated,
}: RemoteWorkspaceDialogProps) {
	const { t } = useTranslation();
	const [busy, setBusy] = useState(false);

	return (
		<Modal
			open={open}
			onClose={() => {
				if (!busy) onClose();
			}}
			size="md"
			backdrop={false}
			title={t("remoteWorkspace.title")}
		>
			<RemoteWorkspaceForm
				open={open}
				onClose={onClose}
				onCreated={onCreated}
				onBusyChange={setBusy}
			/>
		</Modal>
	);
}
