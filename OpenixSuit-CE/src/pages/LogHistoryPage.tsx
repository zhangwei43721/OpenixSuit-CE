import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { DeviceWorkspace, LogProfile } from "../types/workbench";
import { DirectoryMigration } from "./logHistory/DirectoryMigration";
import { ContentSearch } from "./logHistory/ContentSearch";
import { FileTable } from "./logHistory/FileTable";
import { FileReader, type ReadingPosition } from "./logHistory/FileReader";
import { OriginDialog } from "./logHistory/OriginDialog";
import {
  historyRequest,
  sizeLabel,
  suggestChannels,
  type HistoryList,
  type LogOrigin,
  type OperationResult,
} from "./logHistory/api";

const PAGE_SIZE = 50;

interface Props {
  workspace: DeviceWorkspace | null;
}

export default function LogHistoryPage({ workspace }: Props) {
  return <HistoryBrowser key={workspace?.id ?? ""} workspace={workspace} />;
}

function HistoryBrowser({ workspace }: Props) {
  const { t } = useTranslation();
  const [data, setData] = useState<HistoryList>({ directory: "", files: [] });
  const [allWorkspaces, setAllWorkspaces] = useState(false);
  const [profile, setProfile] = useState("");
  const [channel, setChannel] = useState("");
  const [from, setFrom] = useState("");
  const [until, setUntil] = useState("");
  const [filters, setFilters] = useState(false);
  const [mode, setMode] = useState<"name" | "text">("name");
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("filtered");
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [reader, setReader] = useState<ReadingPosition | null>(null);
  const [lastReadPath, setLastReadPath] = useState("");
  const [peer, setPeer] = useState<ReadingPosition | null>(null);
  const [search, setSearch] = useState<{ query: string; paths: string[] } | null>(null);
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [migration, setMigration] = useState<{ target?: string; destination: string } | null>(null);
  const [originDialog, setOriginDialog] = useState<{
    action: "import" | "assign";
    paths: string[];
    profiles: LogProfile[];
    workspaces: DeviceWorkspace[];
  } | null>(null);
  const revision = useRef(0);
  const reload = useCallback(async () => {
    const key = ++revision.current;
    setLoading(true);
    try {
      const list = await historyRequest<HistoryList>("list");
      if (key === revision.current) setData(list);
    } catch (err) {
      if (key === revision.current) setError(String(err));
    } finally {
      if (key === revision.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    const sub = listen("log-history-changed", () => {
      void reload();
    });
    void reload();
    return () => {
      revision.current++;
      void sub.then((dispose) => dispose()).catch(() => {});
    };
  }, [reload]);

  const filesByPath = useMemo(() => new Map(data.files.map((f) => [f.path, f])), [data.files]);
  const workspaceFiles = data.files.filter(
    (f) => allWorkspaces || (f.workspace_id || null) === (workspace?.id || null),
  );
  const profileFiles = workspaceFiles.filter((f) => !profile || f.profile_id === profile);
  const filtered = profileFiles.filter((f) => {
    const stamp = f.modified_secs * 1000;
    return (
      (!channel || f.channel === channel) &&
      (!from || stamp + 999 >= new Date(from).getTime()) &&
      (!until || (f.started_ms || stamp) <= new Date(until).getTime()) &&
      (mode === "text" || f.file_name.toLowerCase().includes(query.trim().toLowerCase()))
    );
  });
  const selectedFiles = filtered.filter((f) => checked.has(f.path));
  const checkedPaths = selectedFiles.map((f) => f.path);
  const maxPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, maxPage);
  const visible = filtered.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const oldCount = data.files.filter((f) => f.directory !== data.directory).length;
  const readerFile = reader ? filesByPath.get(reader.path) : undefined;
  const peerFile = peer ? filesByPath.get(peer.path) : undefined;
  const closeDetails = () => {
    setReader(null);
    setPeer(null);
  };
  const resetView = () => {
    setSearch(null);
    setPage(0);
    closeDetails();
  };
  const openReader = (position: ReadingPosition) => {
    setReader(position);
    setLastReadPath(position.path);
    setPeer(null);
  };
  const selectableProfiles = [
    ...new Map(
      workspaceFiles
        .filter((f) => f.profile_id)
        .map((f) => [f.profile_id!, f.profile_name || f.profile_id!]),
    ).entries(),
  ];

  const operate = async (action: string, paths: string[], origin?: LogOrigin) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const reply = await historyRequest<OperationResult>(action, {
        paths,
        ...(origin ? { origin } : {}),
      });
      // 先刷新文件表，再保留操作报告，防止刷新覆盖部分失败。
      await reload();
      setNotice(
        t("logHistory.batchResult", { done: reply.succeeded.length, failed: reply.failed.length }),
      );
      if (reply.failed.length)
        setError(reply.failed.map((f) => f.path + " · " + f.error).join("\n"));
      setChecked(new Set(reply.failed.map((f) => f.path)));
      setOriginDialog(null);
      resetView();
    } catch (err) {
      setOriginDialog(null);
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  const editOrigin = async (action: "import" | "assign") => {
    setError("");
    try {
      const picked =
        action === "import"
          ? await open({
              multiple: true,
              filters: [{ name: t("logHistory.logs"), extensions: ["log", "txt"] }],
            })
          : checkedPaths;
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      if (!paths.length) return;
      const [workspaces, profiles] = await Promise.all([
        invoke<DeviceWorkspace[]>("workspace_list"),
        invoke<LogProfile[]>("log_profiles_list"),
      ]);
      setOriginDialog({ action, paths, workspaces, profiles });
    } catch (err) {
      setError(String(err));
    }
  };
  const remove = async () => {
    const paths = selectedFiles.filter((f) => !f.active);
    if (!paths.length) return;
    try {
      const approved = await confirm(
        t("logHistory.confirmDelete", {
          count: paths.length,
          size: sizeLabel(paths.reduce((sum, f) => sum + f.size_bytes, 0)),
          active: selectedFiles.length - paths.length,
        }),
        { title: t("logHistory.delete"), kind: "warning" },
      );
      if (approved)
        await operate(
          "delete",
          paths.map((f) => f.path),
        );
    } catch (err) {
      setError(String(err));
    }
  };
  const reveal = async (path?: string) => {
    try {
      await historyRequest("reveal", path ? { path } : {});
    } catch (err) {
      setError(String(err));
    }
  };
  const singleFile = filtered.find((file) => file.path === (readerFile?.path || lastReadPath));
  const searchPaths =
    scope === "selected"
      ? checkedPaths
      : scope === "current"
        ? singleFile
          ? [singleFile.path]
          : []
        : filtered.map((f) => f.path);
  const bodySearch = () => {
    if (!query.trim() || !searchPaths.length) return;
    setSearch({ query: query.trim(), paths: searchPaths });
    closeDetails();
  };
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden">
      <div className="ui-toolbar flex shrink-0 flex-wrap items-center gap-2">
        <select
          className="ui-select max-w-44"
          aria-label={t("logHistory.workspace")}
          value={allWorkspaces ? "all" : "current"}
          onChange={(e) => {
            setAllWorkspaces(e.target.value === "all");
            setProfile("");
            setChannel("");
            setChecked(new Set());
            resetView();
          }}
        >
          <option value="current">{workspace?.name || t("logHistory.global")}</option>
          <option value="all">{t("logHistory.allWorkspaces")}</option>
        </select>
        <select
          aria-label={t("logHistory.searchMode")}
          value={mode}
          className="ui-select"
          onChange={(e) => {
            setMode(e.target.value as typeof mode);
            if (e.target.value === "name") closeDetails();
            setQuery("");
            setSearch(null);
            setPage(0);
          }}
        >
          <option value="name">{t("logHistory.filename")}</option>
          <option value="text">{t("logHistory.contents")}</option>
        </select>
        <input
          value={query}
          type="search"
          aria-label={t("logHistory.search")}
          placeholder={t(
            mode === "name" ? "logHistory.filePlaceholder" : "logHistory.bodyPlaceholder",
          )}
          className="ui-input min-w-24 flex-1"
          onChange={(e) => {
            setQuery(e.target.value);
            if (mode === "name") closeDetails();
            setSearch(null);
            setPage(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && mode === "text") bodySearch();
          }}
        />
        {mode === "text" && (
          <>
            <select
              className="ui-select"
              aria-label={t("logHistory.searchScope")}
              value={scope}
              onChange={(e) => {
                setScope(e.target.value);
                setSearch(null);
              }}
            >
              <option value="filtered">{t("logHistory.filtered")}</option>
              <option value="selected">{t("logHistory.selection")}</option>
              <option value="current">{t("logHistory.currentFile")}</option>
            </select>
            <button
              type="button"
              className="ui-btn-primary"
              disabled={!query.trim() || !searchPaths.length}
              onClick={bodySearch}
            >
              {t("logHistory.search")}
            </button>
          </>
        )}
        <button
          type="button"
          aria-expanded={filters}
          className="ui-btn-secondary"
          onClick={() => setFilters(!filters)}
        >
          {t("logHistory.filters")}
          {profile || channel || from || until ? " ●" : ""}
        </button>
        <button
          type="button"
          className="ui-btn-secondary"
          disabled={busy}
          onClick={() => void editOrigin("import")}
        >
          {t("logHistory.import")}
        </button>
        <button
          type="button"
          className="ui-btn-secondary"
          title={t("logHistory.refresh")}
          aria-label={t("logHistory.refresh")}
          disabled={loading}
          onClick={() => {
            setError("");
            void reload();
          }}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      {filters && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
          <select
            className="ui-select max-w-40"
            aria-label={t("logHistory.profile")}
            value={profile}
            onChange={(e) => {
              setProfile(e.target.value);
              setChannel("");
              resetView();
            }}
          >
            <option value="">{t("logHistory.allProfiles")}</option>
            {selectableProfiles.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select
            className="ui-select max-w-40"
            aria-label={t("logHistory.channel")}
            value={channel}
            onChange={(e) => {
              setChannel(e.target.value);
              resetView();
            }}
          >
            <option value="">{t("logHistory.allChannels")}</option>
            {suggestChannels(profileFiles).map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <label>
            {t("logHistory.from")}{" "}
            <input
              className="ui-input"
              type="datetime-local"
              max={until || undefined}
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                resetView();
              }}
            />
          </label>
          <label>
            {t("logHistory.until")}{" "}
            <input
              className="ui-input"
              type="datetime-local"
              min={from || undefined}
              value={until}
              onChange={(e) => {
                setUntil(e.target.value);
                resetView();
              }}
            />
          </label>
          <button
            type="button"
            className="ui-btn-secondary"
            onClick={() => {
              setProfile("");
              setChannel("");
              setFrom("");
              setUntil("");
              resetView();
            }}
          >
            {t("logHistory.reset")}
          </button>
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="ui-alert-err max-h-28 shrink-0 overflow-auto whitespace-pre-line break-all text-xs"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="shrink-0 text-xs">
          {notice}
        </p>
      )}
      {reader && readerFile ? (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
            <button type="button" className="ui-btn-secondary" onClick={closeDetails}>
              {t(search ? "logHistory.backResults" : "logHistory.backList")}
            </button>
            <strong className="min-w-0 flex-1 truncate" title={readerFile.path}>
              {readerFile.file_name}
            </strong>
            <button
              type="button"
              className="ui-btn-secondary"
              onClick={() => void reveal(readerFile.path)}
            >
              {t("logHistory.reveal")}
            </button>
            <label>
              {t("logHistory.compare")}{" "}
              <select
                className="ui-select max-w-48"
                value={peerFile?.path ?? ""}
                onChange={(e) => setPeer(e.target.value ? { path: e.target.value } : null)}
              >
                <option value="">{t("logHistory.choosePeer")}</option>
                {workspaceFiles
                  .filter((f) => f.path !== reader.path)
                  .map((f) => (
                    <option value={f.path} key={f.path}>
                      {f.channel ? f.channel + " · " : ""}
                      {f.file_name}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {peerFile && (
            <p className="shrink-0 text-xs text-slate-500">{t("logHistory.clockHint")}</p>
          )}
          <div
            className={
              "grid min-h-0 min-w-0 flex-1 gap-2 " + (peerFile ? "grid-cols-2" : "grid-cols-1")
            }
          >
            <FileReader
              file={readerFile}
              position={reader}
              query={search?.query ?? ""}
              onSync={
                peerFile &&
                peerFile.managed &&
                ["serial", "adb", "bridge", "usb-cdc"].includes(peerFile.source ?? "")
                  ? (time) => setPeer({ path: peerFile.path, time })
                  : undefined
              }
            />
            {peer && peerFile && (
              <FileReader
                file={peerFile}
                position={peer}
                query={search?.query ?? ""}
                onSync={
                  readerFile.managed &&
                  ["serial", "adb", "bridge", "usb-cdc"].includes(readerFile.source ?? "")
                    ? (time) => setReader({ path: reader.path, time })
                    : undefined
                }
              />
            )}
          </div>
        </>
      ) : null}
      {search && (
        <div className={readerFile ? "hidden" : "flex min-h-0 flex-1 flex-col gap-2"}>
          <button
            type="button"
            className="ui-btn-secondary self-start"
            onClick={() => setSearch(null)}
          >
            {t("logHistory.backList")}
          </button>
          <ContentSearch
            paths={search.paths}
            files={filesByPath}
            query={search.query}
            open={openReader}
          />
        </div>
      )}
      {!readerFile && !search && (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
            <span>{t("logHistory.fileCount", { count: filtered.length })}</span>
            {selectedFiles.length > 0 && (
              <>
                <span>
                  {t("logHistory.selectedSize", {
                    count: selectedFiles.length,
                    size: sizeLabel(selectedFiles.reduce((n, f) => n + f.size_bytes, 0)),
                  })}
                </span>
                <button
                  type="button"
                  className="ui-btn-secondary"
                  disabled={busy || selectedFiles.some((f) => f.active)}
                  onClick={() => void editOrigin("assign")}
                >
                  {t("logHistory.assign")}
                </button>
                <button
                  type="button"
                  className="ui-btn-danger"
                  disabled={busy || selectedFiles.every((f) => f.active)}
                  onClick={() => void remove()}
                >
                  {t("logHistory.delete")}
                </button>
              </>
            )}
            <span className="min-w-4 flex-1" />
            {oldCount > 0 && (
              <button
                type="button"
                className="ui-btn-secondary"
                onClick={() => setMigration({ destination: data.directory })}
              >
                {t("logHistory.collect", { count: oldCount })}
              </button>
            )}
            <button
              type="button"
              title={data.directory}
              disabled={!data.directory}
              className="ui-btn-secondary max-w-full"
              onClick={() => void reveal()}
            >
              <FolderOpen size={14} />
              <span className="min-w-0 max-w-64 truncate">{data.directory}</span>
            </button>
            <button
              type="button"
              className="ui-btn-secondary"
              onClick={async () => {
                try {
                  const target = await open({ directory: true });
                  if (typeof target === "string" && target !== data.directory)
                    setMigration({ target, destination: target });
                } catch (reason) {
                  setError(String(reason));
                }
              }}
            >
              {t("logHistory.changeDir")}
            </button>
          </div>
          <FileTable
            visible={visible}
            checked={checked}
            allWorkspaces={allWorkspaces}
            loading={loading}
            onCheck={setChecked}
            onRead={(path) => openReader({ path })}
            onReveal={(path) => void reveal(path)}
          />
          {maxPage > 0 && (
            <div className="flex items-center justify-end gap-2 text-xs">
              <button
                className="ui-btn-secondary"
                disabled={!currentPage}
                onClick={() => setPage(currentPage - 1)}
              >
                {t("logHistory.prev")}
              </button>
              <span>
                {currentPage + 1} / {maxPage + 1}
              </span>
              <button
                className="ui-btn-secondary"
                disabled={currentPage === maxPage}
                onClick={() => setPage(currentPage + 1)}
              >
                {t("logHistory.next")}
              </button>
            </div>
          )}
        </>
      )}
      {migration && (
        <DirectoryMigration
          {...migration}
          onApplied={(result) => {
            setNotice(
              t("logHistory.batchResult", {
                done: result.succeeded.length,
                failed: result.failed.length,
              }),
            );
            void reload();
          }}
          onClose={() => setMigration(null)}
        />
      )}
      {originDialog && (
        <OriginDialog
          {...originDialog}
          count={originDialog.paths.length}
          files={data.files}
          initialWorkspace={workspace}
          close={() => setOriginDialog(null)}
          apply={(origin) => operate(originDialog.action, originDialog.paths, origin)}
        />
      )}
    </section>
  );
}
