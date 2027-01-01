import { Component, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
	ClerkProvider, ClerkLoaded, ClerkFailed, ClerkLoading, RedirectToSignIn,
	SignIn, SignUp, SignOutButton, Show, UserProfile, OAuthConsent, useClerk,
} from '@clerk/react';
import { ArrowClockwise, LockSimple, Moon, ShieldCheck, SignOut, Sun, UserSwitch } from '@phosphor-icons/react';
import { consentSignInUrl } from './consent';
import { labels, localization } from './language';
import './portal.css';

// Publishable browser identifiers only. Production never loads the development instance.
const key = import.meta.env.DEV
	? 'pk_test_ZXhvdGljLXN0aW5ncmF5LTU0NDcuY2xlcmsuYWNjb3VudHMuZGV2JA'
	: 'pk_live_Y2xlcmsucGl6emEuaGVydHpiZWF0LmNvbSQ';
const page = location.pathname.split('/')[2] || 'user';
const allowedOrigins = [location.origin, import.meta.env.DEV
	? 'https://exotic-stingray-5447.clerk.accounts.dev' : 'https://clerk.pizza.hertzbeat.com'];
const paths = { login: '/account/sign-in', register: '/account/sign-up', profile: '/account/user' };
const root = document.documentElement;
const icon = { size: 18, 'aria-hidden': true };

function appearance() {
	const css = getComputedStyle(root);
	const color = name => css.getPropertyValue('--' + name).trim();
	return {
		options: { socialButtonsVariant: 'blockButton' },
		variables: {
			colorPrimary: color('accent'), colorPrimaryForeground: color('on-accent'),
			colorBackground: color('raised'), colorMuted: color('surface'), colorBorder: color('line'),
			colorForeground: color('ink'), colorMutedForeground: color('muted'), colorNeutral: color('ink'),
			colorInput: color('raised'), colorInputForeground: color('ink'), colorRing: color('accent'),
			fontFamily: css.fontFamily, fontFamilyButtons: css.fontFamily, fontSize: '0.9375rem', borderRadius: '0.8rem',
		},
		elements: {
			cardBox: 'account-card', socialButtonsBlockButton: 'provider', socialButtonsBlockButtonText: 'provider-name',
		},
	};
}

function Status({ t, retry = false, title }) {
	return <section className="notice" role="alert">
		<img src="/media/pizza-icon.webp" alt="" width="64" height="64" />
		<h1>{title ?? (retry ? t.failed : t.invalid)}</h1>
		<p>{retry ? t.hint : t.restart}</p>
		{retry && <button className="action" onClick={() => location.reload()}><ArrowClockwise {...icon} />{t.retry}</button>}
	</section>;
}

class AccountBoundary extends Component {
	state = { failed: false };
	static getDerivedStateFromError() { return { failed: true }; }
	render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function Loading({ t, message = t.loading }) {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setSlow(true), 15000);
		return () => clearTimeout(timer);
	}, []);
	return slow ? <Status t={t} retry /> : <div className="loading" role="status">{message}</div>;
}

function Consent({ t, fallback }) {
	const clerk = useClerk();
	const dialog = useRef(null);
	const [status, setStatus] = useState('idle');
	const redirectUrl = consentSignInUrl(location);
	if (!redirectUrl) return <Status t={t} />;
	// Clerk temporarily hides both branches of Show while ending a session.
	// Keep progress and recovery outside it and let signOut own the redirect.
	if (status === 'pending') return <Loading t={t} message={t.switching} />;
	if (status === 'failed') return <Status t={t} retry title={t.switchFailed} />;

	async function switchAccount() {
		setStatus('pending');
		try {
			await clerk.signOut({ redirectUrl });
		} catch {
			setStatus('failed');
		}
	}

	return <Show when="signed-in" fallback={<RedirectToSignIn />}>
		<div className="review">
			<button className="action switch-account" aria-haspopup="dialog" onClick={() => dialog.current.showModal()}>
				<UserSwitch {...icon} />{t.switchAccount}
			</button>
			<dialog ref={dialog} aria-labelledby="switch-title" aria-describedby="switch-hint">
				<h1 id="switch-title">{t.switchAccount}</h1>
				<p id="switch-hint">{t.switchHint}</p>
				<div className="switch-actions">
					<button className="action" onClick={() => dialog.current.close()}>{t.cancel}</button>
					<button className="action confirm" onClick={switchAccount}>{t.confirmSwitch}</button>
				</div>
			</dialog>
			<OAuthConsent fallback={fallback} />
			<p className="aside"><ShieldCheck {...icon} />{t.review}</p>
			{/* Clerk supplies these scope names in English. Keep its choices intact. */}
			{t.glossary && <details className="glossary">
				<summary>{t.glossary}</summary>
				<dl>
					<dt lang="en">Verify your identity</dt><dd>{t.identity}</dd>
					<dt lang="en">Your basic profile information</dt><dd>{t.basic}</dd>
				</dl>
			</details>}
		</div>
	</Show>;
}

function AccountFlow({ t }) {
	const fallback = <Loading t={t} />;
	if (page === 'sign-in' || page === 'sign-up') {
		const register = page === 'sign-up';
		return <div className="entry">
			<section className="intro">
				<img src="/media/pizza-studio.webp" alt="" width="1200" height="800" />
				<h1>{t.title[0]}<span>{t.title[1]}</span></h1>
				<p>{t.intro}</p>
			</section>
			<div className="entry-form">
				{register ? <SignUp routing="path" path={paths.register} fallback={fallback} /> :
					<SignIn routing="path" path={paths.login} fallback={fallback} />}
				<p className="aside"><LockSimple {...icon} />{t.local}</p>
				<nav className="help-links">
					<a href={t === labels.en ? '/privacy/#en' : '/privacy/'} target="_blank" rel="noreferrer">{t.privacy}</a>
					<a href={t === labels.en ? '/support/#en' : '/support/'} target="_blank" rel="noreferrer">{t.support}</a>
				</nav>
			</div>
		</div>;
	}
	if (page === 'oauth-consent') return <Consent t={t} fallback={fallback} />;
	return <Show when="signed-in" fallback={<RedirectToSignIn />}>
		<div className="profile">
			<div className="profile-heading">
				<div><h1>{t.user}</h1><p>{t.profile}</p></div>
				<SignOutButton redirectUrl={paths.login}>
					<button className="action" aria-describedby="browser-only"><SignOut {...icon} />{t.signOut}</button>
				</SignOutButton>
			</div>
			<UserProfile routing="path" path={paths.profile} fallback={fallback} />
			<p id="browser-only" className="aside">{t.signOutHint}</p>
		</div>
	</Show>;
}

function Portal() {
	const [lang, setLang] = useState(() => {
		try {
			const saved = localStorage.getItem('pizza-account-lang');
			if (saved === 'zh' || saved === 'en') return saved;
		} catch {}
		return /^zh/i.test(navigator.language) ? 'zh' : 'en';
	});
	const [dark, setDark] = useState(() => root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
	const t = labels[lang];
	const locale = useMemo(() => localization(lang), [lang]);
	const theme = useMemo(appearance, [dark]);
	useEffect(() => {
		root.lang = lang === 'zh' ? 'zh-CN' : 'en';
		document.title = t[page] || t.user;
	}, [lang, t]);
	function changeLanguage() {
		const next = lang === 'zh' ? 'en' : 'zh';
		setLang(next);
		try { localStorage.setItem('pizza-account-lang', next); } catch {}
	}
	function changeTheme() {
		root.dataset.theme = dark ? 'light' : 'dark';
		setDark(!dark);
		try { localStorage.setItem('pizza-site-theme', root.dataset.theme); } catch {}
	}
	const failed = <Status t={t} retry />;
	return <>
		<header className="bar">
			<div className="brand"><img width="38" height="38" src="/media/pizza-icon.webp" alt="" />pizza</div>
			<button aria-label={t.language} onClick={changeLanguage}>{lang === 'zh' ? 'EN' : '中文'}</button>
			<button aria-label={dark ? t.light : t.dark} onClick={changeTheme}>{dark ? <Sun {...icon} /> : <Moon {...icon} />}</button>
		</header>
		<main>
			<AccountBoundary fallback={failed}>
				<ClerkProvider publishableKey={key} appearance={theme} localization={locale}
					signInUrl={paths.login} signUpUrl={paths.register} afterSignOutUrl={paths.login}
					signInFallbackRedirectUrl={paths.profile} signUpFallbackRedirectUrl={paths.profile}
					allowedRedirectOrigins={allowedOrigins}>
					<ClerkLoading><Loading t={t} /></ClerkLoading>
					<ClerkFailed>{failed}</ClerkFailed>
					<ClerkLoaded><AccountFlow t={t} /></ClerkLoaded>
				</ClerkProvider>
			</AccountBoundary>
		</main>
	</>;
}

createRoot(document.getElementById('root')).render(<Portal />);
