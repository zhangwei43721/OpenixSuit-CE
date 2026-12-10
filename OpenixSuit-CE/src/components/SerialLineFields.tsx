import { useTranslation } from "react-i18next";
import type { SerialLineCoding } from "../types/workbench";

export function SerialLineFields({ value, disabled, onChange }: {
  value: SerialLineCoding;
  disabled?: boolean;
  onChange: (value: SerialLineCoding) => void;
}) {
  const { i18n } = useTranslation();
  const isEn = i18n.language.startsWith("en");
  return (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <label className="flex min-w-0 flex-col gap-1.5 text-xs">
              {isEn ? "Data bits" : "数据位"}
              <select
                value={value.data_bits}
                disabled={disabled}
                onChange={(event) => onChange({ ...value, data_bits: Number(event.target.value) })}
                className="ui-select w-full font-mono"
              >
                {[5, 6, 7, 8].map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1.5 text-xs">
              {isEn ? "Parity" : "校验位"}
              <select
                value={value.parity}
                disabled={disabled}
                onChange={(event) => onChange({ ...value, parity: event.target.value })}
                className="ui-select w-full"
              >
                <option value="none">{isEn ? "No parity" : "无校验"}</option>
                <option value="even">{isEn ? "Even" : "偶校验"}</option>
                <option value="odd">{isEn ? "Odd" : "奇校验"}</option>
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1.5 text-xs">
              {isEn ? "Stop bits" : "停止位"}
              <select
                value={value.stop_bits}
                disabled={disabled}
                onChange={(event) => onChange({ ...value, stop_bits: Number(event.target.value) })}
                className="ui-select w-full font-mono"
              >
                {[1, 2].map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1.5 text-xs">
              {isEn ? "Flow control" : "流控"}
              <select
                value={value.flow_control}
                disabled={disabled}
                onChange={(event) => onChange({ ...value, flow_control: event.target.value })}
                className="ui-select w-full"
              >
                <option value="none">{isEn ? "No flow" : "无流控"}</option>
                <option value="software">{isEn ? "XON/XOFF" : "软流控 (XON/XOFF)"}</option>
                <option value="hardware">{isEn ? "RTS/CTS" : "硬流控 (RTS/CTS)"}</option>
              </select>
            </label>
          </div>
  );
}
