// pi-ai's generic message type supports text and images. Add native audio
// only at the provider boundary, never to the SQLite transcript or tool logs.
interface AudioModel {
	id: string;
	provider: string;
	api: string;
	audioInput?: boolean;
	input?: readonly string[];
}

export function supportsAudioInput(model?: AudioModel): boolean {
	if (!model) return false;
	const google = model.api === "google-generative-ai" || model.api === "google-vertex";
	if (!google && model.api !== "openai-completions") return false;
	if (model.audioInput !== undefined) return model.audioInput;
	if (model.input?.includes("audio")) return true;
	const id = model.id.toLowerCase();
	if (!google && /^(?:openai\/)?gpt-(?:audio(?:-mini)?|4o(?:-mini)?-audio-preview)(?:-\d{4}-\d{2}-\d{2})?$/.test(id)) return true;
	return (google || model.provider === "openrouter") &&
		/^(?:google\/)?gemini-(?:(?:[23](?:\.\d+)?)-(?:flash(?:-lite)?|pro)(?:-preview|-\d{3})?|(?:flash(?:-lite)?|pro)-latest)$/.test(id);
}

interface AudioTurn {
	model: AudioModel;
	label: string;
	data: string;
}
const pending = new WeakMap<object, AudioTurn>();

export function beginAudioTurn(runtime: object, model: AudioModel, data: string) {
	if (!supportsAudioInput(model)) throw new Error("Model does not accept audio");
	if (pending.has(runtime)) throw new Error("A voice message is already active");
	if (typeof data !== "string" || data.length > 6_000_000) throw new Error("Invalid audio size");
	const wav = Buffer.from(data, "base64");
	if (wav.length <= 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 16) !== "WAVEfmt " ||
		wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 16000 ||
		wav.readUInt16LE(34) !== 16 || wav.toString("ascii", 36, 40) !== "data" || wav.readUInt32LE(40) !== wav.length - 44) {
		throw new Error("Expected mono PCM WAV at 16 kHz");
	}
	const label = `🎙️ ${Math.max(1, Math.round((wav.length - 44) / 32000))}s`;
	const turn = { model, label, data };
	pending.set(runtime, turn);
	return { label, finish: () => { if (pending.get(runtime) === turn) pending.delete(runtime); } };
}

export function addAudioInput(runtime: object | undefined, model: AudioModel, payload: unknown): unknown {
	const turn = runtime && pending.get(runtime);
	if (!turn) return payload;
	if (model.provider !== turn.model.provider || model.id !== turn.model.id || model.api !== turn.model.api || !supportsAudioInput(model)) {
		throw new Error("Voice target changed");
	}
	const google = model.api !== "openai-completions";
	const key = google ? "contents" : "messages";
	const field = google ? "parts" : "content";
	const messages = (payload as Record<string, unknown>)?.[key];
	if (!Array.isArray(messages)) throw new Error("Invalid audio request");
	// Providers may wrap user text or prepend instructions. Only attach once
	// to the latest matching user entry, including on subsequent tool steps.
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role !== "user") continue;
		const content = msg[field];
		const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
		if (!Array.isArray(parts) || !parts.some(p => typeof p?.text === "string" && p.text.includes(turn.label))) continue;
		const audio = google
			? { inlineData: { mimeType: "audio/wav", data: turn.data } }
			: { type: "input_audio", input_audio: { format: "wav", data: turn.data } };
		const updated = messages.slice();
		updated[i] = { ...msg, [field]: [...parts, audio] };
		return { ...payload as object, [key]: updated };
	}
	throw new Error("Voice message missing from provider context");
}
