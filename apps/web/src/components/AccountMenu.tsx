import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ChartColumn, ChevronRight, Grid2X2Plus, LogOut, Moon, Settings, Sun } from "lucide-react";
import type { AccountSnapshot } from "@tomsun28/pizza-protocol";
import { readAvatar } from "@/lib/account-avatar";
import { summarizeUsage, tokens } from "@/lib/account-usage";
import { alertDialog } from "@/lib/confirm";
import { toggleTheme, useTheme } from "@/lib/theme";
import { requestAccount } from "@/lib/transport";
import { cn } from "@/lib/utils";
import { Z } from "@/lib/z-index";
import { AccountAvatar } from "./AccountAvatar";

const row = "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-fg transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent";

export function AccountMenu({ online, exited }: { online: boolean; exited: boolean }) {
	const { t, i18n } = useTranslation();
	const dark = useTheme() === "dark";
	const [snapshot, setSnapshot] = useState<AccountSnapshot>();
	const [photo, setPhoto] = useState<string | null>(null);
	const [open, setOpen] = useState(false);
	const [signingOut, setSigningOut] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	const last = useRef(false);
	const id = useId();

	// Read the local profile on focus. Only sync usage when the menu is open.
	useEffect(() => {
		if (!online || signingOut) return;
		let active = true;
		let revision = 0;
		const update = () => {
			const current = ++revision;
			void requestAccount({ op: open ? "refresh" : "status" }).then(next => {
				if (!active || current !== revision) return;
				setSnapshot(next);
				setPhoto(next.user ? readAvatar(next.user.id) : null);
			}).catch(error => {
				if (!active || current !== revision) return;
				if (error instanceof Error && ["expired", "changed"].includes(error.message)) setSnapshot({ user: null });
				else setSnapshot(prev => prev && { ...prev, offline: true });
			});
		};
		update();
		window.addEventListener("focus", update);
		return () => { active = false; window.removeEventListener("focus", update); };
	}, [online, open, signingOut]);

	useEffect(() => {
		if (!open) return;
		const items = menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
		if (items?.length) items[last.current ? items.length - 1 : 0].focus();
		// A click on a button in WebKit can blur the focused item before
		// dispatching click, without focusing the target. Check the target itself.
		const outside = (event: Event) => {
			const target = event.target as Node;
			if (!trigger.current?.contains(target) && !menu.current?.contains(target)) setOpen(false);
		};
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("focusin", outside);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("focusin", outside);
		};
	}, [open]);

	const close = () => {
		setOpen(false);
		trigger.current?.focus();
	};
	const navigateMenu = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Tab") {
			close();
			return;
		}
		if (event.key === "Escape") {
			event.stopPropagation();
			event.preventDefault();
			close();
			return;
		}
		const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
		const index = items.indexOf(document.activeElement as HTMLElement);
		if (event.key === " " && items[index] instanceof HTMLAnchorElement) {
			event.preventDefault();
			items[index].click();
			return;
		}
		const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
		if (next === undefined) return;
		event.preventDefault();
		items[(next + items.length) % items.length]?.focus();
	};

	const user = snapshot?.user;
	const signOut = async () => {
		if (!user || signingOut) return;
		close();
		setSigningOut(true);
		try {
			const result = await requestAccount({ op: "logout", userId: user.id });
			setSnapshot(result);
			setPhoto(null);
			if (result.offline) await alertDialog({ message: t("account.localLogout") });
		} catch {
			await alertDialog({ message: t("account.errors.unavailable") });
		} finally {
			setSigningOut(false);
		}
	};

	const status = !online ? t(exited ? "layout.statusOffline" : "layout.statusConnecting")
		: signingOut ? t("account.signingOut") : undefined;
	const name = user?.displayName ?? t("account.title");
	const menuLabel = t("account.menu", { name });
	const usage = user ? snapshot.usage : snapshot?.localUsage;
	const week = open && usage ? summarizeUsage(usage, 7) : null;
	const weekTokens = week ? tokens(week.total) : 0;
	const weekLabel = user ? "account.week" : "account.localWeek";
	const subtitle = user && snapshot.offline ? t("account.offlineShort")
		: week ? t(weekLabel, { n: weekTokens.toLocaleString(i18n.language, {
			notation: weekTokens >= 10_000 ? "compact" : "standard", maximumFractionDigits: 1,
		}) }) : user ? null : t("account.signIn");

	return (
		<div className="relative mx-3 flex shrink-0 items-center justify-between border-t border-border/60 py-2">
			<button
				type="button" ref={trigger} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
				aria-label={menuLabel} title={status ?? menuLabel}
				className={cn("relative grid size-10 place-items-center rounded-full transition-colors hover:bg-fg/10 focus-visible:outline-2 focus-visible:outline-accent motion-safe:active:scale-95", open && "bg-fg/10")}
				onClick={() => { last.current = false; setOpen(!open); }}
				onKeyDown={e => {
					if (e.key === "ArrowUp" || e.key === "ArrowDown") {
						e.preventDefault();
						last.current = e.key === "ArrowUp";
						setOpen(true);
					}
				}}
			>
				<AccountAvatar name={user?.displayName} photo={user ? photo ?? user.avatar : null} />
				{status && <span role="status" className={cn("absolute right-1 bottom-1 size-2 rounded-full ring-2 ring-surface",
					exited ? "bg-danger" : "bg-warning motion-safe:animate-pulse")}><span className="sr-only">{status}</span></span>}
			</button>
			<Link to="/settings?page=plugins" title={t("layout.plugins")} aria-label={t("layout.plugins")}
				className="grid size-10 place-items-center rounded-xl text-fg/65 transition-colors hover:bg-fg/5 hover:text-fg focus-visible:outline-2 focus-visible:outline-accent motion-safe:active:scale-95">
				<Grid2X2Plus size={19} strokeWidth={1.7} />
			</Link>
			{open && (
				<div ref={menu} role="menu" aria-label={menuLabel} id={id}
					onKeyDown={navigateMenu}
					className={cn("absolute inset-x-0 bottom-full mb-1 max-h-[calc(100dvh-6rem)] overflow-y-auto rounded-2xl border border-border bg-bg p-1.5 shadow-lg", Z.menu)}
				>
					{user && <p dir="auto" title={user.displayName} className="truncate px-2.5 pt-1.5 pb-1 text-xs font-medium text-fg/65">{user.displayName}</p>}
					<Link role="menuitem" tabIndex={-1} to="/settings?page=account" onClick={close} className={row}>
						<ChartColumn size={16} className="text-accent" />
						<span className="min-w-0 flex-1">
							<span className="block font-medium">{t("account.title")}</span>
							{subtitle && <span className="mt-0.5 block truncate text-[11px] text-fg/65"
								title={week && !snapshot?.offline ? t(weekLabel, { n: weekTokens.toLocaleString(i18n.language) }) : undefined}>{subtitle}</span>}
						</span>
						<ChevronRight size={14} className="text-fg/55" />
					</Link>
					<div role="separator" className="mx-2 my-1 h-px bg-border" />
					<Link role="menuitem" tabIndex={-1} to="/settings" onClick={close} className={row}>
						<Settings size={16} />{t("common.settings")}
					</Link>
					<button role="menuitem" tabIndex={-1} type="button" className={row} onClick={() => { close(); toggleTheme(); }}>
						{dark ? <Sun size={16} /> : <Moon size={16} />}{t(dark ? "theme.switchToLight" : "theme.switchToDark")}
					</button>
					{user && !signingOut && <>
						<div role="separator" className="mx-2 my-1 h-px bg-border" />
						<button role="menuitem" tabIndex={-1} type="button" className={row} onClick={() => void signOut()}>
							<LogOut size={16} />{t("account.logout")}
						</button>
					</>}
				</div>
			)}
		</div>
	);
}
