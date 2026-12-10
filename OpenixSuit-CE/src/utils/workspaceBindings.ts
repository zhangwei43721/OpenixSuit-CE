import { resolveAdbDevice, type AdbDevice, type FelDevice } from "../components/TopBar";
import { findSerialPort } from "../pages/serialPortBinding";
import type { DeviceWorkspace, SerialPortInfo, WorkspaceTarget } from "../types/workbench";

export function workspaceAdbSlots(workspace: DeviceWorkspace): WorkspaceTarget[] {
  if (workspace.adb_targets?.length) return workspace.adb_targets;
  return workspace.adb_serial ? [{ label: "ADB", target: workspace.adb_serial }] : [];
}

export function workspaceAdbDevices(workspace: DeviceWorkspace, devices: readonly AdbDevice[]): AdbDevice[] {
  const resolved = workspaceAdbSlots(workspace).map(({ target }) => resolveAdbDevice(target, devices));
  return devices.filter((device) => resolved.includes(device));
}

export function workspaceFelDevices(workspace: DeviceWorkspace, devices: readonly FelDevice[]): FelDevice[] {
  const targets = new Set(workspace.fel_targets?.map(({ target }) => target).filter(Boolean));
  // 同一个 USB 插口从 ADB 进入 FEL/FES 后仍归这个工作区。
  for (const { target } of workspaceAdbSlots(workspace)) {
    const path = /^adb-usb:(usb:[^#]+)#/.exec(target)?.[1];
    if (path) targets.add(path);
  }
  return devices.filter((device) =>
    devices.filter((candidate) => candidate.id === device.id).length === 1 &&
    (targets.has(device.id) || (!!device.usb_path && targets.has(device.usb_path))));
}

export function workspaceSerialPorts(workspace: DeviceWorkspace, ports: SerialPortInfo[]): SerialPortInfo[] {
  const resolved = workspace.serial_ports.map((slot) => findSerialPort(ports, slot.port_name, slot.binding));
  return ports.filter((port) => resolved.includes(port));
}

export function workspaceAdbName(workspace: DeviceWorkspace, device: AdbDevice, devices: readonly AdbDevice[]) {
  return workspaceAdbSlots(workspace).find((slot) =>
    resolveAdbDevice(slot.target, devices) === device)?.label;
}
