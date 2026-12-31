// A small device preference, scoped to the stable Pizza user ID (never a name).
const avatarKey = (id: string) => `pizza:avatar:${id}`;
const maxBytes = 5 * 1024 * 1024;
const size = 160;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;

export function initials(name: string): string {
	const words = name.trim().split(/\s+/);
	const first = (text: string) => graphemes?.segment(text).containing(0)?.segment ?? Array.from(text)[0] ?? "";
	return first(words[0].toUpperCase()) + (words.length > 1 ? first(words[words.length - 1].toUpperCase()) : "");
}

export function readAvatar(userId: string): string | null {
	try {
		const data = localStorage.getItem(avatarKey(userId));
		return data?.startsWith("data:image/jpeg;base64,") ? data : null;
	} catch {
		return null;
	}
}

export function writeAvatar(userId: string, data: string | null): void {
	if (data) localStorage.setItem(avatarKey(userId), data);
	else localStorage.removeItem(avatarKey(userId));
}

export async function avatarFromFile(file: File): Promise<string> {
	if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > maxBytes) {
		throw new Error("invalid");
	}
	// Tauri only allows self and data: images. Crop and re-encode locally so
	// neither the original file nor its metadata is saved or sent to the API.
	const image = new Image();
	image.src = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
	await image.decode();
	const { naturalWidth: w, naturalHeight: h } = image;
	const side = Math.min(w, h);
	if (!side || w * h > 32_000_000) throw new Error("invalid");
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = size;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("unavailable");
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, size, size);
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(image, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
	return canvas.toDataURL("image/jpeg", 0.88);
}
