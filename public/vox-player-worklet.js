/**
 * VoxStudio 流式播放 AudioWorklet。
 *
 * 主线程把 PCM（Float32，单声道）按到达顺序 post 进来，这里用一个只增不减的
 * 时间轴连续取数输出。相比在主线程里为每块音频创建 AudioBufferSourceNode：
 *   - 没有 start(when) 的时间轴计算，天然按样本连续；
 *   - 数据暂时供不上时输出静音（欠载），有数据后做极短淡入，
 *     不会把波形硬切到 0 造成爆音/电流声；
 *   - 快播完/断流前把最后几个样本淡出，同样避免硬切；
 *   - 暂停用 AudioContext.suspend() 即可，播放位置不会漂移。
 *
 * 消息协议（主线程 → worklet）
 *   reset                     清空时间轴
 *   begin { startSample, streaming }
 *                             从 startSample 开始播放；streaming 时等预缓冲
 *   append { data: Float32Array }
 *   finish                    不会再有新数据
 *   seek { sample }
 *   stop                      停止输出（保留已收到的数据）
 *
 * worklet → 主线程
 *   position { played, total } 采样位置
 *   ended                     播放到末尾
 */
class VoxPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sr = sampleRate;
    this.buf = new Float32Array(0);
    this.cap = 0;
    this.write = 0; // 累计写入的样本数（绝对位置）
    this.read = 0; // 已输出的样本数（绝对位置）

    this.active = false;
    this.finished = false;
    this.streaming = true;
    this.starved = true;
    this.started = false;
    this.endedSent = false;

    // 首次开流的预缓冲，以及断流恢复前需要重新攒够的数据量
    this.preBuffer = Math.round(0.35 * this.sr);
    this.resumeBuffer = Math.round(0.12 * this.sr);

    // 约 5ms 的淡入/淡出，足够消除硬切爆音又听不出音量变化
    this.fade = Math.max(24, Math.round(0.005 * this.sr));
    this.fadePos = this.fade;
    this.lastReport = 0;

    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  ensure(n) {
    if (n <= this.cap) return;
    let cap = Math.max(4096, this.cap || 4096);
    while (cap < n) cap *= 2;
    const next = new Float32Array(cap);
    if (this.write > 0) next.set(this.buf.subarray(0, Math.min(this.write, this.cap)));
    this.buf = next;
    this.cap = cap;
  }

  onMessage(m) {
    switch (m.type) {
      case "reset":
        this.buf = new Float32Array(0);
        this.cap = 0;
        this.write = 0;
        this.read = 0;
        this.active = false;
        this.finished = false;
        this.starved = true;
        this.started = false;
        this.endedSent = false;
        this.fadePos = this.fade;
        this.lastReport = 0;
        break;
      case "begin":
        this.active = true;
        this.finished = false;
        this.endedSent = false;
        this.starved = true;
        this.started = false;
        this.streaming = m.streaming !== false;
        this.read = Math.max(0, m.startSample | 0);
        this.fadePos = this.fade;
        this.lastReport = this.read;
        this.report();
        break;
      case "append": {
        const d = m.data;
        if (!d || !d.length) break;
        this.ensure(this.write + d.length);
        this.buf.set(d, this.write);
        this.write += d.length;
        break;
      }
      case "finish":
        this.finished = true;
        break;
      case "seek":
        this.read = Math.max(0, Math.min(m.sample | 0, this.write));
        this.active = true;
        this.finished = false;
        this.endedSent = false;
        this.starved = this.read >= this.write;
        this.fadePos = this.read > 0 ? 0 : this.fade;
        this.lastReport = this.read;
        this.report();
        break;
      case "stop":
        this.active = false;
        this.starved = true;
        break;
      default:
        break;
    }
  }

  report() {
    this.port.postMessage({ type: "position", played: this.read, total: this.write });
  }

  ended() {
    if (this.endedSent) return;
    this.endedSent = true;
    this.active = false;
    this.port.postMessage({ type: "ended" });
  }

  process(_inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    const n = out.length;

    if (!this.active) {
      out.fill(0);
      return true;
    }

    // 全部数据已经播完 —— 下一帧再结束，确保最后一帧的声音已经送出
    if (this.finished && this.read >= this.write) {
      out.fill(0);
      this.ended();
      return true;
    }

    if (this.starved) {
      const avail0 = this.write - this.read;
      // 已经 finish 时不再等预缓冲（短音频会小于预缓冲）；
      // 第一次开始等更久的预缓冲，断流恢复只需攒一小段，避免停顿过长。
      const need = this.finished
        ? 0
        : this.started
          ? this.resumeBuffer
          : this.streaming
            ? this.preBuffer
            : 0;
      if (avail0 < Math.max(1, need)) {
        out.fill(0);
        return true;
      }
      this.starved = false;
      this.started = true;
      this.fadePos = 0;
    }

    const avail = this.write - this.read;
    let take = 0;
    let fadeOut = false;

    if (this.finished) {
      // 已经不会再进新数据：把剩下的全部播完，最后一帧做淡出
      take = Math.min(n, avail);
      fadeOut = this.read + take >= this.write;
    } else {
      // 保留 fade 个样本作为安全垫：数据见底时只播到安全垫之前，
      // 先把尾部淡出，再输出静音；安全垫留到恢复后继续播，避免硬切。
      const guard = this.fade;
      if (avail > n + guard) {
        take = n;
      } else {
        take = Math.max(0, Math.min(n, avail - guard));
        fadeOut = true;
        this.starved = true;
      }
    }

    if (take > 0) out.set(this.buf.subarray(this.read, this.read + take), 0);
    if (take < n) out.fill(0, take);

    // 淡入：开始/断流恢复时从 0 平滑进入
    if (this.fadePos < this.fade && take > 0) {
      const f = Math.min(this.fade - this.fadePos, take);
      for (let i = 0; i < f; i++) out[i] *= (this.fadePos + i) / this.fade;
      this.fadePos = Math.min(this.fade, this.fadePos + take);
    }

    // 淡出：本帧已经到可用数据的末尾（或整段音频结束）时，把尾部降到 0
    if (fadeOut && take > 0) {
      const f = Math.min(this.fade, take);
      for (let i = 0; i < f; i++) out[take - 1 - i] *= i / f;
    }

    this.read += take;

    if (this.read - this.lastReport >= 2048) {
      this.lastReport = this.read;
      this.report();
    }
    return true;
  }
}

registerProcessor("vox-player", VoxPlayerProcessor);
