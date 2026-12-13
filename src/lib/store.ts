/** 历史记录与设置的持久化。Tauri 下落在应用数据目录，浏览器中降级到 localStorage。 */
import { native, inTauri, base64ToUint8Array, arrayBufferToBase64 } from "./native";

export interface HistoryItem {
  id: string;
  text: string;
  voice: string;
  createdAt: number;
  duration: number;
  sampleRate: number;
  streaming: boolean;
  controlInstruction?: string;
  cfgValue?: number;
  inferenceTimesteps?: number;
  seed?: number | null;
}

export interface EngineSettings {
  mode: "embedded" | "external";
  backend: "ane" | "mlx";
  preferredPort: number;
  autoStart: boolean;
  lmMode: string;
  lmPrefillChunkSize: number;
  startupWarmupRepeats: number;
  externalBaseUrl: string;
  externalBin: string;
}

export interface ModelSettings {
  id: string;
  dir: string;
  downloadEndpoint: string;
}

export interface Settings {
  schemaVersion: number;
  onboarded: boolean;
  engine: EngineSettings;
  model: ModelSettings;

  // 合成参数（保持扁平，兼容现有组件）
  cfgValue: number;
  /** 完整生成（非流式）使用的推理步数 */
  inferenceTimesteps: number;
  /** 流式生成使用的推理步数：更低 = 更快，避免播放端欠载 */
  streamingSteps: number;
  maxLength: number;
  seed: number | null;
  normalize: boolean;
  controlInstruction: string;
  volume: number;
  streamingMode: boolean;
  lastVoice: string;
}

export const DEFAULT_SETTINGS: Settings = {
  schemaVersion: 2,
  onboarded: false,
  engine: {
    mode: "embedded",
    backend: "ane",
    preferredPort: 8000,
    autoStart: true,
    lmMode: "single-length",
    lmPrefillChunkSize: 16,
    startupWarmupRepeats: 5,
    externalBaseUrl: "http://127.0.0.1:8000",
    externalBin: "",
  },
  model: {
    id: "voxcpm2-ane",
    dir: "",
    downloadEndpoint: "https://hf-mirror.com",
  },
  cfgValue: 2.0,
  inferenceTimesteps: 10,
  // 实测流式 10 步在 MLX 8-bit 上约 0.92× 实时，播放会持续欠载；
  // 6 步约 1.2× 实时，可以基本跑满。
  streamingSteps: 6,
  maxLength: 2048,
  seed: null,
  normalize: false,
  controlInstruction: "",
  volume: 0.9,
  streamingMode: true,
  lastVoice: "af_bella",
};

const HISTORY_LIMIT = 100;

function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key: string, val: string) {
  try {
    localStorage.setItem(key, val);
  } catch {
    // 隐私模式或配额已满，忽略
  }
}

function mergeSettings(raw: Partial<Settings> & Record<string, unknown>): Settings {
  const engine = (raw.engine ?? {}) as Partial<EngineSettings>;
  const model = (raw.model ?? {}) as Partial<ModelSettings>;

  // v1 -> v2: flat baseUrl / serverBin
  const legacyBaseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl : undefined;
  const legacyBin = typeof raw.serverBin === "string" ? raw.serverBin : undefined;

  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    schemaVersion: 2,
    engine: {
      ...DEFAULT_SETTINGS.engine,
      ...engine,
      externalBaseUrl: engine.externalBaseUrl ?? legacyBaseUrl ?? DEFAULT_SETTINGS.engine.externalBaseUrl,
      externalBin: engine.externalBin ?? legacyBin ?? "",
    },
    model: { ...DEFAULT_SETTINGS.model, ...model },
  };
}

export async function loadSettings(): Promise<Settings> {
  if (inTauri()) {
    const raw = await native.readJson("settings.json");
    if (raw) {
      try {
        return mergeSettings(JSON.parse(raw) as Partial<Settings>);
      } catch {
        // 文件损坏则回退默认值
      }
    }
    return { ...DEFAULT_SETTINGS };
  }
  const raw = lsGet("voxstudio.settings");
  return raw ? mergeSettings(JSON.parse(raw) as Partial<Settings>) : { ...DEFAULT_SETTINGS };
}

export async function saveSettings(s: Settings): Promise<void> {
  if (inTauri()) {
    await native.writeJson("settings.json", JSON.stringify(s));
    return;
  }
  lsSet("voxstudio.settings", JSON.stringify(s));
}

export async function loadHistory(): Promise<HistoryItem[]> {
  let raw: string | null = null;
  if (inTauri()) raw = await native.readJson("history.json");
  else raw = lsGet("voxstudio.history");
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as HistoryItem[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function saveHistory(list: HistoryItem[]): Promise<void> {
  const trimmed = list.slice(0, HISTORY_LIMIT);
  if (inTauri()) await native.writeJson("history.json", JSON.stringify(trimmed));
  else lsSet("voxstudio.history", JSON.stringify(trimmed));
}

/** 保存音频数据。Tauri 下存为真实 wav 文件，浏览器下转 base64 存内存。 */
export async function persistAudio(id: string, wav: ArrayBuffer): Promise<void> {
  if (inTauri()) {
    await native.saveAudio(id, arrayBufferToBase64(wav));
    return;
  }
  lsSet(`voxstudio.audio.${id}`, arrayBufferToBase64(wav));
}

export async function readPersistedAudio(id: string): Promise<ArrayBuffer | null> {
  if (inTauri()) {
    const b64 = await native.readAudio(id);
    if (!b64) return null;
    const bytes = base64ToUint8Array(b64);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  const b64 = lsGet(`voxstudio.audio.${id}`);
  if (!b64) return null;
  const bytes = base64ToUint8Array(b64);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function removeAudio(id: string): Promise<void> {
  if (inTauri()) {
    await native.deleteAudio(id);
    return;
  }
  try {
    localStorage.removeItem(`voxstudio.audio.${id}`);
  } catch {
    // 忽略
  }
}

export async function clearAllAudio(): Promise<void> {
  if (inTauri()) {
    await native.clearAudioDir();
    return;
  }
  try {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("voxstudio.audio."));
    keys.forEach((k) => localStorage.removeItem(k));
  } catch {
    // 忽略
  }
}

export function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
