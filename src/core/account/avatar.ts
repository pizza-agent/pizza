import type { AccountUser } from "../../../packages/protocol/account.js";

export type CloudProfile = Omit<AccountUser, "avatar"> & { avatarUrl?: string };
export type CachedProfile = AccountUser & { avatarUrl?: string };

const MAX_BYTES = 256 * 1024;

// Resolve photos in the local sidecar. The app's WebView still accepts only
// self/data: images, and a CDN never receives a Pizza bearer or a referrer.
async function loadPhoto(source: string): Promise<string | undefined> {
	const url = new URL(source);
	if (url.protocol !== "https:" || url.port || url.username || url.password) return;
	switch (url.hostname) {
		case "img.clerk.com":
			url.searchParams.set("width", "160");
			url.searchParams.set("height", "160");
			url.searchParams.set("fit", "crop");
			break;
		case "avatars.githubusercontent.com":
			url.searchParams.set("s", "160");
			break;
		case "lh3.googleusercontent.com":
			break;
		default:
			return;
	}
	const response = await fetch(url.href, {
		redirect: "error", credentials: "omit", signal: AbortSignal.timeout(3000),
		headers: { Accept: "image/webp, image/jpeg, image/png" },
	});
	const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
	if (!response.ok || !type || !["image/jpeg", "image/png", "image/webp"].includes(type)
		|| Number(response.headers.get("content-length")) > MAX_BYTES) {
		await response.body?.cancel();
		return;
	}
	const reader = response.body?.getReader();
	if (!reader) return;
	const chunks: Uint8Array[] = [];
	let length = 0;
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > MAX_BYTES) {
			await reader.cancel();
			return;
		}
		chunks.push(value);
	}
	if (length) return `data:${type};base64,${Buffer.concat(chunks).toString("base64")}`;
}

export async function cacheProfile(user: CloudProfile, previous?: CachedProfile): Promise<CachedProfile> {
	const { id, displayName, createdAt, avatarUrl } = user;
	const profile = { id, displayName, createdAt };
	if (!avatarUrl || typeof avatarUrl !== "string" || avatarUrl.length > 2048) return profile;
	if (previous?.id === id && previous.avatarUrl === avatarUrl && previous.avatar) {
		return { ...profile, avatarUrl, avatar: previous.avatar };
	}
	// Avatar errors must not prevent login or usage sync. Retry on the next refresh.
	const avatar = await loadPhoto(avatarUrl).catch(() => undefined);
	return avatar ? { ...profile, avatarUrl, avatar } : profile;
}
