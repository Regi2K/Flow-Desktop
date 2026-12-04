import { useEffect, useState } from "react";
import { Button } from "../ui/Button";
import { ToggleSwitch } from "../ui/ToggleSwitch";
import { SettingItem } from "./SettingItem";
import { SettingsGroup } from "./SettingsGroup";
import { mt } from "../../lib/mirror/text";
import { getBackendErrorMessage } from "../../lib/api/errors";
import { copyText } from "../../lib/clipboard";
import { useUiStore } from "../../store/useUiStore";
import {
  configureMirror,
  getMirrorStatus,
  onMirrorStatus,
  startMirror,
  stopMirror,
  type MirrorPatch,
  type MirrorStatus,
} from "../../lib/mirror/api";

/** Watch what Flow is playing on a phone or another computer on the same network. Off at every start. */
export function MirrorSection() {
  const [status, setStatus] = useState<MirrorStatus | null>(null);
  const showToast = useUiStore((s) => s.showToast);

  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    getMirrorStatus()
      .then((value) => active && setStatus(value))
      .catch(() => {});
    void onMirrorStatus((value) => active && setStatus(value)).then((fn) => {
      if (active) off = fn;
      else fn();
    });
    return () => {
      active = false;
      off?.();
    };
  }, []);

  if (!status) return null;

  const fail = (error: unknown) => showToast({ variant: "error", message: getBackendErrorMessage(error) });
  const toggle = (on: boolean) => (on ? startMirror() : stopMirror()).then(setStatus).catch(fail);
  const patch = (change: MirrorPatch) => configureMirror(change).then(setStatus).catch(fail);
  const link = status.links[0] ?? "";

  return (
    <div className="mt-8">
      <SettingsGroup>
        <SettingItem
          title={mt("settings_mirror")}
          description={status.running ? mt("settings_mirror_on_desc", status.port, status.viewers) : mt("settings_mirror_desc")}
        >
          <ToggleSwitch checked={status.running} onChange={(on) => void toggle(on)} />
        </SettingItem>
        {status.running && (
          <SettingItem title={mt("settings_mirror_link")} description={link}>
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                void copyText(link).then((ok) => showToast({ variant: ok ? "success" : "error", message: mt(ok ? "settings_mirror_copied" : "settings_mirror_copy_failed") }))
              }
            >
              {mt("settings_mirror_copy")}
            </Button>
          </SettingItem>
        )}
        <SettingItem title={mt("settings_mirror_mute_host")} description={mt("settings_mirror_mute_host_desc")}>
          <ToggleSwitch checked={status.muteHost} onChange={(muteHost) => void patch({ muteHost })} />
        </SettingItem>
        <SettingItem title={mt("settings_mirror_lan")} description={mt("settings_mirror_lan_desc")}>
          <ToggleSwitch checked={status.lan} onChange={(lan) => void patch({ lan })} />
        </SettingItem>
        <SettingItem title={mt("settings_mirror_token")} description={mt("settings_mirror_token_desc")}>
          <ToggleSwitch checked={status.requireToken} onChange={(requireToken) => void patch({ requireToken })} />
        </SettingItem>
        <SettingItem title={mt("settings_mirror_new_token")}>
          <Button variant="secondary" size="sm" onClick={() => void patch({ newToken: true })}>
            {mt("settings_mirror_new_token_button")}
          </Button>
        </SettingItem>
      </SettingsGroup>
    </div>
  );
}
