import { useCallback, useEffect, useRef, useState } from "react";

/** Public, read-only live server. Not a secret. */
export const LIVE_BASE_URL = (process.env.NEXT_PUBLIC_LIVE_BASE_URL ?? "https://live.joaosv.dev").replace(/\/+$/, "");

export const PRINTER_URLS = {
  status: `${LIVE_BASE_URL}/status`,
  feed: `${LIVE_BASE_URL.replace(/^http/, "ws")}/live/ws`,
  hls: `${LIVE_BASE_URL}/live/stream.m3u8`,
};

export type PrinterState = "RUNNING" | "PREPARE" | "PAUSE" | "FINISH" | "FAILED" | "IDLE" | "OFFLINE";

export type PrinterStatus = {
  live: boolean;
  state: PrinterState;
  printer_online: boolean;
  progress: number | null;
  layer: number | null;
  total_layers: number | null;
  remaining_minutes: number | null;
  eta: string | null;
  updated_at: string;
  viewers: number;
};

const POLL_MS = 10_000; // the server caches 2 s and rate-limits ~2 req/s per IP

/**
 * Polls the printer status every 10 s (slower after errors), pauses while the tab is hidden.
 * `status` is null until the first answer, and after 3 failed polls (then `error` is true).
 */
export function usePrinterStatus() {
  const [state, setState] = useState<{ status: PrinterStatus | null; error: boolean }>({ status: null, error: false });
  const pollRef = useRef<() => void>(() => {});

  useEffect(() => {
    const ctrl = new AbortController();
    let timer = 0;
    let failures = 0;
    let busy = false;

    const poll = async () => {
      window.clearTimeout(timer);
      if (busy) return;
      busy = true;
      try {
        const res = await fetch(PRINTER_URLS.status, { cache: "no-store", signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const status = await res.json();
        if (typeof status?.live !== "boolean") throw new Error("Malformed status");
        failures = 0;
        setState({ status, error: false });
      } catch {
        if (ctrl.signal.aborted) return;
        failures++;
        // Ride out a blip while live; give up on the old status after 3 misses.
        setState((prev) => (prev.status?.live && failures < 3 ? prev : { status: null, error: true }));
      } finally {
        busy = false;
      }
      if (!document.hidden && !ctrl.signal.aborted) {
        timer = window.setTimeout(poll, POLL_MS * Math.min(failures + 1, 6));
      }
    };
    const onVisibility = () => (document.hidden ? window.clearTimeout(timer) : poll());

    pollRef.current = poll;
    poll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      pollRef.current = () => {};
    };
  }, []);

  /** Re-check now, e.g. after the feed drops. */
  const refresh = useCallback(() => pollRef.current(), []);

  return { ...state, refresh };
}
