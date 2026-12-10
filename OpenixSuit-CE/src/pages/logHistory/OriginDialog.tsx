import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DeviceWorkspace, LogProfile } from "../../types/workbench";
import { suggestChannels, type HistoryFile, type LogOrigin } from "./api";

interface Props {
  initialWorkspace: DeviceWorkspace | null;
  workspaces: DeviceWorkspace[];
  profiles: LogProfile[];
  files: HistoryFile[];
  count: number;
  action: "assign" | "import";
  apply: (origin: LogOrigin) => Promise<void>;
  close: () => void;
}

export function OriginDialog({
  initialWorkspace,
  workspaces,
  profiles,
  files,
  count,
  action,
  apply,
  close,
}: Props) {
  const { t } = useTranslation();
  const [id, setId] = useState(initialWorkspace?.id ?? "");
  const [profileId, setProfileId] = useState("");
  const [channel, setChannel] = useState("");
  const [busy, setBusy] = useState(false);
  const allowedProfiles = profiles.filter((p) => !p.workspace_id || p.workspace_id === id);
  const channels = suggestChannels(
    files.filter(
      (f) => (f.workspace_id || "") === id && (!profileId || f.profile_id === profileId),
    ),
  );
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label={t("logHistory." + action)}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      className="ui-card w-[min(25rem,94vw)] max-h-[80vh] overflow-y-auto p-4 text-inherit backdrop:bg-black/40"
    >
      <form
        className="space-y-3"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          try {
            await apply({
              workspace_id: id || null,
              workspace_name: workspaces.find((w) => w.id === id)?.name ?? null,
              profile_id: profileId || null,
              profile_name: allowedProfiles.find((p) => p.id === profileId)?.name ?? null,
              channel: channel.trim() || null,
            });
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2 className="ui-title">
          {t("logHistory." + action)} · {t("logHistory.fileCount", { count })}
        </h2>
        <label className="block text-xs">
          {t("logHistory.workspace")}
          <select
            className="ui-select mt-1 w-full"
            value={id}
            onChange={(e) => {
              setId(e.target.value);
              setProfileId("");
              setChannel("");
            }}
          >
            <option value="">{t("logHistory.global")}</option>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs">
          {t("logHistory.profile")}
          <select
            className="ui-select mt-1 w-full"
            value={profileId}
            onChange={(e) => {
              setProfileId(e.target.value);
              setChannel("");
            }}
          >
            <option value="">{t("logHistory.optional")}</option>
            {allowedProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs">
          {t("logHistory.channel")}
          <input
            className="ui-input mt-1 w-full"
            list="history-channel-names"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
            placeholder={t("logHistory.optional")}
          />
          <datalist id="history-channel-names">
            {[
              ...new Set([
                ...channels,
                ...(allowedProfiles.find((p) => p.id === profileId)?.sources.map((s) => s.label) ??
                  []),
              ]),
            ].map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="ui-btn-secondary" disabled={busy} onClick={close}>
            {t("logHistory.close")}
          </button>
          <button type="submit" className="ui-btn-primary" disabled={busy}>
            {t("logHistory." + action)}
          </button>
        </div>
      </form>
    </dialog>
  );
}
