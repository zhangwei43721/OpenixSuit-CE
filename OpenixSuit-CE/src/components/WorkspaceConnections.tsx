import { useTranslation } from "react-i18next";
import { Plus, Trash2 } from "lucide-react";
import type { WorkspaceTarget } from "../types/workbench";

export interface ConnectionChoice {
  value: string;
  label: string;
}

interface Props {
  title: string;
  slots: WorkspaceTarget[];
  choices: ConnectionChoice[];
  onChange: (slots: WorkspaceTarget[]) => void;
}

export function ConnectionSelect({ value, choices, onChange }: {
  value: string;
  choices: ConnectionChoice[];
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <select className="ui-select w-full min-w-0" aria-label={t("workspaceConnections.target")}
      value={value} title={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">{t("workspaceConnections.unbound")}</option>
      {value && !choices.some((item) => item.value === value) &&
        <option value={value}>{value} · {t("workspaceConnections.offline")}</option>}
      {choices.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
    </select>
  );
}

export function WorkspaceConnections({ title, slots, choices, onChange }: Props) {
  const { t } = useTranslation();
  const patch = (index: number, changes: Partial<WorkspaceTarget>) =>
    onChange(slots.map((slot, i) => i === index ? { ...slot, ...changes } : slot));
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold">{title}</h3>
        <button type="button" className="ui-btn-secondary" onClick={() =>
          onChange([...slots, { label: title + " " + (slots.length + 1), target: "" }])}>
          <Plus size={13}/>{t("workspaceConnections.add")}
        </button>
      </div>
      {slots.map((slot, index) => (
        <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] items-center gap-2">
          <input className="ui-input w-full min-w-0" aria-label={t("workspaceConnections.label")}
            value={slot.label} onChange={(event) => patch(index, { label: event.target.value })}/>
          <ConnectionSelect value={slot.target} choices={choices} onChange={(target) => patch(index, { target })}/>
          <button className="ui-btn-secondary" title={t("common.delete")} aria-label={t("common.delete")}
            onClick={() => onChange(slots.filter((_, i) => i !== index))}><Trash2 size={13}/></button>
        </div>
      ))}
    </section>
  );
}
