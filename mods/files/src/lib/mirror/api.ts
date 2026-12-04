import { useEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invokeBackend } from "../api/errors";
import { isTauriEnv } from "../api/env";
import { handleMirrorCommand, type MirrorCommand } from "./streamer";

export interface MirrorStatus {
  running: boolean;
  port: number;
  viewers: number;
  lan: boolean;
  requireToken: boolean;
  maxHeight: number;
  fps: number;
  /** "auto", "h264" or "vp8". */
  codec: string;
  /** Flow is silent on this computer while viewers listen. */
  muteHost: boolean;
  links: string[];
}

export interface MirrorPatch {
  port?: number;
  lan?: boolean;
  requireToken?: boolean;
  maxHeight?: number;
  fps?: number;
  codec?: string;
  muteHost?: boolean;
  newToken?: boolean;
}

export const MIRROR_STATUS_EVENT = "mirror://status";
const PAGE_EVENT = "mirror://page";

export const getMirrorStatus = () => invokeBackend<MirrorStatus>("mirror_status");
export const startMirror = () => invokeBackend<MirrorStatus>("mirror_start");
export const stopMirror = () => invokeBackend<MirrorStatus>("mirror_stop");
export const configureMirror = (patch: MirrorPatch) => invokeBackend<MirrorStatus>("mirror_configure", { patch });

/** Main window only: runs the streamer for the commands the backend relays from viewers. */
export async function installMirrorStreamer(): Promise<UnlistenFn> {
  if (!(await isTauriEnv())) return () => {};
  const off = await listen<MirrorCommand>(PAGE_EVENT, (event) => handleMirrorCommand(event.payload));
  // One log line per change of the page's visibility: shows whether a minimized window reads as hidden.
  const logVisibility = () =>
    void invokeBackend<void>("mirror_log", { message: `page visibility: ${document.visibilityState}` }).catch(() => {});
  document.addEventListener("visibilitychange", logVisibility);
  // This page's streamer starts from nothing, so viewers that are connected must reconnect.
  void invokeBackend<void>("mirror_page_ready").catch(() => {});
  return () => {
    document.removeEventListener("visibilitychange", logVisibility);
    off();
  };
}

export async function onMirrorStatus(callback: (status: MirrorStatus) => void): Promise<UnlistenFn> {
  if (!(await isTauriEnv())) return () => {};
  return listen<MirrorStatus>(MIRROR_STATUS_EVENT, (event) => callback(event.payload));
}

/** The mirror's status, kept current; `null` until the backend answers (or where there is none). */
export function useMirrorStatus(): MirrorStatus | null {
  const [status, setStatus] = useState<MirrorStatus | null>(null);
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    getMirrorStatus()
      .then((value) => active && setStatus(value))
      .catch(() => {});
    void onMirrorStatus((value) => active && setStatus(value))
      .then((fn) => {
        if (active) off = fn;
        else fn();
      })
      .catch(() => {}); // no Tauri backend (tests, a plain browser): the button just stays hidden
    return () => {
      active = false;
      off?.();
    };
  }, []);
  return status;
}
