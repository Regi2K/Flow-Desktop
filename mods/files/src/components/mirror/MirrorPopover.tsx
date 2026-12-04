import { useEffect, useState } from "react";
import { mt } from "../../lib/mirror/text";
import { getBackendErrorMessage } from "../../lib/api/errors";
import { copyText } from "../../lib/clipboard";
import { configureMirror, startMirror, stopMirror, type MirrorPatch, type MirrorStatus } from "../../lib/mirror/api";
import { useUiStore } from "../../store/useUiStore";
import { Button } from "../ui/Button";
import { ToggleSwitch } from "../ui/ToggleSwitch";

const HEIGHTS = [0, 360, 480, 720, 1080];
const RATES = [15, 24, 30, 60];

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-sm text-chrome-neutral-200">{label}</div>
        {hint && <div className="text-xs text-chrome-neutral-500">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

/**
 * A row of buttons, one per value. Used instead of a drop-down: a drop-down opens its own popup, and
 * a popup inside this popover was closing it (or sitting behind it) before a value could be picked.
 */
function Choice({
  label,
  hint,
  value,
  options,
  onPick,
}: {
  label: string;
  hint?: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onPick: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="min-w-0">
        <div className="text-sm text-chrome-neutral-200">{label}</div>
        {hint && <div className="text-xs text-chrome-neutral-500">{hint}</div>}
      </div>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              data-sheet-drag-ignore
              onClick={() => onPick(option.value)}
              className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                selected
                  ? "border-chrome-white/80 bg-chrome-white text-black"
                  : "border-outline-soft bg-chrome-white/5 text-chrome-neutral-300 hover:bg-chrome-white/10"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Mirror controls: the switch, status and link, and the settings that decide how heavy the stream is. */
export function MirrorPopover({ status: live }: { status: MirrorStatus }) {
  const showToast = useUiStore((s) => s.showToast);
  // What the backend last said, kept here too so a pick shows at once and does not depend on the status event.
  const [status, setStatus] = useState(live);
  useEffect(() => setStatus(live), [live]);

  const fail = (error: unknown) => showToast({ variant: "error", message: getBackendErrorMessage(error) });
  const toggle = (on: boolean) => void (on ? startMirror() : stopMirror()).then(setStatus).catch(fail);
  const patch = (change: MirrorPatch) => {
    // Show the pick straight away; the answer from the backend replaces it (or the failure puts it back).
    setStatus((current) => ({ ...current, ...change }) as MirrorStatus);
    void configureMirror(change).then(setStatus).catch((error) => {
      setStatus(live);
      fail(error);
    });
  };
  const link = status.links[0] ?? "";
  const heightOptions = HEIGHTS.map((h) => ({ value: String(h), label: h === 0 ? mt("mirror_quality_source") : `${h}p` }));
  if (!HEIGHTS.includes(status.maxHeight)) heightOptions.push({ value: String(status.maxHeight), label: `${status.maxHeight}p` });
  const rateOptions = RATES.map((r) => ({ value: String(r), label: `${r} fps` }));
  if (!RATES.includes(status.fps)) rateOptions.push({ value: String(status.fps), label: `${status.fps} fps` });

  return (
    <div role="dialog" aria-label={mt("settings_mirror")} className="flex w-[340px] flex-col gap-4 rounded-2xl border border-outline-soft bg-surface-container p-4">
      <Row
        label={mt("settings_mirror")}
        hint={status.running ? mt("settings_mirror_on_desc", status.port, status.viewers) : mt("mirror_status_off")}
      >
        <ToggleSwitch checked={status.running} onChange={toggle} />
      </Row>

      {status.running && (
        <div className="flex items-center justify-between gap-3 rounded-xl bg-chrome-white/5 px-3 py-2">
          <span className="min-w-0 truncate text-xs text-chrome-neutral-400" title={link}>{link}</span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void copyText(link).then((ok) => showToast({ variant: ok ? "success" : "error", message: mt(ok ? "settings_mirror_copied" : "settings_mirror_copy_failed") }))}
          >
            {mt("settings_mirror_copy")}
          </Button>
        </div>
      )}

      <div className="flex flex-col gap-3 border-t border-outline-soft pt-3">
        <Row label={mt("mirror_mute_host")} hint={mt("mirror_mute_host_hint")}>
          <ToggleSwitch checked={status.muteHost} onChange={(muteHost) => patch({ muteHost })} />
        </Row>
        <Row label={mt("settings_mirror_lan")}>
          <ToggleSwitch checked={status.lan} onChange={(lan) => patch({ lan })} />
        </Row>
        <Row label={mt("settings_mirror_token")}>
          <ToggleSwitch checked={status.requireToken} onChange={(requireToken) => patch({ requireToken })} />
        </Row>
      </div>

      <div className="flex flex-col gap-3 border-t border-outline-soft pt-3">
        <h3 className="text-xs font-semibold uppercase tracking-widest text-chrome-neutral-500">{mt("mirror_optimize")}</h3>
        <Choice
          label={mt("mirror_quality")}
          hint={mt("mirror_quality_hint")}
          value={String(status.maxHeight)}
          options={heightOptions}
          onPick={(v) => patch({ maxHeight: Number(v) })}
        />
        <Choice
          label={mt("mirror_fps")}
          hint={mt("mirror_fps_hint")}
          value={String(status.fps)}
          options={rateOptions}
          onPick={(v) => patch({ fps: Number(v) })}
        />
        <Choice
          label={mt("mirror_codec")}
          hint={mt("mirror_codec_hint")}
          value={status.codec}
          options={[
            { value: "auto", label: mt("mirror_codec_auto") },
            { value: "h264", label: "H.264" },
            { value: "vp8", label: "VP8" },
          ]}
          onPick={(codec) => patch({ codec })}
        />
      </div>
      <p className="text-xs text-chrome-neutral-500">{mt("mirror_note")}</p>
    </div>
  );
}
