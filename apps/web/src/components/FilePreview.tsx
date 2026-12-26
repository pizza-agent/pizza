import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
	AtSign,
	Check,
	Code2,
	Copy,
	ExternalLink,
	Eye,
	File as FileIcon,
	FileArchive,
	FileAudio,
	FileCode2,
	FileImage,
	FileJson,
	FileSpreadsheet,
	FileText,
	FileVideo,
	FolderSearch,
	Grid2x2,
	Maximize2,
	Minimize2,
	RotateCcw,
	Table2,
	WrapText,
	X,
	ZoomIn,
	ZoomOut,
} from "lucide-react";
import type { FilePreviewData } from "@/lib/transport";
import { CodeViewer } from "@/components/CodeViewer";
import { Markdown } from "@/components/Markdown";
import { FileAttachmentIcon } from "@/components/FileAttachmentIcon";
import { Button, ErrorBanner, IconButton, Spinner } from "@/components/ui";
import { languageForPath } from "@/lib/code-lang";
import { formatFileSize } from "@/lib/file-format";
import { cn } from "@/lib/utils";
import { Z } from "@/lib/z-index";

function formatBytes(bytes: number): string {
	return formatFileSize(bytes) || "0 B";
}

/** Semantic color-coded Lucide icon for a workspace file based on extension/name. */
export function FileTypeIcon({ name, className }: { name: string; className?: string }) {
	const lower = name.toLowerCase();
	const ext = lower.includes(".") ? lower.split(".").pop() ?? "" : "";
	const base = cn("h-3.5 w-3.5 shrink-0", className);

	if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic"].includes(ext)) {
		return <FileImage className={cn(base, "text-violet-400")} />;
	}
	if (["mp4", "webm", "mov", "ogv", "m4v", "avi", "mkv"].includes(ext)) {
		return <FileVideo className={cn(base, "text-pink-400")} />;
	}
	if (["mp3", "wav", "ogg", "oga", "m4a", "flac", "aac", "opus"].includes(ext)) {
		return <FileAudio className={cn(base, "text-fuchsia-400")} />;
	}
	if (["csv", "tsv", "xls", "xlsx"].includes(ext)) {
		return <FileSpreadsheet className={cn(base, "text-emerald-400")} />;
	}
	if (["json", "jsonc", "yaml", "yml", "toml", "ini", "lock"].includes(ext) || lower === ".env" || lower.startsWith(".env.")) {
		return <FileJson className={cn(base, "text-amber-400")} />;
	}
	if (["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"].includes(ext)) {
		return <FileArchive className={cn(base, "text-warning")} />;
	}
	if (["md", "markdown", "mdx"].includes(ext)) {
		return <FileText className={cn(base, "text-sky-400")} />;
	}
	if (ext === "pdf") {
		return <FileText className={cn(base, "text-danger")} />;
	}
	if (["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].includes(ext)) {
		return <FileCode2 className={cn(base, "text-amber-400")} />;
	}
	if (["rs", "go", "c", "cpp", "cc", "h", "hpp", "swift", "kt", "java"].includes(ext)) {
		return <FileCode2 className={cn(base, "text-orange-400")} />;
	}
	if (["py", "rb", "sh", "bash", "zsh", "fish"].includes(ext)) {
		return <FileCode2 className={cn(base, "text-emerald-400")} />;
	}
	if (["html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "xml"].includes(ext)) {
		return <FileCode2 className={cn(base, "text-sky-400")} />;
	}
	if (["txt", "log"].includes(ext)) {
		return <FileText className={cn(base, "text-muted")} />;
	}
	return <FileIcon className={cn(base, "text-muted")} />;
}

const CSV_PREVIEW_MAX_ROWS = 500;

/** RFC-4180-tolerant delimited text parser for CSV/TSV table previews. */
function parseDelimited(text: string, delimiter: string): { rows: string[][]; totalRows: number; truncated: boolean } {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let inQuotes = false;
	let totalRows = 0;

	const pushRow = () => {
		if (row.length === 1 && row[0] === "" && cell === "") {
			row = [];
			return;
		}
		row.push(cell);
		cell = "";
		totalRows += 1;
		if (rows.length <= CSV_PREVIEW_MAX_ROWS) {
			rows.push(row);
		}
		row = [];
	};

	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					cell += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				cell += ch;
			}
		} else if (ch === '"') {
			inQuotes = true;
		} else if (ch === delimiter) {
			row.push(cell);
			cell = "";
		} else if (ch === "\r") {
			if (text[i + 1] === "\n") i += 1;
			pushRow();
		} else if (ch === "\n") {
			pushRow();
		} else {
			cell += ch;
		}
	}
	if (cell.length > 0 || row.length > 0) {
		row.push(cell);
		totalRows += 1;
		if (rows.length <= CSV_PREVIEW_MAX_ROWS) {
			rows.push(row);
		}
	}
	return { rows, totalRows, truncated: totalRows > CSV_PREVIEW_MAX_ROWS + 1 };
}

function isMarkdownPath(path: string): boolean {
	return /\.(md|markdown|mdx)$/i.test(path);
}

function isCsvPath(path: string): boolean {
	return /\.(csv|tsv)$/i.test(path);
}

function isSvgPath(path: string): boolean {
	return /\.svg$/i.test(path);
}

const CHECKERBOARD_STYLE: React.CSSProperties = {
	backgroundImage:
		"linear-gradient(45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.14) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.14) 75%)",
	backgroundSize: "16px 16px",
	backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
};

interface FilePreviewProps {
	filePath: string;
	preview: FilePreviewData | null;
	loading: boolean;
	error: string;
	wrap: boolean;
	onToggleWrap: () => void;
	expanded: boolean;
	onToggleExpanded: () => void;
	onClose: () => void;
	onReferenceInChat: () => void;
	onOpenInEditor?: () => void;
	onReveal?: () => void;
}

export function FilePreview({
	filePath,
	preview,
	loading,
	error,
	wrap,
	onToggleWrap,
	expanded,
	onToggleExpanded,
	onClose,
	onReferenceInChat,
	onOpenInEditor,
	onReveal,
}: FilePreviewProps) {
	const { t } = useTranslation();
	const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered");
	const [copied, setCopied] = useState(false);
	const [zoom, setZoom] = useState<number | "fit">("fit");
	const [checkerboard, setCheckerboard] = useState(true);
	const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	// Reset per-file preview controls when switching files.
	useEffect(() => {
		setViewMode("rendered");
		setZoom("fit");
		setImgDims(null);
		setCopied(false);
	}, [filePath]);

	useEffect(() => () => {
		if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
	}, []);

	// Escape closes expanded lightbox modal.
	useEffect(() => {
		if (!expanded) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				onToggleExpanded();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [expanded, onToggleExpanded]);

	const fileName = filePath.split("/").pop() ?? filePath;
	const dirName = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";
	const lang = languageForPath(filePath);
	const isMd = preview?.kind === "text" && isMarkdownPath(filePath);
	const isCsv = preview?.kind === "text" && isCsvPath(filePath);
	const isSvg = preview?.kind === "image" && isSvgPath(filePath) && typeof preview.text === "string";
	const hasToggle = isMd || isCsv || isSvg;
	const isCodeVisible =
		(preview?.kind === "text" && (!hasToggle || viewMode === "source")) ||
		(isSvg && viewMode === "source");
	const copyableText = preview?.text;

	const lineCount = useMemo(() => {
		if (typeof copyableText !== "string") return null;
		if (!copyableText) return 0;
		const n = copyableText.split("\n").length;
		return copyableText.endsWith("\n") ? Math.max(1, n - 1) : n;
	}, [copyableText]);

	const csvData = useMemo(() => {
		if (!isCsv || !preview?.text || viewMode !== "rendered") return null;
		const delimiter = /\.tsv$/i.test(filePath) ? "\t" : ",";
		return parseDelimited(preview.text, delimiter);
	}, [isCsv, preview?.text, viewMode, filePath]);

	const handleCopy = () => {
		if (typeof copyableText !== "string") return;
		void navigator.clipboard?.writeText(copyableText).then(() => {
			setCopied(true);
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
			copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
		}).catch(() => {});
	};

	const stepZoom = (delta: number) => {
		setZoom((current) => {
			const base = current === "fit" ? 1 : current;
			return Math.min(4, Math.max(0.25, Math.round((base + delta) * 100) / 100));
		});
	};

	const surface = (
		<div className="flex h-full min-h-0 flex-col bg-surface">
			{/* Header */}
			<div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface-2/40 px-2.5 py-1.5">
				<FileTypeIcon name={fileName} />
				<span className="min-w-0 truncate font-mono text-[11px] font-medium text-fg" title={filePath}>
					{fileName}
				</span>
				{dirName && (
					<span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted" title={dirName}>
						{dirName}
					</span>
				)}
				{!dirName && <span className="flex-1" />}

				{/* Metadata pills */}
				<div className="hidden shrink-0 items-center gap-1.5 pr-1 font-mono text-[10px] text-muted sm:flex">
					{imgDims && (
						<span>{imgDims.w}×{imgDims.h}</span>
					)}
					{isCodeVisible && lang !== "plaintext" && <span>{lang}</span>}
					{isCodeVisible && lineCount !== null && (
						<span>{t("files.linesCount", { count: lineCount })}</span>
					)}
					{preview && preview.size > 0 && <span>{formatBytes(preview.size)}</span>}
				</div>

				{/* Rendered / Source mode toggle */}
				{hasToggle && (
					<div className="inline-flex shrink-0 rounded-md border border-border bg-bg p-0.5 text-[10px]">
						<button
							type="button"
							onClick={() => setViewMode("rendered")}
							className={cn(
								"inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
								viewMode === "rendered" ? "bg-surface-2 font-medium text-fg" : "text-muted hover:text-fg",
							)}
						>
							{isCsv ? <Table2 className="h-2.5 w-2.5" /> : <Eye className="h-2.5 w-2.5" />}
							<span>{t(isCsv ? "files.previewModeTable" : "files.previewModeRendered")}</span>
						</button>
						<button
							type="button"
							onClick={() => setViewMode("source")}
							className={cn(
								"inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
								viewMode === "source" ? "bg-surface-2 font-medium text-fg" : "text-muted hover:text-fg",
							)}
						>
							<Code2 className="h-2.5 w-2.5" />
							<span>{t("files.previewModeSource")}</span>
						</button>
					</div>
				)}

				<IconButton onClick={onReferenceInChat} title={t("files.referenceInChat")}>
					<AtSign className="h-3.5 w-3.5" />
				</IconButton>

				{isCodeVisible && (
					<IconButton onClick={onToggleWrap} title={t("files.toggleWrap")} active={wrap}>
						<WrapText className="h-3.5 w-3.5" />
					</IconButton>
				)}

				{typeof copyableText === "string" && (
					<IconButton onClick={handleCopy} title={copied ? t("common.copied") : t("common.copy")}>
						{copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
					</IconButton>
				)}

				{onOpenInEditor && (
					<IconButton onClick={onOpenInEditor} title={t("files.openInEditor")}>
						<ExternalLink className="h-3.5 w-3.5" />
					</IconButton>
				)}

				<IconButton
					onClick={onToggleExpanded}
					title={expanded ? t("files.dockPreview") : t("files.expandPreview")}
				>
					{expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
				</IconButton>

				<IconButton onClick={onClose} title={t("files.closeFile")}>
					<X className="h-3.5 w-3.5" />
				</IconButton>
			</div>

			{/* Body */}
			<div className="min-h-0 flex-1 overflow-hidden bg-bg">
				{loading ? (
					<div className="flex h-full items-center justify-center"><Spinner /></div>
				) : error ? (
					<div className="p-3"><ErrorBanner message={error} /></div>
				) : !preview ? null : preview.kind === "image" && (!isSvg || viewMode === "rendered") && preview.dataUrl ? (
					<div className="flex h-full flex-col">
						{/* Image zoom & backdrop toolbar */}
						<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-surface/60 px-2.5 py-1 text-[10px] text-muted">
							<div className="flex items-center gap-1">
								<IconButton onClick={() => stepZoom(-0.25)} title={t("files.zoomOut")}>
									<ZoomOut className="h-3 w-3" />
								</IconButton>
								<button
									type="button"
									onClick={() => setZoom((z) => (z === "fit" ? 1 : "fit"))}
									className="rounded px-1.5 py-0.5 font-mono text-[10px] text-fg transition-colors hover:bg-surface-2"
									title={zoom === "fit" ? t("files.zoomReset") : t("files.zoomFit")}
								>
									{zoom === "fit" ? t("files.zoomFit") : `${Math.round(zoom * 100)}%`}
								</button>
								<IconButton onClick={() => stepZoom(0.25)} title={t("files.zoomIn")}>
									<ZoomIn className="h-3 w-3" />
								</IconButton>
								{zoom !== "fit" && (
									<IconButton onClick={() => setZoom("fit")} title={t("files.zoomFit")}>
										<RotateCcw className="h-3 w-3" />
									</IconButton>
								)}
							</div>
							<div className="flex items-center gap-1.5">
								{imgDims && (
									<span className="font-mono sm:hidden">{imgDims.w}×{imgDims.h}</span>
								)}
								<IconButton
									onClick={() => setCheckerboard((v) => !v)}
									active={checkerboard}
									title={t("files.toggleCheckerboard")}
								>
									<Grid2x2 className="h-3 w-3" />
								</IconButton>
							</div>
						</div>
						<div
							className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4"
							style={checkerboard ? CHECKERBOARD_STYLE : undefined}
							onWheel={(e) => {
								if (e.ctrlKey || e.metaKey) {
									e.preventDefault();
									stepZoom(e.deltaY < 0 ? 0.15 : -0.15);
								}
							}}
						>
							<img
								src={preview.dataUrl}
								alt={fileName}
								draggable={false}
								onLoad={(e) => {
									const el = e.currentTarget;
									if (el.naturalWidth && el.naturalHeight) {
										setImgDims({ w: el.naturalWidth, h: el.naturalHeight });
									}
								}}
								onDoubleClick={() => {
									if (!expanded) onToggleExpanded();
									else setZoom((z) => (z === "fit" ? 1 : "fit"));
								}}
								className={cn(
									"rounded shadow-sm transition-[width,height] duration-100",
									zoom === "fit" ? "max-h-full max-w-full object-contain" : "max-w-none",
								)}
								style={
									zoom !== "fit" && imgDims
										? { width: imgDims.w * zoom, height: imgDims.h * zoom }
										: zoom !== "fit"
											? { transform: `scale(${zoom})` }
											: undefined
								}
							/>
						</div>
					</div>
				) : preview.kind === "audio" && preview.dataUrl ? (
					<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
						<FileAttachmentIcon name={fileName} mimeType={preview.mimeType} className="h-10 w-10 text-xs" />
						<div className="min-w-0 max-w-full">
							<div className="truncate font-mono text-xs font-medium text-fg">{fileName}</div>
							<div className="mt-0.5 font-mono text-[10px] text-muted">
								{preview.mimeType} · {formatBytes(preview.size)}
							</div>
						</div>
						<audio controls src={preview.dataUrl} className="w-full max-w-sm" />
					</div>
				) : preview.kind === "video" && preview.dataUrl ? (
					<div className="flex h-full items-center justify-center overflow-auto bg-black/40 p-3">
						<video controls src={preview.dataUrl} className="max-h-full max-w-full rounded-md" />
					</div>
				) : preview.kind === "binary" || preview.kind === "too_large" ? (
					<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
						<FileAttachmentIcon name={fileName} mimeType={preview.mimeType} className="h-11 w-11 text-xs" />
						<div className="max-w-xs space-y-1">
							<h4 className="text-xs font-semibold text-fg">
								{t(preview.kind === "too_large" ? "files.tooLargeTitle" : "files.binaryTitle")}
							</h4>
							<p className="text-[11px] leading-relaxed text-muted">
								{t(preview.kind === "too_large" ? "files.tooLargeDescription" : "files.binaryDescription", {
									mime: preview.mimeType,
									size: formatBytes(preview.size),
								})}
							</p>
						</div>
						<div className="flex flex-wrap items-center justify-center gap-2 pt-1">
							<Button size="sm" tone="accent" variant="soft" iconLeft={<AtSign className="h-3.5 w-3.5" />} onClick={onReferenceInChat}>
								{t("files.referenceInChat")}
							</Button>
							{onOpenInEditor && (
								<Button size="sm" tone="neutral" variant="outline" iconLeft={<ExternalLink className="h-3.5 w-3.5" />} onClick={onOpenInEditor}>
									{t("files.openInEditor")}
								</Button>
							)}
							{onReveal && (
								<Button size="sm" tone="neutral" variant="ghost" iconLeft={<FolderSearch className="h-3.5 w-3.5" />} onClick={onReveal}>
									{t("files.revealInFilesDir")}
								</Button>
							)}
						</div>
					</div>
				) : isMd && viewMode === "rendered" ? (
					<div className="h-full overflow-y-auto px-5 py-4 text-xs leading-relaxed">
						<Markdown>{preview.text ?? ""}</Markdown>
					</div>
				) : isCsv && viewMode === "rendered" && csvData ? (
					<div className="flex h-full flex-col">
						{csvData.truncated && (
							<div className="shrink-0 border-b border-border/60 bg-warning/5 px-3 py-1 text-[10px] text-warning">
								{t("files.csvTruncated", { shown: CSV_PREVIEW_MAX_ROWS, total: csvData.totalRows - 1 })}
							</div>
						)}
						<div className="min-h-0 flex-1 overflow-auto">
							{csvData.rows.length > 0 && (
								<table className="w-full border-collapse font-mono text-[11px]">
									<thead className="sticky top-0 z-10 bg-surface-2">
										<tr>
											<th className="w-9 border-b border-r border-border px-2 py-1 text-right text-[10px] font-normal text-muted">#</th>
											{csvData.rows[0].map((header, idx) => (
												<th key={idx} className="whitespace-nowrap border-b border-r border-border px-2.5 py-1 text-left font-semibold text-fg last:border-r-0">
													{header}
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{csvData.rows.slice(1).map((row, rIdx) => (
											<tr key={rIdx} className="hover:bg-surface-2/50">
												<td className="border-b border-r border-border/60 px-2 py-1 text-right tabular-nums text-[10px] text-muted">
													{rIdx + 1}
												</td>
												{csvData.rows[0].map((_, cIdx) => (
													<td key={cIdx} className="max-w-[260px] truncate border-b border-r border-border/60 px-2.5 py-1 text-fg/90 last:border-r-0" title={row[cIdx] ?? ""}>
														{row[cIdx] ?? ""}
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							)}
						</div>
					</div>
				) : (
					<CodeViewer code={preview.text ?? ""} language={lang} wrap={wrap} />
				)}
			</div>
		</div>
	);

	if (expanded) {
		return createPortal(
			<div
				className={cn("fixed inset-0 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]", Z.modal)}
				onClick={onToggleExpanded}
			>
				<div
					className="flex h-[84vh] w-[86vw] max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-2xl"
					onClick={(e) => e.stopPropagation()}
				>
					{surface}
				</div>
			</div>,
			document.body,
		);
	}

	return surface;
}
