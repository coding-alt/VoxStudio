import { useEffect, useState } from "react";
import { IconWave } from "./Icons";

interface Props {
  message: string;
  backend: string;
  onOpenLogs: () => void;
}

/** 启动引擎时的统一浮层：居中、安静、不遮挡品牌。 */
export function BootOverlay({ message, backend, onOpenLogs }: Props) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => setElapsed((v) => v + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <div className="boot-backdrop" role="status" aria-live="polite">
      <div className="boot-panel">
        <div className="boot-logo" aria-hidden>
          <IconWave size={22} />
        </div>
        <div className="boot-eyebrow">VOXSTUDIO ENGINE</div>
        <div className="boot-title">正在准备语音引擎</div>
        <div className="boot-message">{message || "正在加载语音模型…"}</div>

        <div className="boot-bar" aria-hidden>
          <span />
        </div>

        <div className="boot-foot">
          <span>
            {backend === "mlx" ? "MLX / Metal" : "CoreML / ANE"} · {elapsed}s
          </span>
          <button className="link-btn" onClick={onOpenLogs}>
            查看日志
          </button>
        </div>

        {elapsed >= 35 && (
          <div className="boot-hint">
            首次加载模型需要一些时间，请保持窗口打开；完成后会自动进入工作台。
          </div>
        )}
      </div>
    </div>
  );
}
