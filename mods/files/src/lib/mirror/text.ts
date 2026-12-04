/**
 * The text of the mirror and launch-option screens. Kept here, not in strings.json, so these screens
 * keep compiling whatever the upstream string table does. `%d` and `%s` take the extra arguments in order.
 */
const EN = {
  settings_disable_gpu: "Disable GPU",
  settings_disable_gpu_desc: "Software rendering and video decoding, for graphics-driver trouble. Also available as --disable-gpu. Applies the next time Flow starts.",
  settings_restart_needed: "Restart to apply",
  settings_restart_now: "Restart now",
  settings_gpu_save_failed: "Could not save the GPU option",
  settings_data_folder: "Data folder",
  settings_data_folder_standard: "Flow's files are in the standard Windows folders. Put Flow in a folder you can write to and a Data folder next to it is used instead.",
  settings_mirror: "Mirror",
  settings_mirror_desc: "Watch what Flow is playing on a phone or another computer on your network. Off until you turn it on; the port is closed while it is off.",
  settings_mirror_on_desc: "Listening on port %d, %d viewer(s) connected.",
  settings_mirror_link: "Viewer link",
  settings_mirror_copy: "Copy link",
  settings_mirror_copied: "Link copied",
  settings_mirror_copy_failed: "Could not copy the link",
  settings_mirror_lan: "Allow other devices",
  settings_mirror_lan_desc: "Off: only this computer can open the viewer. Windows Firewall may ask once; allow private networks.",
  settings_mirror_token: "Require link token",
  settings_mirror_token_desc: "The viewer link carries a secret so only people with it can watch.",
  settings_mirror_new_token: "New token",
  settings_mirror_new_token_button: "Generate",
  mirror_button: "Mirror",
  mirror_button_on: "Mirror: %d watching",
  mirror_status_off: "Off. Nothing is captured or sent.",
  mirror_optimize: "Optimization",
  mirror_quality: "Picture quality",
  mirror_quality_hint: "Lower is lighter on this PC and the Wi-Fi.",
  mirror_quality_source: "As playing",
  mirror_fps: "Frame rate",
  mirror_fps_hint: "15 to 24 saves the most CPU.",
  mirror_codec: "Video codec",
  mirror_codec_hint: "Auto: H.264 with the GPU on, VP8 with it off.",
  mirror_codec_auto: "Auto",
  mirror_mute_host: "Mute on this PC",
  mirror_mute_host_hint: "Flow stays quiet here; viewers still hear it.",
  mirror_options: "Options",
  settings_mirror_mute_host: "Mute on this PC",
  settings_mirror_mute_host_desc: "While someone is listening, Flow is silent on this computer. The viewers still hear it.",
  mirror_note: "Mirror is off every time Flow starts. It streams from the main window, so it stops while the video is in the pop-out player.",
} as const;

export type MirrorTextKey = keyof typeof EN;

export function mt(key: MirrorTextKey, ...args: Array<string | number>): string {
  let index = 0;
  return EN[key].replace(/%[ds]/g, (match) => String(args[index++] ?? match));
}
