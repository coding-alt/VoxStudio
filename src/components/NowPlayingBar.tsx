import { useEffect, useState } from "react";
import type { VoicePlayer } from "../lib/audio";
import { IconPause, IconPlay, IconStop, IconX } from "./Icons";

interface Props {
  player: VoicePlayer;
  title: string;
  subtitle: string;
  onClose: () => void;
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** 跨页面常驻的迷你播放器：历史记录回放不离开当前页。 */
export function NowPlayingBar({ player, title, subtitle, onClose }: Props) {
  const [time, setTime] = useState(0);
  const [active, setActive] = useState(false);
  const [paused, setPaused] = useState(false);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => {
      setTime(player.currentTime);
      setActive(player.isActive);
      setPaused(player.isPaused);
      setDuration(player.duration);
    }, 100);
    return () => window.clearInterval(id);
  }, [player]);

  const progress = duration > 0 ? Math.min(1, time / duration) : 0;

  const toggle = () => {
    if (!player.isActive) {
      const samples = player.getSamples();
      if (samples.length > 0) player.play(samples, player.rate, 0);
      return;
    }
    if (player.isPaused) void player.resume();
    else void player.pause();
  };

  return (
    <div className="now-playing" role="region" aria-label="正在播放">
      <div className="now-playing-avatar" aria-hidden>
        <span className="now-playing-bars">
          <i /><i /><i /><i />
        </span>
      </div>

      <div className="now-playing-main">
        <div className="now-playing-title">{title}</div>
        <div className="now-playing-sub">{subtitle}</div>
      </div>

      <button className="np-btn" onClick={toggle} title={paused ? "继续播放" : "暂停"}>
        {paused || !active ? <IconPlay size={14} /> : <IconPause size={14} />}
      </button>

      <div
        className="np-progress"
        role="slider"
        aria-label="播放进度"
        aria-valuemin={0}
        aria-valuemax={Math.max(1, Math.round(duration))}
        aria-valuenow={Math.min(Math.max(1, Math.round(duration)), Math.round(time))}
        aria-valuetext={`${fmt(time)} / ${fmt(duration)}`}
        tabIndex={0}
        onClick={(e) => {
          if (duration <= 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          player.seek(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * duration);
        }}
        onKeyDown={(e) => {
          if (duration <= 0) return;
          const step = e.shiftKey ? 1 : 5;
          let next: number | null = null;
          if (e.key === "ArrowLeft") next = Math.max(0, time - step);
          else if (e.key === "ArrowRight") next = Math.min(duration, time + step);
          else if (e.key === "Home") next = 0;
          else if (e.key === "End") next = duration;
          if (next !== null) {
            e.preventDefault();
            player.seek(next);
          }
        }}
      >
        <div className="np-progress-fill" style={{ width: `${progress * 100}%` }} />
      </div>

      <div className="np-time">
        {fmt(time)} / {fmt(duration)}
      </div>

      <button
        className="np-btn"
        onClick={() => {
          player.stop();
          onClose();
        }}
        title="停止播放"
      >
        <IconStop size={13} />
      </button>

      <button className="np-close" onClick={onClose} title="关闭播放器" aria-label="关闭播放器">
        <IconX size={13} />
      </button>
    </div>
  );
}
