import { useEffect, useMemo, useRef, useState } from "react";
import { engine, type EngineStatus, type SystemInfo } from "../lib/engine";
import {
  formatBytes,
  formatEta,
  modelApi,
  withFallbackSpeed,
  type DownloadSnapshot,
  type ModelSpec,
  type ModelStatus,
} from "../lib/model";
import type { Settings } from "../lib/store";
import { IconAlert, IconCheck, IconDownload, IconFolder } from "./Icons";

interface Props {
  open: boolean;
  settings: Settings;
  models: ModelSpec[];
  system: SystemInfo | null;
  onSkip: () => void;
  onEndpointChange: (endpoint: string) => void;
  onComplete: (patch: { modelId: string; dir: string; backend: "ane" | "mlx"; voice: string }) => void;
}

type Phase = "choose" | "download" | "starting" | "done" | "error";

function macosMajor(v?: string): number {
  return Number((v ?? "0").split(".")[0]) || 0;
}

function preferredModel(models: ModelSpec[]): string {
  // M4 实测 ANE 的 RTF 更低（0.66 vs MLX 0.87），默认选 ANE；
  // MLX 的价值是冷启动快、可 4-bit 省内存，作为可选后端。
  const ane = models.find((m) => m.engine === "ane");
  if (ane) return ane.id;
  return models[0]?.id ?? "voxcpm2-ane";
}

export function Onboarding({ open, settings, models, system, onSkip, onEndpointChange, onComplete }: Props) {
  const [selected, setSelected] = useState<string>(settings.model.id || "voxcpm2-ane");
  const [dir, setDir] = useState<string>(settings.model.dir || "");
  const [phase, setPhase] = useState<Phase>("choose");
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [download, setDownload] = useState<DownloadSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const waitReady = useRef(false);
  const progressRef = useRef<{ bytes: number; time: number }>({ bytes: 0, time: 0 });

  const selectedSpec = useMemo(
    () => models.find((m) => m.id === selected) ?? null,
    [models, selected],
  );
  const notAppleSilicon = Boolean(system && !system.appleSilicon);
  const step = phase === "choose" ? 1 : phase === "download" ? 2 : 3;

  // Pick a sane default when the dialog opens.
  useEffect(() => {
    if (!open || models.length === 0) return;
    if (!models.some((m) => m.id === selected)) {
      setSelected(preferredModel(models));
    }
  }, [open, models, system, selected]);

  // Load status for the selected model, and restore a running download.
  useEffect(() => {
    if (!open || !selected) return;
    let alive = true;
    void (async () => {
      try {
        const st = await modelApi.status(selected, dir || undefined);
        if (!alive) return;
        setStatus(st);
        if (!dir && st.dir) setDir(st.dir);
        const dl = await modelApi.downloadStatus();
        if (!alive) return;
        if (dl.running) {
          setDownload(dl);
          setPhase("download");
        } else if (st.valid) {
          setPhase("choose");
        }
      } catch (e) {
        if (alive) setError(String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, selected]); // eslint-disable-line react-hooks/exhaustive-deps

  // Wire events once while open.
  useEffect(() => {
    if (!open) return;
    const unlisteners: Array<() => void> = [];
    void modelApi.onProgress((p) => {
      const next = withFallbackSpeed(p, progressRef.current);
      setDownload(next);
      if (next.running) setPhase("download");
    }).then((u) => unlisteners.push(u));
    void modelApi.onError((p) => {
      setError(p.message);
      setPhase("error");
    }).then((u) => unlisteners.push(u));
    void modelApi.onDone(() => {
      void (async () => {
        const st = await modelApi.status(selected, dir || undefined);
        setStatus(st);
        if (st.valid) {
          void launch(st);
        } else {
          setError("下载完成但模型文件不完整");
          setPhase("error");
        }
      })();
    }).then((u) => unlisteners.push(u));
    void modelApi.onCancelled(() => {
      setDownload((d) => (d ? { ...d, running: false } : d));
    }).then((u) => unlisteners.push(u));
    void engine.onStatus((s: EngineStatus) => {
      if (!waitReady.current) return;
      if (s.state === "ready" || s.state === "external") {
        waitReady.current = false;
        setPhase("done");
        if (selectedSpec) {
          onComplete({
            modelId: selectedSpec.id,
            dir: dir || status?.dir || "",
            backend: selectedSpec.engine === "mlx" ? "mlx" : "ane",
            voice: selectedSpec.defaultVoice,
          });
        }
      } else if (s.state === "error" || s.state === "need_model") {
        waitReady.current = false;
        setError(s.message);
        setPhase("error");
      }
    }).then((u) => unlisteners.push(u));
    return () => unlisteners.forEach((u) => u());
  }, [open, selected, dir, status?.dir, selectedSpec]); // eslint-disable-line react-hooks/exhaustive-deps

  async function launch(st: ModelStatus) {
    if (!selectedSpec) return;
    setError(null);
    setPhase("starting");
    waitReady.current = true;
    const s = await engine.start({
      backend: selectedSpec.engine,
      modelDir: dir || st.dir,
    });
    if (s.state === "ready" || s.state === "external") {
      waitReady.current = false;
      setPhase("done");
      onComplete({
        modelId: selectedSpec.id,
        dir: dir || st.dir,
        backend: selectedSpec.engine === "mlx" ? "mlx" : "ane",
        voice: selectedSpec.defaultVoice,
      });
    } else if (s.state !== "loading" && s.state !== "starting") {
      waitReady.current = false;
      setError(s.message);
      setPhase("error");
    }
  }

  async function chooseDir() {
    const p = await modelApi.chooseDir();
    if (!p) return;
    setDir(p);
    const st = await modelApi.status(selected, p);
    setStatus(st);
  }

  async function startDownload() {
    if (!selectedSpec || notAppleSilicon) return;
    setError(null);
    try {
      const target = dir || status?.dir || "";
      if (!target) {
        setError("请先选择模型存放目录");
        return;
      }
      const snap = await modelApi.startDownload(selected, target, settings.model.downloadEndpoint);
      setDownload(snap);
      setPhase("download");
    } catch (e) {
      setError(String(e));
      setPhase("error");
    }
  }

  async function importExisting() {
    const p = await modelApi.chooseDir();
    if (!p) return;
    try {
      const st = await modelApi.importDir(selected, p);
      setDir(p);
      setStatus(st);
      if (st.valid) void launch(st);
    } catch (e) {
      setError(String(e));
    }
  }

  if (!open) return null;

  return (
    <div className="setup-overlay">
      <div className="setup-window">
        <div className="setup-head">
          <div>
            <div className="setup-title">准备语音引擎</div>
            <div className="setup-sub">
              模型只需下载一次。下载过程中可以随时暂停，下次继续。
            </div>
          </div>
          <button className="btn btn-secondary" onClick={onSkip}>
            稍后设置
          </button>
        </div>

        <div className="setup-steps" aria-label="安装步骤">
          <span className={step >= 1 ? "active" : ""}>1 选择模型</span>
          <i />
          <span className={step >= 2 ? "active" : ""}>2 下载校验</span>
          <i />
          <span className={step >= 3 ? "active" : ""}>3 启动引擎</span>
        </div>

        {error && (
          <div className="banner banner-error">
            <IconAlert size={15} />
            <span>{error}</span>
          </div>
        )}

        {notAppleSilicon && (
          <div className="banner banner-error">
            <IconAlert size={15} />
            <span>VoxStudio 的语音引擎需要 Apple Silicon（M 系列）芯片，当前机器不支持。</span>
          </div>
        )}

        {phase === "choose" && (
          <>
            <div className="setup-label">选择推理后端</div>
            <div className="setup-models">
              {models.map((m) => {
                const needMac = Boolean(system) && macosMajor(system?.macos) < macosMajor(m.minMacos);
                const needMem = (system?.memoryGB ?? 0) > 0 && system!.memoryGB < m.minMemoryGb;
                const disabled = needMac || needMem || notAppleSilicon;
                return (
                  <button
                    key={m.id}
                    className={`setup-model ${selected === m.id ? "active" : ""}`}
                    disabled={disabled}
                    onClick={() => {
                      setSelected(m.id);
                      setStatus(null);
                      void modelApi.status(m.id).then((st) => {
                        setStatus(st);
                        setDir(st.dir);
                      });
                    }}
                  >
                    <div className="setup-model-top">
                      <span className="setup-model-name">{m.name}</span>
                      {m.engine === "ane" && <span className="setup-tag">推荐 · 最快</span>}
                      {m.id === "voxcpm2-mlx-8bit" && <span className="setup-tag muted">快速启动</span>}
                      {m.id === "voxcpm2-mlx-4bit" && <span className="setup-tag muted">低内存</span>}
                    </div>
                    <div className="setup-model-desc">{m.description}</div>
                    <div className="setup-model-meta">
                      {formatBytes(m.totalBytes)} · macOS {m.minMacos}+
                      {needMac ? " · 系统版本不足" : needMem ? " · 内存不足" : ""}
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="setup-label" style={{ marginTop: 18 }}>
              模型存放位置
            </div>
            <div className="path-field">
              <input className="input" value={dir} readOnly placeholder="正在读取默认目录…" />
              <button className="btn btn-secondary" onClick={chooseDir}>
                <IconFolder size={14} />
                选择
              </button>
            </div>
            <div className="param-hint">
              建议保留在 App 数据目录；也可以放到外置磁盘。模型约{" "}
              {selectedSpec ? formatBytes(selectedSpec.totalBytes) : "3–4 GB"}。
            </div>

            <div className="setup-label" style={{ marginTop: 14 }}>下载源</div>
            <div className="segmented" role="radiogroup" aria-label="下载源">
              <button
                className={settings.model.downloadEndpoint.includes("hf-mirror") ? "active" : ""}
                role="radio"
                aria-checked={settings.model.downloadEndpoint.includes("hf-mirror")}
                onClick={() => onEndpointChange("https://hf-mirror.com")}
              >
                HF 镜像（国内推荐）
              </button>
              <button
                className={settings.model.downloadEndpoint.includes("huggingface.co") ? "active" : ""}
                role="radio"
                aria-checked={settings.model.downloadEndpoint.includes("huggingface.co")}
                onClick={() => onEndpointChange("https://huggingface.co")}
              >
                HuggingFace 官方
              </button>
            </div>

            <div className="setup-actions">
              <button className="btn btn-secondary" onClick={importExisting}>
                使用已有模型
              </button>
              {status?.valid ? (
                <button className="btn btn-primary" onClick={() => void launch(status)}>
                  <IconCheck size={14} />
                  使用此模型
                </button>
              ) : (
                <button className="btn btn-primary" onClick={startDownload} disabled={notAppleSilicon}>
                  <IconDownload size={14} />
                  下载模型
                </button>
              )}
            </div>
          </>
        )}

        {(phase === "download" || phase === "starting" || phase === "done") && selectedSpec && (
          <>
            <div className="setup-model-summary">
              <div>
                <div className="setup-model-name">{selectedSpec.name}</div>
                <div className="setup-model-meta">{dir}</div>
              </div>
              <div className="setup-model-name">
                {formatBytes(selectedSpec.totalBytes)}
              </div>
            </div>

            <div className="setup-progress">
              <div className="progress" style={{ height: 8, cursor: "default" }}>
                <div
                  className="progress-fill"
                  style={{
                    width: `${Math.min(100, phase === "starting" || phase === "done" ? 100 : download?.percent ?? 0)}%`,
                  }}
                />
              </div>
              <div className="setup-progress-meta">
                <span>
                  {phase === "starting"
                    ? "模型已就绪，正在启动引擎…"
                    : phase === "done"
                      ? "准备完成"
                      : `${(download?.percent ?? 0).toFixed(1)}% · ${formatBytes(download?.speedBps ?? 0)}/s`}
                </span>
                <span>
                  {phase === "download" ? `剩余 ${formatEta(download?.etaSeconds ?? null)}` : ""}
                </span>
              </div>
              <div className="setup-progress-sub">
                {phase === "download" && download?.running
                  ? `${formatBytes(download.downloadedBytes)} / ${formatBytes(download.totalBytes)} · 已下载文件会在暂停后保留`
                  : phase === "starting"
                    ? "首次加载需要 10–90 秒，请保持窗口打开。"
                    : ""}
              </div>
            </div>

            <div className="setup-actions">
              {phase === "download" && download?.running && (
                <button className="btn btn-secondary" onClick={() => void modelApi.cancelDownload()}>
                  暂停下载
                </button>
              )}
              {phase === "download" && !download?.running && (
                <>
                  <button className="btn btn-secondary" onClick={() => setPhase("choose")}>
                    返回
                  </button>
                  <button className="btn btn-primary" onClick={startDownload}>
                    <IconDownload size={14} />
                    继续下载
                  </button>
                </>
              )}
              {phase === "starting" && (
                <button className="btn btn-primary" disabled>
                  <span className="spinner" />
                  启动中…
                </button>
              )}
              {phase === "done" && (
                <button className="btn btn-primary" onClick={onSkip}>
                  进入 VoxStudio
                </button>
              )}
            </div>
          </>
        )}

        {phase === "error" && (
          <div className="setup-actions">
            <button className="btn btn-secondary" onClick={() => setPhase("choose")}>
              返回
            </button>
            <button className="btn btn-primary" onClick={startDownload}>
              重试下载
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
