/**
 * One worker and one QuickJS/WASM instance per _code execution. Only QuickJS
 * evaluates the program. The worker keeps CPU loops off the session's event
 * loop and lets the parent terminate even a stuck native operation.
 */
import { parentPort, workerData } from "node:worker_threads";
import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSDeferredPromise } from "quickjs-emscripten-core";

export type CodeMessage =
	| { type: "call"; id: number; json: string }
	| { type: "result"; json: string }
	| { type: "error"; message: string };
export type CodeReply = { id: number; json: string } | { id: number; error: string };

const TURN_MS = 2000;
const port = parentPort!;
const { code, maxCalls, maxOutputBytes } = workerData;
const send = (message: CodeMessage) => port.postMessage(message);

async function run() {
	// Bun run unwraps the CommonJS default export, Node and Bun --compile retain it.
	const engine = await newQuickJSWASMModuleFromVariant(variant.default ?? variant);
	const vm = engine.newContext();
	vm.runtime.setMemoryLimit(64 * 1024 * 1024);
	vm.runtime.setMaxStackSize(512 * 1024);
	let deadline = performance.now() + TURN_MS;
	vm.runtime.setInterruptHandler(() => performance.now() >= deadline);

	const pending = new Map<number, QuickJSDeferredPromise>();
	const batch: CodeMessage[] = [];
	let count = 0;
	const request = vm.newFunction("request", (arg) => {
		if (++count > maxCalls) throw new Error(`Tool call limit exceeded (${maxCalls})`);
		if (!arg || vm.typeof(arg) !== "string") throw new Error("Expected JSON input");
		const json = vm.getString(arg);
		if (Buffer.byteLength(json) > 256 * 1024) throw new Error("Tool arguments exceed 256 KiB");
		const deferred = vm.newPromise();
		pending.set(count, deferred);
		batch.push({ type: "call", id: count, json });
		return deferred.handle;
	});
	vm.setProp(vm.global, "__request", request);
	request.dispose();

	// Keep the bridge private. Neither host objects nor tool data are interpolated
	// into source. A submitted program is the body of a guest async function.
	const program = vm.unwrapResult(vm.evalCode(`
		(async (request) => {
			delete globalThis.__request;
			const { parse, stringify } = JSON;
			const tools = new Proxy(Object.create(null), {
				get: (_, tool) => async (args = {}) =>
					parse(await request(stringify([tool, args])))
			});
			const AsyncFunction = (async () => {}).constructor;
			const value = await new AsyncFunction("tools", ${JSON.stringify(code)})(tools);
			const json = stringify(value);
			if (json === undefined) throw new Error("Use return with a JSON-serializable value");
			return json;
		})(globalThis.__request)
	`, "_code.js", { type: "global" }));

	function step(reply?: CodeReply) {
		if (reply) {
			deadline = performance.now() + TURN_MS;
			const deferred = pending.get(reply.id)!;
			pending.delete(reply.id);
			if ("error" in reply) vm.newError(reply.error).consume(deferred.reject);
			else vm.newString(reply.json).consume(deferred.resolve);
		}
		// Check time between batches as well as via the bytecode interrupt:
		// an infinite chain of tiny microtasks may never hit a loop backedge.
		while (vm.runtime.hasPendingJob()) {
			vm.unwrapResult(vm.runtime.executePendingJobs(256));
			if (performance.now() >= deadline) throw new Error("JavaScript exceeded the 2s execution limit");
		}
		const state = vm.getPromiseState(program);
		if (state.type === "pending") {
			if (!pending.size) throw new Error("Program stalled on an unresolved promise");
			for (const call of batch.splice(0)) send(call);
			port.once("message", (response: CodeReply) => {
				try {
					step(response);
				} catch (error) {
					fail(error);
				}
			});
			return;
		}
		const json = vm.unwrapResult(state).consume((handle) => vm.getString(handle));
		if (pending.size) throw new Error("Await all tool calls before returning");
		if (Buffer.byteLength(json) > maxOutputBytes) throw new Error("Result exceeds 20 KiB. Filter or aggregate before returning.");
		program.dispose();
		vm.dispose();
		send({ type: "result", json });
	}
	step();
}

// The parent terminates the whole worker after the terminal message, including
// on interruption or failure with unresolved guest handles.
function fail(error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	send({ type: "error", message: message.slice(0, 2048) });
}

run().catch(fail);
