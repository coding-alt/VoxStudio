import { useState, useEffect } from "react";
import type { Settings } from "../lib/store";
import type { EngineStatus } from "../lib/engine";
import type { DownloadSnapshot, ModelSpec, ModelStatus } from "../lib/model";
import { native } from "../lib/native";
import { voiceMeta } from "./ComposeView";
import { BackendPanel } from "./BackendPanel";
import { IconFolder } from "./Icons";

interface Props {
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  engine: EngineStatus | null;
  engineBusy: boolean;
  model: ModelStatus | null;
  models: ModelSpec[];
  download: DownloadSnapshot | null;
  onStart: () => void;
  onStop: () => void;
  onOpenLogs: () => void;
  onChooseDir: () => void;
  onVerify: () => void;
  onDelete: () => void;
  onStartDownload: () => void;
  onCancelDownload: () => void;
  onOpenSetup: () => void;
  onSelectModel: (id: string) => void;
}

export function SettingsView({
  settings,
  onChange,
  engine,
  engineBusy,
  model,
  models,
  download,
  onStart,
  onStop,
  onOpenLogs,
  onChooseDir,
  onVerify,
  onDelete,
  onStartDownload,
  onCancelDownload,
  onOpenSetup,
  onSelectModel,
}: Props) {
  const [storage, setStorage] = useState<string>("");

  useEffect(() => {
    if (!native.storagePath) return;
    native.storagePath().then((p) => setStorage(p ?? ""));
  }, []);

  return (
    <div className="settings-page">
      <div className="settings-col">
        <BackendPanel
          settings={settings}
          engine={engine}
          engineBusy={engineBusy}
          model={model}
          models={models}
          download={download}
          onStart={onStart}
          onStop={onStop}
          onOpenLogs={onOpenLogs}
          onChooseDir={onChooseDir}
          onVerify={onVerify}
          onDelete={onDelete}
          onStartDownload={onStartDownload}
          onCancelDownload={onCancelDownload}
          onOpenSetup={onOpenSetup}
          onSelectModel={onSelectModel}
        />
      </div>

      <div className="settings-col">
        <div className="section-head">
          <span className="section-title">下载设置</span>
        </div>
        <div className="card">
          <label className="field-label">下载端点</label>
          <div className="segmented" role="radiogroup" aria-label="下载端点">
            <button
              className={settings.model.downloadEndpoint.includes("hf-mirror") ? "active" : ""}
              role="radio"
              aria-checked={settings.model.downloadEndpoint.includes("hf-mirror")}
              onClick={() => onChange({ model: { ...settings.model, downloadEndpoint: "https://hf-mirror.com" } })}
            >
              HF 镜像
            </button>
            <button
              className={settings.model.downloadEndpoint.includes("huggingface.co") ? "active" : ""}
              role="radio"
              aria-checked={settings.model.downloadEndpoint.includes("huggingface.co")}
              onClick={() => onChange({ model: { ...settings.model, downloadEndpoint: "https://huggingface.co" } })}
            >
              官方
            </button>
          </div>
          <div className="param-hint">
            使用与原后端一致的 <code>snapshot_download</code>，支持断点续传。
          </div>
        </div>

        <div className="section-head">
          <span className="section-title">默认参数</span>
        </div>

        <div className="card">
          <div className="row-2">
            <div>
              <label className="field-label">CFG 引导强度</label>
              <input
                className="input"
                type="number"
                step={0.1}
                min={1}
                max={4}
                value={settings.cfgValue}
                onChange={(e) => onChange({ cfgValue: clamp(Number(e.target.value), 1, 4) })}
              />
            </div>
            <div>
              <label className="field-label">推理步数（完整生成）</label>
              <input
                className="input"
                type="number"
                step={1}
                min={4}
                max={30}
                value={settings.inferenceTimesteps}
                onChange={(e) => onChange({ inferenceTimesteps: clamp(Math.round(Number(e.target.value)), 4, 30) })}
              />
            </div>
          </div>

          <div style={{ marginTop: 14 }}>
            <label className="field-label">流式步数</label>
            <input
              className="input"
              type="number"
              step={1}
              min={4}
              max={12}
              value={settings.streamingSteps}
              onChange={(e) => onChange({ streamingSteps: clamp(Math.round(Number(e.target.value)), 4, 12) })}
            />
            <div className="param-hint" style={{ marginTop: 2 }}>
              流式播放专用。步数越低生成越快；实测 6 步可跑满实时，避免边播边断。
            </div>
          </div>

          <div className="row-2" style={{ marginTop: 14 }}>
            <div>
              <label className="field-label">最大长度</label>
              <input
                className="input"
                type="number"
                step={128}
                min={256}
                max={8192}
                value={settings.maxLength}
                onChange={(e) => onChange({ maxLength: clamp(Math.round(Number(e.target.value)), 256, 8192) })}
              />
            </div>
            <div>
              <label className="field-label">默认音色</label>
              <div className="input" style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span
                  className="voice-avatar"
                  style={{ background: voiceMeta(settings.lastVoice).color, width: 20, height: 20, fontSize: 10 }}
                >
                  {voiceMeta(settings.lastVoice).display.charAt(0).toUpperCase()}
                </span>
                {voiceMeta(settings.lastVoice).display}
              </div>
            </div>
          </div>

          <div className="param-hint" style={{ marginTop: 12 }}>
            最大长度限制单次生成的 token 上限，长文本建议分段合成。
          </div>
        </div>

        <div className="section-head">
          <span className="section-title">数据存储</span>
        </div>

        <div className="card">
          <label className="field-label">应用数据目录</label>
          <div className="path-field">
            <input className="input" value={storage || "（仅 Tauri 环境可用）"} readOnly />
            <button
              className="btn btn-secondary"
              onClick={() => storage && native.revealInFinder(storage)}
              disabled={!storage}
            >
              <IconFolder size={14} />
              访达
            </button>
          </div>
          <div className="param-hint">
            历史音频、克隆样本、模型与设置都保存在这里。
          </div>
        </div>

      </div>
    </div>
  );
}

function clamp(v: number, min: number, max: number): number {
  if (Number.isNaN(v)) return min;
  return Math.max(min, Math.min(max, v));
}
