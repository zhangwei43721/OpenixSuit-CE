import { windowWorkspaceId } from "../../workspaceWindow";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { historyRequest, sizeLabel, type HistoryList, type OperationResult } from "./api";

/** target 为 null 时恢复系统文档目录，未指定时归集到已配置的目录。 */
interface Props {
  target?: string | null;
  destination: string;
  onClose: () => void;
  onApplied: (result: OperationResult) => void;
}

export function DirectoryMigration({ target, destination, onClose, onApplied }: Props) {
  const { t } = useTranslation();
  const modal = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<HistoryList | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<OperationResult | null>(null);
  useEffect(() => {
    const dialog = modal.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  useEffect(() => {
    let live = true;
    historyRequest<HistoryList>("list", { workspace_id: windowWorkspaceId() ?? "" }).then(
      (data) => {
        if (!live) return;
        setList(data);
        setSelected(
          new Set(
            data.files.filter((f) => f.managed && f.directory !== destination).map((f) => f.path),
          ),
        );
      },
      (err) => {
        if (live) setError(String(err));
      },
    );
    return () => {
      live = false;
    };
  }, [destination]);

  const candidates = (list?.files ?? []).filter(
    (f) => f.directory !== destination && !result?.succeeded.includes(f.path),
  );
  const selectedFiles = candidates.filter((f) => selected.has(f.path));
  const migrate = async () => {
    setBusy(true);
    setError("");
    try {
      const reply = await historyRequest<OperationResult>("migrate", {
        ...(target !== undefined ? { directory: target } : {}),
        paths: selectedFiles.map((f) => f.path),
      });
      setResult(reply);
      onApplied(reply);
      if (!reply.failed.length) onClose();
      else {
        // 路径变更后重新枚举，保留仍可重试的源文件。
        const data = await historyRequest<HistoryList>("list", { workspace_id: windowWorkspaceId() ?? "" });
        setList(data);
        setSelected(new Set(reply.failed.map((f) => f.path)));
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog
      ref={modal}
      aria-label={t("logHistory.migrate")}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="ui-card w-[min(42rem,94vw)] max-h-[82vh] overflow-y-auto p-4 text-sm text-inherit backdrop:bg-black/40"
    >
      <h2 className="ui-title">{t("logHistory.migrate")}</h2>
      <p className="mt-2 text-xs text-slate-500">{t("logHistory.destination")}</p>
      <p className="select-text break-all font-mono text-xs">{destination}</p>
      {candidates.length > 0 && (
        <>
          <p className="my-3 text-xs">{t("logHistory.migrateHint")}</p>
          <div className="max-h-56 overflow-auto">
            {candidates.map((f) => (
              <label key={f.path} className="flex items-start gap-2 py-1.5 text-xs">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={selected.has(f.path)}
                  onChange={() => {
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(f.path)) next.delete(f.path);
                      else next.add(f.path);
                      return next;
                    });
                  }}
                />
                <span className="min-w-0 flex-1 break-all">
                  {f.file_name} · {sizeLabel(f.size_bytes)}
                  {f.active && <strong> · {t("logHistory.active")}</strong>}
                  {!f.managed && <span> · {t("logHistory.unknownOwner")}</span>}
                  <span className="block text-slate-500">{f.directory}</span>
                </span>
              </label>
            ))}
          </div>
        </>
      )}
      {list && (
        <p className="my-3 text-xs">
          {t("logHistory.selectedSize", {
            count: selectedFiles.length,
            size: sizeLabel(selectedFiles.reduce((sum, f) => sum + f.size_bytes, 0)),
          })}
        </p>
      )}
      {result && (
        <div role="status" className="ui-alert-warn mb-2 text-xs">
          {t("logHistory.batchResult", {
            done: result.succeeded.length,
            failed: result.failed.length,
          })}
          {result.failed.map((f) => (
            <div key={f.path} className="break-all">
              {f.path} · {f.error}
            </div>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="ui-alert-err my-2 break-all">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="ui-btn-secondary" disabled={busy} onClick={onClose}>
          {t("logHistory.close")}
        </button>
        <button
          type="button"
          className="ui-btn-primary"
          disabled={busy || !list || (target === undefined && !selectedFiles.length)}
          onClick={() => void migrate()}
        >
          {t(
            busy
              ? "logHistory.working"
              : selectedFiles.length
                ? "logHistory.applyMove"
                : "logHistory.useDirectory",
          )}
        </button>
      </div>
    </dialog>
  );
}
