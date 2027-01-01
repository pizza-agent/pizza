import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, CircleAlert, Copy, ExternalLink, LoaderCircle } from "lucide-react";
import type { AccountSnapshot } from "@tomsun28/pizza-protocol";
import { openExternal } from "@/lib/transport";
import { PetFigure } from "./PetFigure";
import apple from "@/assets/apple.svg";
import google from "@/assets/google.svg";
import github from "@/assets/github.svg";

type Authorization = NonNullable<AccountSnapshot["authorization"]>;
const primary = "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2 text-[13px] font-semibold text-accent-fg transition-[opacity,transform] hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent active:scale-[.98] disabled:opacity-60 motion-reduce:transition-none";
const secondary = "inline-flex min-h-9 items-center justify-center gap-2 rounded-lg border border-border bg-bg px-3 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent";

// Keep the active PKCE attempt while the user switches browser sessions.
// Only link to the production portal for its matching issuer.
function SwitchAccount({ url }: { url: string }) {
	const { t } = useTranslation();
	const [result, setResult] = useState<"copied" | "copyFailed" | "portalFailed">();
	const copyLink = async () => {
		try {
			await navigator.clipboard.writeText(url);
			setResult("copied");
		} catch {
			setResult("copyFailed");
		}
	};
	const openPortal = async () => {
		setResult(undefined);
		try {
			await openExternal("https://pizza.hertzbeat.com/account/user");
		} catch {
			setResult("portalFailed");
		}
	};
	return (
		<details className="group border-t border-border bg-bg text-xs text-fg/75">
			<summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 font-medium text-fg hover:bg-surface-2/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent sm:px-8 [&::-webkit-details-marker]:hidden">
				{t("account.switch")}<ChevronDown size={15} className="group-open:rotate-180 motion-safe:transition-transform" />
			</summary>
			<div className="space-y-4 px-5 pt-1 pb-5 leading-5 sm:px-8">
				{url.startsWith("https://clerk.pizza.hertzbeat.com/") && (
					<div className="flex flex-wrap items-center gap-3">
						<p className="min-w-0 flex-1 basis-64">{t("account.portalHint")}</p>
						<button type="button" className={secondary} onClick={() => void openPortal()}>
							{t("account.portal")}<ExternalLink size={14} />
						</button>
					</div>
				)}
				<div className="flex flex-wrap items-center gap-3">
					<p className="min-w-0 flex-1 basis-64">{t("account.switchHint")}</p>
					<button type="button" className={secondary} onClick={() => void copyLink()}>
						{result === "copied" ? <Check size={14} /> : <Copy size={14} />}
						<span aria-live="polite">{t(result === "copied" ? "account.linkCopied" : "account.copyLink")}</span>
					</button>
				</div>
				{result && result !== "copied" && <p role="alert" className="text-danger">{t(`account.${result}`)}</p>}
			</div>
		</details>
	);
}

export function WaitingActions({ authorization, cancel }: { authorization: Authorization; cancel: () => void }) {
	const { t } = useTranslation();
	const [failed, setFailed] = useState(false);
	const opened = useRef<string>();
	const reopen = useCallback(() => {
		setFailed(false);
		void openExternal(authorization.url).catch(() => setFailed(true));
	}, [authorization.url]);
	// Polling returns a fresh object every second. Only launch the browser
	// once for each attempt, including during Strict Mode effect replay.
	useEffect(() => {
		if (opened.current === authorization.id) return;
		opened.current = authorization.id;
		reopen();
	}, [authorization.id, reopen]);
	return (
		<div>
			<div className="flex flex-wrap items-center gap-2">
				<button type="button" className={secondary} onClick={reopen}>
					<ExternalLink size={14} />{t("account.reopen")}
				</button>
				<button type="button" className="rounded-lg px-3 py-2 text-xs text-fg/75 hover:bg-surface-2 hover:text-fg" onClick={cancel}>
					{t("account.cancel")}
				</button>
			</div>
			{failed && <p className="mt-3 text-xs text-danger" role="alert">{t("account.browserFailed")}</p>}
		</div>
	);
}

export function PrivacyLink() {
	const { t, i18n } = useTranslation();
	const [failed, setFailed] = useState(false);
	const url = "https://pizza.hertzbeat.com/privacy/" + (i18n.language.startsWith("zh") ? "" : "#en");
	return (
		<a className="underline underline-offset-2" href={url} target="_blank" rel="noreferrer"
			onClick={event => {
				event.preventDefault();
				void openExternal(url).catch(() => setFailed(true));
			}}>{failed ? url : t("account.privacyPolicy")}</a>
	);
}

export function AccountSignIn({ busy, error, authorization, login, cancel }: {
	busy: boolean;
	error: string;
	authorization?: Authorization;
	login: () => void;
	cancel: () => void;
}) {
	const { t } = useTranslation();
	return (
		<section className="overflow-hidden rounded-2xl border border-border bg-surface">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4">
				<div className="hidden shrink-0 @min-[460px]:block" aria-hidden="true">
					<PetFigure mood={authorization ? "waiting" : "idle"} size={52} halo={false} />
				</div>
				{authorization ? <>
					<div className="min-w-0 flex-1 basis-60">
						<h2 role="status" className="flex items-center gap-2 text-[15px] font-semibold">
							<LoaderCircle size={16} className="shrink-0 text-accent motion-safe:animate-spin" />
							{t("account.waiting")}
						</h2>
						<p className="mt-1 text-xs leading-5 text-fg/70">{t("account.waitingHint")}</p>
					</div>
					<WaitingActions authorization={authorization} cancel={cancel} />
				</> : <>
					<div className="min-w-0 flex-1 basis-56">
						<h2 className="text-[15px] font-semibold tracking-tight">{t("account.welcome")}</h2>
						<div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-fg/75">
							<img src={apple} width={15} height={15} alt="" className="dark:invert" />Apple
							<span aria-hidden="true" className="mx-0.5 text-fg/55">·</span>
							<img src={google} width={14} height={14} alt="" className="dark:invert" />Google
							<span aria-hidden="true" className="mx-0.5 text-fg/55">·</span>
							<img src={github} width={15} height={15} alt="" className="dark:invert" />GitHub
						</div>
					</div>
					<button type="button" disabled={busy} className={primary} onClick={login}>
						{t("account.register")}<ExternalLink size={14} />
					</button>
				</>}
				{error && <p role="alert" className="flex w-full items-start gap-2 text-xs leading-5 text-danger">
					<CircleAlert size={15} className="mt-0.5 shrink-0" />{error}
				</p>}
			</div>
			{authorization ? <SwitchAccount key={authorization.id} url={authorization.url} /> : (
				<details className="group border-t border-border bg-bg px-5 text-xs text-fg/70">
					<summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-2.5 hover:text-fg [&::-webkit-details-marker]:hidden">
						{t("account.syncLabel")}<ChevronDown size={14} className="group-open:rotate-180 motion-safe:transition-transform" />
					</summary>
					<p className="pb-3 leading-5">{t("account.firstLogin")} {t("account.sync")} {t("account.privacy")} <PrivacyLink /></p>
				</details>
			)}
		</section>
	);
}
