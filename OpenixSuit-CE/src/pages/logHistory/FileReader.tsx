import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnsiText } from "../../utils/ansi";
import { historyRequest, type ContentPage, type HistoryFile } from "./api";

export interface ReadingPosition {
  path: string;
  offset?: number;
  time?: number;
}

interface Props {
  file: HistoryFile;
  position: ReadingPosition;
  query: string;
  onSync?: (time: number) => void;
}

export function FileReader({ file, position, query, onSync }: Props) {
  const { t } = useTranslation();
  const [page, setPage] = useState<ContentPage | null>(null);
  const [error, setError] = useState("");
  const [ansiEnabled, setAnsiEnabled] = useState(true);
  const [timestampColor, setTimestampColor] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<number | undefined>();
  const [nav, setNav] = useState<{ direction: "before" | "after"; offset?: number } | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const previousPosition = useRef(position);
  // 外部跳转取代本阅读器内的翻页位置。
  if (previousPosition.current !== position) {
    previousPosition.current = position;
    setNav(null);
  }
  useEffect(() => {
    let live = true;
    setBusy(true);
    setError("");
    setPage(null);
    setSelected(undefined);
    async function load() {
      let offset = nav?.offset ?? position.offset;
      if (!nav && position.time !== undefined) {
        const nearest = await historyRequest<{ offset: number }>("locate", {
          path: file.path,
          time_ms: position.time,
        });
        offset = nearest.offset;
      }
      if (!live) return;
      const direction = nav?.direction ?? (offset === undefined ? "before" : "around");
      const data = await historyRequest<ContentPage>("read", {
        path: file.path,
        limit: 120,
        direction,
        offset,
      });
      if (!live) return;
      setPage(data);
      setSelected(direction === "around" ? offset : undefined);
    }
    void load()
      .catch((reason) => {
        if (live) setError(String(reason));
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
  }, [file.path, position, nav]);

  useEffect(() => {
    if (!page || !viewport.current) return;
    const el = viewport.current.querySelector<HTMLElement>('[data-current="true"]');
    if (el)
      viewport.current.scrollTop =
        el.offsetTop - viewport.current.clientHeight / 2 + el.clientHeight / 2;
    else
      viewport.current.scrollTop =
        !nav && position.offset === undefined && position.time === undefined
          ? viewport.current.scrollHeight
          : 0;
  }, [page, position, nav]);
  const selectedLine = page?.lines.find((line) => line.offset === selected);
  const received =
    ["serial", "adb", "bridge", "usb-cdc"].includes(file.source ?? "") && file.managed
      ? selectedLine?.received_ms
      : undefined;
  return (
    <section className="ui-card flex min-h-52 min-w-0 flex-col overflow-hidden">
      <div className="ui-card-header flex-wrap gap-1">
        <strong className="min-w-0 flex-1 truncate text-xs" title={file.path}>
          {file.channel || file.file_name}
        </strong>
        <button
          type="button"
          className="ui-btn-secondary"
          disabled={busy || !page?.has_before}
          onClick={() => page && setNav({ direction: "before", offset: page.start })}
        >
          {t("logHistory.earlier")}
        </button>
        <button
          type="button"
          className="ui-btn-secondary"
          disabled={busy || !page?.has_after}
          onClick={() => page && setNav({ direction: "after", offset: page.end })}
        >
          {t("logHistory.later")}
        </button>
        <details className="relative text-xs">
          <summary className="ui-btn-secondary cursor-pointer">{t("logHistory.display")}</summary>
          <div className="ui-card absolute right-0 z-10 min-w-max space-y-1 p-2">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={ansiEnabled}
                onChange={(e) => setAnsiEnabled(e.target.checked)}
              />
              {t("logHistory.ansi")}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={timestampColor}
                onChange={(e) => setTimestampColor(e.target.checked)}
              />
              {t("logHistory.timestampColor")}
            </label>
          </div>
        </details>
        {onSync && (
          <button
            type="button"
            className="ui-btn-secondary"
            title={t("logHistory.clockHint")}
            disabled={received == null}
            onClick={() => received != null && onSync(received)}
          >
            {t("logHistory.align")}
          </button>
        )}
      </div>
      <div ref={viewport} className="relative min-h-24 flex-1 overflow-auto px-2 py-1">
        {busy && (
          <p role="status" className="text-xs text-slate-500">
            {t("logHistory.loading")}
          </p>
        )}
        {error && (
          <p role="alert" className="ui-alert-err break-all">
            {error}
          </p>
        )}
        {page?.lines.length === 0 && (
          <p className="text-xs text-slate-500">{t("logHistory.emptyFile")}</p>
        )}
        {page?.lines.map((line) => (
          <div
            key={line.offset}
            data-current={line.offset === selected}
            onClick={() => setSelected(line.offset)}
            className={line.offset === selected ? "bg-blue-500/15" : "hover:bg-slate-500/10"}
          >
            <AnsiText
              text={line.text}
              showTimestamps={timestampColor}
              ansiEnabled={ansiEnabled}
              searchQuery={query}
              levelFormat="serial"
            />
          </div>
        ))}
      </div>
    </section>
  );
}
