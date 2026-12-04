/**
 * Mirror streamer: sends what Flow is playing to viewers over WebRTC. Ported from YtWrap's page
 * script. The Rust side (src-tauri/src/mirror) relays signalling; media goes straight from here to
 * each viewer (LAN only, no STUN). Nothing is captured, encoded or timed while nobody watches.
 */
import { invoke } from "@tauri-apps/api/core";

import { useLyricsStore } from "../../store/useLyricsStore";
import { useMusicPlayerStore } from "../../store/useMusicPlayerStore";
import { musicAudioEngine } from "../audio/musicAudioEngine";
import { runMediaCommand } from "../mediaSessionArbiter";
import { upgradeMusicImageUrl } from "../thumbnails";

export type MirrorCommand =
  | { cmd: "want"; id: string; a: boolean; v: boolean; sync: boolean; ip: string; qh: number; cfg?: Partial<StreamConfig> }
  | { cmd: "answer"; id: string; sdp: string }
  | { cmd: "cand"; id: string; c: string; m: string; i: number }
  | { cmd: "q"; id: string; h: number }
  | { cmd: "drop"; id: string }
  | { cmd: "act"; a: "play" | "pause" | "toggle" | "seek" | "rel" | "prev" | "next"; v: number }
  | { cmd: "cfg"; cfg: Partial<StreamConfig> }
  | { cmd: "probe"; on: boolean }
  | { cmd: "halt" };

interface StreamConfig {
  maxH: number;
  fps: number;
  h264: boolean;
  /** Silence the media on this computer while viewers listen. */
  muteHost: boolean;
}

interface Peer {
  pc: RTCPeerConnection;
  a: boolean;
  v: boolean;
  ip: string;
  qh: number;
  audioSender: RTCRtpSender | null;
  videoSender: RTCRtpSender | null;
  queue: RTCIceCandidateInit[];
  ready: boolean;
  bytes: number;
  stall: number;
}

type Capturable = HTMLMediaElement & { captureStream?: () => MediaStream };

const peers = new Map<string, Peer>();
let cfg: StreamConfig = { maxH: 0, fps: 30, h264: true, muteHost: false };
let curEl: HTMLMediaElement | null = null;
let rstream: MediaStream | null = null;
let sources: MediaStream[] = [];
let capA = false;
let capV = false;
let rtimer: ReturnType<typeof setInterval> | null = null;
let ptimer: ReturnType<typeof setInterval> | null = null;
let warned = false;
let lastGrab = 0;
let dirty = false;
let tick = 0;
const hooked = new WeakSet<HTMLMediaElement>();

const log = (message: string) => void invoke("mirror_log", { message }).catch(() => {});
const rout = (id: string, payload: unknown) =>
  void invoke("mirror_rtc", { id, payload: JSON.stringify(payload) }).catch(() => {});
const anyOf = (key: "a" | "v") => [...peers.values()].some((peer) => peer[key]);

// ---- choosing what to stream ---------------------------------------------------------------

const isPlaying = (el: HTMLMediaElement) => !el.paused && !el.ended && el.readyState > 2;

/** Hover previews are muted <video>s inside [data-inline-preview]: never stream those. */
const isPreview = (el: HTMLMediaElement) => el.closest("[data-inline-preview]") !== null;

function score(el: HTMLMediaElement): number {
  if (!el.isConnected || isPreview(el) || el.readyState === 0) return -1;
  let value = 0;
  if (isPlaying(el)) value += 1000;
  if (!el.muted && el.volume > 0) value += 200;
  if (el instanceof HTMLVideoElement) value += Math.min(300, (el.videoWidth * el.videoHeight) / 3000);
  return value;
}

function best(): HTMLMediaElement | null {
  let top: HTMLMediaElement | null = null;
  let topScore = 0;
  for (const el of document.querySelectorAll<HTMLMediaElement>("video, audio")) {
    const s = score(el);
    if (s > topScore) {
      top = el;
      topScore = s;
    }
  }
  return top;
}

/** The element the viewers hear when the video element has no sound of its own (separate audio track). */
function externalAudio(video: HTMLMediaElement): HTMLAudioElement | null {
  if (!(video instanceof HTMLVideoElement)) return null;
  for (const el of document.querySelectorAll<HTMLAudioElement>("audio")) {
    if (el.isConnected && isPlaying(el) && el.src) return el;
  }
  return null;
}

// Stay on the element we already stream; only move when it is gone, or paused while another plays.
function pickEl(): HTMLMediaElement | null {
  if (curEl && curEl.isConnected && curEl.readyState > 0 && !curEl.ended && !isPreview(curEl)) {
    if (!curEl.paused) return curEl;
    const other = best();
    return !other || other === curEl || other.paused ? curEl : other;
  }
  return best();
}

// ---- music and mute on this computer ------------------------------------------------------

/** Flow's music player plays through two hidden <audio> elements; the active one is "music". */
const isMusicEl = (el: HTMLMediaElement | null): boolean => !!el && el === musicAudioEngine.getActiveElement();

/** True while the viewers' audio comes from the engine's tap (so this computer can be silenced freely). */
let tapped = false;

/** Elements we silenced (video), with the `muted` flag each had before, so it can be given back. */
const silenced = new Map<HTMLMediaElement, boolean>();

function restoreHostMute() {
  musicAudioEngine.setHostMuted(false);
  for (const [el, was] of silenced) if (el.isConnected) el.muted = was;
  silenced.clear();
}

/**
 * "Mute on host": the viewers keep hearing the stream while this computer stays quiet. Music is silenced
 * after the tap (the engine's own output gain), so nothing the viewers get changes; a video's element is
 * muted instead.
 */
function applyHostMute(el: HTMLMediaElement | null) {
  const want = cfg.muteHost && !!el && anyOf("a");
  if (!want || !el) {
    restoreHostMute();
    return;
  }
  if (isMusicEl(el) && tapped) {
    for (const [old, was] of silenced) {
      if (old.isConnected) old.muted = was;
      silenced.delete(old);
    }
    musicAudioEngine.setHostMuted(true);
    return;
  }
  musicAudioEngine.setHostMuted(false);
  const targets = new Set<HTMLMediaElement>([el]);
  const ext = externalAudio(el);
  if (ext) targets.add(ext);
  for (const [old, was] of silenced) {
    if (!targets.has(old)) {
      if (old.isConnected) old.muted = was;
      silenced.delete(old);
    }
  }
  for (const target of targets) {
    if (!silenced.has(target)) silenced.set(target, target.muted);
    if (!target.muted) target.muted = true;
  }
}

// ---- capture -------------------------------------------------------------------------------

function dropCapture() {
  // Every capture we make must be stopped, or it keeps copying frames forever.
  for (const source of sources) source.getTracks().forEach((track) => track.stop());
  sources = [];
  rstream = null;
}

function capture(el: HTMLMediaElement): MediaStream | null {
  const fn = (el as Capturable).captureStream;
  if (typeof fn !== "function") return null;
  const stream = fn.call(el);
  sources.push(stream);
  return stream;
}

function grab(el: HTMLMediaElement, needA: boolean, needV: boolean): MediaStream {
  const out = new MediaStream();
  // Music goes through Flow's own audio engine (equalizer, crossfade), which a captured element would miss
  // or hear silent. Its tap is persistent: it is never stopped with the other captures.
  tapped = false;
  const tap = needA && isMusicEl(el) ? musicAudioEngine.mirrorStream() : null;
  const tapTrack = tap?.getAudioTracks()[0];
  if (tapTrack) {
    out.addTrack(tapTrack);
    tapped = true;
    capA = needA;
    capV = needV;
    log("capture music tap");
    return out;
  }
  const own = capture(el);
  if (!own) throw new Error("capture unsupported");
  own.getVideoTracks().forEach((track) => (needV ? out.addTrack(track) : track.stop()));
  let audio = own.getAudioTracks();
  if (needA && audio.length === 0) {
    const ext = externalAudio(el);
    const extStream = ext ? capture(ext) : null;
    if (extStream) {
      extStream.getVideoTracks().forEach((track) => track.stop());
      audio = extStream.getAudioTracks();
    }
  }
  audio.forEach((track) => (needA ? out.addTrack(track) : track.stop()));
  capA = needA;
  capV = needV;
  log(`capture a=${needA} v=${needV}`);
  return out;
}

const live = (kind: "audio" | "video") =>
  rstream?.getTracks().find((track) => track.kind === kind && track.readyState === "live") ?? null;

// ---- per-viewer limits ---------------------------------------------------------------------

const bitrate = (h: number) =>
  h <= 240 ? 350e3 : h <= 360 ? 700e3 : h <= 480 ? 1.1e6 : h <= 720 ? 2.2e6 : h <= 1080 ? 4e6 : 6e6;

async function applyCap(peer: Peer) {
  const sender = peer.videoSender;
  if (!sender) return;
  try {
    const shortEdge =
      curEl instanceof HTMLVideoElement && curEl.videoWidth && curEl.videoHeight
        ? Math.min(curEl.videoWidth, curEl.videoHeight)
        : 0;
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    const enc = params.encodings[0];
    if (!enc) return;
    const target = peer.qh || cfg.maxH || 0;
    if (target && shortEdge > target) enc.scaleResolutionDownBy = shortEdge / target;
    else delete enc.scaleResolutionDownBy;
    enc.maxBitrate = bitrate(target || shortEdge || 720);
    if (cfg.fps) enc.maxFramerate = cfg.fps;
    await sender.setParameters(params);
  } catch {
    /* the browser refused these limits; the stream still works */
  }
}

// Self-heal: the media plays but nothing was sent for ~6 s (e.g. after the next video autoplayed).
async function watchdog() {
  const el = curEl;
  const playing = !!el && isPlaying(el);
  for (const [id, peer] of peers) {
    let bytes = 0;
    try {
      (await peer.pc.getStats()).forEach((report) => {
        if (report.type === "outbound-rtp") bytes += (report as { bytesSent?: number }).bytesSent ?? 0;
      });
    } catch {
      continue;
    }
    peer.stall = playing && peer.pc.connectionState === "connected" && bytes === peer.bytes ? peer.stall + 1 : 0;
    peer.bytes = bytes;
    if (peer.stall >= 3) {
      peer.stall = 0;
      log(`watchdog: nothing sent to ${id} for ~6 s while playing, restarting its stream`);
      void invoke("mirror_restream", { id }).catch(() => {});
    }
  }
}

// Keep every viewer's tracks pointed at the current element (a new media in the same element ends the old tracks).
function refresh() {
  const needA = anyOf("a");
  const needV = anyOf("v");
  if (!needA && !needV) {
    restoreHostMute();
    return;
  }
  tick += 1;
  if (tick % 2 === 0) void watchdog();
  const el = pickEl();
  if (!el) return;
  if (el !== curEl) {
    dropCapture();
    curEl = el;
    dirty = true;
  }
  if (!hooked.has(el)) {
    hooked.add(el);
    for (const name of ["loadstart", "emptied", "loadedmetadata"]) {
      el.addEventListener(name, () => {
        if (curEl === el) dirty = true;
      });
    }
  }
  const now = Date.now();
  const modeChange = needA !== capA || needV !== capV;
  const missing = (needA && !live("audio")) || (needV && !isMusicEl(el) && !live("video"));
  if (!rstream || modeChange || (missing && (dirty || now - lastGrab > 5000))) {
    dirty = false;
    dropCapture();
    try {
      rstream = grab(el, needA, needV);
      lastGrab = now;
    } catch (error) {
      if (!warned) {
        warned = true;
        const name = error instanceof Error ? error.name : "error";
        for (const id of peers.keys()) rout(id, { t: "err", m: `This media cannot be captured (${name}).` });
      }
      return;
    }
  }
  applyHostMute(el); // after the capture, which decides whether music comes from the tap
  const audio = live("audio");
  const video = live("video");
  for (const [id, peer] of peers) {
    if (peer.audioSender && audio && peer.audioSender.track !== audio) {
      log(`audio track -> ${id}`);
      peer.audioSender.replaceTrack(audio).catch(() => {});
    }
    if (peer.videoSender && video && peer.videoSender.track !== video) {
      log(`video track -> ${id}`);
      peer.videoSender.replaceTrack(video).catch(() => {});
      setTimeout(() => void applyCap(peer), 500);
    }
  }
}

// ---- signalling ----------------------------------------------------------------------------

function tuneOpus(sdp: string): string {
  const match = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!match) return sdp;
  const pt = match[1];
  const add = "stereo=1;sprop-stereo=1;maxaveragebitrate=128000;useinbandfec=1;usedtx=0";
  const re = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
  if (re.test(sdp)) {
    return sdp.replace(re, (_all, params: string) => {
      const kept = params.split(";").filter((p) => !/^(stereo|sprop-stereo|maxaveragebitrate|useinbandfec|usedtx)=/.test(p));
      return `a=fmtp:${pt} ${kept.concat(add).join(";")}`;
    });
  }
  return sdp.replace(new RegExp(`(a=rtpmap:${pt} [^\\r\\n]*\\r?\\n)`), `$1a=fmtp:${pt} ${add}\r\n`);
}

// Browsers hide LAN addresses behind "xxxx.local" names that many devices can't resolve.
const fixCand = (candidate: string, ip: string) =>
  ip && !ip.includes(":") ? candidate.replace(/\b[0-9a-f-]{8,}\.local\b/i, ip) : candidate;

function drop(id: string) {
  const peer = peers.get(id);
  if (peer) {
    try {
      peer.pc.close();
    } catch {
      /* already closed */
    }
    peers.delete(id);
  }
  if (peers.size === 0) idle();
}

function idle() {
  restoreHostMute();
  tapped = false;
  if (rtimer) clearInterval(rtimer);
  rtimer = null;
  dropCapture();
  curEl = null;
  capA = false;
  capV = false;
  warned = false;
  dirty = false;
}

async function want(m: Extract<MirrorCommand, { cmd: "want" }>) {
  const id = m.id;
  drop(id);
  if (m.cfg) cfg = { ...cfg, ...m.cfg };
  if (!m.a && !m.v) return;
  const pc = new RTCPeerConnection({ iceServers: [] }); // LAN only, no STUN
  const peer: Peer = {
    pc, a: m.a, v: m.v, ip: m.ip, qh: m.qh || 0,
    audioSender: null, videoSender: null, queue: [], ready: false, bytes: 0, stall: 0,
  };
  peers.set(id, peer);
  pc.onicecandidate = (e) => {
    if (e.candidate) rout(id, { t: "cand", c: e.candidate.candidate, m: e.candidate.sdpMid, i: e.candidate.sdpMLineIndex });
  };
  pc.onconnectionstatechange = () => rout(id, { t: "pcs", s: pc.connectionState });
  const stream = new MediaStream();
  const videoStream = m.sync === false ? new MediaStream() : stream; // separate streams = no automatic lip-sync
  if (peer.a) peer.audioSender = pc.addTransceiver("audio", { direction: "sendonly", streams: [stream] }).sender;
  if (peer.v) {
    const transceiver = pc.addTransceiver("video", { direction: "sendonly", streams: [videoStream] });
    peer.videoSender = transceiver.sender;
    try {
      if (cfg.h264 === false) throw new Error("vp8");
      const codecs = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
      transceiver.setCodecPreferences(
        codecs.filter((c) => /h264/i.test(c.mimeType)).concat(codecs.filter((c) => !/h264/i.test(c.mimeType))),
      );
    } catch {
      /* keep the default codec order */
    }
  }
  refresh(); // attach what is playing right now
  if (!rtimer) rtimer = setInterval(refresh, 1000);
  if (!best()) rout(id, { t: "err", m: "Nothing is playing in Flow yet. It starts when something does." });
  const offer = await pc.createOffer();
  try {
    await pc.setLocalDescription({ type: "offer", sdp: tuneOpus(offer.sdp ?? "") });
  } catch {
    await pc.setLocalDescription(offer);
  }
  rout(id, { t: "offer", sdp: pc.localDescription?.sdp ?? "" });
}

async function answer(m: Extract<MirrorCommand, { cmd: "answer" }>) {
  const peer = peers.get(m.id);
  if (!peer) return;
  await peer.pc.setRemoteDescription({ type: "answer", sdp: m.sdp });
  peer.ready = true;
  peer.queue.forEach((c) => peer.pc.addIceCandidate(c).catch(() => {}));
  peer.queue = [];
  void applyCap(peer);
}

function candidate(m: Extract<MirrorCommand, { cmd: "cand" }>) {
  const peer = peers.get(m.id);
  if (!peer) return;
  const init: RTCIceCandidateInit = { candidate: fixCand(m.c, peer.ip), sdpMid: m.m, sdpMLineIndex: m.i };
  if (peer.ready) peer.pc.addIceCandidate(init).catch(() => {});
  else peer.queue.push(init);
}

// ---- seek bar and remote control -----------------------------------------------------------

// ---- track info, cover and lyrics (for the viewers' music screen) --------------------------

let coverFor = ""; // the artwork address being (or already) loaded
let coverId = ""; // changes when the cover does; "" while there is none
let coverData = ""; // a small JPEG data URL (or an address the viewer can open itself)
let coverSent = ""; // the id the backend already has

/** Draws the cover to a small JPEG so it can travel to a phone that cannot reach Flow's own addresses. */
function shrink(source: CanvasImageSource, width: number, height: number): string {
  if (!width || !height) return "";
  const scale = Math.min(1, 512 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext("2d");
  if (!context) return "";
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.82);
}

/** Through an <img>: the app's content-security policy lets images in from anywhere but blocks fetch(). */
function viaImage(src: string): Promise<string> {
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      try {
        resolve(shrink(image, image.naturalWidth, image.naturalHeight));
      } catch {
        resolve(""); // a tainted canvas
      }
    };
    image.onerror = () => resolve("");
    image.src = src;
  });
}

async function loadCover(src: string) {
  let data = await viaImage(src);
  // Last resort: an address on the internet the phone can open on its own.
  if (!data && /^https?:\/\//i.test(src) && !/\/\/(localhost|127\.|[^/]*\.localhost|tauri\.)/i.test(src)) data = src;
  if (coverFor !== src) return; // the track changed while this loaded
  coverData = data;
  coverId = data ? Date.now().toString(36) : "";
  log(`cover ${data ? (data.startsWith("data:") ? "ready" : "by address") : "not available"}`);
}

interface LyricsPayload {
  /** Whether the lines carry times. */
  s: boolean;
  /** Milliseconds to add to the position before reading the times (the user's sync nudge). */
  o: number;
  /** [seconds, text] per line. */
  l: Array<[number, string]>;
}

let lyrSource: { entries: unknown; plain: unknown; videoId: string | null; offset: number } | null = null;
let lyrPayload: { id: string; data: LyricsPayload | null } = { id: "", data: null };
let lyrSent = "";

/** Flow's own lyrics for the playing song, in the small shape the viewer reads. */
function lyricsOf(videoId: string): { status: "loading" | "none" | "ok"; id: string; data: LyricsPayload | null } {
  const store = useLyricsStore.getState();
  if (store.videoId !== videoId || store.loading) return { status: "loading", id: "", data: null };
  const unchanged =
    lyrSource &&
    lyrSource.entries === store.entries &&
    lyrSource.plain === store.plain &&
    lyrSource.videoId === store.videoId &&
    lyrSource.offset === store.syncOffsetMs;
  if (!unchanged) {
    lyrSource = { entries: store.entries, plain: store.plain, videoId: store.videoId, offset: store.syncOffsetMs };
    const lines: Array<[number, string]> = store.isSynced
      ? store.entries.map((entry) => [entry.time / 1000, entry.text] as [number, string])
      : (store.plain ?? "").split("\n").map((text) => [0, text] as [number, string]);
    lyrPayload = lines.some(([, text]) => text.trim())
      ? { id: `${videoId}:${lines.length}:${store.syncOffsetMs}`, data: { s: store.isSynced, o: store.syncOffsetMs, l: lines } }
      : { id: "", data: null };
  }
  return lyrPayload.data ? { status: "ok", ...lyrPayload } : { status: "none", id: "", data: null };
}

function probe() {
  const el = best();
  if (!el || el.readyState === 0) {
    void invoke("mirror_state", { state: { has: false, title: document.title } }).catch(() => {});
    return;
  }
  const d = el.duration;
  const track = isMusicEl(el) ? useMusicPlayerStore.getState().currentTrack : null;
  const art = track ? (upgradeMusicImageUrl(track.thumbnail, 512) ?? "") : "";
  if (art !== coverFor) {
    coverFor = art;
    coverData = "";
    coverId = "";
    if (art) void loadCover(art);
  }
  const state: Record<string, unknown> = {
    has: true, cur: el.currentTime, dur: Number.isFinite(d) ? d : 0,
    live: !Number.isFinite(d), paused: el.paused,
    title: track?.title || document.title, artist: track ? track.artists.map((a) => a.name).filter(Boolean).join(", ") : "",
    album: track?.album?.name ?? "",
    // Music has no picture of its own: the viewer shows the cover or the lyrics instead.
    music: !!track, artId: coverId,
  };
  if (coverId && coverSent !== coverId) {
    state.art = coverData; // once per cover: the backend keeps it for viewers that join later
    coverSent = coverId;
  }
  if (track) {
    const lyrics = lyricsOf(track.videoId ?? track.id);
    state.lyr = lyrics.status;
    state.lyrId = lyrics.id;
    if (lyrics.id && lyrSent !== lyrics.id) {
      state.lyrData = lyrics.data;
      lyrSent = lyrics.id;
    }
  }
  void invoke("mirror_state", { state }).catch(() => {});
}

function act(a: "play" | "pause" | "toggle" | "seek" | "rel" | "prev" | "next", v: number) {
  if (a === "prev" || a === "next") {
    // The key and tray route: it goes to whichever player (music or video) owns the media controls.
    log(`skip ${a}: ${runMediaCommand(a === "next" ? "next" : "previous") ? "sent" : "nothing is loaded"}`);
    return;
  }
  const el = curEl && curEl.isConnected ? curEl : best();
  if (!el) return;
  if (isMusicEl(el)) {
    const store = useMusicPlayerStore.getState();
    const dur = store.duration > 0 ? store.duration : Infinity;
    if (a === "play") store.play();
    else if (a === "pause") store.pause();
    else if (a === "toggle") store.togglePlay();
    else if (a === "seek") store.seek(Math.min(dur, Math.max(0, +v || 0)));
    else store.seek(Math.min(dur, Math.max(0, musicAudioEngine.getCurrentTime() + (+v || 0))));
    return;
  }
  if (a === "play") void el.play().catch(() => {});
  else if (a === "pause") el.pause();
  else if (a === "toggle") {
    if (el.paused) void el.play().catch(() => {});
    else el.pause();
  } else if (a === "seek") el.currentTime = Math.max(0, +v || 0);
  else el.currentTime = Math.max(0, el.currentTime + (+v || 0));
}

/** Runs one command from the Rust side. */
export function handleMirrorCommand(m: MirrorCommand) {
  switch (m.cmd) {
    case "want": want(m).catch(() => {}); break;
    case "answer": answer(m).catch(() => {}); break;
    case "cand": candidate(m); break;
    case "q": {
      const peer = peers.get(m.id);
      if (peer) {
        peer.qh = +m.h || 0;
        void applyCap(peer);
      }
      break;
    }
    case "drop": drop(m.id); break;
    case "act": act(m.a, m.v); break;
    case "cfg":
      cfg = { ...cfg, ...m.cfg };
      applyHostMute(curEl && curEl.isConnected ? curEl : best());
      break;
    case "probe":
      if (ptimer) clearInterval(ptimer);
      ptimer = null;
      coverSent = ""; // a viewer is joining: the cover and lyrics go out again
      lyrSent = "";
      if (m.on) {
        probe();
        ptimer = setInterval(probe, 1000);
      }
      break;
    case "halt":
      [...peers.keys()].forEach(drop);
      if (ptimer) clearInterval(ptimer);
      ptimer = null;
      coverSent = "";
      lyrSent = "";
      idle();
      break;
  }
}
