import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { inTauri } from "./native";

export type EngineStateName =
  | "stopped"
  | "starting"
  | "loading"
  | "ready"
  | "error"
  | "need_model"
  | "external";

export interface EngineStatus {
  state: EngineStateName;
  backend: string;
  baseUrl: string | null;
  port: number | null;
  pid: number | null;
  managed: boolean;
  message: string;
  modelId: string | null;
  startedAt: number | null;
}

export interface SystemInfo {
  arch: string;
  chip: string;
  macos: string;
  memoryGB: number;
  appleSilicon: boolean;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri()) throw new Error("仅在桌面客户端可用");
  return invoke<T>(cmd, args);
}

export const engine = {
  bootstrap: () => call<EngineStatus>("engine_bootstrap"),
  status: () => call<EngineStatus>("engine_status"),
  start: (opts?: { backend?: string; modelDir?: string; port?: number }) =>
    call<EngineStatus>("engine_start", {
      backend: opts?.backend ?? null,
      modelDir: opts?.modelDir ?? null,
      port: opts?.port ?? null,
    }),
  stop: () => call<EngineStatus>("engine_stop"),
  logs: (lines = 200) => call<string[]>("engine_logs", { lines }),
  openLog: () => call<void>("engine_open_log"),
  systemInfo: () => call<SystemInfo>("system_info"),

  onStatus: (cb: (s: EngineStatus) => void): Promise<UnlistenFn> =>
    listen<EngineStatus>("engine://status", (e) => cb(e.payload)),
  onLog: (cb: (line: string) => void): Promise<UnlistenFn> =>
    listen<string>("engine://log", (e) => cb(e.payload)),
};
