import { useEffect, useState } from "react";
import type { VoicePlayer } from "../lib/audio";
import { Waveform } from "./Waveform";
import { IconPlay, IconPause, IconStop, IconVolumeLow } from "./Icons";

interface Props {
  player: VoicePlayer;
  samples: Float32Array | null;
  duration: number;
  /** 流式生成中：波形持续生长，且不允许跳转 */
  live: boolean;
  volume: number;
  onVolumeChange: (v: number) => void;
  onSeek?: (seconds: number) => void;
}

const PLACEHOLDER_BARS = Array.from({ length: 96 }, (_, i) => {
  const t = i / 95;
  const envelope = Math.sin(Math.PI * t) ** 0.8;
  return 8 + envelope * (16 + 22 * Math.abs(Math.sin(i * 0.83)));
});

function fmt(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

export function Player({
  player,
  samples,
  duration,
  live,
  volume,
  onVolumeChange,
  onSeek,
}: Props) {
  const [time, setTime] = useState(0);
  const [active, setActive] = useState(false);
  const [paused, setPaused] = useState(false);

  // 生成过程中波形持续增长，用高频轮询跟上；空闲时降低刷新频率
  useEffect(() => {
    const id = window.setInterval(() => {
      setTime(player.currentTime);
      setActive(player.isActive);
      setPaused(player.isPaused);
    }, live ? 60 : 120);
    return () => window.clearInterval(id);
  }, [player, live]);

  const hasAudio = duration > 0;
  const progress = duration > 0 ? Math.min(1, time / duration) : 0;

  const toggle = () => {
    if (!hasAudio) return;
    if (!player.isActive) {
      // 播完后再点播放，从头开始
      if (samples && samples.length > 0) player.play(samples, player.rate, 0);
    } else if (player.isPaused) {
      void player.resume();
    } else {
      void player.pause();
    }
  };

  const stop = () => player.stop();

  return (
    <div className="player">
      {hasAudio || live ? (
        <Waveform
          samples={samples}
          progress={progress}
          live={live}
          onSeek={live ? undefined : (r) => onSeek?.(r * duration)}
        />
      ) : (
        <div className="waveform-placeholder" aria-label="生成语音后显示波形">
          <div className="placeholder-bars" aria-hidden>
            {PLACEHOLDER_BARS.map((h, i) => (
              <span key={i} style={{ height: `${h}px` }} />
            ))}
          </div>
        </div>
      )}

      <div className="player-controls">
        <button className="play-btn" onClick={toggle} disabled={!hasAudio} title={active && !paused ? "暂停" : "播放"}>
          {active && !paused ? <IconPause size={14} /> : <IconPlay size={15} />}
        </button>

        <button className="btn btn-icon" onClick={stop} disabled={!active} title="停止">
          <IconStop />
        </button>

        <div
          className="progress"
          role="slider"
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.max(1, Math.round(duration))}
          aria-valuenow={Math.min(Math.max(1, Math.round(duration)), Math.round(time))}
          aria-valuetext={`${fmt(time)} / ${fmt(duration)}`}
          tabIndex={live || !hasAudio ? -1 : 0}
          onClick={(e) => {
            if (live || !hasAudio) return;
            const rect = e.currentTarget.getBoundingClientRect();
            onSeek?.(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * duration);
          }}
          onKeyDown={(e) => {
            if (live || !hasAudio || !onSeek) return;
            const step = e.shiftKey ? 1 : 5;
            let next: number | null = null;
            if (e.key === "ArrowLeft") next = Math.max(0, time - step);
            else if (e.key === "ArrowRight") next = Math.min(duration, time + step);
            else if (e.key === "Home") next = 0;
            else if (e.key === "End") next = duration;
            if (next !== null) {
              e.preventDefault();
              onSeek(next);
            }
          }}
          style={{ cursor: live || !hasAudio ? "default" : "pointer" }}
        >
          <div className="progress-fill" style={{ width: `${progress * 100}%` }} />
        </div>

        <div className="time">
          {fmt(time)} / {fmt(duration)}
        </div>

        <div className="volume-wrap" title={`音量 ${Math.round(volume * 100)}%`}>
          <IconVolumeLow size={14} />
          <input
            className="slider"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
          />
        </div>

      </div>
    </div>
  );
}
