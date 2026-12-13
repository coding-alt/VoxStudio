import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { inTauri } from "./native";

export interface ModelCapabilities {
  presetVoices: boolean;
  streaming: boolean;
  voiceDesign: boolean;
  playback: boolean;
}

export interface ModelSpec {
  id: string;
  engine: "ane" | "mlx" | string;
  name: string;
  description: string;
  repoId: string;
  revision: string;
  totalBytes: number;
  fileCount: number;
  minMacos: string;
  minMemoryGb: number;
  recommendedMemoryGb: number;
  defaultVoice: string;
  capabilities: ModelCapabilities;
  requiredPaths: string[];
  launch: Record<string, unknown>;
  download: { maxWorkers: number; defaultEndpoint: string };
}

export interface ModelStatus {
  id: string;
  engine: string;
  name: string;
  description: string;
  dir: string;
  installed: boolean;
  valid: boolean;
  totalBytes: number;
  onDiskBytes: number;
  fileCount: number;
  revision: string;
  installedRevision: string | null;
  endpoint: string | null;
  installedAt: string | null;
  missing: string[];
  minMacos: string;
  minMemoryGb: number;
  recommendedMemoryGb: number;
  defaultVoice: string;
  capabilities: ModelCapabilities;
  repoId: string;
}

export interface DownloadSnapshot {
  running: boolean;
  modelId: string;
  dir: string;
  endpoint: string;
  phase: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  etaSeconds: number | null;
  message: string;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri()) throw new Error("仅在桌面客户端可用");
  return invoke<T>(cmd, args);
}

export const modelApi = {
  list: () => call<ModelSpec[]>("model_list"),
  status: (modelId?: string, dir?: string) =>
    call<ModelStatus>("model_status", { modelId: modelId ?? null, dir: dir ?? null }),
  chooseDir: () => call<string | null>("model_choose_dir"),
  startDownload: (modelId: string, dir?: string, endpoint?: string) =>
    call<DownloadSnapshot>("model_start_download", {
      modelId,
      dir: dir ?? null,
      endpoint: endpoint ?? null,
    }),
  cancelDownload: () => call<void>("model_cancel_download"),
  downloadStatus: () => call<DownloadSnapshot>("model_download_status"),
  verify: (modelId?: string, dir?: string) =>
    call<ModelStatus>("model_verify", { modelId: modelId ?? null, dir: dir ?? null }),
  importDir: (modelId: string, dir: string) =>
    call<ModelStatus>("model_import", { modelId, dir }),
  remove: (modelId: string, dir?: string) =>
    call<ModelStatus>("model_delete", { modelId, dir: dir ?? null }),

  onProgress: (cb: (p: DownloadSnapshot) => void): Promise<UnlistenFn> =>
    listen<DownloadSnapshot>("model://progress", (e) => cb(e.payload)),
  onDone: (cb: (p: { modelId: string; dir: string; elapsedSeconds: number }) => void): Promise<UnlistenFn> =>
    listen("model://done", (e) => cb(e.payload as { modelId: string; dir: string; elapsedSeconds: number })),
  onError: (cb: (p: { modelId: string; message: string }) => void): Promise<UnlistenFn> =>
    listen("model://error", (e) => cb(e.payload as { modelId: string; message: string })),
  onCancelled: (cb: (p: { message: string }) => void): Promise<UnlistenFn> =>
    listen("model://cancelled", (e) => cb(e.payload as { message: string })),
  onLog: (cb: (line: string) => void): Promise<UnlistenFn> =>
    listen<string>("model://log", (e) => cb(e.payload)),
};

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${v.toFixed(i >= 3 ? 2 : 0)} ${units[i]}`;
}

export function formatEta(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "—";
  if (sec < 60) return `${Math.round(sec)} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${Math.round(sec % 60)} 秒`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.round((sec % 3600) / 60)} 分`;
}

/** Fill in speed/ETA from consecutive snapshots if the backend didn't. */
export function withFallbackSpeed(
  p: DownloadSnapshot,
  last: { bytes: number; time: number },
): DownloadSnapshot {
  const now = Date.now();
  let speed = p.speedBps;
  if (last.time > 0 && p.downloadedBytes >= last.bytes) {
    const dt = (now - last.time) / 1000;
    if (dt >= 0.3 && speed === 0) {
      speed = Math.max(0, Math.round((p.downloadedBytes - last.bytes) / dt));
    }
  }
  last.bytes = p.downloadedBytes;
  last.time = now;
  const eta =
    speed > 0
      ? Math.max(0, Math.round((p.totalBytes - p.downloadedBytes) / speed))
      : p.etaSeconds;
  return { ...p, speedBps: speed, etaSeconds: eta };
}
