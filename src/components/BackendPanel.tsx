import type { Settings } from "../lib/store";
import type { EngineStatus } from "../lib/engine";
import { formatBytes, formatEta, type DownloadSnapshot, type ModelSpec, type ModelStatus } from "../lib/model";
import { IconAlert, IconCheck, IconDownload, IconFolder, IconGear, IconStop } from "./Icons";

interface Props {
  settings: Settings;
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

const STATE_LABEL: Record<string, string> = {
  stopped: "未启动",
  starting: "正在启动",
  loading: "正在加载模型",
  ready: "运行中",
  error: "异常",
  need_model: "未安装模型",
  external: "外部服务",
};

export function BackendPanel({
  settings,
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
  const state = engine?.state ?? "stopped";
  const ready = state === "ready" || state === "external";
  const downloading = Boolean(download?.running);
  const stateDetail =
    state === "need_model"
      ? "下载模型后即可启动引擎"
      : engine?.message ?? "尚未检测到引擎状态";

  return (
    <>
      <div className="section-head">
        <IconGear size={16} />
        <span className="section-title">语音引擎</span>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">运行状态</div>
            <div className="card-sub">{stateDetail}</div>
          </div>
          <span className={`state-pill ${ready ? "ok" : engineBusy ? "busy" : "off"}`}>
            <span className={`dot ${engineBusy || state === "loading" || state === "starting" ? "busy" : ready ? "online" : "offline"}`} />
            {STATE_LABEL[state] ?? state}
          </span>
        </div>

        <div className="kv-grid">
          <div>
            <div className="field-label">推理后端</div>
            <div className="kv-value">
              {settings.engine.backend === "mlx" ? "MLX / Metal" : "CoreML / ANE"}
              <span className="kv-note">{settings.engine.backend === "mlx" ? "GPU 加速" : "神经引擎"}</span>
            </div>
          </div>
          <div>
            <div className="field-label">运行地址</div>
            <div className="kv-value mono">{engine?.baseUrl ?? "—"}</div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {engineBusy ? (
            <button className="btn btn-primary" disabled>
              <span className="spinner" />
              处理中…
            </button>
          ) : ready ? (
            <button className="btn btn-danger" onClick={onStop} disabled={!engine?.managed}>
              <IconStop size={14} />
              停止引擎
            </button>
          ) : (
            <button className="btn btn-primary" onClick={onStart} disabled={!model?.valid}>
              启动引擎
            </button>
          )}
          <button className="btn btn-secondary" onClick={onOpenSetup}>
            模型安装向导
          </button>
          <button className="btn btn-secondary" onClick={onOpenLogs}>
            查看日志
          </button>
        </div>

        <div className="param-hint" style={{ marginTop: 9 }}>
          引擎由 App 自动管理，启动时加载模型约需 10–90 秒；退出 App 时会自动回收。
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <div className="card-title">模型</div>
            <div className="card-sub">选择推理后端所需的本机模型</div>
          </div>
          {model && (
            <span className={`state-pill ${model.valid ? "ok" : downloading ? "busy" : "off"}`}>
              <span className={`dot ${model.valid ? "online" : downloading ? "busy" : "offline"}`} />
              {model.valid ? "已安装" : model.installed ? "需修复" : "未安装"}
            </span>
          )}
        </div>
        {models.length > 0 && (
          <div className="model-options" role="radiogroup" aria-label="选择模型">
            {models.map((m) => {
              const active = (model?.id ?? settings.model.id) === m.id;
              return (
                <button
                  key={m.id}
                  role="radio"
                  aria-checked={active}
                  className={`model-option ${active ? "active" : ""}`}
                  disabled={downloading}
                  onClick={() => onSelectModel(m.id)}
                >
                  <span className="model-option-name">{m.name}</span>
                  <span className="model-option-meta">
                    {m.engine === "mlx" ? "MLX" : "ANE"} · {formatBytes(m.totalBytes)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {model ? (
          <>
            <div className="model-summary">
              <div className="model-mark">{model.engine === "mlx" ? "MLX" : "ANE"}</div>
              <div className="model-summary-main">
                <div className="model-summary-name">{model.name}</div>
                <div className="model-summary-repo">{model.repoId}</div>
              </div>
              <div className="model-summary-size">{formatBytes(model.totalBytes)}</div>
            </div>

            <div className="path-field" style={{ marginBottom: 10 }}>
              <input className="input" value={model.dir} readOnly />
              <button className="btn btn-secondary" onClick={onChooseDir}>
                <IconFolder size={14} />
                更改
              </button>
            </div>

            <div className="model-meta">
              <div><span>本地占用</span><strong>{formatBytes(model.onDiskBytes)}</strong></div>
              <div><span>文件</span><strong>{model.fileCount}</strong></div>
              <div><span>后端</span><strong>{model.engine === "mlx" ? "MLX" : "ANE"}</strong></div>
              <div><span>版本</span><strong>{model.revision.slice(0, 7)}</strong></div>
            </div>

            {download && (downloading || download.percent > 0) && (
              <div style={{ marginBottom: 12 }}>
                <div className="progress" style={{ height: 6, cursor: "default" }}>
                  <div className="progress-fill" style={{ width: `${Math.min(100, download.percent)}%` }} />
                </div>
                <div className="text-sm" style={{ marginTop: 6, display: "flex", justifyContent: "space-between" }}>
                  <span>
                    {download.phase === "verifying" ? "正在校验…" : `${download.percent.toFixed(1)}% · ${formatBytes(download.speedBps)}/s`}
                  </span>
                  <span>{download.running ? `剩余 ${formatEta(download.etaSeconds)}` : "已暂停"}</span>
                </div>
              </div>
            )}

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {downloading ? (
                <button className="btn btn-secondary" onClick={onCancelDownload}>
                  暂停下载
                </button>
              ) : (
                <button className="btn btn-primary" onClick={onStartDownload} disabled={!model.installed && !model.dir}>
                  <IconDownload size={14} />
                  {model.valid ? "重新下载 / 修复" : "下载模型"}
                </button>
              )}
              <button className="btn btn-secondary" onClick={onVerify} disabled={!model.installed}>
                <IconCheck size={14} />
                校验
              </button>
              <button
                className="btn btn-danger"
                onClick={onDelete}
                disabled={!model.installed || downloading}
              >
                删除
              </button>
            </div>

            {model.installed && model.missing.length > 0 && (
              <div className="banner banner-warn" style={{ marginTop: 12, marginBottom: 0 }}>
                <IconAlert size={15} />
                <span>缺少 {model.missing.length} 个文件，点击「下载模型」会自动补齐。</span>
              </div>
            )}
          </>
        ) : (
          <div className="empty">
            <div className="empty-title">正在读取模型信息…</div>
          </div>
        )}

        <div className="param-hint" style={{ marginTop: 10 }}>
          {model?.capabilities?.presetVoices
            ? "该后端内置预置音色；自定义克隆音色保存在 App 数据目录。"
            : "该后端为 MLX 零样本 / 克隆模式，音色库中显示自定义克隆音色。"}
        </div>
      </div>

    </>
  );
}
