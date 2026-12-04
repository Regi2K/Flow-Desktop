import { useEffect, useState } from "react";
import { Button } from "../ui/Button";
import { ToggleSwitch } from "../ui/ToggleSwitch";
import { SettingItem } from "./SettingItem";
import { SettingsGroup } from "./SettingsGroup";
import { mt } from "../../lib/mirror/text";
import { invokeBackend } from "../../lib/api/errors";
import { relaunchFlow } from "../../lib/api/process";
import { useUiStore } from "../../store/useUiStore";

interface LaunchInfo {
  supported: boolean;
  portable: boolean;
  dataDir: string | null;
  gpuOffNow: boolean;
  gpuOffSaved: boolean;
  gpuForced: boolean;
}

/** Windows: the portable Data folder and "Disable GPU" (src-tauri/src/portable.rs). */
export function LaunchOptionsSection() {
  const [info, setInfo] = useState<LaunchInfo | null>(null);
  const showToast = useUiStore((s) => s.showToast);

  useEffect(() => {
    let active = true;
    invokeBackend<LaunchInfo>("get_launch_info")
      .then((value) => active && setInfo(value))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  if (!info?.supported) return null;

  const setGpu = async (disable: boolean) => {
    try {
      await invokeBackend<void>("set_disable_gpu", { disable });
      setInfo({ ...info, gpuOffSaved: disable });
    } catch {
      showToast({ variant: "error", message: mt("settings_gpu_save_failed") });
    }
  };

  const needsRestart = info.gpuOffSaved !== info.gpuOffNow && !info.gpuForced;

  return (
    <div className="mt-8">
      <SettingsGroup>
        <SettingItem title={mt("settings_disable_gpu")} description={mt("settings_disable_gpu_desc")}>
          <ToggleSwitch checked={info.gpuOffSaved || info.gpuForced} disabled={info.gpuForced} onChange={(v) => void setGpu(v)} />
        </SettingItem>
        {needsRestart && (
          <SettingItem title={mt("settings_restart_needed")}>
            <Button variant="secondary" size="sm" onClick={() => void relaunchFlow()}>
              {mt("settings_restart_now")}
            </Button>
          </SettingItem>
        )}
        <SettingItem
          title={mt("settings_data_folder")}
          description={info.portable && info.dataDir ? info.dataDir : mt("settings_data_folder_standard")}
        />
      </SettingsGroup>
    </div>
  );
}
