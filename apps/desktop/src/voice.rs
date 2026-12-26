//! Device-local dictation. No RPC or network fallback from local inference.
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::{
	fs,
	io::Write,
	path::{Path, PathBuf},
	sync::Mutex,
	time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State};
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

#[derive(Clone, Copy)]
struct Model {
	id: &'static str,
	size: u64,
	sha: &'static str,
}
const MODELS: [Model; 3] = [
	Model {
		id: "tiny",
		size: 77691713,
		sha: "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
	},
	Model {
		id: "base",
		size: 147951465,
		sha: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
	},
	Model {
		id: "small",
		size: 487601967,
		sha: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
	},
];
fn model(id: &str) -> Result<Model, String> {
	MODELS
		.into_iter()
		.find(|m| m.id == id)
		.ok_or_else(|| "Unknown voice model".into())
}
fn err(e: impl std::fmt::Display) -> String {
	e.to_string()
}
fn dir(app: &AppHandle) -> Result<PathBuf, String> {
	// Tauri dev and release share the production data directory on macOS.
	let folder = if cfg!(debug_assertions) {
		"voice-dev"
	} else {
		"voice"
	};
	let path = app.path().app_local_data_dir().map_err(err)?.join(folder);
	fs::create_dir_all(&path).map_err(err)?;
	Ok(path)
}
fn file(root: &Path, m: Model) -> PathBuf {
	root.join(format!("ggml-{}.bin", m.id))
}
fn length(path: &Path) -> u64 {
	path.metadata().map(|x| x.len()).unwrap_or(0)
}
fn configured() -> Option<String> {
	let v: Value = serde_json::from_slice(
		&fs::read(crate::bridge::agent_dir().ok()?.join("settings.json")).ok()?,
	)
	.ok()?;
	match v["voice"]["provider"].as_str()? {
		p @ ("cli" | "groq" | "openai-compatible") => Some(p.into()),
		_ => None,
	}
}
fn selection(root: &Path) -> Result<Option<String>, String> {
	match fs::read_to_string(root.join("selection")) {
		Ok(id) if id == "openai" && crate::bridge::read_api_key("openai").is_none() => Ok(None),
		Ok(id) => Ok(Some(id)),
		Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
			Ok(configured().map(|_| "configured".into()))
		}
		Err(e) => Err(err(e)),
	}
}
fn select(root: &Path, id: &str) -> Result<(), String> {
	let mut tmp = tempfile::NamedTempFile::new_in(root).map_err(err)?;
	tmp.write_all(id.as_bytes()).map_err(err)?;
	tmp.persist(root.join("selection")).map_err(err)?;
	Ok(())
}

#[derive(Default)]
struct Transfer {
	active: Option<&'static str>,
	cancel: Option<tokio::sync::oneshot::Sender<()>>,
	error: Option<String>,
}
#[derive(Default)]
pub struct Voice {
	transfer: Mutex<Transfer>,
	engine: Mutex<Option<(&'static str, WhisperContext, Instant)>>,
}

#[tauri::command]
pub fn voice_status(app: AppHandle, state: State<Voice>) -> Result<Value, String> {
	let root = dir(&app)?;
	let job = state.transfer.lock().map_err(err)?;
	let models = MODELS.map(|m| {
		let path = file(&root, m);
		json!({
			"id": m.id,
			"size": m.size,
			"installed": length(&path) == m.size,
			"received": length(&path.with_extension("part"))
		})
	});
	Ok(json!({
		"models": models,
		"selected": selection(&root)?,
		"configured": configured(),
		"active": job.active,
		"error": job.error
	}))
}

#[tauri::command]
pub fn voice_select(app: AppHandle, state: State<Voice>, id: String) -> Result<(), String> {
	let root = dir(&app)?;
	let mut job = state.transfer.lock().map_err(err)?;
	if job.active.is_some() {
		return Err("Download in progress".into());
	}
	match id.as_str() {
		"openai" => {
			if crate::bridge::read_api_key("openai").is_none() {
				return Err("Add an OpenAI API key in Settings first.".into());
			}
		}
		"configured" => {
			if configured().is_none() {
				return Err("Configure voice.provider in settings.json first.".into());
			}
		}
		_ => {
			let m = model(&id)?;
			if length(&file(&root, m)) != m.size {
				return Err("Download the model first".into());
			}
		}
	}
	select(&root, &id)?;
	job.error = None;
	Ok(())
}

#[tauri::command]
pub fn voice_delete(app: AppHandle, state: State<Voice>, id: String) -> Result<(), String> {
	let root = dir(&app)?;
	let path = file(&root, model(&id)?);
	let job = state.transfer.lock().map_err(err)?;
	// Retain the selected local ID when deleting its weights. This leaves
	// dictation unconfigured without opting back into a cloud provider.
	if job.active.is_some() {
		return Err("Model in use".into());
	}
	for p in [path.with_extension("part"), path] {
		if p.exists() {
			fs::remove_file(p).map_err(err)?;
		}
	}
	Ok(())
}

fn verify(m: Model, bytes: &[u8]) -> Result<(), String> {
	// Use the optimized implementation even for debug builds. Hash the
	// exact bytes passed to the decoder, including on a cold reload.
	let hash: String = digest(&SHA256, bytes)
		.as_ref()
		.iter()
		.map(|b| format!("{b:02x}"))
		.collect();
	if bytes.len() as u64 != m.size || hash != m.sha {
		return Err("Voice model checksum mismatch. Download again.".into());
	}
	Ok(())
}
fn model_url(m: Model) -> String {
	format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-{}.bin", m.id)
}

async fn download(root: &Path, m: Model) -> Result<(), String> {
	let path = file(root, m);
	let part = path.with_extension("part");
	let mut offset = length(&part);
	if offset > m.size {
		fs::remove_file(&part).map_err(err)?;
		offset = 0;
	}
	if offset < m.size {
		if fs2::available_space(root).map_err(err)? < m.size - offset {
			return Err("Not enough disk space".into());
		}
		let url = model_url(m);
		let client = reqwest::Client::builder()
			.read_timeout(Duration::from_secs(45))
			.build()
			.map_err(err)?;
		let mut request = client.get(url);
		if offset > 0 {
			request = request.header("Range", format!("bytes={offset}-"));
		}
		let mut response = request.send().await.map_err(|e| err(e.without_url()))?;
		match response.status().as_u16() {
			200 => offset = 0,
			206 if response
				.headers()
				.get("Content-Range")
				.and_then(|h| h.to_str().ok())
				== Some(format!("bytes {offset}-{}/{}", m.size - 1, m.size).as_str()) => {}
			_ => {
				return Err(format!(
					"Voice model download failed ({})",
					response.status()
				))
			}
		}
		let mut out = fs::OpenOptions::new()
			.create(true)
			.write(true)
			.truncate(offset == 0)
			.append(offset > 0)
			.open(&part)
			.map_err(err)?;
		while let Some(chunk) = response.chunk().await.map_err(|e| err(e.without_url()))? {
			offset += chunk.len() as u64;
			if offset > m.size {
				return Err("Unexpected model size".into());
			}
			out.write_all(&chunk).map_err(err)?;
		}
		out.sync_all().map_err(err)?;
	}
	if length(&part) != m.size {
		return Err("Download interrupted".into());
	}
	if let Err(e) = verify(m, &fs::read(&part).map_err(err)?) {
		fs::remove_file(&part).map_err(err)?;
		return Err(e);
	}
	fs::rename(part, path).map_err(err)?;
	select(root, m.id)
}

#[tauri::command]
pub fn voice_download(app: AppHandle, id: String) -> Result<(), String> {
	let m = model(&id)?;
	let root = dir(&app)?;
	let (tx, rx) = tokio::sync::oneshot::channel();
	{
		let state = app.state::<Voice>();
		let mut job = state.transfer.lock().map_err(err)?;
		if job.active.is_some() {
			return Err("Download in progress".into());
		}
		*job = Transfer {
			active: Some(m.id),
			cancel: Some(tx),
			error: None,
		};
	}
	tauri::async_runtime::spawn(async move {
		let error = tokio::select! {
			_ = rx => None,
			result = download(&root, m) => result.err(),
		};
		let state = app.state::<Voice>();
		let mut job = state.transfer.lock().unwrap();
		*job = Transfer {
			error,
			..Default::default()
		};
	});
	Ok(())
}

#[tauri::command]
pub fn voice_cancel(state: State<Voice>) {
	if let Some(tx) = state.transfer.lock().unwrap().cancel.take() {
		let _ = tx.send(());
	}
}

fn transcribe(ctx: &WhisperContext, audio: &[f32]) -> Result<String, String> {
	let mut state = ctx.create_state().map_err(err)?;
	let mut p = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
	p.set_language(None);
	p.set_print_progress(false);
	p.set_print_realtime(false);
	p.set_print_timestamps(false);
	p.set_print_special(false);
	p.set_no_context(true);
	p.set_suppress_nst(true);
	state.full(p, audio).map_err(err)?;
	let text: String = state.as_iter().map(|s| s.to_string()).collect();
	Ok(text.trim().into())
}

#[tauri::command]
pub async fn voice_local(
	app: AppHandle,
	request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
	let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
		return Err("Expected PCM".into());
	};
	if data.is_empty() || data.len() % 4 != 0 || data.len() > 300 * 16000 * 4 {
		return Err("Expected up to five minutes of mono PCM".into());
	}
	let samples: Vec<_> = data
		.chunks_exact(4)
		.map(|b| f32::from_le_bytes(b.try_into().unwrap()))
		.collect();
	run_local(app, Some(samples)).await
}

#[tauri::command]
pub async fn voice_warmup(app: AppHandle) -> Result<(), String> {
	run_local(app, None).await.map(|_| ())
}

// Both paths take the same worker lock. A very short recording waits for
// a pending load instead of starting a second copy of the model.
async fn run_local(app: AppHandle, audio: Option<Vec<f32>>) -> Result<String, String> {
	let started = Instant::now();
	let root = dir(&app)?;
	let m = model(&selection(&root)?.unwrap_or_default())?;
	let worker = app.clone();
	let (text, used) = tauri::async_runtime::spawn_blocking(move || {
		let state = worker.state::<Voice>();
		let mut cache = state.engine.lock().map_err(err)?;
		if cache.as_ref().map(|x| x.0) != Some(m.id) {
			*cache = None;
			let bytes = fs::read(file(&root, m)).map_err(err)?;
			verify(m, &bytes)?;
			let ctx = WhisperContext::new_from_buffer_with_params(
				&bytes,
				WhisperContextParameters::default(),
			)
			.or_else(|_| {
				let mut cpu = WhisperContextParameters::default();
				cpu.use_gpu(false);
				WhisperContext::new_from_buffer_with_params(&bytes, cpu)
			})
			.map_err(err)?;
			*cache = Some((m.id, ctx, Instant::now()));
		}
		let (_, ctx, last) = cache.as_mut().unwrap();
		let ready = started.elapsed();
		let result = match audio {
			Some(samples) => transcribe(ctx, &samples),
			None => Ok(String::new()),
		};
		log::debug!(
			"voice {} ready in {:?}, processing {:?}",
			m.id,
			ready,
			started.elapsed() - ready
		);
		*last = Instant::now();
		Ok::<_, String>((result, *last))
	})
	.await
	.map_err(err)??;
	tauri::async_runtime::spawn(async move {
		tokio::time::sleep(Duration::from_secs(300)).await;
		let state = app.state::<Voice>();
		// A running inference schedules its own idle timer.
		let Ok(mut cache) = state.engine.try_lock() else {
			return;
		};
		if cache.as_ref().is_some_and(|x| x.2 == used) {
			*cache = None;
		}
	});
	text
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn model_ids_and_weights_are_pinned() {
		assert!(model("../tiny").is_err());
		for m in MODELS {
			assert!(verify(m, b"bad").is_err());
			assert!(verify(Model { size: 3, ..m }, b"bad").is_err());
			assert_eq!(m.sha.len(), 64);
		}
	}

	#[test]
	fn missing_local_weights_do_not_change_provider() {
		let root = tempfile::tempdir().unwrap();
		select(root.path(), "openai").unwrap();
		select(root.path(), "base").unwrap();
		assert_eq!(selection(root.path()).unwrap().as_deref(), Some("base"));
	}

	#[tokio::test]
	#[ignore = "downloads the pinned Tiny model and requires PIZZA_TEST_PCM (16kHz mono f32le)"]
	async fn tiny_smoke() {
		let root = tempfile::tempdir().unwrap();
		let m = model("tiny").unwrap();
		whisper_rs::install_logging_hooks();
		let prefix = reqwest::Client::new()
			.get(model_url(m))
			.header("Range", "bytes=0-65535")
			.send()
			.await
			.unwrap()
			.error_for_status()
			.unwrap()
			.bytes()
			.await
			.unwrap();
		fs::write(
			file(root.path(), m).with_extension("part"),
			&prefix[..65536],
		)
		.unwrap();
		download(root.path(), m).await.unwrap();
		assert_eq!(selection(root.path()).unwrap().as_deref(), Some(m.id));
		let bytes = fs::read(file(root.path(), m)).unwrap();
		let ctx = WhisperContext::new_from_buffer_with_params(
			&bytes,
			WhisperContextParameters::default(),
		)
		.unwrap();
		let pcm = fs::read(std::env::var("PIZZA_TEST_PCM").unwrap()).unwrap();
		let samples: Vec<_> = pcm
			.chunks_exact(4)
			.map(|b| f32::from_le_bytes(b.try_into().unwrap()))
			.collect();
		let result = transcribe(&ctx, &samples).unwrap();
		println!("{result}");
		assert!(!result.is_empty());
	}
}
