import { invoke } from "@tauri-apps/api/core";
import { savedWorkspacePanes, workspacePanesKey } from "../pages/logWorkspaceStorage";
import type { DeviceWorkspace } from "../types/workbench";
import { workspaceAdbSlots } from "./workspaceBindings";

export async function copyWorkspaceLayout(source: DeviceWorkspace, target: DeviceWorkspace) {
  await invoke("workspace_copy_template", { sourceId: source.id, targetId: target.id });
  const targetSerial = (oldName: unknown) => {
    const old = source.serial_ports.find((slot) => oldName && slot.port_name === oldName);
    return old && target.serial_ports.find((slot) => slot.label === old.label);
  };
  const targetAdb = (oldName: unknown) => {
    const old = workspaceAdbSlots(source).find((slot) => oldName && slot.target === oldName);
    return old && workspaceAdbSlots(target).find((slot) => slot.label === old.label);
  };
  const panes = savedWorkspacePanes(source.id);
  if (panes) {
    const copies = panes.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const pane = entry as Record<string, unknown>;
      const port = targetSerial(pane.portName);
      const adb = targetAdb(pane.adbSerial);
      const pendingConnection = pane.source === "adb" ? (!adb?.target ? adb?.label : undefined)
        : (!port?.port_name ? port?.label : undefined);
      return [{
        ...pane, paneId: crypto.randomUUID(), workspaceId: target.id, resumeConnected: false,
        profileId: undefined, profileName: undefined, portName: port?.port_name || "",
        serialBinding: port?.binding, adbSerial: adb?.target || "", pendingConnection,
      }];
    });
    localStorage.setItem(workspacePanesKey(target.id), JSON.stringify(copies));
  }
  for (const key of ["openix_log_columns", "openix_bridge_display"]) {
    const value = localStorage.getItem(key + ":" + source.id);
    if (value !== null) localStorage.setItem(key + ":" + target.id, value);
  }
  const key = "openix_bridge_selection:";
  const raw = localStorage.getItem(key + source.id);
  if (raw !== null) {
    let selection;
    try { selection = JSON.parse(raw); } catch { return; }
    if (selection) localStorage.setItem(key + target.id, JSON.stringify({
      first: targetSerial(selection.first)?.port_name || "",
      second: targetSerial(selection.second)?.port_name || "",
      profileId: "",
    }));
  }
}
