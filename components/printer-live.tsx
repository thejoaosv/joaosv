"use client";

import { Loader2, Maximize, Minimize, Play, Printer, VideoOff } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PRINTER_URLS, usePrinterStatus, type PrinterState, type PrinterStatus } from "@/lib/printer";
import { cn, formatLisbonTime } from "@/lib/utils";

// go2rtc negotiates from this list; the camera is video-only, so no audio codecs.
const CODECS = ["avc1.640029", "avc1.64002A", "avc1.640033", "hvc1.1.6.L153.B0"];
const LIVE_WINDOW_S = 5;
const MAX_QUEUED_BYTES = 4 * 1024 * 1024; // ~16 s at 2 Mbit/s: if appends stall this long, reconnect

type MediaSourceCtor = typeof MediaSource;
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

const LAST_STATE: Partial<Record<PrinterState, string>> = {
  FINISH: "The last print finished.",
  FAILED: "The last print stopped.",
  IDLE: "The printer is idle.",
  OFFLINE: "The printer is switched off.",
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
      <Offline icon={Printer} title="Not printing right now">
        The camera goes live automatically when a print starts.{" "}
        {status ? LAST_STATE[status.state] : "Status unavailable right now."}
      </Offline>
    );
  } else {
    cam = <Overlay>Checking the printer…</Overlay>;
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

function Offline({ icon: Icon, title, children }: { icon: typeof VideoOff; title: string; children: ReactNode }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
      <Icon className="mb-1 size-8 text-[color:var(--page-faint)] max-[359px]:hidden" aria-hidden="true" />
      <h2 className="text-[17px] font-medium">{title}</h2>
      <p role="status" className="max-w-[36ch] text-[15px] text-pretty text-[color:var(--page-muted)]">
        {children}
      </p>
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

/** go2rtc MSE-over-WebSocket feed, with native HLS for old iOS. */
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
  const failuresRef = useRef(0);
  const onDropRef = useRef(onDrop);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<"connecting" | "reconnecting" | "ready" | "unsupported">("connecting");
  const [paused, setPaused] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    onDropRef.current = onDrop;
  }, [onDrop]);

  // One MediaSource + WebSocket per attempt, rebuilt from scratch on every reconnect.
  useEffect(() => {
    const video = videoRef.current!;
    const win = window as Window & { ManagedMediaSource?: MediaSourceCtor };
    const MS = win.ManagedMediaSource ?? ("MediaSource" in window ? MediaSource : undefined);
    const codecs = MS ? CODECS.filter((c) => MS.isTypeSupported(`video/mp4; codecs="${c}"`)).join() : "";
    let disposed = false;
    let failed = false;
    let retryTimer = 0;

    const play = () => video.play().catch(() => {}); // a refused autoplay shows the play button
    const fail = () => {
      if (disposed || failed) return;
      failed = true;
      setPhase("reconnecting");
      onDropRef.current(); // re-check status: if the print ended, this component unmounts
      const delay = Math.min(30_000, 5_000 * 2 ** failuresRef.current++);
      retryTimer = window.setTimeout(() => setAttempt((a) => a + 1), delay);
    };
    const onLoaded = () => {
      failuresRef.current = 0;
      setPhase("ready");
    };
    video.addEventListener("loadeddata", onLoaded);
    video.addEventListener("error", fail);

    // Old iOS Safari: no MSE at all, but native HLS.
    if (!codecs) {
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = PRINTER_URLS.hls;
        play();
      } else {
        setPhase("unsupported");
      }
      return () => {
        disposed = true;
        window.clearTimeout(retryTimer);
        video.removeEventListener("loadeddata", onLoaded);
        video.removeEventListener("error", fail);
        video.removeAttribute("src");
        video.load();
      };
    }

    const ms = new MS!();
    let objectUrl = "";
    let ws: WebSocket | null = null;
    let sb: SourceBuffer | null = null;
    let queue: ArrayBuffer[] = [];
    let queued = 0;

    const append = (data: BufferSource) => {
      try {
        sb!.appendBuffer(data);
      } catch {
        fail();
      }
    };

    // Mirrors go2rtc's onmse(): flush the queue, keep a 5 s window, chase the live edge.
    const onUpdateEnd = () => {
      if (!sb || sb.updating) return;
      if (queued) {
        const data = new Uint8Array(queued);
        let offset = 0;
        for (const chunk of queue) {
          data.set(new Uint8Array(chunk), offset);
          offset += chunk.byteLength;
        }
        queue = [];
        queued = 0;
        append(data);
        return; // trim on the next updateend
      }
      const buffered = sb.buffered;
      if (!buffered.length) return;
      const end = buffered.end(buffered.length - 1);
      const start = end - LIVE_WINDOW_S;
      if (start > buffered.start(0)) {
        try {
          sb.remove(buffered.start(0), start);
          ms.setLiveSeekableRange?.(start, end);
        } catch {
          // MediaSource closing; the next attempt starts clean
        }
      }
      if (video.currentTime < start) video.currentTime = start;
      video.playbackRate = Math.max(0.1, end - video.currentTime);
    };

    const onSourceOpen = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = "";
      const socket = new WebSocket(PRINTER_URLS.feed);
      ws = socket;
      socket.binaryType = "arraybuffer";
      socket.onopen = () => socket.send(JSON.stringify({ type: "mse", value: codecs }));
      socket.onclose = fail;
      socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        if (typeof event.data === "string") {
          let msg: { type?: string; value?: string };
          try {
            msg = JSON.parse(event.data);
          } catch {
            return;
          }
          if (msg.type === "error") return fail();
          if (msg.type === "mse" && msg.value && !sb) {
            try {
              sb = ms.addSourceBuffer(msg.value);
            } catch {
              return setPhase("unsupported");
            }
            sb.mode = "segments";
            sb.addEventListener("updateend", onUpdateEnd);
          }
          return;
        }
        if (!sb) return;
        if (sb.updating || queued) {
          queue.push(event.data);
          queued += event.data.byteLength;
          if (queued > MAX_QUEUED_BYTES) fail();
        } else {
          append(event.data);
        }
      };
    };

    ms.addEventListener("sourceopen", onSourceOpen, { once: true });
    if (win.ManagedMediaSource) {
      video.disableRemotePlayback = true; // required for ManagedMediaSource (Safari 17.1+, iPhone)
      video.srcObject = ms;
    } else {
      objectUrl = URL.createObjectURL(ms);
      video.src = objectUrl;
    }
    play();

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      ms.removeEventListener("sourceopen", onSourceOpen);
      video.removeEventListener("loadeddata", onLoaded);
      video.removeEventListener("error", fail);
      sb?.removeEventListener("updateend", onUpdateEnd);
      const socket = ws;
      if (socket) {
        socket.onclose = socket.onmessage = null;
        // Closing mid-handshake logs a console error; close right after it opens instead.
        if (socket.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
        else socket.close();
      }
      if (ms.readyState === "open") {
        try {
          ms.endOfStream();
        } catch {
          // a SourceBuffer was mid-update; detaching below ends it anyway
        }
      }
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      video.srcObject = null;
      video.removeAttribute("src");
      video.load();
    };
  }, [attempt]);

  useEffect(() => {
    const video = videoRef.current!;
    const sync = () => setPaused(video.paused);
    const onFullscreen = () => {
      const doc = document as WebkitDocument;
      setFullscreen(Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement));
    };
    const onResize = () => video.videoWidth && video.videoHeight && onRatio(video.videoWidth / video.videoHeight);
    video.addEventListener("resize", onResize); // fires once the size is known and whenever it changes
    video.addEventListener("play", sync);
    video.addEventListener("pause", sync);
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("webkitfullscreenchange", onFullscreen);
    return () => {
      video.removeEventListener("resize", onResize);
      video.removeEventListener("play", sync);
      video.removeEventListener("pause", sync);
      document.removeEventListener("fullscreenchange", onFullscreen);
      document.removeEventListener("webkitfullscreenchange", onFullscreen);
    };
  }, [onRatio]);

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

  const ready = phase === "ready";

  return (
    <div ref={frameRef} className="absolute inset-0 bg-black">
      <video ref={videoRef} className="absolute inset-0 size-full object-contain" aria-label="3D printer live camera" muted playsInline autoPlay />

      <div className="pointer-events-none absolute top-3 left-3.5 flex items-center gap-3 text-[13px] text-shadow-md">
        <span className="inline-flex items-center gap-1.5 font-semibold tracking-wide">
          <span className="size-2 rounded-full bg-red-500 motion-safe:animate-pulse" aria-hidden="true" />
          LIVE
        </span>
        <span className="tabular-nums">{viewers} watching</span>
      </div>

      {phase === "unsupported" ? (
        <Offline icon={VideoOff} title="Can't play here">
          This browser can&apos;t play the live feed. Try a recent Chrome, Firefox or Safari.
        </Offline>
      ) : !ready ? (
        <Overlay>{phase === "reconnecting" ? "Reconnecting…" : "Connecting…"}</Overlay>
      ) : paused ? (
        <button
          type="button"
          onClick={() => videoRef.current!.play().catch(() => {})}
          aria-label="Play"
          className="absolute top-1/2 left-1/2 inline-flex size-16 -translate-1/2 items-center justify-center drop-shadow-lg transition-opacity hover:opacity-80"
        >
          <Play className="size-7 fill-current" aria-hidden="true" />
        </button>
      ) : null}

      {ready ? (
        <button
          type="button"
          onClick={toggleFullscreen}
          aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
          title={fullscreen ? "Exit fullscreen" : "Fullscreen"}
          className={cn(
            "absolute right-2 bottom-2 inline-flex size-10 items-center justify-center drop-shadow-md transition-opacity hover:opacity-80",
            "[@media(hover:hover)]:opacity-0 group-hover/cam:opacity-100 focus-visible:opacity-100",
          )}
        >
          {fullscreen ? <Minimize className="size-5" aria-hidden="true" /> : <Maximize className="size-5" aria-hidden="true" />}
        </button>
      ) : null}
    </div>
  );
}
