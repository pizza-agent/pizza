# Desktop dictation

Building the desktop app requires CMake, a C++ compiler and libclang for
`whisper-rs`. On macOS install the Xcode command line tools and CMake
(`brew install cmake`). Run Cargo from `apps/desktop` so the package's
`.cargo/config.toml` applies. The Apple Silicon build enables Metal. Other
targets use CPU inference. Installed apps do not need these build tools.

Click the microphone or open Settings → Voice input. Downloading a model
enables it on this device for both the composer and the pet. The app stores
the selection, verified weights and resumable partial files under
`<app_local_data_dir>/voice/` (debug builds use `voice-dev/`). No recording is written there. Downloading
contacts Hugging Face. Local dictation passes decoded audio directly to Rust,
including when a workspace uses a remote gateway. The check mark transcribes to a draft. The send arrow submits the audio
to a native audio model or transcribes and sends text on other models.
The recording is only attached in memory for the current native audio turn.
Session history retains a duration label, without storing the waveform.
Custom models using OpenAI Chat Completions or Gemini generateContent can
set `audioInput: true` or `audioInput: false` in their models.json entry.

An existing agent `voice.provider` remains the default until a device choice
is saved. Selecting the configured agent sends recordings to the connected
agent for processing. Explicit OpenAI mode uses the device's OpenAI API key.
Deleting the selected local model requires setup again on next use.

## Verification

Run `cargo test` for offline checks. To exercise a real resumable download,
SHA-256 verification and inference with a 16 kHz mono float32 little-endian
speech clip, run the following from the desktop directory. The test uses
a temporary directory and downloads about 78 MB.

```sh
PIZZA_TEST_PCM=/path/to/speech.f32 cargo test voice::tests::tiny_smoke -- --ignored
```

For an interactive check, cancel setup before granting microphone access.
Then download a model, disconnect the network and dictate into both the
composer and pet. Check that text remains editable until sent. Delete the
active model and check that setup reopens without uploading audio.
