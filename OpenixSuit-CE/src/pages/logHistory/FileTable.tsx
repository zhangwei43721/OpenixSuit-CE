import { FolderOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { type HistoryFile, sizeLabel } from "./api";

interface Props {
  visible: HistoryFile[];
  checked: Set<string>;
  allWorkspaces: boolean;
  loading: boolean;
  onCheck: (paths: Set<string>) => void;
  onRead: (path: string) => void;
  onReveal: (path: string) => void;
}

export function FileTable({
  visible,
  checked,
  allWorkspaces,
  loading,
  onCheck,
  onRead,
  onReveal,
}: Props) {
  const { t, i18n } = useTranslation();
  const date = (ms: number) =>
    new Date(ms).toLocaleString(i18n.language, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      year: "numeric",
    });
  return (
    <div className="ui-card min-h-0 flex-1 overflow-auto">
      <table className="w-full table-fixed text-left text-xs">
        <thead className="sticky top-0 z-10 bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          <tr>
            <th className="w-9 px-2 py-2">
              <input
                type="checkbox"
                aria-label={t("logHistory.selectPage")}
                disabled={!visible.length}
                checked={visible.length > 0 && visible.every((f) => checked.has(f.path))}
                onChange={(e) => {
                  const next = new Set(checked);
                  for (const f of visible) {
                    if (e.target.checked) next.add(f.path);
                    else next.delete(f.path);
                  }
                  onCheck(next);
                }}
              />
            </th>
            <th className="w-[42%]">{t("logHistory.fileChannel")}</th>
            <th>{allWorkspaces ? t("logHistory.workspaceProfile") : t("logHistory.profile")}</th>
            <th className="w-[20%]">{t("logHistory.recordTime")}</th>
            <th className="w-[12%]">{t("logHistory.size")}</th>
            <th className="w-9">
              <span className="sr-only">{t("logHistory.reveal")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {visible.map((f) => (
            <tr
              key={f.path}
              className="border-t border-slate-100 hover:bg-blue-500/5 dark:border-slate-800"
            >
              <td className="px-2">
                <input
                  type="checkbox"
                  aria-label={f.file_name}
                  checked={checked.has(f.path)}
                  onChange={(e) => {
                    const next = new Set(checked);
                    if (e.target.checked) next.add(f.path);
                    else next.delete(f.path);
                    onCheck(next);
                  }}
                />
              </td>
              <td>
                <button
                  type="button"
                  onClick={() => onRead(f.path)}
                  className="block w-full min-w-0 py-1.5 pr-2 text-left"
                  title={f.path}
                >
                  <span className="block truncate font-medium">{f.channel || f.file_name}</span>
                  {f.channel && (
                    <span className="block truncate text-slate-500">{f.file_name}</span>
                  )}
                </button>
              </td>
              <td className="pr-2">
                {allWorkspaces && (
                  <span className="block truncate">
                    {f.workspace_name || t("logHistory.global")}
                  </span>
                )}
                <span className="block truncate text-slate-500">{f.profile_name || "—"}</span>
              </td>
              <td
                className="break-words pr-2 tabular-nums"
                title={t(f.started_ms ? "logHistory.startTime" : "logHistory.modified")}
              >
                {date(f.started_ms || f.modified_secs * 1000)}
                {f.active && (
                  <span className="block text-emerald-600">{t("logHistory.active")}</span>
                )}
              </td>
              <td className="tabular-nums">{sizeLabel(f.size_bytes)}</td>
              <td>
                <button
                  type="button"
                  className="ui-btn-secondary p-1.5"
                  aria-label={t("logHistory.reveal")}
                  title={t("logHistory.reveal")}
                  onClick={() => onReveal(f.path)}
                >
                  <FolderOpen size={13} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!visible.length && (
        <p className="p-5 text-center text-xs text-slate-500">
          {t(loading ? "logHistory.loading" : "logHistory.empty")}
        </p>
      )}
    </div>
  );
}
