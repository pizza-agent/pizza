//! Gateway channel client (Rust mirror of packages/gateway/channel-client.ts).
//!
//! Connects to the gateway's Unix socket and speaks the Layer-1 channel
//! protocol: attach to a workspace, forward Layer-0 RPC commands (response
//! correlated by id), enumerate workspaces, and receive the agent's event
//! stream. This is the building block for migrating the desktop bridge from
//! "spawn a sidecar per cwd" to "one gateway-owned agent, many channels".
//!
//! Kept self-contained (std::net + a reader thread, mirroring bridge.rs's
//! sidecar reader pattern) so it can be wired behind a new Tauri command
//! without touching the existing spawn path.
//!
//! NOTE: this module is the foundation; the live init_sidecar/rpc_command
//! rewrite + GUI smoke test is a separate step (see ADR in the PR thread).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

/// Combined `Read + Write` so a single trait object can carry both halves
/// (Rust forbids `dyn Read + Write` — only one non-auto trait per object).
trait ReadWrite: Read + Write {}
impl<T: Read + Write> ReadWrite for T {}

/// Default gateway socket path. On Unix: `~/.pizza/gateway.sock`. On Windows:
/// the named pipe `\\.\pipe\gateway` (mirrors the TS `gatewaySocketPath`).
/// Debug builds use a `-dev` socket: a `cargo tauri dev` instance would
/// otherwise share the installed app's gateway daemon, and identical version
/// numbers defeat the version-mismatch restart — leaving fresh dev code
/// talking to a stale production binary.
pub fn gateway_socket_path() -> Option<PathBuf> {
	socket_path_for(cfg!(debug_assertions))
}

fn socket_path_for(dev: bool) -> Option<PathBuf> {
	#[cfg(unix)]
	{
		let home = std::env::var("HOME").ok()?;
		let name = if dev {
			"gateway-dev.sock"
		} else {
			"gateway.sock"
		};
		Some(PathBuf::from(home).join(".pizza").join(name))
	}
	#[cfg(windows)]
	{
		Some(PathBuf::from(if dev {
			r"\\.\pipe\gateway-dev"
		} else {
			r"\\.\pipe\gateway"
		}))
	}
	#[cfg(not(any(unix, windows)))]
	{
		None
	}
}

/// One message delivered to the caller: either an id-routed RPC response, or
/// a fanned-out event for a workspace.
#[derive(Debug, Clone)]
pub enum ChannelMessage {
	/// A response to a command we sent (correlated by id).
	#[allow(dead_code)]
	Response { id: String, frame: Value },
	/// A fanned-out event from a workspace's agent.
	#[allow(dead_code)]
	Event {
		#[allow(dead_code)]
		workspace: String,
		frame: Value,
	},
	/// A list_result (response to list()).
	ListResult {
		#[allow(dead_code)]
		workspaces: Value,
	},
	/// An attach confirmation (carries the resolved cwd).
	AttachOk { workspace: String },
	/// A gateway-level error.
	Error(String),
	/// The reader thread hit EOF / the connection closed.
	Disconnected,
}

type PendingMap = Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>>;

/// Upper bound for a single channel write. A write only blocks when the
/// gateway stops draining its end of the socket/pipe; past this the
/// connection is considered dead instead of wedging the caller forever.
const WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// A channel connection to the gateway. Cheap to clone — the underlying socket
/// and reader thread are shared via Arc. Each clone is the same connection;
/// use one per desktop process (the gateway multiplexes many workspaces).
#[derive(Clone)]
pub struct GatewayChannel {
	write: Arc<Mutex<Box<dyn Write + Send>>>,
	pending: PendingMap,
	/// Inbox for non-response messages (events, attach_ok, list_result, error).
	inbox: Arc<Mutex<Vec<ChannelMessage>>>,
	/// Wakes `wait_inbox` and `drain_events_blocking` as soon as a message arrives.
	inbox_notify: Arc<Condvar>,
	/// False once the reader hit EOF or the connection was closed/corrupted.
	alive: Arc<AtomicBool>,
	/// Tears the connection down so the blocked reader thread exits (and the
	/// gateway sees the disconnect) instead of leaking a zombie subscriber.
	closer: Arc<dyn Fn() + Send + Sync>,
}

/// Interactive OAuth needs the same 17-minute budget as the web and Node RPC clients.
/// Long model calls need room beyond the agent's own five-minute deadline.
pub(crate) fn rpc_timeout(frame: &Value) -> std::time::Duration {
	std::time::Duration::from_secs(match frame.get("type").and_then(Value::as_str) {
		Some("compact") => 320,
		Some("mcp_command")
			if frame
				.get("args")
				.and_then(Value::as_array)
				.is_some_and(|args| {
					args.first().and_then(Value::as_str) == Some("server")
						&& args.get(1).and_then(Value::as_str) == Some("login")
				}) =>
		{
			17 * 60
		}
		_ => 60,
	})
}

impl GatewayChannel {
	/// Connect to the gateway socket/pipe. Spawns a background reader thread
	/// that parses JSONL and dispatches responses (by id) to pending waiters
	/// and everything else into the shared inbox.
	#[cfg(unix)]
	pub fn connect(socket_path: &PathBuf) -> Result<Self, String> {
		let stream = UnixStream::connect(socket_path).map_err(|e| {
			format!(
				"Failed to connect to gateway at {}: {}",
				socket_path.display(),
				e
			)
		})?;
		stream
			.set_nonblocking(false)
			.map_err(|e| format!("set_nonblocking failed: {e}"))?;
		stream
			.set_write_timeout(Some(WRITE_TIMEOUT))
			.map_err(|e| format!("set_write_timeout failed: {e}"))?;
		let write_stream = stream
			.try_clone()
			.map_err(|e| format!("clone stream: {e}"))?;
		let close_stream = stream
			.try_clone()
			.map_err(|e| format!("clone stream: {e}"))?;
		let write: Box<dyn Write + Send> = Box::new(write_stream);
		Self::from_streams(
			stream,
			write,
			Arc::new(move || {
				let _ = close_stream.shutdown(std::net::Shutdown::Both);
			}),
		)
	}

	/// Connect to the gateway named pipe (Windows). The pipe is opened for
	/// OVERLAPPED I/O (see `win_pipe`): with a synchronous handle Windows
	/// serializes every read and write on the shared file object, so the
	/// reader thread's pending `ReadFile` would block each `WriteFile` until
	/// the gateway sent something — a deadlock right after attach.
	#[cfg(windows)]
	pub fn connect(socket_path: &PathBuf) -> Result<Self, String> {
		let pipe_name = socket_path.to_string_lossy().to_string();
		let pipe = win_pipe::PipeStream::connect(&pipe_name, None, Some(WRITE_TIMEOUT))?;
		let write: Box<dyn Write + Send> = Box::new(pipe.clone());
		let closer = pipe.clone();
		Self::from_streams(pipe, write, Arc::new(move || closer.close()))
	}

	/// Build a channel from its read + write halves and spawn the shared
	/// reader thread. Platform-specific `connect` impls produce the halves;
	/// everything from here on (JSONL parsing, id-routed dispatch, EOF
	/// handling) is identical across Unix sockets and Windows named pipes.
	fn from_streams<R: Read + Send + 'static>(
		read: R,
		write: Box<dyn Write + Send>,
		closer: Arc<dyn Fn() + Send + Sync>,
	) -> Result<Self, String> {
		let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
		let inbox: Arc<Mutex<Vec<ChannelMessage>>> = Arc::new(Mutex::new(Vec::new()));
		let inbox_notify = Arc::new(Condvar::new());
		let alive = Arc::new(AtomicBool::new(true));

		let reader_pending = Arc::clone(&pending);
		let reader_inbox = Arc::clone(&inbox);
		let reader_notify = Arc::clone(&inbox_notify);
		let reader_alive = Arc::clone(&alive);
		thread::spawn(move || {
			let reader = BufReader::new(read);
			for line in reader.lines() {
				match line {
					Ok(line) => {
						let trimmed = line.trim();
						if trimmed.is_empty() || !trimmed.starts_with('{') {
							continue;
						}
						let parsed: Value = match serde_json::from_str(trimmed) {
							Ok(v) => v,
							Err(_) => continue,
						};
						Self::dispatch(&parsed, &reader_pending, &reader_inbox, &reader_notify);
					}
					Err(_) => {
						break;
					}
				}
			}
			// EOF: notify + release any waiters so they don't hang forever.
			reader_alive.store(false, Ordering::SeqCst);
			{
				reader_inbox
					.lock()
					.unwrap()
					.push(ChannelMessage::Disconnected);
				reader_notify.notify_all();
			}
			for (_, tx) in reader_pending.lock().unwrap().drain() {
				let _ = tx.send(json!({ "_disconnected": true }));
			}
		});

		Ok(Self {
			write: Arc::new(Mutex::new(write)),
			pending,
			inbox,
			inbox_notify,
			alive,
			closer,
		})
	}

	/// False once the connection is gone (EOF, closed, or a failed write left
	/// the JSONL framing in an unknown state). Callers must not reuse it.
	pub fn is_alive(&self) -> bool {
		self.alive.load(Ordering::SeqCst)
	}

	/// Close the connection. The reader thread then hits EOF/error, pushes
	/// `Disconnected` and releases pending waiters, so the bridge's normal
	/// disconnect path (evict + `sidecar_exit`) takes over.
	pub fn close(&self) {
		self.alive.store(false, Ordering::SeqCst);
		(self.closer)();
	}

	/// Route one parsed gateway message to its waiter (response) or the inbox.
	fn dispatch(
		parsed: &Value,
		pending: &PendingMap,
		inbox: &Arc<Mutex<Vec<ChannelMessage>>>,
		inbox_notify: &Arc<Condvar>,
	) {
		let etype = parsed.get("type").and_then(|t| t.as_str()).unwrap_or("");
		match etype {
			"rpc" => {
				let workspace = parsed
					.get("workspace")
					.and_then(|w| w.as_str())
					.unwrap_or("")
					.to_string();
				let frame = parsed.get("frame").cloned().unwrap_or(Value::Null);
				let id = frame
					.get("id")
					.and_then(|i| i.as_str())
					.map(|s| s.to_string());
				if let Some(id) = id {
					if let Some(tx) = pending.lock().unwrap().remove(&id) {
						let _ = tx.send(frame);
						return;
					}
				}
				// Not a pending response → it's a fanned-out event.
				inbox
					.lock()
					.unwrap()
					.push(ChannelMessage::Event { workspace, frame });
				inbox_notify.notify_all();
			}
			"attach_ok" => {
				let workspace = parsed
					.get("workspace")
					.and_then(|w| w.as_str())
					.unwrap_or("")
					.to_string();
				inbox
					.lock()
					.unwrap()
					.push(ChannelMessage::AttachOk { workspace });
				inbox_notify.notify_all();
			}
			"list_result" => {
				let workspaces = parsed
					.get("workspaces")
					.cloned()
					.unwrap_or(Value::Array(vec![]));
				inbox
					.lock()
					.unwrap()
					.push(ChannelMessage::ListResult { workspaces });
				inbox_notify.notify_all();
			}
			"channel_op_result" | "workspace_stop_result" => {
				// Channel-management replies are id-routed like rpc responses,
				// except the id sits at the envelope's top level (not in a frame).
				let id = parsed
					.get("id")
					.and_then(|i| i.as_str())
					.map(|s| s.to_string());
				if let Some(id) = id {
					if let Some(tx) = pending.lock().unwrap().remove(&id) {
						let _ = tx.send(parsed.clone());
						return;
					}
				}
			}
			"error" => {
				let message = parsed
					.get("message")
					.and_then(|m| m.as_str())
					.unwrap_or("gateway error")
					.to_string();
				inbox.lock().unwrap().push(ChannelMessage::Error(message));
				inbox_notify.notify_all();
			}
			_ => {}
		}
	}

	fn write_line(&self, obj: &Value) -> Result<(), String> {
		if !self.is_alive() {
			return Err("gateway connection closed".into());
		}
		let mut line = serde_json::to_string(obj).map_err(|e| e.to_string())?;
		line.push('\n');
		let mut stream = self.write.lock().map_err(|e| e.to_string())?;
		let result = stream
			.write_all(line.as_bytes())
			.and_then(|_| stream.flush());
		drop(stream);
		if let Err(e) = result {
			// A failed/timed-out write may have sent a partial line, so the
			// stream framing is unrecoverable: kill the connection.
			self.close();
			return Err(format!("gateway write failed: {e}"));
		}
		Ok(())
	}

	/// Attach to a workspace's event stream. Returns the resolved cwd.
	pub fn attach(&self, workspace: &str) -> Result<String, String> {
		self.write_line(&json!({ "type": "attach", "workspace": workspace }))?;
		self.wait_inbox(|msg| {
			matches!(
				msg,
				ChannelMessage::AttachOk { .. } | ChannelMessage::Error(_)
			)
		})
		.and_then(|msg| match msg {
			ChannelMessage::AttachOk { workspace } => Ok(workspace),
			ChannelMessage::Error(e) => Err(e),
			_ => Err("unexpected message".into()),
		})
	}

	/// Forward a Layer-0 RPC command to a workspace's agent and await the
	/// response (correlated by the command's id).
	pub fn rpc(&self, workspace: &str, frame: Value) -> Result<Value, String> {
		let id = frame
			.get("id")
			.and_then(|i| i.as_str())
			.ok_or_else(|| "rpc frame requires a string id".to_string())?
			.to_string();
		let (tx, rx) = mpsc::channel();
		self.pending.lock().unwrap().insert(id.clone(), tx);
		// The deadline covers the write too (bounded by WRITE_TIMEOUT).
		let deadline = std::time::Instant::now() + rpc_timeout(&frame);
		if let Err(e) =
			self.write_line(&json!({ "type": "rpc", "workspace": workspace, "frame": frame }))
		{
			self.pending.lock().unwrap().remove(&id);
			return Err(e);
		}
		let remaining = deadline.saturating_duration_since(std::time::Instant::now());
		match rx.recv_timeout(remaining) {
			Ok(value) => {
				if value.get("_disconnected").is_some() {
					return Err("gateway connection closed".into());
				}
				Ok(value)
			}
			Err(mpsc::RecvTimeoutError::Disconnected) => {
				self.pending.lock().unwrap().remove(&id);
				Err("gateway connection closed".into())
			}
			Err(mpsc::RecvTimeoutError::Timeout) => {
				self.pending.lock().unwrap().remove(&id);
				Err("rpc timed out waiting for response".into())
			}
		}
	}

	/// Enumerate known workspaces.
	#[allow(dead_code)]
	pub fn list(&self) -> Result<Value, String> {
		self.write_line(&json!({ "type": "list" }))?;
		self.wait_inbox(|msg| {
			matches!(
				msg,
				ChannelMessage::ListResult { .. } | ChannelMessage::Error(_)
			)
		})
		.and_then(|msg| match msg {
			ChannelMessage::ListResult { workspaces } => Ok(workspaces),
			ChannelMessage::Error(e) => Err(e),
			_ => Err("unexpected message".into()),
		})
	}

	/// Stop receiving events for a workspace on this connection.
	#[allow(dead_code)]
	pub fn detach(&self, workspace: &str) -> Result<(), String> {
		self.write_line(&json!({ "type": "detach", "workspace": workspace }))
	}

	/// Send a channel-management op (list/save/delete/set_enabled/test) and
	/// await the matching `channel_op_result`. Returns the `data` payload on
	/// `ok`, or the gateway's error string otherwise.
	pub fn channel_op(&self, request: Value) -> Result<Value, String> {
		self.control_op("channel_op", request)
	}

	pub fn stop_workspace(&self, workspace: &str) -> Result<(), String> {
		self.control_op("stop_workspace", json!({"workspace": workspace}))
			.map(|_| ())
	}

	fn control_op(&self, kind: &str, request: Value) -> Result<Value, String> {
		let mut obj = request
			.as_object()
			.cloned()
			.ok_or_else(|| "channel_op request must be an object".to_string())?;
		let id = obj
			.get("id")
			.and_then(|i| i.as_str())
			.map(|s| s.to_string())
			.unwrap_or_else(|| format!("cop_{}", uuid::Uuid::new_v4()));
		obj.insert("type".to_string(), Value::String(kind.to_string()));
		obj.insert("id".to_string(), Value::String(id.clone()));
		let (tx, rx) = mpsc::channel();
		self.pending.lock().unwrap().insert(id.clone(), tx);
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
		if let Err(e) = self.write_line(&Value::Object(obj)) {
			self.pending.lock().unwrap().remove(&id);
			return Err(e);
		}
		let remaining = deadline.saturating_duration_since(std::time::Instant::now());
		match rx.recv_timeout(remaining) {
			Ok(value) => {
				if value.get("_disconnected").is_some() {
					return Err("gateway connection closed".into());
				}
				if value.get("ok").and_then(|v| v.as_bool()) == Some(true) {
					return Ok(value.get("data").cloned().unwrap_or(Value::Null));
				}
				let err = value
					.get("error")
					.and_then(|e| e.as_str())
					.unwrap_or("channel op failed")
					.to_string();
				Err(err)
			}
			Err(mpsc::RecvTimeoutError::Disconnected) => {
				self.pending.lock().unwrap().remove(&id);
				Err("gateway connection closed".into())
			}
			Err(mpsc::RecvTimeoutError::Timeout) => {
				self.pending.lock().unwrap().remove(&id);
				Err("channel op timed out".into())
			}
		}
	}

	/// Drain only fanned-out **events** and the disconnect sentinel from the
	/// inbox. Control messages (AttachOk / ListResult / Error) are left in
	/// place so a concurrent `attach()`/`list()` via `wait_inbox` doesn't lose
	/// its reply to the drainer. Disconnect is also returned so the caller can
	/// detect a dead connection.
	#[allow(dead_code)]
	pub fn drain_events(&self) -> Vec<ChannelMessage> {
		let mut inbox = self.inbox.lock().unwrap();
		Self::take_events_locked(&mut inbox)
	}

	/// Block on the inbox condvar until at least one event or disconnect
	/// arrives, then drain and return all pending events. Eliminates the 50ms
	/// polling latency of `drain_events` + `sleep`.
	pub fn drain_events_blocking(&self) -> Vec<ChannelMessage> {
		let mut inbox = self.inbox.lock().unwrap();
		loop {
			let events = Self::take_events_locked(&mut inbox);
			if !events.is_empty() {
				return events;
			}
			if !self.is_alive() {
				return vec![ChannelMessage::Disconnected];
			}
			inbox = self.inbox_notify.wait(inbox).unwrap();
		}
	}

	fn take_events_locked(inbox: &mut Vec<ChannelMessage>) -> Vec<ChannelMessage> {
		let (events, rest): (Vec<ChannelMessage>, Vec<ChannelMessage>) =
			inbox.drain(..).partition(|m| {
				matches!(
					m,
					ChannelMessage::Event { .. } | ChannelMessage::Disconnected
				)
			});
		// Put control messages back so wait_inbox can still see them.
		inbox.extend(rest);
		events
	}

	/// Block until an inbox message matches `pred`, then return it.
	fn wait_inbox<F>(&self, pred: F) -> Result<ChannelMessage, String>
	where
		F: Fn(&ChannelMessage) -> bool,
	{
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
		let mut inbox = self.inbox.lock().unwrap();
		loop {
			if let Some(pos) = inbox.iter().position(|m| pred(m)) {
				return Ok(inbox.remove(pos));
			}
			if !self.is_alive() {
				return Err("gateway connection closed".into());
			}
			let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
				return Err("timed out waiting for gateway response".into());
			};
			if remaining.is_zero() {
				return Err("timed out waiting for gateway response".into());
			}
			let (guard, timeout_res) = self.inbox_notify.wait_timeout(inbox, remaining).unwrap();
			inbox = guard;
			if timeout_res.timed_out() {
				if let Some(pos) = inbox.iter().position(|m| pred(m)) {
					return Ok(inbox.remove(pos));
				}
				return Err("timed out waiting for gateway response".into());
			}
		}
	}
}

/// The socket of the gateway this desktop last connected to (set by
/// `ensure_gateway`; may be a foreign gateway it chose to reuse).
static ACTIVE_SOCKET: Mutex<Option<PathBuf>> = Mutex::new(None);

/// The gateway this desktop talks to: the one `ensure_gateway` settled on,
/// else the live owner of the agent dir, else the default socket.
pub fn current_gateway_socket() -> Option<PathBuf> {
	ACTIVE_SOCKET
		.lock()
		.ok()
		.and_then(|s| s.clone())
		.or_else(|| live_gateway_owner().map(|(socket, _)| socket))
		.or_else(gateway_socket_path)
}

/// The live gateway owning the agent dir, per `<agentDir>/gateway.lock`
/// (written by packages/gateway/gateway-lock.ts).
fn live_gateway_owner() -> Option<(PathBuf, crate::pid_lock::LockInfo)> {
	let info = crate::pid_lock::read_lock(&crate::pid_lock::agent_dir()?.join("gateway.lock"))?;
	let socket = PathBuf::from(info.str_field("socket")?);
	crate::pid_lock::owner_alive(&info).then_some((socket, info))
}

/// One gateway per agent dir: it alone runs the main agent, the scheduler
/// and the channel bots. When a live gateway on ANOTHER socket owns it (e.g.
/// the installed app's next to a dev build), release builds attach to it if
/// it runs our version — many windows, one main agent. Dev builds and
/// version mismatches take over instead: let busy agents finish, then stop
/// it so our own gateway can own the agent dir. Returns the socket to reuse.
fn reuse_foreign_gateway(own_socket: &PathBuf, expected_version: Option<&str>) -> Option<PathBuf> {
	let (owner_socket, owner) = live_gateway_owner()?;
	if &owner_socket == own_socket || !gateway_ready(&owner_socket) {
		return None;
	}
	if !cfg!(debug_assertions) {
		let compatible = match expected_version {
			None => true,
			Some(expected) => {
				query_gateway_status(&owner_socket).is_some_and(|s| s.version == expected)
			}
		};
		if compatible {
			crate::bridge::log_file(&format!(
				"ensure_gateway: reusing gateway at {} (pid {}) that owns the agent dir",
				owner_socket.display(),
				owner.pid
			));
			return Some(owner_socket);
		}
	}
	crate::bridge::log_file(&format!(
		"ensure_gateway: taking over the agent dir from gateway at {} (pid {})",
		owner_socket.display(),
		owner.pid
	));
	wait_for_idle_agents(&owner_socket, Duration::from_secs(30));
	let stopped = shutdown_gateway(&owner_socket);
	crate::bridge::log_file(&format!("ensure_gateway: takeover stopped={}", stopped));
	None
}

/// Wait (bounded) until no agent of the gateway at `socket_path` is mid-turn.
fn wait_for_idle_agents(socket_path: &PathBuf, timeout: Duration) {
	let deadline = std::time::Instant::now() + timeout;
	while busy_agent_count(socket_path).unwrap_or(0) > 0 && std::time::Instant::now() < deadline {
		std::thread::sleep(Duration::from_secs(1));
	}
}

/// Spawn (or reuse) the gateway daemon: `pizza --mode gateway`. Detached, like
/// the TS ensureGateway. Returns the socket of the gateway to connect to once
/// it responds to a ping — normally `socket_path`, but a compatible gateway
/// that already owns the agent dir on another socket is reused instead
/// (see `reuse_foreign_gateway`).
///
/// If `expected_version` is provided and a gateway is already running, its
/// reported version is compared: a mismatch (e.g. the user just upgraded and
/// the old daemon is still alive) triggers a graceful shutdown + fresh spawn
/// so upgrading requires no manual `pizza gateway restart`. Busy agents are
/// given up to 30s to finish their turn before the shutdown is sent.
pub fn ensure_gateway(
	socket_path: &PathBuf,
	pizza_cmd: (&str, &[String]),
	expected_version: Option<&str>,
) -> Result<PathBuf, String> {
	// The updater stops the gateway right before replacing the app bundle;
	// respawning it from the old binary would lock files on Windows.
	if crate::updater::is_installing() {
		return Err("Pizza is installing an update; the gateway will restart afterwards".into());
	}
	let socket = match reuse_foreign_gateway(socket_path, expected_version) {
		Some(owner_socket) => owner_socket,
		None => {
			ensure_own_gateway(socket_path, pizza_cmd, expected_version)?;
			socket_path.clone()
		}
	};
	if let Ok(mut active) = ACTIVE_SOCKET.lock() {
		*active = Some(socket.clone());
	}
	Ok(socket)
}

fn ensure_own_gateway(
	socket_path: &PathBuf,
	pizza_cmd: (&str, &[String]),
	expected_version: Option<&str>,
) -> Result<(), String> {
	use std::process::{Command, Stdio};
	// Fast path: probe an existing gateway.
	match probe_gateway(socket_path) {
		GatewayProbe::Ready => {
			// Version check: if the caller knows its version and the running
			// gateway reports a different one, it's a stale daemon from before
			// an upgrade — replace it.
			if let Some(expected) = expected_version {
				if let Some(status) = query_gateway_status(socket_path) {
					if status.version != expected {
						// Wait for busy agents to finish so we don't kill a mid-turn task.
						let drain_deadline =
							std::time::Instant::now() + std::time::Duration::from_secs(30);
						while status_has_busy_agents(&status)
							&& std::time::Instant::now() < drain_deadline
						{
							std::thread::sleep(std::time::Duration::from_secs(1));
						}
						if status_has_busy_agents(&status) {
							// Agents are STILL busy after the drain window.
							// Replacing the gateway now would kill mid-turn tasks;
							// keep the older daemon instead. Version skew is
							// harmless — the channel protocol is version-tolerant
							// and the next idle start will upgrade it.
							return Ok(());
						}
						// Graceful shutdown. If the gateway refuses to die, REUSE
						// it — force-unlinking a live gateway's socket orphans the
						// daemon (and its pooled agents) while a fresh gateway
						// spawns besides it; duplicate gateways then fight over
						// workspaces (observed: reconnect storms in the desktop).
						let stopped = shutdown_gateway(socket_path);
						if !stopped {
							return Ok(());
						}
						clean_stale_socket(socket_path);
						// Fall through to spawn a fresh gateway.
					} else {
						return Ok(());
					}
				} else {
					// Status query failed but ping succeeded — the gateway is
					// likely an old version that doesn't report `version` in
					// status. Try to replace it, but never force-unlink a live
					// socket (see the version-mismatch branch above).
					let stopped = shutdown_gateway(socket_path);
					if !stopped {
						return Ok(());
					}
					clean_stale_socket(socket_path);
				}
			} else {
				return Ok(());
			}
		}
		GatewayProbe::Busy => {
			// A listener exists but missed the 2s ping (e.g. busy fanning out
			// agent events). Re-probe briefly before deciding the daemon is gone:
			// spawning beside a live gateway is how duplicate daemons accumulate.
			let probe_deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
			while std::time::Instant::now() < probe_deadline {
				std::thread::sleep(std::time::Duration::from_millis(200));
				if gateway_ready(socket_path) {
					return Ok(());
				}
			}
		}
		GatewayProbe::Absent => {
			// No socket file or connection actively refused — nothing is
			// listening, so skip the 3s re-probe and spawn immediately.
		}
	}
	let env_pizza = std::env::var("PIZZA_BIN").ok();
	// Resolve the main agent directory so the gateway can pass --main to
	// sub-agents spawned for that cwd. The gateway itself does NOT run as
	// the main agent (no --main flag); it just needs to know the path.
	let main_dir = std::env::var("HOME")
		.or_else(|_| std::env::var("USERPROFILE"))
		.ok()
		.map(|h| {
			PathBuf::from(h)
				.join(".pizza")
				.join("main")
				.to_string_lossy()
				.to_string()
		});
	let (program, base_args): (String, Vec<String>) = if let Some(bin) = env_pizza {
		let parts: Vec<&str> = bin.split_whitespace().collect();
		let p = parts[0].to_string();
		let mut a: Vec<String> = parts[1..].iter().map(|s| s.to_string()).collect();
		a.extend(["--mode".to_string(), "gateway".to_string()]);
		if let Some(ref md) = main_dir {
			a.extend(["--main-dir".to_string(), md.clone()]);
		}
		(p, a)
	} else {
		(pizza_cmd.0.to_string(), {
			let mut v = pizza_cmd.1.to_vec();
			v.extend(["--mode".to_string(), "gateway".to_string()]);
			if let Some(ref md) = main_dir {
				v.extend(["--main-dir".to_string(), md.clone()]);
			}
			v
		})
	};
	let mut cmd = Command::new(&program);
	cmd.args(&base_args);
	cmd.envs(std::env::vars().filter(|(k, _)| k != "PIZZA_BIN"));
	cmd.env(
		"PIZZA_GATEWAY_SOCKET",
		socket_path.to_string_lossy().to_string(),
	);
	// A dev gateway lives only as long as the `tauri dev` GUI that spawned it;
	// a stray one would keep the main agent and bots from the installed app.
	if cfg!(debug_assertions) {
		cmd.env("PIZZA_GATEWAY_PARENT_PID", std::process::id().to_string());
	}
	cmd.stdin(Stdio::null());
	cmd.stdout(Stdio::null());
	cmd.stderr(Stdio::null());
	// Capture the daemon's output so a failed boot is diagnosable — the
	// process is detached, so nothing else retains it.
	let log_path = gateway_log_path(socket_path);
	if let Ok(file) = std::fs::OpenOptions::new()
		.create(true)
		.append(true)
		.open(&log_path)
	{
		if let Ok(out) = file.try_clone() {
			cmd.stdout(Stdio::from(out));
		}
		cmd.stderr(Stdio::from(file));
	}
	// On Windows, detach the child from this console so it survives exit.
	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt;
		// DETACHED_PROCESS = 0x00000008; CREATE_NEW_PROCESS_GROUP = 0x00000200.
		cmd.creation_flags(0x00000008 | 0x00000200);
	}
	let mut child = cmd
		.spawn()
		.map_err(|e| format!("Failed to spawn gateway: {e}"))?;
	// Wait for the socket/pipe to respond. Also watch the child: when the
	// daemon dies before binding (invalid code signature, missing module),
	// its exit status is far more useful than a bare timeout.
	let started = std::time::Instant::now();
	let deadline = started + std::time::Duration::from_secs(15);
	while std::time::Instant::now() < deadline {
		let poll = if started.elapsed() < Duration::from_secs(2) {
			Duration::from_millis(25)
		} else {
			Duration::from_millis(100)
		};
		std::thread::sleep(poll);
		if gateway_ready(socket_path) {
			// Run outside the gateway's JS event loop: an in-process timer
			// cannot recover a native spin or blocked event loop.
			// Child::kill targets only this child (no PID lookup/reuse); its
			// RPC children shut down on stdin EOF.
			let monitored_path = socket_path.clone();
			thread::spawn(move || {
				supervise_gateway_child(child, monitored_path, Duration::from_secs(5))
			});
			return Ok(());
		}
		match child.try_wait() {
			Ok(Some(status)) => {
				return Err(format!(
					"Gateway process exited before binding {} ({}). Daemon log: {}",
					socket_path.display(),
					describe_exit_status(status),
					log_path.display()
				));
			}
			Ok(None) => {}
			Err(e) => return Err(format!("Failed to monitor gateway process: {e}")),
		}
	}
	// Timed out but still alive — it may bind late and serve the next
	// ensure_gateway, so hand it to the supervisor rather than killing it.
	let monitored_path = socket_path.clone();
	thread::spawn(move || supervise_gateway_child(child, monitored_path, Duration::from_secs(5)));
	Err(format!(
		"Gateway failed to start within 15s (socket: {}). Daemon log: {}",
		socket_path.display(),
		log_path.display()
	))
}

/// Log file capturing a spawned gateway's stdout/stderr. Lives next to the
/// socket on Unix (`gateway.sock` → `gateway.log`); Windows named pipes have
/// no filesystem sibling, so it goes to the temp dir.
#[cfg(unix)]
fn gateway_log_path(socket_path: &PathBuf) -> PathBuf {
	socket_path.with_extension("log")
}

#[cfg(windows)]
fn gateway_log_path(_socket_path: &PathBuf) -> PathBuf {
	std::env::temp_dir().join("pizza-gateway.log")
}

/// Human-readable process exit for gateway boot errors. The signal case
/// matters most: a binary macOS refuses to run (e.g. an invalid adhoc code
/// signature on a Bun-compiled `pizza`) is SIGKILLed before it can print
/// anything, leaving the log empty.
#[cfg(any(unix, windows))]
fn describe_exit_status(status: std::process::ExitStatus) -> String {
	#[cfg(unix)]
	{
		use std::os::unix::process::ExitStatusExt;
		if let Some(sig) = status.signal() {
			let hint = if sig == 9 {
				" — SIGKILL on macOS often means an invalid code signature; run `codesign -v` on the binary"
			} else {
				""
			};
			return format!("terminated by signal {sig}{hint}");
		}
	}
	match status.code() {
		Some(code) => format!("exited with code {code}"),
		None => format!("{status}"),
	}
}

/// Supervise only the child we spawned. A replacement owning the socket
/// must not leave the displaced child and its agents running indefinitely.
fn supervise_gateway_child(mut child: std::process::Child, path: PathBuf, interval: Duration) {
	let mut misses = 0;
	loop {
		thread::sleep(interval);
		match child.try_wait() {
			Ok(Some(_)) | Err(_) => return,
			Ok(None) => {}
		}
		match query_gateway_status(&path) {
			Some(status) if status.pid.is_none() || status.pid == Some(child.id()) => {
				misses = 0;
				continue;
			}
			Some(_) => misses = 3, // Another gateway took the socket.
			None => misses += 1,
		}
		if misses >= 3 {
			log::error!(
				"Gateway PID {} is unresponsive or displaced; terminating it for reconnect",
				child.id()
			);
			let _ = child.kill();
			let _ = child.wait();
			return;
		}
	}
}

/// Parsed `status_result` from the gateway — just the fields we need for the
/// version check and busy-agent drain.
struct GatewayStatus {
	pid: Option<u32>,
	version: String,
	agents: Vec<bool>, // busy flags
}

/// Send `{"type":"status"}` to the gateway and return the raw parsed
/// `status_result` payload. Runs on a background thread with a 3s deadline so
/// a hung gateway can't stall the caller (same pattern as `ping_gateway`).
fn query_gateway_status_raw(socket_path: &PathBuf) -> Option<Value> {
	let path = socket_path.clone();
	let (tx, rx) = std::sync::mpsc::channel();
	thread::spawn(move || {
		let result = (|| -> Result<Value, String> {
			let mut stream = open_gateway_stream(&path)?;
			let payload =
				serde_json::to_string(&json!({ "type": "status" })).map_err(|e| e.to_string())?;
			stream
				.write_all(payload.as_bytes())
				.map_err(|e| e.to_string())?;
			stream.write_all(b"\n").map_err(|e| e.to_string())?;
			stream.flush().map_err(|e| e.to_string())?;
			let mut reader = BufReader::new(stream);
			let mut line = String::new();
			reader.read_line(&mut line).map_err(|e| e.to_string())?;
			let parsed: Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
			if parsed.get("type").and_then(|t| t.as_str()) != Some("status_result") {
				return Err("not a status_result".into());
			}
			Ok(parsed)
		})();
		let _ = tx.send(result);
	});
	match rx.recv_timeout(std::time::Duration::from_secs(3)) {
		Ok(Ok(status)) => Some(status),
		_ => None,
	}
}

/// Send `{"type":"status"}` to the gateway and parse the response. Returns
/// None if the gateway is unreachable or the response is malformed.
fn query_gateway_status(socket_path: &PathBuf) -> Option<GatewayStatus> {
	let parsed = query_gateway_status_raw(socket_path)?;
	let version = parsed
		.get("version")
		.and_then(|v| v.as_str())
		.unwrap_or("")
		.to_string();
	let agents = parsed
		.get("agents")
		.and_then(|a| a.as_array())
		.map(|arr| {
			arr.iter()
				.map(|a| a.get("busy").and_then(|b| b.as_bool()).unwrap_or(false))
				.collect()
		})
		.unwrap_or_default();
	let pid = parsed
		.get("pid")
		.and_then(|p| p.as_u64())
		.and_then(|p| u32::try_from(p).ok());
	Some(GatewayStatus {
		pid,
		version,
		agents,
	})
}

/// Recent delegation ledger entries from the gateway of the given socket
/// (newest first, as the gateway reports them). Empty when the gateway is
/// unreachable, running an older version without the ledger, or has no tells.
pub fn query_gateway_tells(socket_path: &PathBuf) -> Vec<Value> {
	let Some(parsed) = query_gateway_status_raw(socket_path) else {
		return Vec::new();
	};
	parsed
		.get("tells")
		.and_then(|t| t.as_array())
		.cloned()
		.unwrap_or_default()
}

/// Ask the gateway to cancel an active or queued delegation by `message_id`.
pub fn cancel_gateway_tell(socket_path: &PathBuf, message_id: &str) -> Result<Value, String> {
	let path = socket_path.clone();
	let msg_id = message_id.to_string();
	let (tx, rx) = std::sync::mpsc::channel();
	thread::spawn(move || {
		let result = (|| -> Result<Value, String> {
			let mut stream = open_gateway_stream(&path)?;
			let req_id = format!("cancel_{}", uuid::Uuid::new_v4());
			let payload = serde_json::to_string(&json!({
				"type": "cancel_tell",
				"id": req_id,
				"messageId": msg_id,
			}))
			.map_err(|e| e.to_string())?;
			stream
				.write_all(payload.as_bytes())
				.map_err(|e| e.to_string())?;
			stream.write_all(b"\n").map_err(|e| e.to_string())?;
			stream.flush().map_err(|e| e.to_string())?;
			let mut reader = BufReader::new(stream);
			let mut line = String::new();
			reader.read_line(&mut line).map_err(|e| e.to_string())?;
			let parsed: Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
			if parsed.get("type").and_then(|t| t.as_str()) != Some("cancel_tell_result") {
				return Err("unexpected gateway response".into());
			}
			if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
				let err = parsed
					.get("error")
					.and_then(|e| e.as_str())
					.unwrap_or("failed to cancel delegation")
					.to_string();
				return Err(err);
			}
			Ok(parsed.get("tell").cloned().unwrap_or(Value::Null))
		})();
		let _ = tx.send(result);
	});
	match rx.recv_timeout(std::time::Duration::from_secs(3)) {
		Ok(res) => res,
		Err(_) => Err("gateway did not respond in time".into()),
	}
}

/// True if any agent in the status is currently busy (mid-turn).
fn status_has_busy_agents(status: &GatewayStatus) -> bool {
	status.agents.iter().any(|&busy| busy)
}

/// Send `{"type":"shutdown"}` to the gateway and wait for it to stop.
/// Returns true if the gateway stopped within 10s.
fn shutdown_gateway(socket_path: &PathBuf) -> bool {
	// Send shutdown (best-effort — the gateway may close the connection
	// before replying, which is fine). We don't read the response.
	if let Ok(mut stream) = open_gateway_stream(socket_path) {
		let payload = serde_json::to_string(&json!({ "type": "shutdown" }));
		if let Ok(payload) = payload {
			let _ = stream.write_all(payload.as_bytes());
			let _ = stream.write_all(b"\n");
			let _ = stream.flush();
		}
	}
	// Wait for the socket to disappear (Unix) or ping to fail (all platforms).
	let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
	while std::time::Instant::now() < deadline {
		std::thread::sleep(std::time::Duration::from_millis(200));
		if !gateway_ready(socket_path) {
			return true;
		}
	}
	false
}

/// Number of gateway agents currently mid-turn. None when no gateway answers
/// (nothing to wait for).
pub fn busy_agent_count(socket_path: &PathBuf) -> Option<usize> {
	if !gateway_ready(socket_path) {
		return None;
	}
	query_gateway_status(socket_path).map(|s| s.agents.iter().filter(|&&busy| busy).count())
}

/// Gracefully stop the gateway daemon (and its pooled agents) if one is
/// running. Returns false when a live gateway refused to stop.
pub fn stop_gateway(socket_path: &PathBuf) -> bool {
	if !gateway_ready(socket_path) {
		return true;
	}
	let stopped = shutdown_gateway(socket_path);
	if stopped {
		clean_stale_socket(socket_path);
	}
	stopped
}

/// Remove a stale socket file (Unix only — Windows named pipes have no file).
fn clean_stale_socket(socket_path: &PathBuf) {
	#[cfg(unix)]
	{
		if socket_path.exists() {
			let _ = std::fs::remove_file(socket_path);
		}
	}
}

/// Result of probing the gateway socket before deciding whether to spawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GatewayProbe {
	/// Gateway answered ping.
	Ready,
	/// Socket/pipe does not exist or actively refused connection — definitely no live listener.
	Absent,
	/// A listener may exist but did not answer in time (e.g. busy fanning out events).
	Busy,
}

/// Probe the gateway socket distinguishing "definitely absent" from "maybe busy".
#[cfg(unix)]
fn probe_gateway(socket_path: &PathBuf) -> GatewayProbe {
	if !socket_path.exists() {
		return GatewayProbe::Absent;
	}
	let stream = match UnixStream::connect(socket_path) {
		Ok(s) => s,
		Err(e) => {
			return match e.kind() {
				std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => {
					GatewayProbe::Absent
				}
				_ => GatewayProbe::Busy,
			};
		}
	};
	if stream
		.set_read_timeout(Some(std::time::Duration::from_secs(2)))
		.is_err()
	{
		return GatewayProbe::Busy;
	}
	if stream
		.set_write_timeout(Some(std::time::Duration::from_secs(2)))
		.is_err()
	{
		return GatewayProbe::Busy;
	}
	let payload = match serde_json::to_string(&json!({ "type": "ping" })) {
		Ok(p) => p,
		Err(_) => return GatewayProbe::Busy,
	};
	let mut writer = match stream.try_clone() {
		Ok(w) => w,
		Err(_) => return GatewayProbe::Busy,
	};
	if let Err(e) = writer
		.write_all(payload.as_bytes())
		.and_then(|_| writer.write_all(b"\n"))
		.and_then(|_| writer.flush())
	{
		return match e.kind() {
			std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset => {
				GatewayProbe::Absent
			}
			_ => GatewayProbe::Busy,
		};
	}
	let mut reader = BufReader::new(stream);
	let mut line = String::new();
	match reader.read_line(&mut line) {
		Ok(0) => GatewayProbe::Absent, // Peer closed connection immediately without replying (exited/stale)
		Ok(_) => match serde_json::from_str::<Value>(line.trim()) {
			Ok(v) if v.get("type").and_then(|t| t.as_str()) == Some("pong") => GatewayProbe::Ready,
			_ => GatewayProbe::Busy,
		},
		Err(e) => match e.kind() {
			std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe => {
				GatewayProbe::Absent
			}
			_ => GatewayProbe::Busy,
		},
	}
}

#[cfg(windows)]
fn probe_gateway(socket_path: &PathBuf) -> GatewayProbe {
	let pipe_name = socket_path.to_string_lossy().to_string();
	let path = socket_path.clone();
	let (tx, rx) = std::sync::mpsc::channel();
	thread::spawn(move || {
		let outcome = match win_pipe::PipeStream::connect(
			&pipe_name,
			Some(Duration::from_secs(2)),
			Some(Duration::from_secs(2)),
		) {
			Ok(pipe) => match ping_with_stream(Box::new(pipe)) {
				Ok(true) => GatewayProbe::Ready,
				_ => GatewayProbe::Busy,
			},
			Err(e) if e.contains("os error 2)") || e.contains("NotFound") => GatewayProbe::Absent,
			Err(_) => GatewayProbe::Busy,
		};
		let _ = tx.send(outcome);
	});
	let _ = path;
	rx.recv_timeout(Duration::from_secs(2))
		.unwrap_or(GatewayProbe::Busy)
}

/// True if the gateway is listening and answers a ping. On Unix the socket
/// file must exist first (cheap stat); on Windows a named pipe has no
/// filesystem entry, so we probe by connecting directly.
#[cfg(unix)]
fn gateway_ready(socket_path: &PathBuf) -> bool {
	socket_path.exists() && ping_gateway(socket_path).unwrap_or(false)
}

#[cfg(windows)]
fn gateway_ready(socket_path: &PathBuf) -> bool {
	ping_gateway(socket_path).unwrap_or(false)
}

/// Ping the gateway; true if it answers pong. Runs the probe on a background
/// thread with a 2s deadline so a hung/nonexistent gateway can't stall the
/// caller (named-pipe reads have no portable per-op timeout on Windows, and
/// this keeps the Unix and Windows paths uniform).
fn ping_gateway(socket_path: &PathBuf) -> Result<bool, String> {
	let path = socket_path.clone();
	let (tx, rx) = std::sync::mpsc::channel();
	thread::spawn(move || {
		let result = open_gateway_stream(&path).and_then(ping_with_stream);
		let _ = tx.send(result);
	});
	match rx.recv_timeout(std::time::Duration::from_secs(2)) {
		Ok(Ok(pong)) => Ok(pong),
		// A connect/read error means "not ready yet" → not a hard failure.
		Ok(Err(_)) => Ok(false),
		// Timeout or sender dropped (thread panicked) → treat as not ready.
		Err(_) => Ok(false),
	}
}

/// Open a fresh read+write stream to the gateway for a ping. One connection
/// per probe; the long-lived channel uses `GatewayChannel::connect`.
#[cfg(unix)]
fn open_gateway_stream(socket_path: &PathBuf) -> Result<Box<dyn ReadWrite + Send>, String> {
	let stream = UnixStream::connect(socket_path).map_err(|e| e.to_string())?;
	stream
		.set_read_timeout(Some(std::time::Duration::from_secs(2)))
		.map_err(|e| e.to_string())?;
	Ok(Box::new(stream))
}

#[cfg(windows)]
fn open_gateway_stream(socket_path: &PathBuf) -> Result<Box<dyn ReadWrite + Send>, String> {
	let pipe_name = socket_path.to_string_lossy().to_string();
	let timeout = Some(Duration::from_secs(2));
	let pipe = win_pipe::PipeStream::connect(&pipe_name, timeout, timeout)?;
	Ok(Box::new(pipe))
}

/// Send `{"type":"ping"}` and check for a `pong` reply on a single stream.
fn ping_with_stream(mut stream: Box<dyn ReadWrite + Send>) -> Result<bool, String> {
	let payload = serde_json::to_string(&json!({ "type": "ping" })).map_err(|e| e.to_string())?;
	stream
		.write_all(payload.as_bytes())
		.map_err(|e| e.to_string())?;
	stream.write_all(b"\n").map_err(|e| e.to_string())?;
	stream.flush().map_err(|e| e.to_string())?;
	let mut reader = BufReader::new(stream);
	let mut line = String::new();
	reader.read_line(&mut line).map_err(|e| e.to_string())?;
	let parsed: Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
	Ok(parsed.get("type").and_then(|t| t.as_str()) == Some("pong"))
}

/// Windows named-pipe client using OVERLAPPED I/O.
///
/// Why not `std::fs::File` + `try_clone()`: a handle opened without
/// `FILE_FLAG_OVERLAPPED` is a synchronous file object, and the I/O manager
/// serializes all synchronous I/O on one file object. `try_clone`
/// (DuplicateHandle) shares that object, so the channel's reader thread —
/// parked in `ReadFile` waiting for gateway output — blocks every
/// `WriteFile` from the request side. After `attach_ok` the gateway has
/// nothing to say until it receives `get_state`, which can never be written:
/// a permanent deadlock (the desktop "starting…" hang).
///
/// With overlapped I/O each operation gets its own `OVERLAPPED` + event, so a
/// pending read and a write proceed independently. It also gives us real
/// per-operation timeouts (`CancelIoEx`) and a race-free `close()`.
#[cfg(windows)]
mod win_pipe {
	use std::io;
	use std::sync::atomic::{AtomicBool, Ordering};
	use std::sync::Arc;
	use std::time::{Duration, Instant};
	use windows_sys::Win32::Foundation::{
		CloseHandle, GetLastError, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED,
		ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED, GENERIC_READ, GENERIC_WRITE, HANDLE,
		INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
	};
	use windows_sys::Win32::Storage::FileSystem::{
		CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, FILE_SHARE_READ, FILE_SHARE_WRITE,
		OPEN_EXISTING,
	};
	use windows_sys::Win32::System::Pipes::WaitNamedPipeW;
	use windows_sys::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
	use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

	/// How often a blocked operation re-checks `closed` / its deadline.
	const POLL_SLICE_MS: u32 = 250;
	/// How long `connect` waits for a free instance of a busy pipe.
	const BUSY_WAIT: Duration = Duration::from_secs(2);

	struct OwnedHandle(HANDLE);
	// SAFETY: a Win32 HANDLE is a process-wide kernel object reference;
	// overlapped operations on it are thread-safe.
	unsafe impl Send for OwnedHandle {}
	unsafe impl Sync for OwnedHandle {}
	impl Drop for OwnedHandle {
		fn drop(&mut self) {
			unsafe { CloseHandle(self.0) };
		}
	}

	struct Inner {
		handle: OwnedHandle,
		closed: AtomicBool,
	}

	/// Cheap to clone; all clones share one pipe connection. The handle is
	/// closed when the last clone drops.
	#[derive(Clone)]
	pub struct PipeStream {
		inner: Arc<Inner>,
		read_timeout: Option<Duration>,
		write_timeout: Option<Duration>,
	}

	impl PipeStream {
		pub fn connect(
			pipe_name: &str,
			read_timeout: Option<Duration>,
			write_timeout: Option<Duration>,
		) -> Result<Self, String> {
			let wide: Vec<u16> = pipe_name.encode_utf16().chain(Some(0)).collect();
			let busy_deadline = Instant::now() + BUSY_WAIT;
			let handle = loop {
				let handle = unsafe {
					CreateFileW(
						wide.as_ptr(),
						GENERIC_READ | GENERIC_WRITE,
						FILE_SHARE_READ | FILE_SHARE_WRITE,
						std::ptr::null(),
						OPEN_EXISTING,
						FILE_FLAG_OVERLAPPED,
						0,
					)
				};
				if handle != INVALID_HANDLE_VALUE {
					break handle;
				}
				let err = io::Error::last_os_error();
				// Every server instance is momentarily taken (connection
				// burst): the gateway is alive. Treating this as "not
				// running" made ensure_gateway spawn a duplicate daemon.
				if err.raw_os_error() == Some(ERROR_PIPE_BUSY as i32)
					&& Instant::now() < busy_deadline
				{
					unsafe { WaitNamedPipeW(wide.as_ptr(), POLL_SLICE_MS) };
					continue;
				}
				return Err(format!(
					"Failed to connect to gateway pipe {}: {}",
					pipe_name, err
				));
			};
			Ok(Self {
				inner: Arc::new(Inner {
					handle: OwnedHandle(handle),
					closed: AtomicBool::new(false),
				}),
				read_timeout,
				write_timeout,
			})
		}

		/// Abort in-flight operations and make all future ones fail. Pending
		/// waits notice within one poll slice even if no I/O was in flight at
		/// the moment of the call.
		pub fn close(&self) {
			self.inner.closed.store(true, Ordering::SeqCst);
			unsafe { CancelIoEx(self.inner.handle.0, std::ptr::null()) };
		}

		/// Start one overlapped operation via `start` and block until it
		/// completes, times out, or the stream is closed. The OVERLAPPED and
		/// buffer stay alive until the kernel is done with them: after a
		/// cancel we still wait (bWait=TRUE) for the completion.
		fn overlapped_io(
			&self,
			timeout: Option<Duration>,
			start: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32,
		) -> io::Result<usize> {
			if self.inner.closed.load(Ordering::SeqCst) {
				return Err(io::Error::new(io::ErrorKind::NotConnected, "pipe closed"));
			}
			let handle = self.inner.handle.0;
			let event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
			if event == 0 {
				return Err(io::Error::last_os_error());
			}
			let event = OwnedHandle(event);
			let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
			ov.hEvent = event.0;
			if start(handle, &mut ov) == 0 {
				let err = unsafe { GetLastError() };
				if err != ERROR_IO_PENDING {
					return Err(io::Error::from_raw_os_error(err as i32));
				}
			}
			let deadline = timeout.map(|t| Instant::now() + t);
			let mut timed_out = false;
			loop {
				if unsafe { WaitForSingleObject(event.0, POLL_SLICE_MS) } == WAIT_OBJECT_0 {
					break;
				}
				let expired = deadline.is_some_and(|d| Instant::now() >= d);
				if expired || self.inner.closed.load(Ordering::SeqCst) {
					timed_out = expired;
					unsafe { CancelIoEx(handle, &ov) };
					break;
				}
			}
			let mut n: u32 = 0;
			if unsafe { GetOverlappedResult(handle, &ov, &mut n, 1) } == 0 {
				let err = unsafe { GetLastError() };
				return Err(match err {
					ERROR_OPERATION_ABORTED if timed_out => {
						io::Error::new(io::ErrorKind::TimedOut, "pipe operation timed out")
					}
					ERROR_OPERATION_ABORTED => {
						io::Error::new(io::ErrorKind::NotConnected, "pipe closed")
					}
					_ => io::Error::from_raw_os_error(err as i32),
				});
			}
			Ok(n as usize)
		}
	}

	impl io::Read for PipeStream {
		fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
			if buf.is_empty() {
				return Ok(0);
			}
			let len = buf.len().min(u32::MAX as usize) as u32;
			let ptr = buf.as_mut_ptr();
			match self.overlapped_io(self.read_timeout, |h, ov| unsafe {
				ReadFile(h, ptr, len, std::ptr::null_mut(), ov)
			}) {
				// The server closing its end is EOF, not an error.
				Err(e)
					if e.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32)
						|| e.raw_os_error() == Some(ERROR_PIPE_NOT_CONNECTED as i32) =>
				{
					Ok(0)
				}
				r => r,
			}
		}
	}

	impl io::Write for PipeStream {
		fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
			if buf.is_empty() {
				return Ok(0);
			}
			let len = buf.len().min(u32::MAX as usize) as u32;
			let ptr = buf.as_ptr();
			self.overlapped_io(self.write_timeout, |h, ov| unsafe {
				WriteFile(h, ptr, len, std::ptr::null_mut(), ov)
			})
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}
}

#[cfg(not(any(unix, windows)))]
mod _unsupported_stub {
	//! No gateway transport on this platform. Keeps the crate compiling.
	use super::*;
	impl GatewayChannel {
		pub fn connect(_socket_path: &PathBuf) -> Result<Self, String> {
			Err("gateway channel is not implemented on this platform".into())
		}
	}
	pub fn ensure_gateway(
		_socket_path: &PathBuf,
		_pizza_cmd: (&str, &[String]),
		_expected_version: Option<&str>,
	) -> Result<PathBuf, String> {
		Err("gateway channel is not implemented on this platform".into())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[cfg(unix)]
	#[test]
	fn supervisor_reaps_a_child_that_never_answers_health_checks() {
		let child = std::process::Command::new("/bin/sleep")
			.arg("60")
			.spawn()
			.unwrap();
		let pid = child.id();
		let path = std::env::temp_dir().join(format!("pizza-no-gateway-{pid}.sock"));
		let start = std::time::Instant::now();
		supervise_gateway_child(child, path, Duration::from_millis(10));
		assert!(start.elapsed() < Duration::from_secs(3));
		assert!(!std::process::Command::new("/bin/kill")
			.args(["-0", &pid.to_string()])
			.stderr(std::process::Stdio::null())
			.status()
			.unwrap()
			.success());
	}

	#[test]
	fn compaction_deadline_exceeds_agent_deadline_without_slowing_regular_rpc() {
		assert!(rpc_timeout(&json!({"type": "compact"})) > std::time::Duration::from_secs(310));
		assert_eq!(
			rpc_timeout(&json!({"type": "get_state"})),
			std::time::Duration::from_secs(60)
		);
	}

	#[test]
	fn oauth_deadline_allows_interactive_login_without_slowing_other_mcp_commands() {
		assert_eq!(
			rpc_timeout(&json!({"type":"mcp_command","args":["server","login","gmail"]})),
			std::time::Duration::from_secs(17 * 60)
		);
		for args in [
			json!(["server", "list"]),
			json!(["server", "login-answer", "url"]),
			json!(["server", "login-cancel"]),
			json!(["gmail", "get_profile"]),
			json!([]),
			json!(null),
		] {
			assert_eq!(
				rpc_timeout(&json!({"type":"mcp_command","args":args})),
				std::time::Duration::from_secs(60)
			);
		}
	}

	#[test]
	fn dispatch_routes_response_by_id_and_events_to_inbox() {
		let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
		let inbox: Arc<Mutex<Vec<ChannelMessage>>> = Arc::new(Mutex::new(Vec::new()));
		let notify = Arc::new(Condvar::new());
		let (tx1, rx1) = mpsc::channel();
		pending.lock().unwrap().insert("req_1".to_string(), tx1);

		// A response with id req_1 → delivers via channel, NOT the inbox.
		GatewayChannel::dispatch(
			&json!({ "type": "rpc", "workspace": "/x", "frame": { "id": "req_1", "type": "response" } }),
			&pending,
			&inbox,
			&notify,
		);
		assert!(rx1.try_recv().is_ok());
		assert!(inbox.lock().unwrap().is_empty());

		// Workspace stop acknowledgements use the same id-routed control path.
		let (tx2, rx2) = mpsc::channel();
		pending.lock().unwrap().insert("req_1".to_string(), tx2);
		GatewayChannel::dispatch(
			&json!({"type":"workspace_stop_result","id":"req_1","ok":true}),
			&pending,
			&inbox,
			&notify,
		);
		assert_eq!(
			rx2.try_recv()
				.ok()
				.and_then(|v| v.get("ok").and_then(Value::as_bool)),
			Some(true)
		);

		// An event (no matching id) → inbox.
		GatewayChannel::dispatch(
			&json!({ "type": "rpc", "workspace": "/x", "frame": { "type": "AGENT_MESSAGE" } }),
			&pending,
			&inbox,
			&notify,
		);
		assert!(matches!(
			inbox.lock().unwrap().last(),
			Some(ChannelMessage::Event { .. })
		));

		// attach_ok / list_result / error → inbox.
		GatewayChannel::dispatch(
			&json!({ "type": "attach_ok", "workspace": "/x" }),
			&pending,
			&inbox,
			&notify,
		);
		GatewayChannel::dispatch(
			&json!({ "type": "error", "message": "boom" }),
			&pending,
			&inbox,
			&notify,
		);
		assert!(inbox
			.lock()
			.unwrap()
			.iter()
			.any(|m| matches!(m, ChannelMessage::AttachOk { .. })));
		assert!(inbox
			.lock()
			.unwrap()
			.iter()
			.any(|m| matches!(m, ChannelMessage::Error(_))));
	}

	#[cfg(unix)]
	mod live_tests {
		use super::*;
		use std::os::unix::net::UnixListener;
		use std::path::PathBuf;
		use std::thread;

		fn tmp_sock() -> PathBuf {
			static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
			let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
			let p = std::env::temp_dir().join(format!(
				"pizza-gw-test-{}-{}-{}.sock",
				std::process::id(),
				seq,
				random_u32()
			));
			let _ = std::fs::remove_file(&p);
			p
		}

		fn random_u32() -> u32 {
			use std::time::SystemTime;
			let dur = SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.unwrap();
			dur.subsec_nanos().wrapping_mul(2654435761)
		}

		/// A scripted step: optionally wait for one incoming line, then send a reply.
		struct Step {
			consume_input: bool,
			reply: String,
		}

		/// A fake gateway: accept one connection, then play a scripted conversation.
		fn spawn_fake_server(sock: PathBuf, script: Vec<Step>) {
			thread::spawn(move || {
				let listener = match UnixListener::bind(&sock) {
					Ok(l) => l,
					Err(_) => return,
				};
				let (mut stream, _) = match listener.accept() {
					Ok(s) => s,
					Err(_) => return,
				};
				let reader = BufReader::new(stream.try_clone().unwrap());
				let mut lines = reader.lines();
				for step in script {
					if step.consume_input {
						let _ = lines.next();
					}
					let _ = writeln!(stream, "{}", step.reply);
					let _ = stream.flush();
				}
				thread::sleep(std::time::Duration::from_millis(200));
			});
			thread::sleep(std::time::Duration::from_millis(50));
		}

		#[test]
		fn connect_attach_rpc_and_event_over_real_socket() {
			let sock = tmp_sock();
			// Script: reply to attach with attach_ok, to rpc with an id-matched
			// response, then push a fanned-out event.
			spawn_fake_server(
				sock.clone(),
				vec![
					Step { consume_input: true, reply: r#"{"type":"attach_ok","workspace":"/proj"}"#.to_string() },
					Step { consume_input: true, reply: r#"{"type":"rpc","workspace":"/proj","frame":{"id":"r1","type":"response","command":"get_state","success":true}}"#.to_string() },
					Step { consume_input: false, reply: r#"{"type":"rpc","workspace":"/proj","frame":{"type":"AGENT_MESSAGE","text":"hi"}}"#.to_string() },
				],
			);

			let client = GatewayChannel::connect(&sock).expect("connect");
			let cwd = client.attach("/proj").expect("attach");
			assert_eq!(cwd, "/proj");

			let resp = client
				.rpc("/proj", json!({ "id": "r1", "type": "get_state" }))
				.expect("rpc");
			assert_eq!(resp.get("id").and_then(|v| v.as_str()), Some("r1"));
			assert_eq!(resp.get("type").and_then(|v| v.as_str()), Some("response"));

			// The event should land in the inbox.
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
			let mut got_event = false;
			while std::time::Instant::now() < deadline {
				let drained = client.drain_events();
				if drained
					.iter()
					.any(|m| matches!(m, ChannelMessage::Event { frame, .. } if frame.get("type").and_then(|v| v.as_str()) == Some("AGENT_MESSAGE")))
				{
					got_event = true;
					break;
				}
				std::thread::sleep(std::time::Duration::from_millis(20));
			}
			assert!(got_event, "fan-out event should reach the inbox");
		}

		#[test]
		fn close_releases_reader_and_rejects_further_rpc() {
			let sock = tmp_sock();
			// A gateway that accepts but never answers.
			let listener = UnixListener::bind(&sock).expect("bind");
			thread::spawn(move || {
				let _conn = listener.accept();
				thread::sleep(std::time::Duration::from_secs(5));
			});

			let client = GatewayChannel::connect(&sock).expect("connect");
			assert!(client.is_alive());
			client.close();
			assert!(!client.is_alive());

			let started = std::time::Instant::now();
			assert!(client
				.rpc("/proj", json!({ "id": "r1", "type": "get_state" }))
				.is_err());
			assert!(started.elapsed() < std::time::Duration::from_secs(1));

			// The reader thread must observe the shutdown and report it.
			let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
			let mut disconnected = false;
			while !disconnected && std::time::Instant::now() < deadline {
				disconnected = client
					.drain_events()
					.iter()
					.any(|m| matches!(m, ChannelMessage::Disconnected));
				std::thread::sleep(std::time::Duration::from_millis(20));
			}
			assert!(disconnected, "reader should exit after close()");
		}

		#[test]
		fn connect_error_on_missing_socket() {
			let sock = tmp_sock();
			assert!(GatewayChannel::connect(&sock).is_err());
		}

		#[test]
		fn probe_gateway_reports_absent_immediately_for_missing_or_stale_socket() {
			let missing = tmp_sock();
			let start = std::time::Instant::now();
			assert_eq!(probe_gateway(&missing), GatewayProbe::Absent);
			assert!(
				start.elapsed() < Duration::from_millis(200),
				"missing socket probe must not stall"
			);

			// Bind and drop a listener so a stale socket file remains on disk.
			let stale = tmp_sock();
			{
				let _listener = UnixListener::bind(&stale).expect("bind stale");
			}
			let start = std::time::Instant::now();
			assert_eq!(probe_gateway(&stale), GatewayProbe::Absent);
			assert!(
				start.elapsed() < Duration::from_millis(200),
				"stale socket probe must return Absent immediately"
			);
			let _ = std::fs::remove_file(&stale);
		}

		#[test]
		fn drain_events_blocking_wakes_immediately_on_event_and_eof() {
			let sock = tmp_sock();
			let listener = UnixListener::bind(&sock).expect("bind");
			thread::spawn(move || {
				let (mut stream, _) = listener.accept().expect("accept");
				thread::sleep(Duration::from_millis(30));
				let evt = json!({
					"type": "rpc",
					"workspace": "/proj",
					"frame": { "type": "AGENT_MESSAGE_CHUNK", "delta": "hi" }
				});
				writeln!(stream, "{evt}").unwrap();
				stream.flush().unwrap();
				thread::sleep(Duration::from_millis(30));
			});

			let client = GatewayChannel::connect(&sock).expect("connect");
			let started = std::time::Instant::now();
			let batch = client.drain_events_blocking();
			assert!(
				batch.iter().any(
					|m| matches!(m, ChannelMessage::Event { frame, .. } if frame["type"] == "AGENT_MESSAGE_CHUNK")
				),
				"expected streamed event"
			);
			assert!(
				started.elapsed() < Duration::from_millis(500),
				"condvar wakeup should be prompt"
			);

			let mut saw_disconnect = batch
				.iter()
				.any(|m| matches!(m, ChannelMessage::Disconnected));
			while !saw_disconnect {
				saw_disconnect = client
					.drain_events_blocking()
					.iter()
					.any(|m| matches!(m, ChannelMessage::Disconnected));
			}
			assert!(saw_disconnect);
			let _ = std::fs::remove_file(&sock);
		}
	}

	/// Named-pipe tests for the Windows transport. The regression they guard
	/// against is a deadlock (a write queued behind the reader's pending
	/// read), so every client-side step runs under `within_deadline`: a
	/// regression must FAIL, not hang CI.
	#[cfg(windows)]
	mod windows_live_tests {
		use super::*;
		use std::fs::File;
		use std::os::windows::io::{FromRawHandle, RawHandle};
		use std::sync::atomic::AtomicUsize;
		use std::sync::mpsc;
		use std::time::Instant;
		use windows_sys::Win32::Foundation::{
			GetLastError, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE,
		};
		use windows_sys::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
		use windows_sys::Win32::System::Pipes::{
			ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
		};

		const TEST_DEADLINE: Duration = Duration::from_secs(10);

		fn unique_pipe_name() -> String {
			static N: AtomicUsize = AtomicUsize::new(0);
			format!(
				r"\\.\pipe\pizza-gw-test-{}-{}",
				std::process::id(),
				N.fetch_add(1, Ordering::SeqCst)
			)
		}

		/// Create the server end now (so the client can connect right
		/// away), then run `serve` with the connected pipe on a thread. The
		/// server side uses plain synchronous I/O from a single thread,
		/// like a well-behaved gateway would.
		fn spawn_pipe_server(name: &str, buf_size: u32, serve: impl FnOnce(File) + Send + 'static) {
			let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
			let handle = unsafe {
				CreateNamedPipeW(
					wide.as_ptr(),
					PIPE_ACCESS_DUPLEX,
					PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
					1,
					buf_size,
					buf_size,
					0,
					std::ptr::null(),
				)
			};
			assert_ne!(handle, INVALID_HANDLE_VALUE, "CreateNamedPipeW failed");
			thread::spawn(move || {
				let ok = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
				if ok == 0 && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED {
					return;
				}
				serve(unsafe { File::from_raw_handle(handle as RawHandle) });
			});
		}

		fn within_deadline<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
			let (tx, rx) = mpsc::channel();
			thread::spawn(move || {
				let _ = tx.send(f());
			});
			match rx.recv_timeout(TEST_DEADLINE) {
				Ok(v) => v,
				Err(mpsc::RecvTimeoutError::Timeout) => {
					panic!("pipe I/O did not complete within {TEST_DEADLINE:?} (deadlock?)")
				}
				Err(mpsc::RecvTimeoutError::Disconnected) => panic!("test body panicked"),
			}
		}

		fn read_line(reader: &mut BufReader<File>) -> String {
			let mut line = String::new();
			reader.read_line(&mut line).expect("server read");
			line
		}

		/// The root cause, at the transport level: a write must go through
		/// while another thread is parked in a read on the same connection.
		#[test]
		fn write_proceeds_while_read_is_pending() {
			let name = unique_pipe_name();
			spawn_pipe_server(&name, 4096, |file| {
				let mut writer = file.try_clone().unwrap();
				let mut reader = BufReader::new(file);
				let line = read_line(&mut reader);
				writer.write_all(format!("echo:{line}").as_bytes()).unwrap();
				thread::sleep(Duration::from_secs(1));
			});
			let pipe = win_pipe::PipeStream::connect(&name, None, None).expect("connect");
			let mut read_half = pipe.clone();
			let reader = thread::spawn(move || {
				let mut line = String::new();
				BufReader::new(&mut read_half)
					.read_line(&mut line)
					.map(|_| line)
			});
			// Let the reader park in ReadFile before writing.
			thread::sleep(Duration::from_millis(200));
			let echoed = within_deadline(move || {
				let mut w = pipe;
				w.write_all(b"hello\n").expect("write");
				reader.join().unwrap().expect("read")
			});
			assert_eq!(echoed, "echo:hello\n");
		}

		/// The original symptom end-to-end: attach_ok arrives, the gateway
		/// then stays silent until it receives get_state.
		#[test]
		fn rpc_after_attach_does_not_deadlock() {
			let name = unique_pipe_name();
			spawn_pipe_server(&name, 4096, |file| {
				let mut writer = file.try_clone().unwrap();
				let mut reader = BufReader::new(file);
				assert!(read_line(&mut reader).contains(r#""type":"attach""#));
				writeln!(writer, r#"{{"type":"attach_ok","workspace":"/proj"}}"#).unwrap();
				let rpc: Value = serde_json::from_str(&read_line(&mut reader)).unwrap();
				let id = rpc["frame"]["id"].as_str().unwrap().to_string();
				writeln!(
					writer,
					"{}",
					json!({ "type": "rpc", "workspace": "/proj",
						"frame": { "id": id, "type": "response", "command": "get_state", "success": true } })
				)
				.unwrap();
				thread::sleep(Duration::from_secs(1));
			});
			let path = PathBuf::from(&name);
			let resp = within_deadline(move || {
				let client = GatewayChannel::connect(&path).expect("connect");
				assert_eq!(client.attach("/proj").expect("attach"), "/proj");
				// Make sure the reader is parked in ReadFile again.
				thread::sleep(Duration::from_millis(200));
				client.rpc("/proj", json!({ "id": "r1", "type": "get_state" }))
			})
			.expect("rpc");
			assert_eq!(resp["id"], "r1");
			assert_eq!(resp["type"], "response");
		}

		#[test]
		fn write_times_out_when_server_stops_reading() {
			let name = unique_pipe_name();
			spawn_pipe_server(&name, 4096, |_file| thread::sleep(Duration::from_secs(5)));
			let timeout = Duration::from_millis(300);
			let pipe = win_pipe::PipeStream::connect(&name, None, Some(timeout)).expect("connect");
			let (err, elapsed) = within_deadline(move || {
				let started = Instant::now();
				let mut w = pipe;
				let err = w
					.write_all(&vec![b'x'; 1 << 20])
					.expect_err("write must time out");
				(err, started.elapsed())
			});
			assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
			assert!(elapsed < Duration::from_secs(5), "took {elapsed:?}");
		}

		#[test]
		fn read_times_out_when_server_is_silent() {
			let name = unique_pipe_name();
			spawn_pipe_server(&name, 4096, |_file| thread::sleep(Duration::from_secs(5)));
			let timeout = Some(Duration::from_millis(300));
			let pipe = win_pipe::PipeStream::connect(&name, timeout, None).expect("connect");
			let err = within_deadline(move || {
				let mut r = pipe;
				r.read(&mut [0u8; 16]).expect_err("read must time out")
			});
			assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
		}

		#[test]
		fn close_unblocks_pending_read_and_rejects_further_io() {
			let name = unique_pipe_name();
			spawn_pipe_server(&name, 4096, |_file| thread::sleep(Duration::from_secs(5)));
			let pipe = win_pipe::PipeStream::connect(&name, None, None).expect("connect");
			let mut read_half = pipe.clone();
			let reader = thread::spawn(move || read_half.read(&mut [0u8; 16]));
			thread::sleep(Duration::from_millis(200));
			pipe.close();
			let result = within_deadline(move || reader.join().unwrap());
			assert_eq!(
				result.expect_err("read must fail").kind(),
				std::io::ErrorKind::NotConnected
			);
			let mut w = pipe;
			assert!(w.write(b"x").is_err());
		}

		#[test]
		fn server_disconnect_is_reported_as_disconnected() {
			let name = unique_pipe_name();
			spawn_pipe_server(&name, 4096, |file| {
				thread::sleep(Duration::from_millis(200));
				drop(file);
			});
			let client = GatewayChannel::connect(&PathBuf::from(&name)).expect("connect");
			let client_for_wait = client.clone();
			within_deadline(move || loop {
				if client_for_wait
					.drain_events()
					.iter()
					.any(|m| matches!(m, ChannelMessage::Disconnected))
				{
					break;
				}
				thread::sleep(Duration::from_millis(20));
			});
			assert!(!client.is_alive());
		}

		#[test]
		fn channel_close_releases_reader_and_rejects_rpc() {
			let name = unique_pipe_name();
			spawn_pipe_server(&name, 4096, |_file| thread::sleep(Duration::from_secs(5)));
			let client = GatewayChannel::connect(&PathBuf::from(&name)).expect("connect");
			thread::sleep(Duration::from_millis(200));
			client.close();
			assert!(!client.is_alive());
			let c = client.clone();
			within_deadline(move || {
				assert!(c
					.rpc("/proj", json!({ "id": "r1", "type": "get_state" }))
					.is_err());
				while !c
					.drain_events()
					.iter()
					.any(|m| matches!(m, ChannelMessage::Disconnected))
				{
					thread::sleep(Duration::from_millis(20));
				}
			});
		}
	}
}
