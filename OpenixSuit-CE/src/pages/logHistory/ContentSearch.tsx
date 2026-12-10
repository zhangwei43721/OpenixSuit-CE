import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnsiText } from "../../utils/ansi";
import {
  historyRequest,
  type HistoryFile,
  type SearchCursor,
  type SearchPage,
  type LogHit,
} from "./api";
import type { ReadingPosition } from "./FileReader";

interface Props {
  paths: string[];
  files: Map<string, HistoryFile>;
  query: string;
  open: (where: ReadingPosition) => void;
}

export function ContentSearch({ paths, files, query, open }: Props) {
  const { t } = useTranslation();
  const [page, setPage] = useState<SearchPage | null>(null);
  const [error, setError] = useState("");
  const [cursor, setCursor] = useState<SearchCursor | null>(null);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(true);
  const generation = useRef(0);
  useEffect(() => {
    const revision = ++generation.current;
    const current = () => generation.current === revision;
    setError("");
    setPage(null);
    setBusy(true);
    async function scan() {
      let next = cursor;
      const hits: LogHit[] = [];
      do {
        const result = await historyRequest<SearchPage>("search", {
          paths,
          query,
          cursor: next,
          limit: 25,
          before: 1,
          after: 1,
        });
        if (!current()) return;
        hits.push(...result.hits);
        next = result.next;
      } while (next && !hits.length);
      setPage({ hits, next });
    }
    void scan()
      .catch((err) => {
        if (current()) setError(String(err));
      })
      .finally(() => {
        if (current()) setBusy(false);
      });
    return () => {
      generation.current++;
    };
  }, [paths, query, cursor, retry]);

  return (
    <div className="ui-card flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="ui-card-header flex-wrap">
        <strong className="text-xs">
          {t("logHistory.contentResults", { query, count: paths.length })}
        </strong>
        {busy && (
          <span role="status" className="text-xs text-slate-500">
            {t("logHistory.scanning")}
          </span>
        )}
        {page?.next && (
          <button type="button" className="ui-btn-secondary" onClick={() => setCursor(page.next)}>
            {t("logHistory.nextHits")}
          </button>
        )}
        {error && (
          <button type="button" className="ui-btn-secondary" onClick={() => setRetry((n) => n + 1)}>
            {t("logHistory.retry")}
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {error && (
          <p role="alert" className="ui-alert-err">
            {error}
          </p>
        )}
        {page?.hits.length === 0 && (
          <p className="p-3 text-xs text-slate-500">{t("logHistory.noHits")}</p>
        )}
        {page?.hits.map((hit) => {
          const entry = files.get(hit.path);
          return (
            <button
              type="button"
              key={JSON.stringify([hit.path, hit.offset])}
              onClick={() => open({ path: hit.path, offset: hit.offset })}
              className="block w-full min-w-0 border-b border-slate-200 px-3 py-2 text-left hover:bg-blue-500/10 dark:border-slate-800"
            >
              <span className="block truncate text-xs font-semibold" title={hit.path}>
                {entry?.channel ? entry.channel + " · " : ""}
                {entry?.file_name ?? hit.path}
              </span>
              {hit.before.map((s, index) => (
                <span key={index} className="block truncate font-mono text-xs text-slate-500">
                  {s}
                </span>
              ))}
              <AnsiText text={hit.text} searchQuery={query} showTimestamps levelFormat="serial" />
              {hit.after.map((s, index) => (
                <span key={index} className="block truncate font-mono text-xs text-slate-500">
                  {s}
                </span>
              ))}
            </button>
          );
        })}
      </div>
    </div>
  );
}
