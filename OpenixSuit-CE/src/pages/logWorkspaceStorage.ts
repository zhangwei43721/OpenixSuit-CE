import type { DeviceWorkspace, SerialLineCoding } from "../types/workbench";
import type { SerialPortBinding } from "./serialPortBinding";

const legacyPanesKey = "openix_log_panes_v1";

export function workspacePanesKey(id: string): string {
  return `openix_log_panes_v2:${id}`;
}

export function savedWorkspacePanes(id: string): unknown[] | null {
  try {
    const raw = localStorage.getItem(workspacePanesKey(id));
    const items: unknown = JSON.parse(raw ?? localStorage.getItem(legacyPanesKey) ?? "null");
    if (!Array.isArray(items)) return null;
    const panes = items.filter((item) => item && (item.workspaceId || "") === id);
    return raw === null && !panes.length ? null : panes;
  } catch {
    return null;
  }
}

export function workspaceNeedsLogRestore(id: string): boolean {
  if (localStorage.getItem(id ? `openix_bridge_running:${id}` : "openix_bridge_running")) return true;
  return savedWorkspacePanes(id)?.some((entry) =>
    !!entry && typeof entry === "object" && "resumeConnected" in entry && entry.resumeConnected === true) ?? false;
}

interface LegacyPane {
  source?: string;
  label?: string;
  adbSerial?: string;
  portName?: string;
  baudRate?: number;
  serialBinding?: SerialPortBinding;
  coding?: SerialLineCoding;
}

export function defaultWorkspace(name: string): DeviceWorkspace {
  const adb: NonNullable<DeviceWorkspace["adb_targets"]> = [];
  const serial: DeviceWorkspace["serial_ports"] = [];
  const uniqueLabel = (preferred: string, slots: { label: string }[]) => {
    let label = preferred;
    for (let index = 2; slots.some(slot => slot.label === label); index++) label = `${preferred} (${index})`;
    return label;
  };
  for (const entry of savedWorkspacePanes("") ?? []) {
    if (!entry || typeof entry !== "object") continue;
    const pane = entry as LegacyPane;
    const name = typeof pane.label === "string" ? pane.label.trim() : "";
    const baud = pane.baudRate ?? 115200;
    if (pane.source === "adb" && typeof pane.adbSerial === "string" && pane.adbSerial &&
        !adb.some(slot => slot.target === pane.adbSerial)) {
      adb.push({ label: uniqueLabel(name || pane.adbSerial, adb), target: pane.adbSerial });
    }
    if (pane.source === "serial" && typeof pane.portName === "string" && pane.portName &&
        !serial.some(slot => slot.port_name === pane.portName)) {
      serial.push({
        label: uniqueLabel(name || pane.portName, serial),
        kind: /(?:\/ttyACM|tty\.usbmodem|cu\.usbmodem)/.test(pane.portName) ? "cdc" : "serial",
        port_name: pane.portName,
        baud_rate: Number.isInteger(baud) && baud > 0 ? baud : 115200,
        line_coding: pane.coding,
        binding: pane.serialBinding,
      });
    }
  }
  return {
    id: "", name, chip: "", adb_serial: adb[0]?.target ?? "", adb_targets: adb, fel_targets: [],
    serial_ports: serial, workspace_dir: "", power_profile_id: "", notes: "",
  };
}
