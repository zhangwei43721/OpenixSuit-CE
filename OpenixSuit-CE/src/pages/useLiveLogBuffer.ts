import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { SerialPaneState } from "./SerialPage";
import { appendHexRows, type BufferedLine } from "./serialFormats";
import type { AdbLogStream } from "./useAdbLogOutput";

const TEXT_LINE_LIMIT = 4000;
const DISPLAY_INTERVAL_MS = 80;
const SCROLL_IDLE_MS = 150;

interface LogContent {
  lines: BufferedLine[];
  hexRows: BufferedLine[];
  endsWithNewline: boolean;
  lastAdbStream?: AdbLogStream;
}

interface LogUpdate {
  content: LogContent;
  newLines: number;
}

interface IncomingLog {
  text: string;
  timestamp: string;
  bytes?: Uint8Array;
  stream?: AdbLogStream;
}

function appendText(lines: BufferedLine[], endsWithNewline: boolean, chunk: string, timestamp: string) {
  if (!chunk) return { lines, endsWithNewline, addedLines: 0 };
  const normalized = chunk.replace(/\r\n?/g, "\n");
  const parts = normalized.split("\n");
  const next = lines.slice();
  let sequence = (next[next.length - 1]?.sequence ?? -1) + 1;

  let first = 0;
  if (!endsWithNewline && next.length > 0) {
    const previousLine = next[next.length - 1];
    next[next.length - 1] = { ...previousLine, text: previousLine.text + parts[0] };
    first = 1;
  }

  let addedLines = 0;
  for (let index = first; index < parts.length; index++) {
    if (index === parts.length - 1 && !parts[index]) continue;
    next.push({ sequence: sequence++, ts: timestamp, text: parts[index] });
    addedLines++;
  }
  return {
    lines: next.length > TEXT_LINE_LIMIT ? next.slice(-TEXT_LINE_LIMIT) : next,
    endsWithNewline: normalized.endsWith("\n"),
    addedLines,
  };
}

export function useLiveLogBuffer(updatePanes: Dispatch<SetStateAction<SerialPaneState[]>>) {
  const buffers = useRef(new Map<string, LogUpdate>());
  const changed = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollUntil = useRef(0);

  const publish = useCallback((sessionId?: string) => {
    const updates = new Map<string, LogUpdate>();
    for (const id of sessionId === undefined ? changed.current : [sessionId]) {
      if (!changed.current.delete(id)) continue;
      const update = buffers.current.get(id);
      if (!update) continue;
      updates.set(id, { ...update });
      update.newLines = 0;
    }
    if (!updates.size) return;
    updatePanes((panes) => panes.map((pane) => {
      const update = pane.sessionId ? updates.get(pane.sessionId) : undefined;
      return update ? {
        ...pane, ...update.content,
        followNewLines: pane.followPaused ? pane.followNewLines + update.newLines : 0,
      } : pane;
    }));
  }, [updatePanes]);

  const schedule = useCallback(function schedule() {
    if (timer.current !== null || !changed.current.size) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      if (performance.now() < scrollUntil.current) schedule();
      else publish();
    }, Math.max(DISPLAY_INTERVAL_MS, scrollUntil.current - performance.now()));
  }, [publish]);

  // 各会话保持原有缓冲上限，滚动期间只推迟显示，接收继续进行。
  const deferDisplay = useCallback(() => {
    scrollUntil.current = performance.now() + SCROLL_IDLE_MS;
  }, []);

  const append = useCallback((pane: SerialPaneState, { text, timestamp, bytes, stream }: IncomingLog) => {
    if (!pane.sessionId || (!text && !bytes?.length)) return;
    const previous = buffers.current.get(pane.sessionId);
    const current = previous?.content ?? pane;
    const receivedAt = timestamp ? timestamp.slice(0, 12) : new Date().toTimeString().slice(0, 8);
    const streamChanged = stream !== undefined && current.lastAdbStream !== undefined && current.lastAdbStream !== stream;
    const next = appendText(current.lines, current.endsWithNewline || streamChanged, text, receivedAt);
    buffers.current.set(pane.sessionId, {
      content: {
        lines: next.lines,
        hexRows: bytes ? appendHexRows(current.hexRows, bytes, receivedAt) : current.hexRows,
        endsWithNewline: next.endsWithNewline,
        lastAdbStream: stream ?? current.lastAdbStream,
      },
      newLines: (previous?.newLines ?? 0) + next.addedLines,
    });
    changed.current.add(pane.sessionId);
    schedule();
  }, [schedule]);

  const finish = useCallback((sessionId: string) => {
    publish(sessionId);
    buffers.current.delete(sessionId);
  }, [publish]);

  const clear = (sessionId: string | null) => {
    if (!sessionId) return;
    changed.current.delete(sessionId);
    buffers.current.set(sessionId, { content: { lines: [], hexRows: [], endsWithNewline: true }, newLines: 0 });
  };

  const latest = (pane: SerialPaneState): LogContent =>
    (pane.sessionId ? buffers.current.get(pane.sessionId)?.content : undefined) ?? pane;

  useEffect(() => {
    const live = buffers.current;
    const pending = changed.current;
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      live.clear();
      pending.clear();
    };
  }, []);

  return { append, clear, deferDisplay, finish, latest, publish };
}
