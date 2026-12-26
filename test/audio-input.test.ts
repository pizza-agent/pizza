import { describe, expect, it } from "vitest";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { addAudioInput, beginAudioTurn, supportsAudioInput } from "../src/core/models/audio-input";
import { wavFromPcm } from "../apps/web/src/lib/voice";

const data = Buffer.from(wavFromPcm(new Float32Array(16000))).toString("base64");

describe("native voice prompts", () => {
	it("defaults unknown models and unsupported transports to text", () => {
		const model = { id: "custom", api: "openai-completions", provider: "local" };
		expect(supportsAudioInput(model)).toBe(false);
		expect(supportsAudioInput({ ...model, audioInput: true })).toBe(true);
		expect(supportsAudioInput({ ...model, audioInput: true, api: "openai-responses" })).toBe(false);
		expect(supportsAudioInput({ ...model, id: "gpt-audio", audioInput: false })).toBe(false);
		expect(() => beginAudioTurn({}, { ...model, audioInput: true }, "bad")).toThrow(/WAV/);
	});

	for (const [provider, id] of [["google", "gemini-2.5-flash"], ["openrouter", "openai/gpt-audio"]] as const) {
		it("attaches audio to the real " + provider + " request builder without a network call", async () => {
			const model = getModel(provider, id)!;
			expect(supportsAudioInput(model)).toBe(true);
			const runtime = {};
			const turn = beginAudioTurn(runtime, model, data);
			let request: unknown;
			const stream = streamSimple(model, {
				messages: [{ role: "user", content: turn.label, timestamp: Date.now() }],
			}, {
				apiKey: "offline-test",
				onPayload(payload, resolved) {
					request = addAudioInput(runtime, resolved, payload);
					throw new Error("offline capture");
				},
			});
			await stream.result();
			if (provider === "google") {
				expect(request).toMatchObject({ contents: [{ role: "user", parts: [{ text: turn.label }, { inlineData: { mimeType: "audio/wav", data } }] }] });
			} else {
				expect(request).toMatchObject({ messages: [{ role: "user", content: [{ text: turn.label }, { type: "input_audio", input_audio: { format: "wav", data } }] }] });
			}
			expect(() => addAudioInput(runtime, { ...model, id: "other" }, {})).toThrow(/target/);
			expect(addAudioInput({}, model, {})).toEqual({});
			turn.finish();
			expect(addAudioInput(runtime, model, {})).toEqual({});
		});
	}
});
