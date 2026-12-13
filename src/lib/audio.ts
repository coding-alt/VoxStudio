/**
 * 播放引擎：支持「流式边生成边播」与「完整音频播放」。
 *
 * 流式播放使用 AudioWorklet 连续取数（见 public/vox-player-worklet.js）：
 * 主线程只负责把收到的 PCM 送进 worklet 的环形时间轴，由音频线程按样本连续
 * 输出。数据暂时供不上时 worklet 输出静音并在恢复时做 5ms 淡入/淡出，
 * 不再出现旧实现里「晚到的块从 AudioContext 当前时刻硬切开始」造成的爆音。
 *
 * 如果运行环境不支持 AudioWorklet（或加载失败），自动回退到
 * AudioBufferSourceNode 调度：每块首尾 4ms 淡入淡出，相邻块按淡化长度重叠，
 * 连续时互补增益相加等于原信号，断流时也不会硬切。
 *
 * 暂停/恢复复用 AudioContext.suspend()/resume()。
 */

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor {
  const w = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return w.AudioContext ?? w.webkitAudioContext!;
}

const WORKLET_PROCESSOR = "vox-player";
const WORKLET_FILE = "vox-player-worklet.js";

type WorkletMessage =
  | { type: "position"; played: number; total: number }
  | { type: "ended" };

export class VoicePlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private workletState: "idle" | "loading" | "ready" | "unavailable" = "idle";
  private rateMismatch = false;

  private samples = new Float32Array(0);
  private sampleCount = 0;
  private sampleRate = 48000;
  private playedSamples = 0;
  private playFromSample = 0;

  // 回退方案（AudioBufferSourceNode）的调度状态
  private sources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private scheduledSamples = 0;
  private startedAt = 0;
  private startOffset = 0;
  private fallbackStarted = false;
  private fallbackBlocks = 0;

  private playing = false;
  private paused = false;
  private streaming = false;
  private volume = 1;
  private timer: number | null = null;

  onEnded?: () => void;
  onTick?: () => void;

  get isPlaying(): boolean {
    return this.playing && !this.paused;
  }
  get isPaused(): boolean {
    return this.paused;
  }
  get isActive(): boolean {
    return this.playing;
  }
  get duration(): number {
    return this.sampleRate > 0 ? this.sampleCount / this.sampleRate : 0;
  }
  get currentTime(): number {
    if (!this.playing) return 0;
    if (this.usesWorklet) {
      return Math.min(this.playedSamples / this.sampleRate, this.duration);
    }
    if (!this.ctx) return 0;
    const t = this.startOffset + (this.ctx.currentTime - this.startedAt);
    return Math.min(Math.max(0, t), this.duration);
  }
  get rate(): number {
    return this.sampleRate;
  }

  private get usesWorklet(): boolean {
    return this.worklet !== null && !this.rateMismatch;
  }

  /** 取当前已累积样本的快照，用于绘制波形 */
  getSamples(): Float32Array {
    return this.samples.subarray(0, this.sampleCount);
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctor = getAudioContextCtor();
      // playback 模式使用更大的硬件缓冲区，降低主线程抖动导致的欠载概率。
      try {
        this.ctx = new Ctor({ latencyHint: "playback", sampleRate: 48000 });
      } catch {
        this.ctx = new Ctor();
      }
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended" && !this.paused) {
      void this.ctx.resume();
    }
    this.ensureWorklet();
    return this.ctx;
  }

  /** 首次使用时加载 AudioWorklet；失败则标记为不可用并回退。 */
  private ensureWorklet() {
    if (!this.ctx || this.workletState !== "idle") return;
    this.workletState = "loading";
    const ctx = this.ctx;
    void (async () => {
      try {
        if (!ctx.audioWorklet) throw new Error("AudioWorklet unsupported");
        const url = new URL(WORKLET_FILE, document.baseURI).toString();
        await ctx.audioWorklet.addModule(url);
        const node = new AudioWorkletNode(ctx, WORKLET_PROCESSOR, {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        node.port.onmessage = (event: MessageEvent<WorkletMessage>) =>
          this.onWorkletMessage(event.data);
        node.connect(this.gain!);
        this.worklet = node;
        this.workletState = "ready";
        this.syncWorklet();
      } catch (err) {
        this.workletState = "unavailable";
        // 回退路径不影响功能，仅在控制台留一条线索
        console.warn("[VoxStudio] AudioWorklet 不可用，回退到 BufferSource 播放：", err);
        this.startFallback();
      }
    })();
  }

  /** worklet 就绪后，把当前主线程状态整体同步过去（含已收到的音频）。 */
  private syncWorklet() {
    const w = this.worklet;
    if (!w || this.rateMismatch) return;
    w.port.postMessage({ type: "reset" });
    if (!this.playing) return;
    w.port.postMessage({
      type: "begin",
      startSample: this.playFromSample,
      streaming: this.streaming,
    });
    if (this.sampleCount > this.playFromSample) {
      const data = this.samples.slice(this.playFromSample, this.sampleCount);
      w.port.postMessage({ type: "append", data }, [data.buffer]);
    }
    if (!this.streaming) w.port.postMessage({ type: "finish" });
  }

  private onWorkletMessage(msg: WorkletMessage) {
    if (!msg) return;
    if (msg.type === "position") {
      this.playedSamples = msg.played;
    } else if (msg.type === "ended") {
      this.playedSamples = this.sampleCount;
      this.playing = false;
      this.paused = false;
      this.streaming = false;
      this.clearTimer();
      this.onEnded?.();
    }
  }

  /** AudioWorklet 不可用时，从当前状态启动 AudioBufferSourceNode 调度。 */
  private startFallback() {
    if (!this.ctx || !this.playing) return;
    this.fallbackStarted = true;
    this.fallbackBlocks = 0;
    this.scheduledSamples = this.playFromSample;
    this.startedAt = this.ctx.currentTime + (this.streaming ? 0.35 : 0);
    this.startOffset = this.playFromSample / this.sampleRate;
    this.nextStartTime = this.startedAt;
    if (this.sampleCount > this.scheduledSamples) {
      this.scheduleRange(this.scheduledSamples, this.sampleCount);
      this.scheduledSamples = this.sampleCount;
    }
    this.startTimer();
  }

  setVolume(v: number) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.gain && this.ctx) {
      this.gain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.01);
    }
  }

  /** 清空缓冲，准备一段新的音频 */
  reset(sampleRate: number) {
    this.stopSources();
    this.clearTimer();
    this.sampleRate = sampleRate || 48000;
    this.sampleCount = 0;
    this.samples = new Float32Array(0);
    this.playing = false;
    this.paused = false;
    this.streaming = false;
    this.startOffset = 0;
    this.startedAt = 0;
    this.nextStartTime = 0;
    this.scheduledSamples = 0;
    this.fallbackStarted = false;
    this.fallbackBlocks = 0;
    this.playedSamples = 0;
    this.playFromSample = 0;
    this.worklet?.port.postMessage({ type: "reset" });
  }

  private ensureCapacity(needed: number) {
    if (this.samples.length >= needed) return;
    let cap = Math.max(this.samples.length, this.sampleRate);
    while (cap < needed) cap *= 2;
    const next = new Float32Array(cap);
    next.set(this.samples.subarray(0, this.sampleCount), 0);
    this.samples = next;
  }

  /**
   * 回退调度：每块末尾 4ms 淡出；下一块复制同样的 4ms 重叠区做淡入，
   * 连续播放时两段互补增益相加为原信号，欠载时则是平滑的淡出 + 淡入。
   */
  private scheduleRange(startSample: number, endSample: number) {
    if (!this.ctx || !this.gain) return;
    const ctx = this.ctx;
    const block = Math.max(1, Math.floor(this.sampleRate)); // 每块约 1 秒
    const fade = Math.max(16, Math.floor(this.sampleRate * 0.004));
    let pos = startSample;
    while (pos < endSample) {
      const end = Math.min(pos + block, endSample);
      const overlay = this.fallbackBlocks > 0 ? Math.min(fade, pos) : 0;
      const from = pos - overlay;
      const len = end - from;
      if (len <= 0) break;

      const data = new Float32Array(len);
      data.set(this.samples.subarray(from, end));

      const fadeIn = this.fallbackBlocks > 0 ? overlay : Math.min(fade, len);
      for (let i = 0; i < fadeIn; i++) data[i] *= i / fadeIn;

      const fadeOut = Math.min(fade, len);
      for (let i = 0; i < fadeOut; i++) data[len - 1 - i] *= i / fadeOut;

      const buf = ctx.createBuffer(1, len, this.sampleRate);
      buf.copyToChannel(data, 0);

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.gain);
      // 用 max 兜底：若生成慢于播放，就在当前时刻重新接上（首尾已淡化）
      const earliest = ctx.currentTime + 0.015;
      const start = Math.max(earliest, this.nextStartTime - overlay / this.sampleRate);
      src.start(start);
      this.nextStartTime = start + len / this.sampleRate;
      this.sources.add(src);
      src.onended = () => {
        this.sources.delete(src);
      };
      this.fallbackBlocks++;
      pos = end;
    }
  }

  private maybeScheduleFallback() {
    if (!this.fallbackStarted || !this.playing || this.paused) return;
    const minPending = Math.floor(this.sampleRate * 0.5);
    if (this.sampleCount - this.scheduledSamples >= minPending) {
      this.scheduleRange(this.scheduledSamples, this.sampleCount);
      this.scheduledSamples = this.sampleCount;
    }
  }

  /** 开始流式播放（之后用 append 持续喂数据） */
  beginStream(sampleRate: number) {
    const ctx = this.ensureContext();
    this.reset(sampleRate);
    this.streaming = true;
    this.playing = true;
    this.paused = false;
    this.playFromSample = 0;
    this.playedSamples = 0;
    this.rateMismatch = Math.abs(ctx.sampleRate - this.sampleRate) > 1;

    if (this.usesWorklet) {
      this.worklet!.port.postMessage({ type: "begin", startSample: 0, streaming: true });
    } else if (this.workletState === "unavailable" || this.rateMismatch) {
      this.startFallback();
    }
    this.startTimer();
  }

  /** 流式追加 PCM（Float32，单声道） */
  append(chunk: Float32Array) {
    if (chunk.length === 0) return;
    this.ensureCapacity(this.sampleCount + chunk.length);
    this.samples.set(chunk, this.sampleCount);
    this.sampleCount += chunk.length;

    if (this.usesWorklet) {
      let payload = chunk;
      if (
        payload.byteOffset !== 0 ||
        payload.byteLength !== payload.buffer.byteLength
      ) {
        payload = payload.slice();
      }
      this.worklet!.port.postMessage({ type: "append", data: payload }, [payload.buffer]);
    } else if (this.workletState === "unavailable" || this.rateMismatch) {
      this.maybeScheduleFallback();
    }
    // workletState === "loading" 时先留在主线程，syncWorklet 会整段补发
  }

  /** 流式结束：补齐末尾调度，允许触发 onEnded */
  finishStream() {
    if (this.usesWorklet) {
      this.worklet!.port.postMessage({ type: "finish" });
    } else if (
      this.fallbackStarted &&
      this.playing &&
      !this.paused &&
      this.sampleCount > this.scheduledSamples
    ) {
      this.scheduleRange(this.scheduledSamples, this.sampleCount);
      this.scheduledSamples = this.sampleCount;
    }
    this.streaming = false;
  }

  /** 播放一段完整音频，可从 offset 秒处开始 */
  play(samples: Float32Array, sampleRate: number, offset = 0) {
    const ctx = this.ensureContext();
    this.reset(sampleRate);
    this.ensureCapacity(samples.length);
    this.samples.set(samples, 0);
    this.sampleCount = samples.length;

    const startSample = Math.min(
      Math.max(0, Math.floor(offset * sampleRate)),
      samples.length,
    );
    this.playFromSample = startSample;
    this.startOffset = startSample / this.sampleRate;
    this.playedSamples = startSample;
    this.playing = true;
    this.paused = false;
    this.streaming = false;
    this.rateMismatch = Math.abs(ctx.sampleRate - this.sampleRate) > 1;

    if (this.usesWorklet) {
      this.worklet!.port.postMessage({
        type: "begin",
        startSample,
        streaming: false,
      });
      if (samples.length > startSample) {
        const data = samples.slice(startSample);
        this.worklet!.port.postMessage({ type: "append", data }, [data.buffer]);
      }
      this.worklet!.port.postMessage({ type: "finish" });
    } else if (this.workletState === "unavailable" || this.rateMismatch) {
      this.startFallback();
    }
    this.startTimer();
  }

  async pause() {
    if (!this.ctx || !this.playing || this.paused) return;
    await this.ctx.suspend();
    this.paused = true;
  }

  async resume() {
    if (!this.ctx || !this.paused) return;
    await this.ctx.resume();
    this.paused = false;
    this.maybeScheduleFallback();
  }

  stop() {
    this.stopSources();
    this.clearTimer();
    this.worklet?.port.postMessage({ type: "stop" });
    this.playing = false;
    this.paused = false;
    this.streaming = false;
    this.startOffset = 0;
    this.fallbackStarted = false;
  }

  /** 跳转到指定秒 */
  seek(seconds: number) {
    if (!this.ctx || this.sampleCount === 0) return;
    const target = Math.max(0, Math.min(seconds, this.duration));
    const sample = Math.floor(target * this.sampleRate);

    this.playing = true;
    this.playedSamples = sample;
    this.playFromSample = sample;
    this.startOffset = target;
    if (this.paused) {
      void this.ctx.resume();
      this.paused = false;
    }

    if (this.usesWorklet) {
      this.worklet!.port.postMessage({ type: "seek", sample });
    } else if (this.fallbackStarted) {
      this.stopSources();
      this.scheduledSamples = sample;
      this.startedAt = this.ctx.currentTime;
      this.nextStartTime = this.ctx.currentTime;
      this.fallbackBlocks = 0;
      this.scheduleRange(sample, this.sampleCount);
      this.scheduledSamples = this.sampleCount;
    }
    this.startTimer();
  }

  dispose() {
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.gain = null;
      this.worklet = null;
      this.workletState = "idle";
    }
  }

  private stopSources() {
    for (const src of this.sources) {
      try {
        src.onended = null;
        src.stop();
      } catch {
        // 已经停止或尚未开始，忽略
      }
    }
    this.sources.clear();
  }

  private startTimer() {
    this.clearTimer();
    this.timer = window.setInterval(() => {
      if (!this.ctx || !this.playing || this.paused) return;
      this.onTick?.();
      // worklet 模式由 worklet 的 ended 消息结束；这里只兜底回退方案
      if (
        !this.usesWorklet &&
        this.fallbackStarted &&
        !this.streaming &&
        this.ctx.currentTime >= this.nextStartTime - 0.05
      ) {
        this.stop();
        this.onEnded?.();
      }
    }, 100);
  }

  private clearTimer() {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }
}
