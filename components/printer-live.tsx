"use client";

import { Loader2, Maximize, Minimize, Play, Printer, VideoOff } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { LiveEngineModule, LivePlayer, LiveQuality, LiveQualityChoice, LiveState } from "@/lib/live-engine";
import { LIVE_BASE_URL, PRINTER_URLS, usePrinterStatus, type PrinterState, type PrinterStatus } from "@/lib/printer";
import { cn, formatLisbonTime } from "@/lib/utils";

const QUALITY_KEY = "live-cam-quality";
const AUTO_KEY = "live-cam-auto-q";

// The playback engine is served by the stream server so fixes ship without rebuilding the site.
const ENGINE_URL = `${LIVE_BASE_URL}/assets/live-engine.js`;
let engine: Promise<LiveEngineModule> | null = null;
let engineFailures = 0;
function loadEngine() {
  // Browsers cache a failed module import, so a retry needs a fresh URL.
  const url = engineFailures ? `${ENGINE_URL}?retry=${engineFailures}` : ENGINE_URL;
  engine ??= (import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url) as Promise<LiveEngineModule>).catch((e) => {
    engine = null;
    engineFailures++;
    throw e;
  });
  return engine;
}

type IOSVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };
type WebkitElement = HTMLElement & { webkitRequestFullscreen?: () => void };
type WebkitDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };

const STATE_LABEL: Record<PrinterState, string> = {
  RUNNING: "Printing",
  PREPARE: "Preparing",
  PAUSE: "Paused",
  FINISH: "Finished",
  FAILED: "Failed",
  IDLE: "Idle",
  OFFLINE: "Switched off",
};

/** The printer cam plus its status details. Polls status and swaps between offline card and live video on its own. */
export function PrinterLive() {
  const { status, error, refresh } = usePrinterStatus();
  const [ratio, setRatio] = useState(16 / 9); // until the stream reports its real size

  let cam: ReactNode;
  if (status?.live) {
    cam = <CamVideo viewers={status.viewers} onDrop={refresh} onRatio={setRatio} />;
  } else if (status || error) {
    cam = (
      <Offline icon={Printer} title="Not printing">
        {status ? "The camera turns on when a print starts." : "Status unavailable."}
      </Offline>
    );
  } else {
    cam = <Overlay>Checking…</Overlay>;
  }

  return (
    // Player and stats share the stream's width, never taller than 80% of the screen.
    <div className="mx-auto mt-8" style={{ width: `min(100%, ${80 * ratio}vh)` }}>
      <section
        aria-label="3D printer camera"
        style={{ aspectRatio: ratio }}
        className="group/cam relative w-full overflow-hidden rounded-xl text-white"
      >
        {cam}
      </section>
      {status ? <Details status={status} /> : null}
    </div>
  );
}

/** Compact stats under the cam; the video is the focus. */
function Details({ status }: { status: PrinterStatus }) {
  const time = (iso: string) => formatLisbonTime(new Date(iso));
  const minutes = status.remaining_minutes;
  const progress = status.progress == null ? null : Math.max(0, Math.min(100, status.progress));
  const stats: [string, ReactNode][] = [["Status", status.printer_online ? STATE_LABEL[status.state] : "Printer offline"]];
  if (progress != null) stats.push(["Progress", `${progress}%`]);
  if (status.layer != null && status.total_layers) stats.push(["Layer", `${status.layer} / ${status.total_layers}`]);
  if (status.live && minutes != null) {
    const left = minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
    stats.push(["Time left", status.eta ? `${left}, done ~${time(status.eta)}` : left]);
  }
  stats.push(["Last update", time(status.updated_at)]);

  return (
    <section aria-label="Print details" className="mt-4">
      {progress != null ? (
        <div
          role="progressbar"
          aria-label="Print progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
          className="h-1 overflow-hidden rounded-full bg-[color:var(--page-line-strong)]"
        >
          <div className="h-full bg-white motion-safe:transition-[width] motion-safe:duration-500" style={{ width: `${progress}%` }} />
        </div>
      ) : null}
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 sm:flex sm:flex-wrap sm:gap-x-10">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt className="text-[13px] text-[color:var(--page-faint)]">{label}</dt>
            <dd className="text-[15px] tabular-nums text-[color:var(--page-prose)]">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Offline({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon: typeof VideoOff;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
      <Icon className="mb-1 size-8 text-[color:var(--page-faint)] max-[359px]:hidden" aria-hidden="true" />
      <h2 className="text-[17px] font-medium">{title}</h2>
      <p role="status" className="max-w-[36ch] text-[15px] text-pretty text-[color:var(--page-muted)]">
        {children}
      </p>
      {action}
    </div>
  );
}

function Overlay({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center gap-2 text-[15px] text-[color:var(--page-muted)] text-shadow-md">
      <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
      <span role="status">{children}</span>
    </div>
  );
}

const store = {
  get(area: "localStorage" | "sessionStorage", key: string) {
    try {
      return window[area].getItem(key);
    } catch {
      return null;
    }
  },
  set(area: "localStorage" | "sessionStorage", key: string, value: string) {
    try {
      window[area].setItem(key, value);
    } catch {
      // private mode or storage blocked: the choice just isn't remembered
    }
  },
};

/** Hint for Auto: SD on Data Saver or slow connections, else whatever Auto last picked in this tab. */
function startQuality(): LiveQuality {
  const c = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (c && (c.saveData || ["slow-2g", "2g", "3g"].includes(c.effectiveType ?? ""))) return "sd";
  return store.get("sessionStorage", AUTO_KEY) === "sd" ? "sd" : "hd";
}

/** Live cam, played by the server's live engine (buffering, reconnects and HD/SD switching all happen there). */
function CamVideo({
  viewers,
  onDrop,
  onRatio,
}: {
  viewers: number;
  onDrop: () => void;
  onRatio: (ratio: number) => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<LivePlayer | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [state, setState] = useState<(LiveState & { stuck: boolean }) | null>(null);

  // One engine per mount/retry; destroy() is idempotent, so Strict Mode's double mount is safe.
  useEffect(() => {
    const video = videoRef.current!;
    let player: LivePlayer | null = null;
    let cancelled = false;
    let last = "";
    loadEngine().then(
      (mod) => {
        if (cancelled) return;
        const saved = store.get("localStorage", QUALITY_KEY);
        player = mod.createLivePlayer(video, {
          wsUrl: PRINTER_URLS.feed,
          hlsUrl: PRINTER_URLS.hls,
          audio: false,
          quality: saved === "hd" || saved === "sd" ? saved : "auto",
          startQuality: startQuality(),
          onState: (s) => {
            if (s.choice === "auto") store.set("sessionStorage", AUTO_KEY, s.quality);
            if (s.status === "reconnecting" && last !== "reconnecting") onDrop(); // re-check status: if the print ended, this unmounts
            last = s.status;
            setState({ ...s, stuck: video.paused });
          },
        });
        playerRef.current = player;
      },
      () => {
        if (!cancelled) setLoadFailed(true);
      },
    );
    return () => {
      cancelled = true;
      player?.destroy();
      playerRef.current = null;
    };
  }, [attempt, onDrop]);

  // The frame follows the stream's size, which changes between HD (1536×1080) and SD (1024×720).
  useEffect(() => {
    const video = videoRef.current!;
    const onResize = () => {
      if (video.videoWidth && video.videoHeight) onRatio(video.videoWidth / video.videoHeight);
    };
    video.addEventListener("loadedmetadata", onResize);
    video.addEventListener("resize", onResize);
    return () => {
      video.removeEventListener("loadedmetadata", onResize);
      video.removeEventListener("resize", onResize);
    };
  }, [onRatio]);

  useEffect(() => {
    const onFullscreen = () => {
      const doc = document as WebkitDocument;
      setFullscreen(Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("webkitfullscreenchange", onFullscreen);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreen);
      document.removeEventListener("webkitfullscreenchange", onFullscreen);
    };
  }, []);

  const toggleFullscreen = () => {
    const doc = document as WebkitDocument;
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      (doc.exitFullscreen?.bind(doc) ?? doc.webkitExitFullscreen?.bind(doc))?.();
      return;
    }
    const frame = frameRef.current as WebkitElement;
    if (frame.requestFullscreen) frame.requestFullscreen().catch(() => {});
    else if (frame.webkitRequestFullscreen) frame.webkitRequestFullscreen();
    else (videoRef.current as IOSVideo).webkitEnterFullscreen?.(); // iPhone: native fullscreen on the video only
  };

  const cycleQuality = () => {
    if (!state) return;
    const next = ({ auto: "hd", hd: "sd", sd: "auto" } as const satisfies Record<LiveQualityChoice, LiveQualityChoice>)[state.choice];
    store.set("localStorage", QUALITY_KEY, next);
    playerRef.current?.setQuality(next);
  };

  const retry = () => {
    setLoadFailed(false);
    setState(null);
    setAttempt((a) => a + 1);
  };

  const status = loadFailed ? "error" : (state?.status ?? "connecting");
  const label = state?.quality.toUpperCase();

  let overlay: ReactNode = null;
  if (status === "error") {
    overlay = (
      <Offline
        icon={VideoOff}
        title="Can't play the video"
        action={
          <button type="button" onClick={retry} className="mt-2 text-[15px] font-medium underline underline-offset-4 hover:opacity-80">
            Retry
          </button>
        }
      >
        {loadFailed ? "The player didn't load." : "Try Chrome, Firefox or Safari."}
      </Offline>
    );
  } else if (status === "connecting" || (status === "reconnecting" && state?.stuck)) {
    overlay = <Overlay>{status === "reconnecting" ? "Reconnecting…" : "Connecting…"}</Overlay>;
  } else if (status === "buffering") {
    overlay = (
      <div className="absolute inset-0 z-20 flex items-center justify-center" role="status" aria-label="Buffering">
        <Loader2 className="size-9 drop-shadow-md motion-safe:animate-spin" aria-hidden="true" />
      </div>
    );
  } else if (status === "paused") {
    // Resumes at the live edge, not where it paused.
    overlay = (
      <button
        type="button"
        onClick={() => playerRef.current?.goLive()}
        aria-label="Play live"
        className="absolute top-1/2 left-1/2 z-20 inline-flex size-16 -translate-1/2 items-center justify-center drop-shadow-lg transition-opacity hover:opacity-80"
      >
        <Play className="size-7 fill-current" aria-hidden="true" />
      </button>
    );
  }

  return (
    <div ref={frameRef} className="absolute inset-0 bg-black">
      <video ref={videoRef} className="absolute inset-0 size-full object-contain" aria-label="3D printer live camera" muted playsInline />

      {overlay}

      <div className="pointer-events-none absolute top-3 left-3.5 z-20 flex items-center gap-3 text-[13px] text-shadow-md">
        <span className="inline-flex items-center gap-1.5 font-semibold tracking-wide">
          <span className="size-2 rounded-full bg-red-500 motion-safe:animate-pulse" aria-hidden="true" />
          LIVE
        </span>
        <span className="tabular-nums">{viewers} watching</span>
      </div>

      {state && status !== "error" ? (
        <button
          type="button"
          onClick={cycleQuality}
          aria-label={`Video quality: ${state.choice === "auto" ? `automatic, currently ${label}` : label}. Change quality`}
          className="absolute top-1.5 right-2 z-20 inline-flex h-8 items-center gap-1.5 rounded-md px-1.5 text-[13px] font-semibold tracking-wide text-shadow-md transition-opacity hover:opacity-80"
        >
          {state.choice === "auto" ? <span className="font-normal text-white/80">Auto ·</span> : null}
          {label}
        </button>
      ) : null}

      <button
        type="button"
        onClick={toggleFullscreen}
        aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
        title={fullscreen ? "Exit fullscreen" : "Fullscreen"}
        className={cn(
          "absolute right-2 bottom-2 z-20 inline-flex size-10 items-center justify-center drop-shadow-md transition-opacity hover:opacity-80",
          "[@media(hover:hover)]:opacity-0 group-hover/cam:opacity-100 focus-visible:opacity-100",
        )}
      >
        {fullscreen ? <Minimize className="size-5" aria-hidden="true" /> : <Maximize className="size-5" aria-hidden="true" />}
      </button>
    </div>
  );
}
