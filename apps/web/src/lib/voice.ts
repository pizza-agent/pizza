import { invoke } from "@tauri-apps/api/core";
import { sendCommandAwait } from "./transport";

export interface VoiceModel {
	id: string;
	size: number;
	installed: boolean;
	received: number;
}
export interface VoiceStatus {
	selected: string | null;
	configured: string | null;
	models: VoiceModel[];
	active: string | null;
	error: string | null;
}

export const voiceStatus = () => invoke<VoiceStatus>("voice_status");

export function readyProvider(status: VoiceStatus) {
	const { selected, configured, models } = status;
	if (selected === "openai" || (selected === "configured" && configured)) return selected;
	return models.find(m => m.id === selected && m.installed)?.id ?? null;
}

// Decode at 16 kHz and mix to mono for local inference or a native audio prompt.
async function localPcm(blob: Blob) {
	const context = new OfflineAudioContext(1, 1, 16000);
	const audio = await context.decodeAudioData(await blob.arrayBuffer());
	const mono = new Float32Array(audio.length);
	for (let channel = 0; channel < audio.numberOfChannels; channel++) {
		const data = audio.getChannelData(channel);
		for (let i = 0; i < mono.length; i++) mono[i] += data[i] / audio.numberOfChannels;
	}
	return mono.buffer;
}

function encodeAudio(blob: Blob) {
	return new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(reader.error);
		reader.onload = () => resolve(String(reader.result).split(",")[1]);
		reader.readAsDataURL(blob);
	});
}

export async function transcribeRecording(provider: string, blob: Blob, durationMs: number, main = false) {
	if (provider !== "configured" && provider !== "openai") {
		return invoke<string>("voice_local", await localPcm(blob));
	}
	const audioB64 = await encodeAudio(blob);
	// A preference change in another window must never send a clip to a
	// different provider, or upload it after switching to local.
	if (readyProvider(await voiceStatus()) !== provider) throw new Error("Voice settings changed. Record again.");
	const mimeType = blob.type.split(";")[0];
	if (provider === "openai") return invoke<string>("transcribe_audio", { audioB64, mimeType });
	const format = mimeType.split("/")[1] || "webm";
	const result = await sendCommandAwait<{ text: string }>(
		{ type: "transcribe_audio", audioB64, format, durationMs }, 125_000, main,
	);
	return result.data?.text ?? "";
}

// Start loading in parallel with microphone permission and capture. The normal
// transcription path reports any errors and never falls back to a cloud API.
export function warmVoice(provider: string) {
	if (provider !== "configured" && provider !== "openai") {
		void invoke("voice_warmup").catch(() => {});
	}
}

export function wavFromPcm(samples: Float32Array) {
	const bytes = new Uint8Array(44 + samples.length * 2);
	const view = new DataView(bytes.buffer);
	const encoder = new TextEncoder();
	bytes.set(encoder.encode("RIFF"), 0);
	view.setUint32(4, bytes.length - 8, true);
	bytes.set(encoder.encode("WAVEfmt "), 8);
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, 16000, true);
	view.setUint32(28, 32000, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	bytes.set(encoder.encode("data"), 36);
	view.setUint32(40, bytes.length - 44, true);
	for (let i = 0; i < samples.length; i++) {
		const value = Math.max(-1, Math.min(1, samples[i]));
		view.setInt16(44 + 2 * i, Math.round(value * (value < 0 ? 32768 : 32767)), true);
	}
	return bytes;
}

export interface AudioTarget {
	provider: string;
	modelId: string;
	sessionId: string;
	threadId?: string;
}

// Only the explicit send arrow can supply a native audio target. Never retry
// an ambiguous network failure as a second (possibly duplicate) prompt.
export async function finishVoiceRecording(
	blob: Blob, durationMs: number, provider: string | null,
	native: AudioTarget | undefined, stillActive: () => boolean,
): Promise<string | undefined> {
	if (native) {
		const samples = new Float32Array(await localPcm(blob));
		const audioB64 = await encodeAudio(new Blob([wavFromPcm(samples)], { type: "audio/wav" }));
		if (!stillActive()) throw new Error("Voice message cancelled because the active conversation changed.");
		await sendCommandAwait({ type: "prompt_audio", ...native, audioB64 });
		return;
	}
	if (provider) return transcribeRecording(provider, blob, durationMs);
}
