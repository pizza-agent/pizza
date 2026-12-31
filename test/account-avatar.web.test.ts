import { afterEach, describe, expect, it, vi } from "vitest";
import { avatarFromFile, initials, readAvatar, writeAvatar } from "../apps/web/src/lib/account-avatar.js";

const photo = "data:image/jpeg;base64,/9j/2Q==";

describe("Pizza profile avatar", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("uses the first and last initials without splitting multi-codepoint names", () => {
		expect(initials("  ana maria  li  ")).toBe("AL");
		expect(initials("徐霁云")).toBe("徐");
		expect(initials("👩‍💻 Pizza")).toBe("👩‍💻P");
		expect(initials("e\u0301mile")).toBe("E\u0301");
		expect(initials(" ")).toBe("");
	});

	it("separates accounts and never fetches a stored external image", () => {
		const cache = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (key: string) => cache.get(key) ?? null,
			setItem: (key: string, value: string) => cache.set(key, value),
			removeItem: (key: string) => cache.delete(key),
		});
		writeAvatar("a", photo);
		expect(readAvatar("a")).toBe(photo);
		expect(readAvatar("b")).toBeNull();
		writeAvatar("b", "https://example.org/avatar.jpg");
		expect(readAvatar("b")).toBeNull();
		writeAvatar("b", photo);
		writeAvatar("a", null);
		expect(readAvatar("a")).toBeNull();
		expect(readAvatar("b")).toBe(photo);
	});

	it("falls back to initials on read failures but reports a failed save", () => {
		const fail = () => { throw new Error("storage unavailable"); };
		vi.stubGlobal("localStorage", { getItem: fail, setItem: fail });
		expect(readAvatar("a")).toBeNull();
		expect(() => writeAvatar("a", photo)).toThrow("storage unavailable");
	});

	it("rejects unsupported and oversized files before decoding", async () => {
		await expect(avatarFromFile({ type: "image/svg+xml", size: 200 } as File)).rejects.toThrow("invalid");
		await expect(avatarFromFile({ type: "image/webp", size: 5 * 1024 * 1024 + 1 } as File)).rejects.toThrow("invalid");
	});

	it("crops a centered square and saves only the re-encoded preview", async () => {
		vi.stubGlobal("FileReader", class {
			result = "data:image/png;base64,original";
			onload?: () => void;
			readAsDataURL() { this.onload?.(); }
		});
		let width = 640;
		vi.stubGlobal("Image", class {
			naturalWidth = width;
			naturalHeight = 360;
			decode() { return Promise.resolve(); }
		});
		const ctx = { fillRect: vi.fn(), drawImage: vi.fn() };
		const canvas = { getContext: () => ctx, toDataURL: vi.fn(() => photo) };
		vi.stubGlobal("document", { createElement: () => canvas });
		const file = { type: "image/png", size: 4096 } as File;
		expect(await avatarFromFile(file)).toBe(photo);
		expect(canvas).toMatchObject({ width: 160, height: 160 });
		expect(ctx.drawImage).toHaveBeenCalledWith(expect.anything(), 140, 0, 360, 360, 0, 0, 160, 160);
		expect(canvas.toDataURL).toHaveBeenCalledWith("image/jpeg", expect.any(Number));
		width = 100_000;
		await expect(avatarFromFile(file)).rejects.toThrow("invalid");
		expect(ctx.drawImage).toHaveBeenCalledTimes(1);
	});
});
