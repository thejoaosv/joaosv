"use client";

import { Loader2, Maximize, Minimize, Play, Printer, VideoOff } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PRINTER_URLS, usePrinterStatus, type PrinterState, type PrinterStatus } from "@/lib/printer";
import { cn, formatLisbonTime } from "@/lib/utils";

// go2rtc negotiates from this list; the camera is video-only, so no audio codecs.
const CODECS = ["avc1.640029", "avc1.64002A", "avc1.640033", "hvc1.1.6.L153.B0"];
const MAX_QUEUED_BYTES = 32 * 1024 * 1024; // appends this far behind means the stream is broken: reconnect

// Jitter buffer: seconds kept ahead of the playhead. Low on good links, grows after each stall.
const BUF_MIN = 1.5;
const BUF_MAX = 8;
const BUF_DECAY_MS = 45_000; // stall-free time after which the target shrinks by 0.5 s

// Automatic quality.
const DOWNSHIFT_WINDOW_MS = 30_000; // 2 stalls on HD within this window: switch to SD
const PROBE_MS = 90_000; // stall-free time on SD before trying HD again (doubles after a failed probe)
const PROBE_MAX_MS = 600_000;
const SWITCH_TIMEOUT_MS = 15_000;
const QUALITY_KEY = "printer-cam-quality";
const AUTO_KEY = "printer-cam-auto-q";

type Quality = "hd" | "sd";
type Choice = "auto" | Quality;
type FeedSlot = { id: number; q: Quality };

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

function startQuality(choice: Choice): Quality {
  if (choice !== "auto") return choice;
  const c = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (c && (c.saveData || ["slow-2g", "2g", "3g"].includes(c.effectiveType ?? ""))) return "sd";
  return store.get("sessionStorage", AUTO_KEY) === "sd" ? "sd" : "hd";
}

/** Live cam with automatic HD/SD switching. A new quality loads underneath and takes over once it plays. */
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
  const [fullscreen, setFullscreen] = useState(false);
  const [q, setQ] = useState<{ choice: Choice; active: FeedSlot; pending: FeedSlot | null }>(() => {
    const saved = store.get("localStorage", QUALITY_KEY);
    const choice: Choice = saved === "hd" || saved === "sd" ? saved : "auto";
    return { choice, active: { id: 0, q: startQuality(choice) }, pending: null };
  });
  // Timers read the latest state through this ref; `commit` keeps it and the rendered state in step.
  const qRef = useRef(q);
  const t = useRef({ probe: 0, switch: 0, stalls: [] as number[], probeMs: PROBE_MS, upgradedAt: 0, nextId: 1 });
  const commit = (next: typeof q) => {
    qRef.current = next;
    setQ(next);
  };

  const scheduleProbe = () => {
    const timers = t.current;
    window.clearTimeout(timers.probe);
    const { choice, active, pending } = qRef.current;
    if (choice !== "auto" || active.q !== "sd" || pending) return;
    timers.probe = window.setTimeout(() => {
      timers.upgradedAt = Date.now();
      switchTo("hd");
    }, timers.probeMs);
  };

  const switchTo = (quality: Quality, choice = qRef.current.choice) => {
    const timers = t.current;
    const { active } = qRef.current;
    window.clearTimeout(timers.probe);
    window.clearTimeout(timers.switch);
    if (choice === "auto") store.set("sessionStorage", AUTO_KEY, quality);
    if (quality === active.q) {
      commit({ choice, active, pending: null });
      scheduleProbe();
      return;
    }
    const pending = { id: timers.nextId++, q: quality };
    commit({ choice, active, pending });
    timers.switch = window.setTimeout(() => {
      // Never came up: keep the old stream.
      if (qRef.current.pending?.id !== pending.id) return;
      if (quality === "hd") timers.probeMs = Math.min(timers.probeMs * 2, PROBE_MAX_MS);
      commit({ ...qRef.current, pending: null });
      scheduleProbe();
    }, SWITCH_TIMEOUT_MS);
  };

  const onFeedPlaying = (id: number, video: HTMLVideoElement) => {
    const cur = qRef.current;
    if (cur.pending?.id !== id) {
      if (id === cur.active.id) scheduleProbe(); // SD resumed after a stall: restart the stall-free timer
      return;
    }
    window.clearTimeout(t.current.switch);
    const old = frameRef.current?.querySelector<HTMLVideoElement>("[data-active] video");
    if (old) video.muted = old.muted;
    t.current.stalls = [];
    commit({ choice: cur.choice, active: cur.pending, pending: null }); // unmounting the old feed closes its socket
    scheduleProbe();
  };

  const onFeedStall = (id: number) => {
    const cur = qRef.current;
    const timers = t.current;
    if (id !== cur.active.id || cur.choice !== "auto") return;
    const now = Date.now();
    timers.stalls = timers.stalls.filter((at) => now - at < DOWNSHIFT_WINDOW_MS).concat(now);
    if (cur.active.q === "hd" && timers.stalls.length >= 2 && !cur.pending) {
      // HD failed again right after a probe: wait longer before the next one.
      if (timers.upgradedAt && now - timers.upgradedAt < 2 * DOWNSHIFT_WINDOW_MS) {
        timers.probeMs = Math.min(timers.probeMs * 2, PROBE_MAX_MS);
      }
      switchTo("sd");
    } else {
      scheduleProbe();
    }
  };

  const cycleQuality = () => {
    const choice = ({ auto: "hd", hd: "sd", sd: "auto" } as const)[qRef.current.choice];
    store.set("localStorage", QUALITY_KEY, choice);
    t.current.probeMs = PROBE_MS;
    t.current.upgradedAt = 0;
    if (choice === "auto") {
      commit({ ...qRef.current, choice });
      scheduleProbe();
    } else {
      switchTo(choice, choice);
    }
  };

  useEffect(() => {
    const timers = t.current;
    const onFullscreen = () => {
      const doc = document as WebkitDocument;
      setFullscreen(Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("webkitfullscreenchange", onFullscreen);
    return () => {
      window.clearTimeout(timers.probe);
      window.clearTimeout(timers.switch);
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
    else frame.querySelector<IOSVideo>("[data-active] video")?.webkitEnterFullscreen?.(); // iPhone: native fullscreen on the video only
  };

  const label = q.active.q.toUpperCase();
  // Stable DOM order (by id) so a playing <video> is never moved; z-index puts the active one on top.
  const feeds = [q.active, q.pending].filter((f): f is FeedSlot => f !== null).sort((a, b) => a.id - b.id);

  return (
    <div ref={frameRef} className="absolute inset-0 bg-black">
      {feeds.map((f) => (
        <Feed
          key={f.id}
          id={f.id}
          quality={f.q}
          active={f.id === q.active.id}
          onPlaying={onFeedPlaying}
          onStall={onFeedStall}
          onRatio={onRatio}
          onDrop={onDrop}
        />
      ))}

      <div className="pointer-events-none absolute top-3 left-3.5 z-20 flex items-center gap-3 text-[13px] text-shadow-md">
        <span className="inline-flex items-center gap-1.5 font-semibold tracking-wide">
          <span className="size-2 rounded-full bg-red-500 motion-safe:animate-pulse" aria-hidden="true" />
          LIVE
        </span>
        <span className="tabular-nums">{viewers} watching</span>
      </div>

      <button
        type="button"
        onClick={cycleQuality}
        aria-label={`Video quality: ${q.choice === "auto" ? `automatic, currently ${label}` : label}. Change quality`}
        className="absolute top-1.5 right-2 z-20 inline-flex h-8 items-center gap-1.5 rounded-md px-1.5 text-[13px] font-semibold tracking-wide text-shadow-md transition-opacity hover:opacity-80"
      >
        {q.choice === "auto" ? <span className="font-normal text-white/80">Auto ·</span> : null}
        {label}
      </button>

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

/**
 * One go2rtc MSE-over-WebSocket connection (native HLS on old iOS) with an adaptive jitter buffer:
 * holds playback until `target` seconds are buffered, re-buffers cleanly on a stall instead of
 * stuttering, and catches up gently (never below 1x).
 */
function Feed({
  id,
  quality,
  active,
  onPlaying,
  onStall,
  onRatio,
  onDrop,
}: {
  id: number;
  quality: Quality;
  active: boolean;
  onPlaying: (id: number, video: HTMLVideoElement) => void;
  onStall: (id: number) => void;
  onRatio: (ratio: number) => void;
  onDrop: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const failuresRef = useRef(0);
  const cb = useRef({ onPlaying, onStall, onRatio, onDrop });
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<"connecting" | "reconnecting" | "ready" | "unsupported">("connecting");
  const [buffering, setBuffering] = useState(true);
  const [showPlay, setShowPlay] = useState(false);

  useEffect(() => {
    cb.current = { onPlaying, onStall, onRatio, onDrop };
  });

  // One MediaSource + WebSocket per attempt, rebuilt from scratch on every reconnect.
  useEffect(() => {
    const video = videoRef.current!;
    const win = window as Window & { ManagedMediaSource?: MediaSourceCtor };
    const MS = win.ManagedMediaSource ?? ("MediaSource" in window ? MediaSource : undefined);
    const codecs = MS ? CODECS.filter((c) => MS.isTypeSupported(`video/mp4; codecs="${c}"`)).join() : "";
    const isMSE = Boolean(codecs);
    const sd = quality === "sd" ? "?q=sd" : "";
    let disposed = false;
    let failed = false;
    let retryTimer = 0;
    let ws: WebSocket | null = null;

    // Jitter-buffer state for this connection.
    let target = BUF_MIN;
    let gated = isMSE; // holding playback until `target` seconds are buffered
    let started = false;
    let userPaused = false;
    let lastStall = 0;
    let lastDecay = 0;

    const play = () =>
      video.play().catch(() => {
        // Autoplay refused: retry muted, else wait for a tap.
        if (!video.muted) {
          video.muted = true;
          video.play().catch(() => setShowPlay(true));
        } else {
          setShowPlay(true);
        }
        setBuffering(false);
      });

    const closeSocket = () => {
      const socket = ws;
      ws = null;
      if (!socket) return;
      socket.onclose = socket.onmessage = null;
      // Closing mid-handshake logs a console error; close right after it opens instead.
      if (socket.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
      else socket.close();
    };

    const fail = () => {
      if (disposed || failed) return;
      failed = true;
      closeSocket(); // free the viewer slot now, not at the next attempt
      setPhase("reconnecting");
      cb.current.onDrop(); // re-check status: if the print ended, this component unmounts
      // Mobile handovers drop sockets: come back fast, back off if it keeps failing.
      const delay = Math.min(30_000, 3_000 * 2 ** failuresRef.current++);
      retryTimer = window.setTimeout(() => {
        setBuffering(true);
        setShowPlay(false);
        setAttempt((a) => a + 1);
      }, delay);
    };

    const stalled = (kind: "underrun" | "lag") => {
      const now = performance.now();
      if (now - lastStall < 1000) return; // one event per stall
      lastStall = lastDecay = now;
      target = Math.min(BUF_MAX, target + 1);
      if (isMSE && kind === "underrun") {
        // Re-buffer properly instead of playing each frame the moment it lands.
        gated = true;
        video.pause();
        setBuffering(true);
      }
      cb.current.onStall(id);
    };

    const onPlayingEvent = () => {
      started = true;
      setBuffering(false);
      setShowPlay(false);
      cb.current.onPlaying(id, video);
    };
    const onWaiting = () => {
      if (started && !gated && !video.seeking) stalled("underrun");
    };
    const onPause = () => {
      if (gated) return;
      userPaused = true;
      setShowPlay(true);
    };
    const onPlay = () => {
      userPaused = false;
      setShowPlay(false);
    };
    const onLoaded = () => {
      failuresRef.current = 0;
      setPhase("ready");
    };
    const onResize = () => {
      if (video.videoWidth && video.videoHeight) cb.current.onRatio(video.videoWidth / video.videoHeight);
    };

    // Watchdog: catches stalls `waiting` misses, hops holes in the buffer, shrinks the target when calm.
    const watch = () => {
      if (!isMSE || gated || video.paused || video.seeking) return;
      const b = video.buffered;
      const now = video.currentTime;
      let inside = false;
      for (let i = 0; i < b.length; i++) {
        if (now >= b.start(i) && now < b.end(i)) {
          inside = true;
          break;
        }
        if (b.start(i) > now) {
          video.currentTime = b.start(i) + 0.01;
          return;
        }
      }
      const ahead = b.length ? b.end(b.length - 1) - now : 0;
      if (started && (!inside || (ahead < 0.15 && video.readyState < 3))) stalled("underrun");
      const ms = performance.now();
      if (target > BUF_MIN && ms - lastStall > BUF_DECAY_MS && ms - lastDecay > BUF_DECAY_MS) {
        target = Math.max(BUF_MIN, target - 0.5);
        lastDecay = ms;
      }
    };
    const watchTimer = window.setInterval(watch, 500);

    const events: [string, () => void][] = [
      ["playing", onPlayingEvent],
      ["waiting", onWaiting],
      ["pause", onPause],
      ["play", onPlay],
      ["loadeddata", onLoaded],
      ["loadedmetadata", onResize],
      ["resize", onResize],
      ["error", fail],
    ];
    events.forEach(([e, f]) => video.addEventListener(e, f));
    const detach = () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(watchTimer);
      events.forEach(([e, f]) => video.removeEventListener(e, f));
    };

    // Old iOS Safari: no MSE at all, but native HLS. Stalls still feed the quality logic; no gating.
    if (!isMSE) {
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = PRINTER_URLS.hls + sd;
        play();
      } else {
        setPhase("unsupported");
      }
      return () => {
        detach();
        video.removeAttribute("src");
        video.load();
      };
    }

    const ms = new MS!();
    let objectUrl = "";
    let sb: SourceBuffer | null = null;
    let queue: Uint8Array<ArrayBuffer>[] = [];
    let queued = 0;

    /** Drop already-played media. Returns true if a remove() started (its updateend continues the queue). */
    const trim = (keepBehind = 10) => {
      if (!sb || sb.updating || !sb.buffered.length) return false;
      const b = sb.buffered;
      const start = b.start(0);
      const end = b.end(b.length - 1);
      const cut = Math.min(Math.max(video.currentTime - keepBehind, end - 60), end - 1);
      if (cut - start < 2) return false;
      try {
        sb.remove(start, cut);
        return true;
      } catch {
        return false;
      }
    };

    const pump = () => {
      if (!sb || sb.updating || !queue.length || ms.readyState !== "open") return;
      let chunk = queue[0];
      if (queue.length > 1) {
        chunk = new Uint8Array(queued);
        let offset = 0;
        for (const part of queue) {
          chunk.set(part, offset);
          offset += part.byteLength;
        }
      }
      queue = [];
      queued = 0;
      try {
        sb.appendBuffer(chunk);
      } catch (e) {
        if (e instanceof DOMException && e.name === "QuotaExceededError") {
          // Browser buffer full: keep the chunk, trim harder, retry on the next updateend.
          queue = [chunk];
          queued = chunk.byteLength;
          trim(2);
        } else {
          fail();
        }
      }
    };

    /** Start/resume once enough is buffered, and steer latency. Runs whenever new media lands. */
    const tune = () => {
      const b = sb!.buffered;
      if (!b.length) return;
      const end = b.end(b.length - 1);
      const ahead = end - video.currentTime;
      if (video.currentTime < b.start(0) || ahead > target + 8) {
        // Before the window, or far behind live (backgrounded tab, long pause): jump forward.
        if (started && !gated && !userPaused) stalled("lag");
        video.currentTime = Math.max(b.start(b.length - 1), end - target);
        return;
      }
      if (gated) {
        if (ahead >= target) {
          gated = false;
          if (!userPaused) play();
        }
        return;
      }
      // Gentle catch-up only; never slow motion.
      const rate = ahead > target + 2 ? 1.1 : ahead > target + 0.75 ? 1.03 : 1;
      if (video.playbackRate !== rate) video.playbackRate = rate;
    };

    const onUpdateEnd = () => {
      if (trim()) return;
      tune();
      pump();
    };

    const onSourceOpen = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = "";
      const socket = new WebSocket(PRINTER_URLS.feed + sd);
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
        const data = new Uint8Array(event.data);
        queue.push(data);
        queued += data.byteLength;
        if (queued > MAX_QUEUED_BYTES) {
          queue = [];
          queued = 0;
          return fail();
        }
        pump();
      };
    };

    // No autoplay on attach: `tune` starts playback once the buffer reaches `target`.
    ms.addEventListener("sourceopen", onSourceOpen, { once: true });
    if (win.ManagedMediaSource) {
      video.disableRemotePlayback = true; // required for ManagedMediaSource (Safari 17.1+, iPhone)
      video.srcObject = ms;
    } else {
      objectUrl = URL.createObjectURL(ms);
      video.src = objectUrl;
    }

    return () => {
      detach();
      ms.removeEventListener("sourceopen", onSourceOpen);
      sb?.removeEventListener("updateend", onUpdateEnd);
      closeSocket();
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
  }, [attempt, id, quality]);

  return (
    <div data-active={active || undefined} className={cn("absolute inset-0 bg-black", active ? "z-10" : "z-0")}>
      <video ref={videoRef} className="absolute inset-0 size-full object-contain" aria-label="3D printer live camera" muted playsInline />

      {!active ? null : phase === "unsupported" ? (
        <Offline icon={VideoOff} title="Can't play here">
          Try Chrome, Firefox or Safari.
        </Offline>
      ) : phase !== "ready" ? (
        <Overlay>{phase === "reconnecting" ? "Reconnecting…" : "Connecting…"}</Overlay>
      ) : buffering ? (
        <div className="absolute inset-0 flex items-center justify-center" role="status" aria-label="Buffering">
          <Loader2 className="size-9 drop-shadow-md motion-safe:animate-spin" aria-hidden="true" />
        </div>
      ) : showPlay ? (
        <button
          type="button"
          onClick={() => videoRef.current!.play().catch(() => {})}
          aria-label="Play"
          className="absolute top-1/2 left-1/2 inline-flex size-16 -translate-1/2 items-center justify-center drop-shadow-lg transition-opacity hover:opacity-80"
        >
          <Play className="size-7 fill-current" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
