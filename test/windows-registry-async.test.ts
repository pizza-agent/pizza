import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const ENV_KEY = "PIZZA_LOGIN_SHELL_PATH";
const AT_KEY = "PIZZA_LOGIN_SHELL_PATH_AT";

type FakeChild = EventEmitter & {
	stdout: PassThrough;
	kill: () => boolean;
};

function fakeChild(children: FakeChild[]): FakeChild {
	const child = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		kill: () => true,
	}) as FakeChild;
	children.push(child);
	return child;
}

function registryOutput(path: string): string {
	return `\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    ${path}\r\n`;
}

describe("Windows registry PATH async capture", () => {
	const saved = { env: process.env[ENV_KEY], at: process.env[AT_KEY] };

	afterEach(() => {
		vi.doUnmock("node:os");
		vi.doUnmock("node:child_process");
		vi.doUnmock("node:path");
		vi.resetModules();
		if (saved.env === undefined) delete process.env[ENV_KEY];
		else process.env[ENV_KEY] = saved.env;
		if (saved.at === undefined) delete process.env[AT_KEY];
		else process.env[AT_KEY] = saved.at;
	});

	it("shares the in-flight async registry lookup between overlapping prefetches", async () => {
		delete process.env[ENV_KEY];
		delete process.env[AT_KEY];
		vi.resetModules();
		const children: FakeChild[] = [];
		let spawnCalls = 0;
		vi.doMock("node:os", async (orig) => {
			const actual = await orig<typeof import("node:os")>();
			return { ...actual, platform: () => "win32" };
		});
		vi.doMock("node:path", async (orig) => ({ ...(await orig<typeof import("node:path")>()), delimiter: ";" }));
		vi.doMock("node:child_process", async (orig) => ({
			...(await orig<typeof import("node:child_process")>()),
			spawn: () => {
				spawnCalls++;
				return fakeChild(children);
			},
			spawnSync: () => {
				throw new Error("prefetch must not use synchronous reg query");
			},
		}));
		const mod = await import("../src/utils/login-shell-path.js");
		const first = mod.prefetchLoginShellPath();
		const second = mod.prefetchLoginShellPath();
		expect(second).toBe(first);
		expect(spawnCalls).toBe(2);
		expect(children).toHaveLength(2);

		children[0]!.stdout.write(registryOutput("C:\\UserBin"));
		children[1]!.stdout.write(registryOutput("C:\\SystemBin"));
		for (const child of children) {
			child.stdout.end();
			child.emit("close", 0, null);
		}
		await expect(first).resolves.toBe("C:\\UserBin;C:\\SystemBin");
		expect(spawnCalls).toBe(2);
		expect(process.env[ENV_KEY]).toBe("C:\\UserBin;C:\\SystemBin");
	});

	it("keeps serving a stale cached PATH while the async refresh is running", async () => {
		process.env[ENV_KEY] = "C:\\OldBin";
		process.env[AT_KEY] = "0";
		vi.resetModules();
		const children: FakeChild[] = [];
		let spawnCalls = 0;
		vi.doMock("node:os", async (orig) => {
			const actual = await orig<typeof import("node:os")>();
			return { ...actual, platform: () => "win32" };
		});
		vi.doMock("node:path", async (orig) => ({ ...(await orig<typeof import("node:path")>()), delimiter: ";" }));
		vi.doMock("node:child_process", async (orig) => ({
			...(await orig<typeof import("node:child_process")>()),
			spawn: () => {
				spawnCalls++;
				return fakeChild(children);
			},
			spawnSync: () => {
				throw new Error("prefetch must not use synchronous reg query");
			},
		}));
		const mod = await import("../src/utils/login-shell-path.js");
		await expect(mod.prefetchLoginShellPath()).resolves.toBe("C:\\OldBin");
		expect(spawnCalls).toBe(2);
		children[0]!.stdout.write(registryOutput("C:\\NewBin"));
		children[1]!.stdout.write(registryOutput("C:\\SystemBin"));
		for (const child of children) {
			child.stdout.end();
			child.emit("close", 0, null);
		}
		await vi.waitFor(() => expect(mod.resolveLoginShellPath()).toBe("C:\\NewBin;C:\\SystemBin"), { timeout: 2000 });
	});
});
