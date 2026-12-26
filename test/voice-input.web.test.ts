import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { sendCommandAwait } from "../apps/web/src/lib/transport";
import { readyProvider, transcribeRecording, finishVoiceRecording, wavFromPcm, warmVoice, type VoiceStatus } from "../apps/web/src/lib/voice";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../apps/web/src/lib/transport", () => ({ sendCommandAwait: vi.fn() }));

const status: VoiceStatus = {
	selected: null, active: null, configured: "groq", error: null,
	models: [{ id: "base", size: 148, installed: true, received: 0 }],
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

describe("Desktop dictation", () => {
	it("requires setup for missing weights even when an agent provider exists", () => {
		expect(readyProvider(status)).toBeNull();
		expect(readyProvider({ ...status, selected: "tiny" })).toBeNull();
		expect(readyProvider({ ...status, selected: "base" })).toBe("base");
		expect(readyProvider({ ...status, selected: "configured" })).toBe("configured");
		expect(readyProvider({ ...status, selected: "configured", configured: null })).toBeNull();
	});

	it("sends mono PCM only to the native engine and propagates failures", async () => {
		vi.stubGlobal("OfflineAudioContext", class {
			async decodeAudioData() {
				return { length: 2, numberOfChannels: 2, getChannelData: (ch: number) => ch ? [0, 1] : [1, -1] };
			}
		});
		vi.mocked(invoke).mockRejectedValueOnce(new Error("model not configured"));
		await expect(transcribeRecording("base", new Blob(["clip"]), 12)).rejects.toThrow("model not configured");
		expect(invoke).toHaveBeenCalledExactlyOnceWith("voice_local", new Float32Array([0.5, 0]).buffer);
		expect(sendCommandAwait).not.toHaveBeenCalled();
	});

	it("does not upload a pending clip after switching to local", async () => {
		vi.stubGlobal("FileReader", class {
			result = "data:audio/webm;base64,YQ==";
			onload = () => {};
			readAsDataURL() { this.onload(); }
		});
		vi.mocked(invoke).mockResolvedValueOnce({ ...status, selected: "base" });
		await expect(transcribeRecording("openai", new Blob(["a"]), 10)).rejects.toThrow("settings changed");
		expect(invoke).toHaveBeenCalledExactlyOnceWith("voice_status");
		expect(sendCommandAwait).not.toHaveBeenCalled();
	});

	it("warms only local models", () => {
		vi.mocked(invoke).mockResolvedValue(undefined);
		warmVoice("configured");
		warmVoice("openai");
		warmVoice("base");
		expect(invoke).toHaveBeenCalledExactlyOnceWith("voice_warmup");
	});

	it("sends a WAV only when the direct send action targets a native model", async () => {
		vi.stubGlobal("OfflineAudioContext", class {
			async decodeAudioData() {
				return { length: 2, numberOfChannels: 1, getChannelData: () => [1, -1] };
			}
		});
		vi.stubGlobal("FileReader", class {
			result = "";
			onload = () => {};
			async readAsDataURL(blob: Blob) {
				this.result = "data:audio/wav;base64," + Buffer.from(await blob.arrayBuffer()).toString("base64");
				this.onload();
			}
		});
		const target = { provider: "google", modelId: "gemini-2.5-flash", sessionId: "s" };
		const clip = new Blob(["audio"]);
		await expect(finishVoiceRecording(clip, 100, "base", target, () => false)).rejects.toThrow(/cancelled/);
		expect(sendCommandAwait).not.toHaveBeenCalled();
		await finishVoiceRecording(clip, 100, "base", target, () => true);
		const audioB64 = Buffer.from(wavFromPcm(new Float32Array([1,-1]))).toString("base64");
		expect(sendCommandAwait).toHaveBeenCalledExactlyOnceWith({ type: "prompt_audio", ...target, audioB64 });
		expect(invoke).not.toHaveBeenCalled();
		vi.mocked(invoke).mockResolvedValueOnce("hello");
		expect(await finishVoiceRecording(clip, 100, "base", undefined, () => true)).toBe("hello");
		expect(invoke).toHaveBeenCalledWith("voice_local", expect.any(ArrayBuffer));
		expect(sendCommandAwait).toHaveBeenCalledTimes(1);
	});
});
