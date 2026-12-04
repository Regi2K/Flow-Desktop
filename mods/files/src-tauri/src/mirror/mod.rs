//! Mirror: watch what Flow is playing on a phone or another computer on the same network.
//!
//! Ported from YtWrap's `StreamHost`. This side is only the **signalling** server: it serves the
//! viewer page over HTTP and relays WebRTC negotiation between viewers (WebSocket) and Flow's own
//! window (Tauri events and commands). The media never passes through here; the window captures
//! the playing `<video>`/`<audio>` element and sends it to each viewer straight over WebRTC (see
//! `src/lib/mirror/streamer.ts`).
//!
//! The listening socket exists only while mirroring is on. Turning it off closes the port and
//! drops every viewer. It is off at every start.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Bytes, Message};

/// Where the window's streamer listens (the main window only).
pub const PAGE_EVENT: &str = "mirror://page";
/// Sent to the main window whenever the status changes.
pub const STATUS_EVENT: &str = "mirror://status";

const MAX_VIEWERS: usize = 8;
const MAX_FRAME: usize = 1 << 20;
const MAX_HEAD: usize = 8192;
const CONFIG_FILE: &str = "mirror.json";
const VIEWER_HTML: &str = include_str!("../../resources/mirror_viewer.html");

/// Stored in `mirror.json` next to the databases.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub port: u16,
    /// Allow other devices (false: this computer only).
    pub lan: bool,
    /// The viewer link must carry `?k=<token>`.
    pub require_token: bool,
    pub token: String,
    /// Cap on the picture height when the viewer picks "auto" (0: as it is).
    pub max_height: u32,
    /// Frame-rate cap for the encoder.
    pub fps: u32,
    /// `None`: H.264 when the GPU is on (phones decode it in hardware), VP8 when it is off.
    pub h264: Option<bool>,
    /// Silence Flow on this computer while viewers listen (they still hear it).
    pub mute_host: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            port: 45600,
            lan: true,
            require_token: true,
            token: new_token(),
            max_height: 720,
            fps: 30,
            h264: None,
            mute_host: false,
        }
    }
}

fn new_token() -> String {
    hex::encode(crate::sync2::sealed::random_bytes::<6>())
}

/// What Settings shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub running: bool,
    pub port: u16,
    pub viewers: usize,
    pub lan: bool,
    pub require_token: bool,
    pub max_height: u32,
    pub fps: u32,
    /// "auto", "h264" or "vp8".
    pub codec: String,
    pub mute_host: bool,
    /// Links to open on the other device (the first one is the best guess).
    pub links: Vec<String>,
}

struct Viewer {
    tx: mpsc::UnboundedSender<Message>,
    /// Messages queued for a stalled viewer: droppable ones are skipped instead of piling up.
    backlog: Arc<AtomicU64>,
    quality: u32,
}

struct Running {
    port: u16,
    stop: watch::Sender<bool>,
}

struct Inner {
    app: AppHandle,
    file: PathBuf,
    config: Mutex<Config>,
    running: Mutex<Option<Running>>,
    viewers: Mutex<HashMap<String, Viewer>>,
    last_state: Mutex<Option<String>>,
    /// The current cover: (id, the `art` message), kept apart from the 1 Hz state so it is sent once.
    last_art: Mutex<Option<(String, String)>>,
    /// The same for the song's lyrics.
    last_lyrics: Mutex<Option<(String, String)>>,
    seq: AtomicU64,
}

#[derive(Clone)]
pub struct MirrorHost {
    inner: Arc<Inner>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl MirrorHost {
    pub fn new(app: AppHandle, app_data_dir: &std::path::Path) -> Self {
        let file = app_data_dir.join(CONFIG_FILE);
        let config = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Config>(&bytes).ok())
            .unwrap_or_default();
        let host = Self {
            inner: Arc::new(Inner {
                app,
                file,
                config: Mutex::new(config),
                running: Mutex::new(None),
                viewers: Mutex::new(HashMap::new()),
                last_state: Mutex::new(None),
                last_art: Mutex::new(None),
                last_lyrics: Mutex::new(None),
                seq: AtomicU64::new(0),
            }),
        };
        host.save();
        host
    }

    fn save(&self) {
        let config = lock(&self.inner.config).clone();
        if let Some(parent) = self.inner.file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_vec_pretty(&config) {
            let _ = std::fs::write(&self.inner.file, json);
        }
    }

    pub fn status(&self) -> Status {
        let config = lock(&self.inner.config).clone();
        let port = lock(&self.inner.running)
            .as_ref()
            .map_or(config.port, |running| running.port);
        let running = lock(&self.inner.running).is_some();
        let viewers = lock(&self.inner.viewers).len();
        let mut hosts: Vec<String> = Vec::new();
        if config.lan {
            hosts.extend(
                crate::sync::transport::lan_ip_candidates()
                    .into_iter()
                    .map(|candidate| candidate.ip),
            );
        }
        hosts.push("127.0.0.1".to_string());
        let links = hosts
            .into_iter()
            .map(|host| {
                if config.require_token {
                    format!("http://{host}:{port}/?k={}", config.token)
                } else {
                    format!("http://{host}:{port}/")
                }
            })
            .collect();
        Status {
            running,
            port,
            viewers,
            lan: config.lan,
            require_token: config.require_token,
            max_height: config.max_height,
            fps: config.fps,
            codec: match config.h264 {
                None => "auto",
                Some(true) => "h264",
                Some(false) => "vp8",
            }
            .to_string(),
            mute_host: config.mute_host,
            links,
        }
    }

    fn changed(&self) {
        // Every window: the music player and the mini player have a mirror button too.
        let _ = self.inner.app.emit(STATUS_EVENT, self.status());
    }

    /// Opens the port. Fails with a message when it is taken.
    pub async fn start(&self) -> Result<Status, String> {
        if lock(&self.inner.running).is_some() {
            return Ok(self.status());
        }
        let config = lock(&self.inner.config).clone();
        let address = if config.lan { "0.0.0.0" } else { "127.0.0.1" };
        let listener = TcpListener::bind((address, config.port))
            .await
            .map_err(|error| format!("Could not open port {}: {error}", config.port))?;
        let (stop, stopped) = watch::channel(false);
        *lock(&self.inner.running) = Some(Running {
            port: config.port,
            stop,
        });
        let host = self.clone();
        tauri::async_runtime::spawn(async move { host.accept_loop(listener, stopped).await });
        tracing::info!(port = config.port, lan = config.lan, "mirror_started");
        self.changed();
        Ok(self.status())
    }

    /// Closes the port and drops every viewer.
    pub fn stop(&self) {
        let Some(running) = lock(&self.inner.running).take() else {
            return;
        };
        let _ = running.stop.send(true);
        lock(&self.inner.viewers).clear();
        *lock(&self.inner.last_state) = None;
        *lock(&self.inner.last_art) = None;
        *lock(&self.inner.last_lyrics) = None;
        self.to_page(&json!({ "cmd": "halt" }));
        tracing::info!("mirror_stopped");
        self.changed();
    }

    /// Changes the settings. A running mirror restarts (and its viewers reconnect) so they apply.
    pub async fn configure(&self, patch: ConfigPatch) -> Result<Status, String> {
        let was_running = lock(&self.inner.running).is_some();
        // Muting the host is applied live; every other setting restarts the mirror so viewers pick it up.
        let restart = patch.port.is_some()
            || patch.lan.is_some()
            || patch.require_token.is_some()
            || patch.max_height.is_some()
            || patch.fps.is_some()
            || patch.codec.is_some()
            || patch.new_token;
        {
            let mut config = lock(&self.inner.config);
            if let Some(port) = patch.port.filter(|port| *port >= 1024) {
                config.port = port;
            }
            if let Some(lan) = patch.lan {
                config.lan = lan;
            }
            if let Some(require) = patch.require_token {
                config.require_token = require;
            }
            if let Some(height) = patch.max_height {
                config.max_height = height.min(4320);
            }
            if let Some(fps) = patch.fps.filter(|fps| (5..=60).contains(fps)) {
                config.fps = fps;
            }
            if let Some(codec) = patch.codec.as_deref() {
                config.h264 = match codec {
                    "h264" => Some(true),
                    "vp8" => Some(false),
                    _ => None,
                };
            }
            if let Some(mute) = patch.mute_host {
                config.mute_host = mute;
            }
            if patch.new_token {
                config.token = new_token();
            }
        }
        self.save();
        if let Some(mute) = patch.mute_host {
            self.to_page(&json!({ "cmd": "cfg", "cfg": { "muteHost": mute } }));
        }
        if was_running && restart {
            self.stop();
            // The old socket needs a moment to be released.
            tokio::time::sleep(Duration::from_millis(150)).await;
            return self.start().await;
        }
        self.changed();
        Ok(self.status())
    }

    // ---- from the window ----------------------------------------------------------------

    /// A WebRTC message (offer / candidate / state) for one viewer.
    pub fn from_page(&self, viewer: &str, json: String) {
        if json.len() > 200_000 {
            return;
        }
        if let Some(viewer) = lock(&self.inner.viewers).get(viewer) {
            let _ = viewer.tx.send(Message::Text(json.into()));
        }
    }

    /// The playback state for the viewers' seek bar. The cover and the lyrics travel apart from it
    /// (once per song, as `art` and `lyrics` messages), so the once-a-second state stays small.
    pub fn set_state(&self, state: &Value) {
        let mut state = state.clone();
        let mut extras: Vec<String> = Vec::new();
        if let Some(object) = state.as_object_mut() {
            extras.extend(side_message(&self.inner.last_art, "art", object, "artId", "art"));
            extras.extend(side_message(&self.inner.last_lyrics, "lyrics", object, "lyrId", "lyrData"));
        }
        let text = json!({ "t": "state", "st": state }).to_string();
        *lock(&self.inner.last_state) = Some(text.clone());
        for viewer in lock(&self.inner.viewers).values() {
            for extra in &extras {
                let _ = viewer.tx.send(Message::Text(extra.clone().into()));
            }
            if viewer.backlog.load(Ordering::Relaxed) <= 2 {
                viewer.backlog.fetch_add(1, Ordering::Relaxed);
                let _ = viewer.tx.send(Message::Text(text.clone().into()));
            }
        }
    }

    /// Asks one viewer to renegotiate (it restarts like after a refresh).
    pub fn restream(&self, viewer: &str) {
        if let Some(viewer) = lock(&self.inner.viewers).get(viewer) {
            let _ = viewer.tx.send(hello());
        }
    }

    /// The window reloaded: its streamer is gone, so every viewer reconnects its stream.
    pub fn page_reloaded(&self) {
        let any = {
            let viewers = lock(&self.inner.viewers);
            for viewer in viewers.values() {
                let _ = viewer.tx.send(hello());
            }
            !viewers.is_empty()
        };
        if any {
            self.to_page(&json!({ "cmd": "probe", "on": true }));
        }
    }

    fn to_page(&self, message: &Value) {
        let _ = self.inner.app.emit_to("main", PAGE_EVENT, message);
    }

    // ---- http / websocket ---------------------------------------------------------------

    async fn accept_loop(self, listener: TcpListener, mut stopped: watch::Receiver<bool>) {
        loop {
            tokio::select! {
                _ = stopped.changed() => break,
                accepted = listener.accept() => {
                    let Ok((stream, peer)) = accepted else { continue };
                    let host = self.clone();
                    let stopped = stopped.clone();
                    tauri::async_runtime::spawn(async move {
                        host.handle(stream, peer, stopped).await;
                    });
                }
            }
        }
    }

    async fn handle(
        &self,
        mut stream: TcpStream,
        peer: std::net::SocketAddr,
        stopped: watch::Receiver<bool>,
    ) {
        let _ = stream.set_nodelay(true);
        let Some(head) = read_head(&mut stream).await else {
            return;
        };
        let mut lines = head.split("\r\n");
        let mut first = lines.next().unwrap_or_default().split(' ');
        let (method, target) = (first.next().unwrap_or_default(), first.next().unwrap_or_default());
        if method != "GET" {
            let _ = respond(&mut stream, 405, "Method Not Allowed", "text/plain", b"405").await;
            return;
        }
        let headers: HashMap<String, String> = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
            .collect();
        let (path, query) = target.split_once('?').unwrap_or((target, ""));

        if path == "/ws"
            && headers
                .get("upgrade")
                .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
        {
            self.viewer(stream, peer, &headers, query, stopped).await;
            return;
        }
        match path {
            "/" | "/index.html" | "/player" => {
                let _ = respond(
                    &mut stream,
                    200,
                    "OK",
                    "text/html; charset=utf-8",
                    VIEWER_HTML.as_bytes(),
                )
                .await;
            }
            "/favicon.ico" => {
                let _ = respond(&mut stream, 204, "No Content", "text/plain", b"").await;
            }
            _ => {
                let _ = respond(&mut stream, 404, "Not Found", "text/plain", b"404").await;
            }
        }
    }

    async fn viewer(
        &self,
        mut stream: TcpStream,
        peer: std::net::SocketAddr,
        headers: &HashMap<String, String>,
        query: &str,
        mut stopped: watch::Receiver<bool>,
    ) {
        // A page on another origin must not be able to drive the stream.
        if let (Some(origin), Some(host)) = (headers.get("origin"), headers.get("host")) {
            let same = origin
                .split_once("://")
                .is_some_and(|(_, authority)| authority.eq_ignore_ascii_case(host));
            if !same {
                let _ = respond(&mut stream, 403, "Forbidden", "text/plain", b"bad origin").await;
                return;
            }
        }
        let Some(key) = headers.get("sec-websocket-key") else {
            let _ = respond(&mut stream, 400, "Bad Request", "text/plain", b"400").await;
            return;
        };
        let accept = derive_accept_key(key.as_bytes());
        let reply = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        if stream.write_all(reply.as_bytes()).await.is_err() {
            return;
        }
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME))
            .max_frame_size(Some(MAX_FRAME));
        let mut socket =
            WebSocketStream::from_raw_socket(stream, Role::Server, Some(config)).await;

        let (require_token, token) = {
            let config = lock(&self.inner.config);
            (config.require_token, config.token.clone())
        };
        if require_token && !token_matches(query_value(query, "k").as_deref(), &token) {
            let _ = socket.send(Message::Text(r#"{"t":"auth"}"#.into())).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            return;
        }
        if lock(&self.inner.viewers).len() >= MAX_VIEWERS {
            let _ = socket
                .send(Message::Text(r#"{"t":"err","m":"Too many viewers"}"#.into()))
                .await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            return;
        }

        let ip = match peer.ip() {
            std::net::IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(v6.to_string(), |v4| v4.to_string()),
            ip => ip.to_string(),
        };
        let id = format!("v{}", self.inner.seq.fetch_add(1, Ordering::Relaxed) + 1);
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let backlog = Arc::new(AtomicU64::new(0));
        let first = lock(&self.inner.viewers).is_empty();
        lock(&self.inner.viewers).insert(
            id.clone(),
            Viewer {
                tx: tx.clone(),
                backlog: Arc::clone(&backlog),
                quality: 0,
            },
        );
        let _ = tx.send(hello());
        for slot in [&self.inner.last_art, &self.inner.last_lyrics] {
            if let Some((_, extra)) = lock(slot).clone() {
                let _ = tx.send(Message::Text(extra.into()));
            }
        }
        if let Some(state) = lock(&self.inner.last_state).clone() {
            let _ = tx.send(Message::Text(state.into()));
        }
        if first {
            self.to_page(&json!({ "cmd": "probe", "on": true }));
        }
        self.changed();

        // Phones that fall asleep vanish silently: ping, and drop them after ~60 s of nothing.
        let mut last_seen = Instant::now();
        let mut ticker = tokio::time::interval(Duration::from_secs(20));
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = stopped.changed() => break,
                _ = ticker.tick() => {
                    if last_seen.elapsed() > Duration::from_secs(60) { break; }
                    if socket.send(Message::Ping(Bytes::new())).await.is_err() { break; }
                }
                outgoing = rx.recv() => {
                    let Some(message) = outgoing else { break };
                    let counted = matches!(&message, Message::Text(text) if text.contains("\"t\":\"state\""));
                    let sent = socket.send(message).await;
                    if counted { backlog.store(backlog.load(Ordering::Relaxed).saturating_sub(1), Ordering::Relaxed); }
                    if sent.is_err() { break; }
                }
                incoming = socket.next() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        last_seen = Instant::now();
                        self.from_viewer(&id, &ip, &text);
                    }
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                    Some(Ok(_)) => last_seen = Instant::now(),
                },
            }
        }

        let (gone, empty) = {
            let mut viewers = lock(&self.inner.viewers);
            let gone = viewers.remove(&id).is_some();
            (gone, viewers.is_empty())
        };
        if gone {
            self.to_page(&json!({ "cmd": "drop", "id": id }));
            if empty {
                self.to_page(&json!({ "cmd": "probe", "on": false }));
            }
            self.changed();
        }
    }

    /// One command from a viewer, passed to the window.
    fn from_viewer(&self, id: &str, ip: &str, text: &str) {
        let Ok(message) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let string = |name: &str, max: usize| -> String {
            message
                .get(name)
                .and_then(Value::as_str)
                .filter(|value| value.len() <= max)
                .unwrap_or_default()
                .to_string()
        };
        let flag = |name: &str| message.get(name).and_then(Value::as_bool);
        let number = |name: &str| message.get(name).and_then(Value::as_f64).unwrap_or(0.0);

        match message.get("cmd").and_then(Value::as_str).unwrap_or_default() {
            "want" => {
                let quality = {
                    let viewers = lock(&self.inner.viewers);
                    viewers.get(id).map_or(0, |viewer| viewer.quality)
                };
                let (max_height, fps, h264, mute_host) = {
                    let config = lock(&self.inner.config);
                    (
                        config.max_height,
                        config.fps,
                        config.h264.unwrap_or(!crate::portable::gpu_disabled()),
                        config.mute_host,
                    )
                };
                self.to_page(&json!({
                    "cmd": "want", "id": id,
                    "a": flag("a").unwrap_or(false), "v": flag("v").unwrap_or(false),
                    "sync": flag("sync").unwrap_or(true), "ip": ip, "qh": quality,
                    "cfg": { "maxH": max_height, "fps": fps, "h264": h264, "muteHost": mute_host },
                }));
                self.changed();
            }
            "answer" => {
                self.to_page(&json!({ "cmd": "answer", "id": id, "sdp": string("sdp", 65536) }));
            }
            "cand" => {
                #[allow(clippy::cast_possible_truncation)]
                let index = number("i") as i64;
                self.to_page(&json!({
                    "cmd": "cand", "id": id, "c": string("c", 1024), "m": string("m", 64), "i": index,
                }));
            }
            "q" => {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let height = number("h").clamp(0.0, 4320.0) as u32;
                if let Some(viewer) = lock(&self.inner.viewers).get_mut(id) {
                    viewer.quality = height;
                }
                self.to_page(&json!({ "cmd": "q", "id": id, "h": height }));
            }
            action @ ("play" | "pause" | "toggle" | "seek" | "rel" | "prev" | "next") => {
                self.to_page(&json!({ "cmd": "act", "a": action, "v": number("v") }));
            }
            _ => {}
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ConfigPatch {
    pub port: Option<u16>,
    pub lan: Option<bool>,
    pub require_token: Option<bool>,
    pub max_height: Option<u32>,
    pub fps: Option<u32>,
    pub codec: Option<String>,
    pub mute_host: Option<bool>,
    pub new_token: bool,
}


/// A per-song extra (cover, lyrics) the page hands over once: `id_key` names the extra in `state`, and
/// `data_key` carries it only the first time. It is taken out of `state`, kept in `slot` for viewers that
/// join later, and returned as the message to send now when it changed. An empty id clears it.
fn side_message(
    slot: &Mutex<Option<(String, String)>>,
    kind: &str,
    state: &mut serde_json::Map<String, Value>,
    id_key: &str,
    data_key: &str,
) -> Option<String> {
    let data = state.remove(data_key).unwrap_or(Value::Null);
    let id = state.get(id_key).and_then(Value::as_str).unwrap_or_default().to_owned();
    let current = lock(slot).as_ref().map(|(known, _)| known.clone()).unwrap_or_default();
    if id == current {
        return None;
    }
    if id.is_empty() {
        *lock(slot) = None;
        return Some(json!({ "t": kind, "id": "", "d": Value::Null }).to_string());
    }
    if data.is_null() {
        return None; // the page names a new id before it has handed the data over
    }
    let text = json!({ "t": kind, "id": id, "d": data }).to_string();
    if text.len() > 600_000 {
        return None;
    }
    *lock(slot) = Some((id, text.clone()));
    Some(text)
}

fn hello() -> Message {
    Message::Text(r#"{"t":"hello","host":true}"#.into())
}

fn token_matches(given: Option<&str>, token: &str) -> bool {
    given.is_some_and(|given| given.as_bytes().ct_eq(token.as_bytes()).into())
}

fn query_value(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (key == name).then(|| percent_decode(value))
    })
}

/// The viewer link only carries hex, but a hand-typed token may be percent-encoded.
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = value.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The request head (up to the blank line), read with a 5 s limit.
async fn read_head(stream: &mut TcpStream) -> Option<String> {
    let read = async {
        let mut buffer = Vec::with_capacity(1024);
        let mut chunk = [0_u8; 1024];
        while buffer.len() < MAX_HEAD {
            let count = stream.read(&mut chunk).await.ok()?;
            if count == 0 {
                return None;
            }
            buffer.extend_from_slice(&chunk[..count]);
            if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                return Some(String::from_utf8_lossy(&buffer).into_owned());
            }
        }
        None
    };
    tokio::time::timeout(Duration::from_secs(5), read).await.ok().flatten()
}

async fn respond(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_compare_exactly() {
        assert!(token_matches(Some("abc123"), "abc123"));
        assert!(!token_matches(Some("abc124"), "abc123"));
        assert!(!token_matches(Some("abc"), "abc123"));
        assert!(!token_matches(None, "abc123"));
    }

    #[test]
    fn the_token_is_read_from_the_query() {
        assert_eq!(query_value("k=abc%31", "k").as_deref(), Some("abc1"));
        assert_eq!(query_value("x=1&k=zz", "k").as_deref(), Some("zz"));
        assert_eq!(query_value("x=1", "k"), None);
    }

    #[test]
    fn a_new_token_is_twelve_hex_digits() {
        let token = new_token();
        assert_eq!(token.len(), 12);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
