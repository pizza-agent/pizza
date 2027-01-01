import { zhCN } from '@clerk/localizations/zh-CN';
import { brand } from '../brand.js';

const en = {
	'sign-in': 'Sign in to Pizza', 'sign-up': 'Create a Pizza account',
	'user': 'Your Pizza account', 'oauth-consent': 'Review access',
	...brand.en,
	privacy: 'Privacy policy', support: 'Support',
	local: 'Your computer shares conversations only when you enable phone access.',
	profile: 'Manage the identity you use to sign in. Open Account & usage in the desktop app for your usage dashboard.',
	signOut: 'Sign out of browser',
	signOutHint: 'Signing out here leaves the desktop app signed in.',
	switchAccount: 'Use a different account',
	switchHint: 'Sign out of Pizza in this browser, then choose Apple, Google or GitHub. Your desktop and phone will stay signed in.',
	confirmSwitch: 'Sign out and switch', cancel: 'Cancel', switching: 'Signing out…',
	switchFailed: 'Couldn’t sign out of Pizza',
	review: 'Only allow access if you started this request in Pizza.',
	restart: 'To connect a device, start sign-in again in the Pizza app.',
	invalid: 'No authorization request',
	language: '切换到中文', light: 'Light mode', dark: 'Dark mode',
	loading: 'Loading your account…', failed: 'Couldn’t load your account',
	retry: 'Try again', hint: 'Check your connection. If the sign-in link has expired, start again in Pizza.',
};
const zh = {
	'sign-in': '登录 Pizza', 'sign-up': '创建 Pizza 账号',
	'user': '你的 Pizza 账号', 'oauth-consent': '确认授权',
	...brand.zh,
	privacy: '隐私政策', support: '使用帮助',
	local: '开启手机访问后，对话将经 Pizza 云端转发。',
	profile: '在这里管理登录身份。查看用量看板，请打开桌面端的「账号与用量」。',
	signOut: '退出浏览器登录',
	signOutHint: '退出浏览器登录后，桌面端会保持登录。',
	switchAccount: '换个账号登录',
	switchHint: '将退出此浏览器中的 Pizza 账号，然后你可以选择 Apple、Google 或 GitHub 登录。已登录的桌面端和手机端不受影响。',
	confirmSwitch: '退出并切换', cancel: '取消', switching: '正在退出…',
	switchFailed: '暂时无法退出浏览器登录',
	review: '请确认这次授权是你在 Pizza 中发起的。',
	glossary: '英文权限说明',
	identity: '验证你的身份',
	basic: '读取你的基本个人资料',
	restart: '如需连接设备，请回到 Pizza 应用重新发起登录。',
	invalid: '没有待确认的授权请求',
	language: 'Switch to English', light: '切换浅色模式', dark: '切换深色模式',
	loading: '正在加载账号…', failed: '暂时无法加载账号',
	retry: '重新加载', hint: '请检查网络连接。如果登录链接已过期，请回到 Pizza 重新发起登录。',
};

export const labels = { en, zh };

// Clerk's zh-CN bundle currently leaves the consent messages untranslated.
// Keep all substitutions, in particular the requesting app and redirect link.
const consent = {
	action__allow: '允许', action__deny: '拒绝',
	clientIdentity: {
		dynamic: '{{applicationName}} 自行注册了应用，名称与标志未经验证。',
		metadataDocument: '应用信息由 {{metadataHost}} 发布。',
	},
	offlineAccessNotice: ' 在退出登录或撤销访问权限前，你将保持登录状态。',
	redirectNotice: '允许访问后，此应用会将你重定向到 {{domainAction}}。',
	redirectUriModal: {
		title: '重定向地址',
		subtitle: '请确认你信任 {{applicationName}}，且该地址属于 {{applicationName}}。',
	},
	scopeList: {
		privateMetadata: '由 {{applicationName}} 设置的私有元数据，可能包含敏感信息',
		title: '{{applicationName}} 将获得以下访问权限',
	},
	subtitle: '请求以 {{identifier}} 的身份访问 {{applicationName}}',
	viewFullUrl: '查看完整地址',
	warning: '请确认你信任 {{applicationName}}（{{domainAction}}）。你可能会与该网站或应用共享敏感数据。',
};
export function localization(lang) {
	const cn = lang === 'zh';
	const locale = cn ? zhCN : {};
	const start = (component, title, subtitle) => ({
		...locale[component],
		start: {
			...locale[component]?.start, title, subtitle,
			...(cn && { actionText: component === 'signIn' ? '还没有账号？' : '已有账号？' }),
		},
	});
	return {
		...locale,
		...(cn && { oauthConsent: { ...zhCN.oauthConsent, ...consent }, socialButtonsBlockButton: '使用 {{provider|titleize}} 继续' }),
		signIn: start('signIn', labels[lang]['sign-in'], cn ? '使用 Apple、Google 或 GitHub 账号继续。' : 'Continue with your Apple, Google or GitHub account.'),
		signUp: start('signUp', labels[lang]['sign-up'], cn ? '选择一种方式注册，之后也用它登录。' : 'Choose how you’ll sign in to Pizza.'),
	};
}
