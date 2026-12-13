// Types for https://live.joaosv.dev/assets/live-engine.js, which is loaded at runtime (see components/printer-live.tsx).
export type LiveQuality = "hd" | "sd";
export type LiveQualityChoice = "auto" | LiveQuality;
export type LiveStatus = "connecting" | "buffering" | "playing" | "paused" | "reconnecting" | "error";
export interface LiveState {
  status: LiveStatus;
  quality: LiveQuality; // what is playing now
  choice: LiveQualityChoice; // what the viewer picked
  muted: boolean;
  latency: number | null; // seconds behind real time
  buffer: number; // seconds buffered ahead
  target: number; // current buffer target (3–10 s, adapts to the network)
  linkKbps: number | null; // measured bandwidth estimate
}
export interface LivePlayerOptions {
  wsUrl: string;
  hlsUrl: string;
  audio: boolean;
  quality?: LiveQualityChoice;
  startQuality?: LiveQuality;
  muted?: boolean;
  keepAwake?: boolean; // default true: Screen Wake Lock while playing
  onState?: (s: LiveState) => void; // on every change and once per second
}
export interface LivePlayer {
  setQuality(choice: LiveQualityChoice): void;
  goLive(): void;
  unmute(): void;
  stats(): LiveState;
  destroy(): void; // idempotent
}
export interface LiveEngineModule {
  ENGINE_VERSION: number;
  createLivePlayer(video: HTMLVideoElement, opts: LivePlayerOptions): LivePlayer;
  supportsMSE(): boolean;
}
