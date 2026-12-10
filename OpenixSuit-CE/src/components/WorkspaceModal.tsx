import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { FolderOpen, Plus, Trash2, X } from "lucide-react";
import { adbDeviceKey, resolveAdbDevice, type AdbDevice, type FelDevice, efexDeviceLabel } from "./TopBar";
import {
  DeviceWorkspace, SerialPortInfo, WorkspaceSerialSlot, WorkspaceTarget,
  PowerProfile,
} from "../types/workbench";

import { workspaceAdbSlots } from "../utils/workspaceBindings";
import { SerialLineFields } from "./SerialLineFields";
import { ConnectionSelect, WorkspaceConnections } from "./WorkspaceConnections";
import { findSerialPort, readSerialPortBinding } from "../pages/serialPortBinding";

interface WorkspaceModalProps {
  felDevices?: FelDevice[];
  workspaces?: DeviceWorkspace[];
  initial?: DeviceWorkspace | null;
  adbDevices: AdbDevice[];
  onClose: () => void;
  onSave: (ws: DeviceWorkspace, template?: DeviceWorkspace, configure?: boolean) => Promise<void>;
}

export function WorkspaceModal({
  initial,
  adbDevices, felDevices = [], workspaces = [],
  onClose,
  onSave,
}: WorkspaceModalProps) {
  const { t } = useTranslation();
  const [error, setError] = useState("");
  const [workspaceId] = useState(() => initial?.id ?? crypto.randomUUID());
  const [name, setName] = useState(initial?.name || "");
  const [chip, setChip] = useState(initial?.chip || "V861");
  const [adbSlots, setAdbSlots] = useState<WorkspaceTarget[]>(initial ? workspaceAdbSlots(initial) : []);
  const [felSlots, setFelSlots] = useState<WorkspaceTarget[]>(initial?.fel_targets ?? []);
  const [serialSlots, setSerialSlots] = useState<WorkspaceSerialSlot[]>(initial?.serial_ports ?? []);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [saving, setSaving] = useState(false);
  const [workspaceDir, setWorkspaceDir] = useState(initial?.workspace_dir || "");
  const [powerProfileId, setPowerProfileId] = useState(initial?.power_profile_id || "");
  const [notes, setNotes] = useState(initial?.notes || "");
  const [powerProfiles, setPowerProfiles] = useState<PowerProfile[]>([]);

  useEffect(() => {
    invoke<SerialPortInfo[]>("serial_list_ports").then(setPorts).catch((e) => setError(String(e)));
    invoke<PowerProfile[]>("power_list_profiles")
      .then((res) => setPowerProfiles(res.filter((profile) => (profile.workspace_id ?? null) === (initial?.id || null) || (!!powerProfileId && profile.id === powerProfileId))))
      .catch(() => {});
  }, []);

  const pickDir = async () => {
    try {
      const dir = await open({ directory: true });
      if (typeof dir === "string") setWorkspaceDir(dir);
    } catch {
      // ignore
    }
  };

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const template = workspaces.find((item) => item.id === id);
    setChip(template?.chip || "");
    setNotes(template?.notes || "");
    setAdbSlots(template ? workspaceAdbSlots(template).map(({ label }) => ({ label, target: "" })) : []);
    setFelSlots(template?.fel_targets?.map(({ label }) => ({ label, target: "" })) ?? []);
    setSerialSlots(template?.serial_ports.map(({ label, kind, baud_rate, line_coding }) =>
      ({ label, kind, baud_rate, line_coding, port_name: "" })) ?? []);
  };
  const updateSerial = (index: number, patch: Partial<WorkspaceSerialSlot>) => {
    setSerialSlots((existing) => existing.map((slot, i) => i === index ? { ...slot, ...patch } : slot));
  };
  const handleSubmit = async (configure = false) => {
    if (!name.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const targets = adbSlots.map((slot) => {
        const device = resolveAdbDevice(slot.target, adbDevices);
        return { label: slot.label.trim(), target: device ? adbDeviceKey(device) : slot.target };
      });
      await onSave({
        id: workspaceId,
        name: name.trim(), chip: chip.trim(), adb_targets: targets, fel_targets: felSlots,
        adb_serial: targets.find((slot) => slot.target)?.target ?? "",
        workspace_dir: workspaceDir.trim(), power_profile_id: powerProfileId.trim(),
        serial_ports: serialSlots, notes: notes.trim(),
      }, !initial ? workspaces.find((ws) => ws.id === templateId) : undefined, configure);
      onClose();
    } catch (reason) { setError(String(reason)); } finally { setSaving(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]">
      <div role="dialog" aria-modal="true" aria-labelledby="workspace-editor-title" className="max-h-full overflow-y-auto w-full max-w-xl space-y-3.5 rounded-xl border border-slate-200 bg-white p-5 text-xs shadow-xl dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 pb-2.5 dark:border-slate-800">
          <span id="workspace-editor-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {initial ? "编辑设备工作区" : "添加设备工作区"}
          </span>
          <button onClick={onClose} className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800">
            <X className="h-4 w-4" />
          </button>
        </div>

        {!initial && workspaces.length > 0 && <label className="block text-[11px] text-slate-500">
          {t("workspaceConnections.template")}
          <select className="ui-select mt-1 w-full" value={templateId} onChange={(event) => applyTemplate(event.target.value)}>
            <option value="">{t("workspaceConnections.emptyTemplate")}</option>
            {workspaces.map((ws) => <option key={ws.id} value={ws.id}>{ws.name}</option>)}
          </select>
        </label>}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="mb-1 text-[11px] text-slate-500">设备名称</div>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 V861 眼镜主板"
              className="ui-input w-full"
            />
          </div>
          <div>
            <div className="mb-1 text-[11px] text-slate-500">芯片平台</div>
            <input
              value={chip}
              onChange={(e) => setChip(e.target.value)}
              placeholder="V861 / V881 / V821"
              className="ui-input w-full"
            />
          </div>
          <div>
            <div className="mb-1 text-[11px] text-slate-500">关联程控电源</div>
            <select
              value={powerProfileId}
              onChange={(e) => setPowerProfileId(e.target.value)}
              className="ui-select w-full"
            >
              <option value="">不绑定</option>
              {powerProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.kind})
                </option>
              ))}
            </select>
          </div>
        </div>

        <WorkspaceConnections title="ADB" slots={adbSlots} onChange={setAdbSlots} choices={adbDevices
          .filter((d) => resolveAdbDevice(adbDeviceKey(d), adbDevices) === d)
          .map((d) => ({ value: adbDeviceKey(d), label: [d.serial, d.usb_path, d.state].filter(Boolean).join(" · ") }))}/>
        <WorkspaceConnections title="FEL/FES" slots={felSlots} onChange={setFelSlots} choices={felDevices
          .filter((d) => felDevices.filter((item) => item.id === d.id).length === 1)
          .map((d) => ({ value: d.usb_path || d.id, label: efexDeviceLabel(d) }))}/>
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold">{t("workspaceConnections.serial")}</h3>
            <button className="ui-btn-secondary" onClick={() => setSerialSlots((items) => [...items,
              { label: t("workspaceConnections.port") + " " + (items.length + 1), kind: "serial", port_name: "", baud_rate: 115200 }])}>
              <Plus size={13}/>{t("workspaceConnections.add")}</button>
          </div>
          {serialSlots.map((slot, index) => {
            const port = findSerialPort(ports, slot.port_name, slot.binding);
            return <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] items-center gap-2 rounded-md border border-slate-200 p-2 dark:border-slate-700">
              <input aria-label={t("workspaceConnections.label")} className="ui-input w-full" value={slot.label}
                onChange={(event) => updateSerial(index, { label: event.target.value })}/>
              <ConnectionSelect value={port?.port_name ?? slot.port_name} choices={ports.map((p) =>
                ({ value: p.port_name, label: [p.port_name, p.product].filter(Boolean).join(" · ") }))}
                onChange={(value) => {
                  const selected = ports.find((item) => item.port_name === value);
                  const binding = readSerialPortBinding(selected);
                  updateSerial(index, { port_name: binding?.location || value, binding });
                }}/>
              <button className="ui-btn-secondary" aria-label={t("common.delete")} title={t("common.delete")}
                onClick={() => setSerialSlots((items) => items.filter((_, i) => i !== index))}><Trash2 size={13}/></button>
              <select aria-label={t("workspaceConnections.type")} className="ui-select w-full" value={slot.kind ?? "serial"}
                onChange={(event) => updateSerial(index, { kind: event.target.value === "cdc" ? "cdc" : "serial" })}>
                <option value="serial">{t("workspaceConnections.port")}</option><option value="cdc">USB CDC</option>
              </select>
              <label className="flex min-w-0 items-center gap-2"><input type="number" min={1} max={4294967295}
                aria-label={t("workspaceConnections.baud")} className="ui-input w-full min-w-0" value={slot.baud_rate || ""}
                onChange={(event) => updateSerial(index, { baud_rate: Number(event.target.value) })}/> baud</label>
              <details className="col-span-3 text-xs">
                <summary className="mb-1 cursor-pointer">{t("workspaceConnections.lineCoding")}</summary>
                <SerialLineFields value={slot.line_coding ?? { data_bits: 8, stop_bits: 1, parity: "none", flow_control: "none" }}
                  onChange={(line_coding) => updateSerial(index, { line_coding })}/>
              </details>
            </div>;
          })}
        </section>

        <div>
          <div className="mb-1 text-[11px] text-slate-500">设备工作区目录</div>
          <div className="flex gap-2">
            <input
              value={workspaceDir}
              onChange={(e) => setWorkspaceDir(e.target.value)}
              placeholder="/path/to/board-workspace"
              className="ui-input flex-1 font-mono"
            />
            <button
              type="button"
              onClick={pickDir}
              className="ui-btn-secondary"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              浏览
            </button>
          </div>
        </div>

        <div>
          <div className="mb-1 text-[11px] text-slate-500">备注</div>
          <input
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="可选硬件说明..."
            className="ui-input w-full"
          />
        </div>

        {error && <p role="alert" className="ui-alert-err">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="ui-btn-secondary"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!name.trim() || saving}
            onClick={() => handleSubmit(true)}
            className="ui-btn-secondary"
          >
            {t("logWorkspace.saveAndConfigure")}
          </button>
          <button
            type="button"
            disabled={!name.trim() || saving}
            onClick={() => handleSubmit()}
            className="ui-btn-primary px-4"
          >
            保存工作区
          </button>
        </div>
      </div>
    </div>
  );
}
