import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelSpeech,
  createSpeech,
  createVoice,
  deleteVoice,
  fetchVoices,
  fetchVoicePreview,
  generateVoicePreview,
  streamSpeech,
  type SpeechParams,
  type VoicesInfo,
} from "./lib/api";
import { VoicePlayer } from "./lib/audio";
import { native, arrayBufferToBase64, inTauri } from "./lib/native";
import { engine, type EngineStatus, type SystemInfo } from "./lib/engine";
import {
  modelApi,
  withFallbackSpeed,
  type DownloadSnapshot,
  type ModelSpec,
  type ModelStatus,
} from "./lib/model";
import { pcm16ToFloat32, parseWav, encodeWav } from "./lib/wav";
import {
  DEFAULT_SETTINGS,
  clearAllAudio,
  loadHistory,
  loadSettings,
  newId,
  persistAudio,
  readPersistedAudio,
  removeAudio,
  saveHistory,
  saveSettings,
  type HistoryItem,
  type Settings,
} from "./lib/store";
import { ComposeView, voiceMeta } from "./components/ComposeView";
import { VoiceLibrary } from "./components/VoiceLibrary";
import { HistoryView } from "./components/HistoryView";
import { SettingsView } from "./components/SettingsView";
import { CloneVoiceModal } from "./components/CloneVoiceModal";
import { Onboarding } from "./components/Onboarding";
import { NowPlayingBar } from "./components/NowPlayingBar";
import { BootOverlay } from "./components/BootOverlay";
import {
  IconWave,
  IconVoice,
  IconClock,
  IconGear,
  IconAlert,
  IconCheck,
} from "./components/Icons";

type View = "compose" | "voices" | "history" | "settings";

const PREVIEW_TEXT = "你好，这是我用这段声音为你朗读的示例。";
const DEFAULT_TEXT = "欢迎使用 VoxStudio。在 Apple Silicon 上，语音合成完全本地运行。";

const NAV: { key: View; label: string; Icon: typeof IconWave }[] = [
  { key: "compose", label: "语音合成", Icon: IconWave },
  { key: "voices", label: "音色库", Icon: IconVoice },
  { key: "history", label: "历史记录", Icon: IconClock },
  { key: "settings", label: "设置", Icon: IconGear },
];



interface ServerState {
  online: boolean;
  managed: boolean;
  message: string;
}

export default function App() {
  const [view, setView] = useState<View>("compose");
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [settingsReady, setSettingsReady] = useState(false);

  const [voices, setVoices] = useState<VoicesInfo | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [server, setServer] = useState<ServerState | null>(null);
  const [engineBusy, setEngineBusy] = useState(false);
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const [runtimeBaseUrl, setRuntimeBaseUrl] = useState<string>("http://127.0.0.1:8000");

  const [models, setModels] = useState<ModelSpec[]>([]);
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [modelStatus, setModelStatus] = useState<ModelStatus | null>(null);
  const [download, setDownload] = useState<DownloadSnapshot | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const progressRef = useRef<{ bytes: number; time: number }>({ bytes: 0, time: 0 });
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const [text, setText] = useState(DEFAULT_TEXT);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [samples, setSamples] = useState<Float32Array | null>(null);
  const [duration, setDuration] = useState(0);

  const [cloneOpen, setCloneOpen] = useState(false);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [hasCurrentAudio, setHasCurrentAudio] = useState(false);
  const [playerPaused, setPlayerPaused] = useState(false);
  const [nowPlaying, setNowPlaying] = useState<{ title: string; subtitle: string } | null>(null);

  const playerRef = useRef<VoicePlayer | null>(null);
  if (!playerRef.current) playerRef.current = new VoicePlayer();
  const player = playerRef.current;

  const abortRef = useRef<AbortController | null>(null);
  const lastWavRef = useRef<ArrayBuffer | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2600);
  }, []);

  // ── 初始化 ───────────────────────────────────────────────
  useEffect(() => {
    void loadSettings().then((s) => {
      setSettings(s);
      setSettingsReady(true);
    });
    void loadHistory().then(setHistory);
  }, []);

  useEffect(() => {
    if (!settingsReady) return;
    const id = window.setTimeout(() => void saveSettings(settings), 400);
    return () => window.clearTimeout(id);
  }, [settings, settingsReady]);

  useEffect(() => {
    player.setVolume(settings.volume);
  }, [player, settings.volume]);

  useEffect(() => () => player.dispose(), [player]);

  useEffect(() => {
    player.onEnded = () => {
      setPlayingId(null);
      setNowPlaying(null);
    };
    return () => {
      player.onEnded = undefined;
    };
  }, [player]);

  useEffect(() => {
    if (!playingId) return;
    const id = window.setInterval(() => setPlayerPaused(player.isPaused), 150);
    return () => window.clearInterval(id);
  }, [playingId, player]);

  // ── 引擎 / 模型 / 音色 ───────────────────────────────────
  const applyEngineStatus = useCallback((st: EngineStatus) => {
    setEngineStatus(st);
    if (st.baseUrl) setRuntimeBaseUrl(st.baseUrl);
    setServer({
      online: st.state === "ready" || st.state === "external",
      managed: st.managed,
      message: st.message,
    });
    setEngineBusy(st.state === "starting" || st.state === "loading");
    if (st.state === "error") setError(st.message);
  }, []);

  const refreshModel = useCallback(async () => {
    if (!inTauri()) return;
    const cur = settingsRef.current;
    try {
      const st = await modelApi.status(cur.model.id, cur.model.dir || undefined);
      setModelStatus(st);
      return st;
    } catch {
      // 模型信息读取失败时保持上一次状态
      return null;
    }
  }, []);

  const refreshVoices = useCallback(async () => {
    try {
      const v = await fetchVoices(runtimeBaseUrl);
      setVoices(v);
    } catch {
      // 服务离线时保持上一次的列表
    }
  }, [runtimeBaseUrl]);

  useEffect(() => {
    if (!settingsReady || !inTauri()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    let timer = 0;

    void (async () => {
      try {
        unlisteners.push(
          await engine.onStatus((st) => {
            if (disposed) return;
            applyEngineStatus(st);
            if (st.state === "need_model" && !settingsRef.current.onboarded) setSetupOpen(true);
          }),
        );
        unlisteners.push(
          await modelApi.onProgress((p) => {
            if (!disposed) setDownload(withFallbackSpeed(p, progressRef.current));
          }),
        );
        unlisteners.push(
          await modelApi.onDone(() => {
            if (disposed) return;
            setDownload(null);
            void refreshModel();
            showToast("模型下载完成");
          }),
        );
        unlisteners.push(
          await modelApi.onError((p) => {
            if (!disposed) setError(p.message);
          }),
        );
        unlisteners.push(
          await engine.onLog(() => {
            // 日志通过设置页按需读取，这里不刷 UI
          }),
        );

        const [specs, sys] = await Promise.all([
          modelApi.list().catch(() => [] as ModelSpec[]),
          engine.systemInfo().catch(() => null),
        ]);
        if (disposed) return;
        setModels(specs);
        if (sys) setSystemInfo(sys);

        const st = await engine.bootstrap();
        if (disposed) return;
        applyEngineStatus(st);
        if (st.state === "need_model" && !settingsRef.current.onboarded) setSetupOpen(true);
        await refreshModel();
        timer = window.setInterval(() => {
          void engine
            .status()
            .then((s) => !disposed && applyEngineStatus(s))
            .catch(() => {});
        }, 5000);
      } catch (e) {
        if (!disposed) setError(String(e));
      }
    })();

    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
      if (timer) window.clearInterval(timer);
    };
  }, [settingsReady, applyEngineStatus, refreshModel, showToast]);

  useEffect(() => {
    if (!settingsReady) return;
    void refreshModel();
  }, [settingsReady, settings.model.id, settings.model.dir, refreshModel]);

  useEffect(() => {
    if (!server?.online) return;
    void refreshVoices();
    const id = window.setInterval(() => void refreshVoices(), 30000);
    return () => window.clearInterval(id);
  }, [server?.online, refreshVoices]);

  // 流式生成过程中持续把最新采样同步进波形
  useEffect(() => {
    if (!generating) return;
    const id = window.setInterval(() => {
      setSamples(player.getSamples());
      setDuration(player.duration);
    }, 120);
    return () => window.clearInterval(id);
  }, [generating, player]);

  // ── 引擎 / 模型操作 ─────────────────────────────────────
  async function handleStartServer() {
    setEngineBusy(true);
    setError(null);
    try {
      const st = await engine.start({
        backend: settings.engine.backend,
        modelDir: settings.model.dir || undefined,
      });
      applyEngineStatus(st);
      if (st.state === "need_model") setSetupOpen(true);
      if (st.state === "ready") showToast("语音引擎已启动");
      if (st.state === "error") setError(st.message);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setEngineBusy(false);
    }
  }

  async function handleStopServer() {
    setEngineBusy(true);
    try {
      const st = await engine.stop();
      applyEngineStatus(st);
      showToast("语音引擎已停止");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setEngineBusy(false);
    }
  }

  async function handleChooseModelDir() {
    if (!inTauri()) return;
    const p = await modelApi.chooseDir();
    if (!p) return;
    patchSettings({ model: { ...settings.model, dir: p } });
    showToast("模型目录已更新");
    void refreshModel();
  }

  async function handleSelectModel(id: string) {
    if (!inTauri()) return;
    const spec = models.find((m) => m.id === id);
    if (!spec) return;
    setError(null);
    const backend = spec.engine === "mlx" ? "mlx" : "ane";
    try {
      if (engineStatus && engineStatus.state !== "stopped") {
        applyEngineStatus(await engine.stop());
      }
      const st = await modelApi.status(id);
      const next: Settings = {
        ...settings,
        engine: { ...settings.engine, backend },
        model: { ...settings.model, id, dir: st.dir },
        lastVoice: spec.defaultVoice || "af_bella",
      };
      // Save immediately: bootstrap reads settings.json on the Rust side.
      setSettings(next);
      await saveSettings(next);
      setModelStatus(st);

      const boot = await engine.bootstrap();
      applyEngineStatus(boot);
      if (boot.state === "need_model") {
        showToast("该模型尚未安装，请下载后再启动");
      } else if (boot.state === "error") {
        setError(boot.message);
      } else {
        showToast(`已切换到「${spec.name}」`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleStartDownload() {
    if (!inTauri()) return;
    setError(null);
    try {
      const snap = await modelApi.startDownload(
        settings.model.id,
        settings.model.dir || undefined,
        settings.model.downloadEndpoint,
      );
      setDownload(snap);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCancelDownload() {
    try {
      await modelApi.cancelDownload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleVerifyModel() {
    if (!inTauri()) return;
    try {
      const st = await modelApi.verify(settings.model.id, settings.model.dir || undefined);
      setModelStatus(st);
      showToast(st.valid ? "模型校验通过" : "模型文件不完整");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDeleteModel() {
    if (!inTauri()) return;
    if (!window.confirm("确定删除已下载的模型？自定义克隆音色不会被删除。")) return;
    try {
      if (server?.online) await engine.stop();
      const st = await modelApi.remove(settings.model.id, settings.model.dir || undefined);
      setModelStatus(st);
      showToast("模型已删除");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function handleOnboardingComplete(patch: {
    modelId: string;
    dir: string;
    backend: "ane" | "mlx";
    voice: string;
  }) {
    const next: Settings = {
      ...settings,
      onboarded: true,
      engine: { ...settings.engine, backend: patch.backend },
      model: { ...settings.model, id: patch.modelId, dir: patch.dir },
      lastVoice: patch.voice,
    };
    setSettings(next);
    void saveSettings(next);
    setSetupOpen(false);
    void refreshModel();
    showToast("语音引擎已就绪");
  }

  function handleOnboardingSkip() {
    const next: Settings = { ...settings, onboarded: true };
    setSettings(next);
    void saveSettings(next);
    setSetupOpen(false);
  }

  // ── 生成 ─────────────────────────────────────────────────
  const buildParams = useCallback(
    (input: string, voice: string, streaming: boolean): SpeechParams => ({
      input,
      voice,
      cfg_value: settings.cfgValue,
      // 流式播放时用更低的步数，避免生成速度跌破实时导致播放欠载；
      // 完整生成仍使用用户设置的步数。
      inference_timesteps: streaming ? settings.streamingSteps : settings.inferenceTimesteps,
      max_length: settings.maxLength,
      seed: settings.seed,
      normalize: settings.normalize,
      control_instruction: settings.controlInstruction.trim() || null,
    }),
    [settings],
  );

  const runGenerate = useCallback(
    async (opts: { input: string; voice: string; saveHistoryEntry: boolean }) => {
      if (generating) return;
      if (!opts.input.trim()) {
        setError("请输入要合成的文本");
        return;
      }
      if (!server?.online) {
        if (engineStatus?.state === "need_model") {
          setSetupOpen(true);
          return;
        }
        setError("语音引擎未连接，请先到「设置」中启动。");
        setView("settings");
        return;
      }

      setGenerating(true);
      setError(null);
      setHasCurrentAudio(false);
      setNowPlaying(null);
      setPlayingId(null);
      const controller = new AbortController();
      abortRef.current = controller;

      const params = buildParams(opts.input, opts.voice, settings.streamingMode);
      let wav: ArrayBuffer | null = null;
      let rate = 48000;

      try {
        if (settings.streamingMode) {
          // 边生成边播：先按响应头里的采样率开流，再逐块喂给播放器
          await streamSpeech(
            runtimeBaseUrl,
            params,
            {
              onMeta: (sr) => {
                rate = sr;
                player.beginStream(sr);
                setSamples(new Float32Array(0));
                setDuration(0);
              },
              onChunk: (chunk) => player.append(pcm16ToFloat32(chunk)),
            },
            controller.signal,
          );
          player.finishStream();
          const s = player.getSamples();
          wav = encodeWav(s, rate);
          setSamples(s);
          setDuration(player.duration);
        } else {
          const { data } = await createSpeech(runtimeBaseUrl, params, controller.signal);
          const decoded = parseWav(data);
          rate = decoded.sampleRate;
          wav = data;
          setSamples(decoded.samples);
          setDuration(decoded.duration);
          player.play(decoded.samples, decoded.sampleRate);
        }

        lastWavRef.current = wav;
        setHasCurrentAudio(Boolean(wav));

        if (opts.saveHistoryEntry && wav) {
          const id = newId();
          await persistAudio(id, wav);
          const item: HistoryItem = {
            id,
            text: opts.input,
            voice: opts.voice,
            createdAt: Date.now(),
            duration: player.duration,
            sampleRate: rate,
            streaming: settings.streamingMode,
            controlInstruction: settings.controlInstruction.trim() || undefined,
            cfgValue: settings.cfgValue,
            inferenceTimesteps: settings.streamingMode
              ? settings.streamingSteps
              : settings.inferenceTimesteps,
            seed: settings.seed,
          };
          setHistory((prev) => {
            const next = [item, ...prev].slice(0, 100);
            void saveHistory(next);
            return next;
          });
        } else {
          // 不写入历史
        }
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") {
          player.stop();
          showToast("已停止生成");
        } else {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        setGenerating(false);
        abortRef.current = null;
      }
    },
    [generating, server?.online, settings, buildParams, player, showToast, runtimeBaseUrl, engineStatus?.state],
  );

  async function handleCancel() {
    abortRef.current?.abort();
    // 前端断连不会停止后端推理，显式通知服务端取消
    await cancelSpeech(runtimeBaseUrl);
  }



  // ── 音色 ─────────────────────────────────────────────────
  async function handlePreview(voice: string) {
    setPreviewing(voice);
    setError(null);
    try {
      if (settings.engine.backend === "mlx") {
        let buf = await fetchVoicePreview(runtimeBaseUrl, voice);
        if (!buf) buf = await generateVoicePreview(runtimeBaseUrl, voice);
        const decoded = parseWav(buf);
        player.play(decoded.samples, decoded.sampleRate);
        setSamples(decoded.samples);
        setDuration(decoded.duration);
        setNowPlaying({
          title: `试听 · ${voiceMeta(voice).display}`,
          subtitle: "已缓存的试听音频",
        });
        setPlayingId(null);
        return;
      }
      await runGenerate({ input: PREVIEW_TEXT, voice, saveHistoryEntry: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPreviewing(null);
    }
  }

  async function handleCreateVoice(payload: { name: string; referencePath: string; promptText: string }) {
    await createVoice(runtimeBaseUrl, {
      voice_name: payload.name,
      reference_wav_path: payload.referencePath,
      prompt_text: payload.promptText || null,
      replace: false,
    });
    await refreshVoices();
    setSettings((s) => ({ ...s, lastVoice: payload.name }));
    showToast(`音色「${payload.name}」已创建`);
  }

  async function handleDeleteVoice(name: string) {
    try {
      await deleteVoice(runtimeBaseUrl, name);
      await refreshVoices();
      if (settings.lastVoice === name) {
        setSettings((s) => ({ ...s, lastVoice: voices?.system_voices[0] ?? "af_bella" }));
      }
      showToast(`已删除「${name}」`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // ── 历史 ─────────────────────────────────────────────────
  async function handlePlayHistory(item: HistoryItem) {
    if (playingId === item.id && player.isActive) {
      if (player.isPaused) await player.resume();
      else await player.pause();
      return;
    }
    const buf = await readPersistedAudio(item.id);
    if (!buf) {
      setError("这段音频的文件已丢失，可能已被清理。");
      return;
    }
    const decoded = parseWav(buf);
    player.play(decoded.samples, decoded.sampleRate);
    setSamples(decoded.samples);
    setDuration(decoded.duration);
    setPlayingId(item.id);
    setPlayerPaused(false);
    setNowPlaying({
      title: item.text,
      subtitle: `${voiceMeta(item.voice).display} · ${decoded.duration.toFixed(1)} 秒`,
    });
  }

  async function handleExportHistory(item: HistoryItem) {
    const buf = await readPersistedAudio(item.id);
    if (!buf) {
      setError("这段音频的文件已丢失。");
      return;
    }
    const dest = await native.exportAudio(`${item.voice}-${item.id}.wav`, arrayBufferToBase64(buf));
    if (dest) showToast("已导出");
  }

  async function handleExportCurrent() {
    if (!lastWavRef.current) return;
    const dest = await native.exportAudio("voxstudio.wav", arrayBufferToBase64(lastWavRef.current));
    if (dest) showToast("已导出");
  }

  async function handleDeleteHistory(item: HistoryItem) {
    if (playingId === item.id) {
      player.stop();
      setPlayingId(null);
      setNowPlaying(null);
    }
    await removeAudio(item.id);
    setHistory((prev) => {
      const next = prev.filter((h) => h.id !== item.id);
      void saveHistory(next);
      return next;
    });
  }

  async function handleClearHistory() {
    player.stop();
    setPlayingId(null);
    setNowPlaying(null);
    await clearAllAudio();
    setHistory([]);
    await saveHistory([]);
    showToast("历史已清空");
  }

  // ── 渲染 ─────────────────────────────────────────────────
  const patchSettings = (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch }));

  const engineCard = (() => {
    if (server?.online) {
      return {
        tone: generating ? "busy" : "online",
        label: generating ? "正在合成…" : "语音引擎已连接",
        detail: generating ? "正在实时生成音频" : engineStatus?.backend === "mlx" ? "MLX / Metal" : "CoreML / ANE",
      };
    }
    if (engineBusy) {
      return { tone: "busy", label: "正在启动引擎", detail: engineStatus?.message ?? "首次加载可能需要几十秒" };
    }
    if (engineStatus?.state === "need_model") {
      return { tone: "offline", label: "尚未安装模型", detail: "下载模型后即可开始合成" };
    }
    if (engineStatus?.state === "error") {
      return { tone: "offline", label: "引擎异常", detail: engineStatus.message };
    }
    return { tone: "offline", label: "引擎未启动", detail: "前往设置启动语音引擎" };
  })();

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar-drag" data-tauri-drag-region />
        <div className="sidebar-brand">
          <div className="brand-mark"><IconWave size={18} /></div>
          <div className="brand-copy">
            <div className="brand-name">VoxStudio</div>
            <div className="brand-sub">Local Voice Studio</div>
          </div>
        </div>
        <div className="sidebar-body">
          <div className="nav-label">创作</div>
          <div className="nav-section">
            {NAV.slice(0, 2).map(({ key, label, Icon }) => (
              <div
                key={key}
                role="button"
                tabIndex={0}
                aria-current={view === key ? "page" : undefined}
                className={`nav-item ${view === key ? "active" : ""}`}
                onClick={() => setView(key)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") setView(key); }}
              >
                <Icon className="nav-icon" />
                {label}
              </div>
            ))}
          </div>

          <div className="nav-label">管理</div>
          <div className="nav-section">
            {NAV.slice(2).map(({ key, label, Icon }) => (
              <div
                key={key}
                role="button"
                tabIndex={0}
                aria-current={view === key ? "page" : undefined}
                className={`nav-item ${view === key ? "active" : ""}`}
                onClick={() => setView(key)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") setView(key); }}
              >
                <Icon className="nav-icon" />
                {label}
                {key === "history" && history.length > 0 && (
                  <span className="nav-badge">{history.length}</span>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="sidebar-footer">
          <div className="status-card">
            <div className="status-row">
              <span className={`dot ${engineCard.tone}`} />
              {engineCard.label}
            </div>
            <div className="status-detail">{engineCard.detail}</div>
            {engineStatus?.state === "need_model" && (
              <button className="btn btn-primary" style={{ marginTop: 8, width: "100%" }} onClick={() => setSetupOpen(true)}>
                安装模型
              </button>
            )}
          </div>
        </div>
      </aside>

      <main className="main">
        <div className="titlebar" data-tauri-drag-region />

        <div className={`content ${view === "compose" ? "content-compose" : ""}`} key={view}>
          {error && (
            <div className="banner banner-error">
              <IconAlert size={15} />
              <span>{error}</span>
              <button className="btn btn-icon" style={{ marginLeft: "auto" }} onClick={() => setError(null)}>
                ✕
              </button>
            </div>
          )}

          {view === "compose" && (
            <ComposeView
              text={text}
              onTextChange={setText}
              voice={settings.lastVoice}
              settings={settings}
              onSettingsChange={patchSettings}
              generating={generating}
              onGenerate={(input) =>
                void runGenerate({ input, voice: settings.lastVoice, saveHistoryEntry: true })
              }
              onCancel={() => void handleCancel()}
              player={player}
              samples={samples}
              duration={duration}
              volume={settings.volume}
              onVolumeChange={(v) => patchSettings({ volume: v })}
              onSeek={(sec) => player.seek(sec)}
              onOpenVoices={() => setView("voices")}
              recent={history}
              onPlayRecent={(item) => void handlePlayHistory(item)}
              onOpenHistory={() => setView("history")}
              canDownload={hasCurrentAudio && !generating}
              onDownload={() => void handleExportCurrent()}
              onDownloadRecent={(item) => void handleExportHistory(item)}
            />
          )}

          {view === "voices" && (
            <VoiceLibrary
              voices={voices}
              selected={settings.lastVoice}
              onSelect={(name) => {
                patchSettings({ lastVoice: name });
                showToast(`已切换到「${name}」`);
              }}
              onPreview={(name) => void handlePreview(name)}
              onDelete={(name) => void handleDeleteVoice(name)}
              onCreateFromFile={() => setCloneOpen(true)}
              onCreateByRecord={() => setCloneOpen(true)}
              previewing={previewing}
              busy={generating}
            />
          )}

          {view === "history" && (
            <HistoryView
              items={history}
              onPlay={(item) => void handlePlayHistory(item)}
              onExport={(item) => void handleExportHistory(item)}
              onDelete={(item) => void handleDeleteHistory(item)}
              onClear={() => void handleClearHistory()}
              playingId={playingId}
              paused={playerPaused}
            />
          )}

          {view === "settings" && (
            <SettingsView
              settings={settings}
              onChange={patchSettings}
              engine={engineStatus}
              engineBusy={engineBusy}
              model={modelStatus}
              models={models}
              download={download}
              onStart={() => void handleStartServer()}
              onStop={() => void handleStopServer()}
              onOpenLogs={() => void engine.openLog().catch(() => {})}
              onChooseDir={() => void handleChooseModelDir()}
              onVerify={() => void handleVerifyModel()}
              onDelete={() => void handleDeleteModel()}
              onStartDownload={() => void handleStartDownload()}
              onCancelDownload={() => void handleCancelDownload()}
              onOpenSetup={() => setSetupOpen(true)}
              onSelectModel={(id) => void handleSelectModel(id)}
            />
          )}
        </div>

        {view !== "compose" && nowPlaying && (
          <NowPlayingBar
            player={player}
            title={nowPlaying.title}
            subtitle={nowPlaying.subtitle}
            onClose={() => {
              player.stop();
              setPlayingId(null);
              setNowPlaying(null);
            }}
          />
        )}
      </main>

      {engineStatus && (engineStatus.state === "starting" || engineStatus.state === "loading") && (
        <BootOverlay
          message={engineStatus.message}
          backend={engineStatus.backend}
          onOpenLogs={() => void engine.openLog().catch(() => {})}
        />
      )}

      <Onboarding
        open={setupOpen && inTauri()}
        settings={settings}
        models={models}
        system={systemInfo}
        onSkip={handleOnboardingSkip}
        onEndpointChange={(endpoint) => patchSettings({ model: { ...settings.model, downloadEndpoint: endpoint } })}
        onComplete={handleOnboardingComplete}
      />

      <CloneVoiceModal
        open={cloneOpen}
        onClose={() => setCloneOpen(false)}
        onCreate={handleCreateVoice}
        existingNames={voices?.custom_voices ?? []}
      />

      {toast && (
        <div className="toast" role="status" aria-live="polite" style={{ bottom: nowPlaying && view !== "compose" ? 92 : 22 }}>
          <IconCheck size={13} />
          {toast}
        </div>
      )}
    </div>
  );
}
