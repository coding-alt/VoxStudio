# VoxStudio 内嵌后端与模型管理 — 设计方案

> 状态：待确认（确认后再进入开发）
> 目标读者：产品 / 开发
> 关联代码：`src-tauri/src/lib.rs`、`src/App.tsx`、`src/components/SettingsView.tsx`、`src/lib/api.ts`

---

## 0. 一句话目标

让用户**不需要安装 Python、uv、命令行工具**：下载安装 VoxStudio 后，首次启动引导选择模型目录并下载模型，之后每次打开 App 自动拉起本地语音引擎，直接可用。

---

## 1. 目标与非目标

### 1.1 目标

1. 后端运行时随 App 一起分发，用户无感知。
2. App 启动自动初始化后端；退出时自动回收进程。
3. 首次启动有完整的模型下载引导：目录选择、下载端点选择、进度、断点续传、校验。
4. 设置页提供模型与引擎的配置、诊断、修复能力。
5. 国内网络可用：默认 HF 镜像 `hf-mirror.com`，可切换官方源。
6. 保留“连接外部后端”的开发/高级模式，方便调试。
7. 失败可恢复：不因网络中断、误删模型、端口占用而卡死。

### 1.2 非目标（本期不做）

- Windows / Linux / Intel Mac 支持（ANE 模型仅 Apple Silicon）。
- App Store 沙盒版本。
- 多模型并行加载、模型热切换。
- 应用自动更新（Sparkle/Tauri updater）。
- 云端 TTS 兜底。
- 训练/微调模型。

---

## 2. 现状与技术验证结论

### 2.1 现状

- 前端 React 18 + Tauri 2；后端为独立 Python 进程 `voxcpmane2-server`，前端直连 `http://localhost:8000`。
- 当前安装方式要求用户自行 `uv tool install voxcpmane2`，并在设置里填可执行文件绝对路径（默认写死 `/Users/<user>/.local/bin/...`）。
- 后端进程 stdout/stderr 被丢弃，出错无法诊断。
- 服务地址、CSP 都写死 8000 端口。

### 2.2 已在开发机验证的事实（决定方案可行性）

| 项目 | 实测结果 | 影响 |
| --- | --- | --- |
| 后端包 | `voxcpmane2 0.1.2`，Python 3.12.11 | 版本需固定 |
| 依赖体积 | `site-packages` 191 MB | 可内置 |
| Python 运行时 | `cpython-3.12.11-macos-aarch64` 52 MB | 可内置 |
| 合计 | 约 **243 MB**，已复制到临时目录验证可搬迁运行（`import voxcpmane/numpy/coremltools/fastapi/uvicorn` 全部成功） | **内置运行时方案可行** |
| 模型 | HF `seba/VoxCPM2ANE-Preview`，215 个文件，**3.69 GB**，revision `def350e` | 必须首启下载 |
| 模型内容 | 9 个 `.mlmodelc` + `embed_tokens.npy` + `caches/`（164 MB，内置音色） | 缺 `caches/` 会导致预置音色缺失 |
| 冷启动 | `--model-dir` + 关闭 warmup 时约 **47 秒** 到 `/health` healthy | 必须有启动遮罩与分阶段提示 |
| 服务默认监听 | `--host 0.0.0.0`（默认值） | **必须显式传 127.0.0.1**，避免局域网暴露 |
| 自定义音色 | 默认存 `~/.cache/ane_tts` | 改为 App 数据目录，避免污染用户目录 |
| 模型目录模式 | 传 `--model-dir` 后仍会尝试 HF `snapshot_download("caches/*")`（异常被捕获） | 启动时设 `HF_HUB_OFFLINE=1`，避免无网时长时间等待 |
| coremltools 最低系统 | `minos 12.3` | 建议 App 最低 macOS 13 |
| ModelScope | **只有 PyTorch 基座 `OpenBMB/VoxCPM2`，没有 ANE/CoreML 版** | 魔搭不能直接提供该模型，见 §3.1 |
| 原始下载实现 | `huggingface_hub.snapshot_download(repo_id, revision, local_dir, max_workers)` | 直接复用，不自己造下载器 |
| HF / hf-mirror | 支持 Range（206），支持 `HF_ENDPOINT` 指向镜像 | 国内用 `HF_ENDPOINT=https://hf-mirror.com` |

---

## 3. 关键约束与风险

### 3.1 模型下载：复用原始 `snapshot_download` 实现（已确认）

按“参考原始代码中的实现，保持一致”的要求，下载逻辑**不重写**，直接复用后端依赖的 `huggingface_hub.snapshot_download`：

- 模型仓库：`seba/VoxCPM2ANE-Preview`（`revision` 固定到 `def350e...`）。
- 下载到用户选定目录：`snapshot_download(repo_id=..., revision=..., local_dir=<用户目录>, max_workers=4)`。
- 断点续传、LFS、Xet、重试、并发、校验全部由 `huggingface_hub` 自己完成，与命令行启动后端时的行为一致。
- 国内加速：设置 `HF_ENDPOINT=https://hf-mirror.com`（`huggingface_hub` 官方支持的镜像机制），下载库不变。
- 进度：helper 进程运行期间，Rust 每 500 ms 统计模型目录内实际字节数（含 `.cache/huggingface/download` 下的 `.incomplete`），对比 3.69 GB 总量计算百分比、速度、ETA；helper 结束时输出结果 JSON。
- 修复/更新：再次调用 `snapshot_download`，已存在且校验通过的文件会跳过，只补缺失/变更部分。
- 启动后端时传 `--model-dir <用户目录>`；同时设 `HF_HUB_OFFLINE=1`，避免后端启动阶段再发起无谓的 HF 请求（该回退调用本来就有 try/except）。

**关于魔搭**：魔搭不是 HuggingFace 兼容协议，且当前没有该 ANE 仓库。按“保持原始实现”的要求，MVP 不使用 `modelscope.snapshot_download`；国内默认走 `HF_ENDPOINT=https://hf-mirror.com`。如果以后需要在魔搭分发，那需要另加一套魔搭下载器与镜像仓库，属于后续扩展，不影响本期结构。

### 3.2 许可

- 基座 `OpenBMB/VoxCPM2` 为 Apache-2.0；ANE 转换仓库未显式声明 License。
- 若自行镜像/再分发，建议在 App 内展示来源与致谢，并确认转换作者/基座许可要求。此点不影响技术方案，但影响发布方式。

### 3.3 硬件与系统

- 仅 Apple Silicon；Intel 机器直接提示不支持。
- 模型加载常驻约 3.2 GB + 运行时开销，建议 16 GB 内存；8 GB 给出警告。
- 最低系统建议 macOS 13.0（coremltools 要求 ≥12.3，13 更稳）。
- 部分 M1 机器加载完整 BaseLM 会失败；当前固定的 0.1.2 没有 `--split-base-lm` 参数，本期不做兼容包，只在错误提示中说明。

### 3.4 打包与签名

- 内置 Python 运行时包含大量 `.so/.dylib`，必须逐个签名，否则公证/加固运行时会失败。
- 无 Apple Developer ID 时可 ad-hoc 签名，但分发到其他 Mac 会被 Gatekeeper 拦截。发布版需正式签名 + 公证。

---

## 4. 总体架构

```
┌──────────────────────────── VoxStudio.app ────────────────────────────┐
│                                                                       │
│  React 前端 (WebView)                                                  │
│   ├─ 启动状态机 / 首启引导 / 设置页 / 模型管理                          │
│   └─ 只通过 runtime baseUrl 访问后端                                    │
│              ▲  events: engine://status, engine://log,                │
│              │          model://progress/done/error                    │
│  Rust 原生层 (Tauri)                                                   │
│   ├─ EngineManager：定位运行时、选端口、启动/停止/看护/日志              │
│   ├─ ModelManager：规格、校验、目录/迁移/删除                           │
│   ├─ ModelFetcher：调用内置 Python 的 snapshot_download 并转发进度       │
│   └─ 配置与诊断                                                        │
│                                                                       │
│  Contents/Resources/backend/                                          │
│   ├─ runtime/            CPython 3.12（52 MB）                        │
│   ├─ site-packages/      voxcpmane2 + 依赖（191 MB）                  │
│   ├─ bin/model_fetch.py  模型下载入口（snapshot_download 包装）          │
│   ├─ model-spec.json     模型规格（repo/revision/大小/必需路径）         │
│   └─ backend-manifest.json 运行时版本信息                              │
└───────────────────────────────────────────────────────────────────────┘
              │ spawn 127.0.0.1:<随机空闲端口>
              ▼
   python -m voxcpmane.server --host 127.0.0.1 --port <port>
        --model-dir <用户模型目录> --cache-dir <App数据>/voices ...
              │
              ▼
   CoreML / ANE 模型（用户目录，3.69 GB）
```

> 模型下载与后端使用同一套 `huggingface_hub` 实现：`model_fetch.py` 只是 `snapshot_download` 的薄封装（进度通过轮询模型目录字节数得到），不引入第二套下载逻辑。

### 4.1 后端内置方案对比

| 方案 | 体积 | 首启依赖网络 | 稳定性 | 维护成本 | 结论 |
| --- | --- | --- | --- | --- | --- |
| A. 直接内置 CPython + site-packages | ~243 MB | 否（只需下模型） | 高，已验证 | 低，替换目录即可升级 | **推荐** |
| B. PyInstaller onedir | ~250 MB | 否 | 中，coremltools 隐藏依赖风险 | 中，构建脚本复杂 | 备选 |
| C. 内置 uv，首启下载 Python + 依赖 | ~20 MB | 是（约 250 MB） | 低，受网络/源影响 | 低 | 不推荐，违背“内置” |

推荐 **A**：把 Python 运行时和依赖作为只读资源放进 `.app`，用户完全看不到 Python。

---

### 4.2 MLX 后端（性能选项）

在保留 CoreML/ANE 后端的同时，增加基于 `mlx-audio` 的 MLX 后端：

| 项目 | 实现 |
| --- | --- |
| 推理库 | `mlx-audio==0.6.10`，底层 `mlx==0.32.4` + `mlx-metal==0.32.4` |
| 系统要求 | macOS 14+（MLX 0.32.4 的 wheel 最低 14.0）；ANE 仍支持 macOS 13 |
| 模型 | `mlx-community/VoxCPM2-8bit`（3.23 GB）、`VoxCPM2-4bit`（2.30 GB） |
| 下载 | 同样用 `snapshot_download(local_dir=...)`，与 ANE 共用下载器 |
| 服务 | 新增 `backend/bin/mlx_server.py`，把 `mlx_audio` 包装成 App 现有 HTTP 契约 |
| 接口 | `/health`、`/voices`、`/v1/audio/speech`、`/v1/audio/speech/stream`、`/playback`、`/cancel`、`/v1/voices` |
| 音色 | 无预置音色缓存；`default` 为零样本，其他音色为自定义参考音频 |
| 流式 | MLX 模型本身一次性返回整段音频；服务端按标点分句生成并逐句吐 PCM，首句即可播放 |

**M4 / 16 GB 实测（同一段中文，48 kHz）**

| 后端 | 模型加载 | RTF（10 步） | RTF（7 步） | 常驻内存 | 备注 |
| --- | --- | --- | --- | --- | --- |
| ANE | ~30–55 s | **0.66** | **0.57** | ~1.6 GB | 预置 28 音色；真正的流式输出 |
| MLX 8-bit | **4.5 s**（+warmup ~24 s） | 0.87 | 0.66 | ~3.1–3.5 GB | 冷启动快；`mx.set_cache_limit(1GB)` 后内存可控 |
| MLX 4-bit | ~4.5 s | 未测 | 未测 | 未测（约 2.3 GB 权重） | 适合低内存机器 |

结论与策略：

- **M4 上 ANE 的 RTF 更低**，所以默认仍选 ANE；MLX 的强项是**冷启动快 10 倍**、内存可控（约 3.5 GB）、可选 4-bit、以及后续更容易跟进社区优化。
- 首启引导同时展示 ANE / MLX，标注实测 RTF 与加载时间，让用户按“合成速度优先”或“启动/内存优先”选择。
- 后端切换通过 `settings.engine.backend` 和模型 ID 完成；两个模型可同时保留在磁盘上。
- 运行时体积：ANE 约 243 MB；加上 MLX 依赖后约 598 MB（`wetext` 固定 0.1.7）。
- 下载时设置 `HF_HUB_DISABLE_XET=1`，否则 Xet 会把分片暂存在全局缓存，目录轮询进度会长时间停在 0%。



## 5. 功能明细

### A. 后端运行时内置

| ID | 功能 | 说明 | 验收 | 优先级 |
| --- | --- | --- | --- | --- |
| A1 | 构建脚本 | `scripts/backend/build_runtime.sh`：用 uv 建 3.12 venv、装固定版本、复制 standalone Python 与 site-packages 到 `src-tauri/backend/`、清理 `__pycache__/tests` | 一条命令产出可运行资源；版本写入 manifest | P0 |
| A2 | 资源布局 | `Resources/backend/runtime` + `Resources/backend/site-packages`，启动时设 `PYTHONPATH` | 安装后的 App 能在无 Python 机器上导入成功 | P0 |
| A3 | 版本清单 | `backend-manifest.json`：Python、voxcpmane2、关键依赖版本、构建时间、最低系统 | 设置页可展示；与模型清单做兼容校验 | P1 |
| A4 | 开发模式回退 | 资源不存在时，允许用仓库内 `src-tauri/backend/` 或系统 `voxcpmane2-server`（外部模式） | `tauri dev` 不强制先打包 250 MB | P0 |
| A5 | 资源校验 | 启动前检查 `runtime/bin/python3.12`、关键包是否存在；缺失给出“安装包损坏，请重装” | 错误可读、不白屏 | P1 |
| A6 | 签名脚本 | 构建后对 backend 下所有 Mach-O 逐个 `codesign`，再签 App、公证 | 公证通过；`codesign --verify --deep --strict` 通过 | P0（发布前） |

### B. 引擎生命周期（Rust `EngineManager`）

| ID | 功能 | 说明 | 验收 | 优先级 |
| --- | --- | --- | --- | --- |
| B1 | 自动启动 | App `setup()` 中若模型有效则自动拉起；前端 `engine_bootstrap` 幂等兜底 | 打开 App 无需点击即可就绪 | P0 |
| B2 | 端口分配 | 优先 8000；被占用则从 8890–8990 选空闲端口；实际地址通过状态返回 | 8000 被别的服务占用时仍能启动 | P0 |
| B3 | 启动参数 | `--host 127.0.0.1 --port <p> --model-dir <dir> --cache-dir <app>/voices --lm-mode ... --lm-prefill-chunk-size ... --startup-warmup-repeats ...` | 服务只监听 loopback；音色缓存在 App 目录 | P0 |
| B4 | 启动环境 | `PYTHONUNBUFFERED=1`、`PYTHONNOUSERSITE=1`、`PYTHONDONTWRITEBYTECODE=1`、`HF_HUB_OFFLINE=1`、`HF_HOME=<app>/hf`、`HF_HUB_DISABLE_TELEMETRY=1`、`TOKENIZERS_PARALLELISM=false` | 断网时启动不在 HF 调用上卡住 | P0 |
| B5 | 就绪探测 | 轮询 `GET /health`（不是只看端口），校验 `status=healthy`；默认超时 6 分钟，可“继续等待” | 加载中不误判失败 | P0 |
| B6 | 状态机 | `stopped → starting → loading → ready / error`；启动阶段根据日志映射文案 | UI 状态准确，不闪红 | P0 |
| B7 | 日志 | stdout/stderr 写 `logs/backend.log`（5 MB × 3 轮转），内存保留最近 500 行，`engine_logs` 返回尾部 | 出错可展开日志、可导出 | P0 |
| B8 | 崩溃看护 | 子进程退出 → 记录 exit code + 日志尾部；不自动无限重启；提供“重启” | 杀掉后端后 UI 1 秒内感知 | P0 |
| B9 | 优雅退出 | `RunEvent::Exit` 时 SIGTERM，等 5 秒后 SIGKILL；单实例插件防重复启动 | 退出后无残留 `voxcpmane` 进程 | P0 |
| B10 | 外部模式 | 设置中可切换“连接外部后端”，保留现有行为（地址 + 可执行文件） | 开发调试不受影响 | P1 |
| B11 | 单实例 | `tauri-plugin-single-instance`，二次启动聚焦已有窗口 | 不重复加载 3 GB 模型 | P0 |
| B12 | 启动遮罩 | 启动中显示引擎阶段、已用时间、日志入口；就绪后淡出 | 47 秒冷启动期间界面不“假死” | P0 |

### C. 模型管理与下载（复用原始实现）

| ID | 功能 | 说明 | 验收 | 优先级 |
| --- | --- | --- | --- | --- |
| C1 | 模型规格 | 内置 `model-spec.json`：ANE / MLX 8-bit / MLX 4-bit 的 repo、revision、总大小、必需路径、启动参数、最低配置 | 可离线判断“是否装好”和展示体积 | P0 |
| C2 | 下载实现 | 内置 `model_fetch.py`，直接调用 `huggingface_hub.snapshot_download(repo_id, revision, local_dir, max_workers=4)`；关闭 Xet 以保证目录进度可见 | 与后端原始下载行为一致 | P0 |
| C3 | 国内加速 | 通过 `HF_ENDPOINT` 切换官方 / `https://hf-mirror.com`；默认镜像；设置可改 | 国内可稳定下载 | P0 |
| C4 | 进度上报 | Rust 轮询模型目录实际字节数（含 `.incomplete`）与总量对比，计算百分比、速度、ETA | 进度平滑，无假进度 | P0 |
| C5 | 断点续传 | 由 `huggingface_hub` 原生的 `.incomplete` 机制完成；App 重启后再次调用即可续传 | 断网/退出后继续，不重下全量 | P0 |
| C6 | 暂停/取消 | 终止 helper 子进程；再次开始会续传；取消需二次确认（保留已下内容） | 操作可预期 | P1 |
| C7 | 完成校验 | 下载完成后检查必需路径与总大小；写入 `.voxstudio-model.json` 标记；可选逐文件大小校验 | 不把不完整模型当可用 | P0 |
| C8 | 快速校验 | 每次启动只检查标记 + revision + 必需路径 + 顶层大小，不做全量哈希 | 启动不被 3.7 GB 校验拖慢 | P0 |
| C9 | 磁盘检查 | 开始前检查剩余空间 ≥ 3.69 GB + 512 MB | 不会下到一半爆盘 | P0 |
| C10 | 目录可写检查 | 选择目录后写临时文件检测权限；支持外置磁盘；提示 exFAT 风险 | 无权限立即报错 | P0 |
| C11 | 目录迁移 | 更换目录：移动（rename，跨卷回退复制+校验+删除）/ 重新下载 / 仅切换 | 迁移有进度与失败回滚 | P2 |
| C12 | 本地导入 | 选择已有模型文件夹，校验必需路径后直接使用（兼容已经用命令行下过的用户） | 老用户可秒用 | P1 |
| C13 | 模型删除 | 二次确认，只删模型目录内的模型文件，不删用户其他文件 | 删除后进入“未安装模型”态 | P1 |
| C14 | 修复/更新 | revision 变化或缺文件时再次调用 `snapshot_download`，自动跳过已有文件 | 只补缺失/变更部分 | P1 |
| C15 | 旧音色迁移 | 检测 `~/.cache/ane_tts` 旧自定义音色，首次启动询问是否复制到 App 数据目录 | 老用户音色不丢 | P2 |

### D. 首次启动引导（Onboarding）

| ID | 功能 | 说明 | 验收 | 优先级 |
| --- | --- | --- | --- | --- |
| D1 | 触发条件 | `settings.onboarded=false` 或模型未安装时显示；可从设置页重新进入 | 只在需要时出现 | P0 |
| D2 | 环境自检 | Apple Silicon、macOS 版本、内存、磁盘、网络；失败项给出明确说明 | 不兼容机器不进入下载 | P0 |
| D3 | 目录选择 | 默认 `~/Library/Application Support/com.voxstudio/models/VoxCPM2ANE`；可更改；显示最终路径与剩余空间 | 选择后路径可写、磁盘足够 | P0 |
| D4 | 下载源选择 | HF 镜像（国内默认）/ HF 官方 / 本地导入；高级可自定义 `HF_ENDPOINT` | 无可用源时不允许开始 | P0 |
| D5 | 下载页 | 总进度、百分比、速度、ETA、当前文件、文件计数；暂停/取消；“后台继续”说明 | 与 Rust 事件一致，无假进度 | P0 |
| D6 | 完成页 | 校验 → 启动引擎 → 加载模型 → 就绪；展示“开始创作” | 首次使用全流程闭环 | P0 |
| D7 | 中断恢复 | 再次启动检测到未完成下载，提示“上次已完成 xx%，继续？” | 不重复下载 | P0 |
| D8 | 可跳过 | “稍后设置”进入 App；合成按钮禁用并显示安装入口 | 用户可先浏览界面 | P1 |
| D9 | 错误页 | 网络/磁盘/权限/端点不可用分类提示；一键切换端点重试；查看日志 | 用户能自救 | P0 |

### E. 设置页改造

| ID | 区块 | 内容 | 优先级 |
| --- | --- | --- | --- |
| E1 | 语音引擎 | 状态灯、阶段文案、端口、PID、启动/重启/停止、自动启动开关、日志尾部（可展开/复制/Finder） | P0 |
| E2 | 模型管理 | 名称/版本/revision/大小/路径/来源/安装时间/校验状态；校验、更新、重新下载、更换目录、删除、访达 | P0 |
| E3 | 下载设置 | `HF_ENDPOINT`（HF 镜像 / 官方）、repo/revision 覆盖（高级） | P1 |
| E4 | 性能 | LM 模式、prefill 长度、warmup 次数、首选端口（自动/固定） | P1 |
| E5 | 数据 | 应用数据目录、音色缓存目录、清理缓存、打开目录 | P1 |
| E6 | 高级 | 外部后端模式、诊断导出（配置脱敏 + 日志 + 模型清单 + health） | P1 |
| E7 | 旧设置迁移 | 自动把旧 `baseUrl/serverBin` 映射到新结构，不丢设置 | P0 |

### F. 前端启动状态机与门控

| ID | 功能 | 说明 | 优先级 |
| --- | --- | --- | --- |
| F1 | 启动流程 | `BOOT → CHECK_MODEL → STARTING → LOADING → READY`；模型缺失 → `NEED_MODEL`；失败 → `FAILED` | P0 |
| F2 | 全局 runtime 地址 | 所有 API 使用 Rust 返回的 `baseUrl`，不再用设置里的固定值（外部模式除外） | P0 |
| F3 | 未就绪门控 | 合成/试听/克隆按钮禁用，点击弹出安装/启动引导 | P0 |
| F4 | 断线重连 | 状态灯 5 秒轮询；引擎崩溃显示横幅 + 重启；恢复后自动刷新音色 | P0 |
| F5 | 首次合成引导 | 就绪后提示“试试第一句”，降低空白页焦虑 | P2 |

### G. 打包、签名、发布

| ID | 功能 | 说明 | 优先级 |
| --- | --- | --- | --- |
| G1 | Tauri 资源配置 | `bundle.resources` 把 `backend/` 映射到 `Contents/Resources/backend/`；构建前自动检查资源存在 | P0 |
| G2 | 构建流水线 | `npm run backend:build` → `tauri build` → 签名 → 公证 → DMG；CI 仅 macOS arm64 | P0 |
| G3 | 体积控制 | 运行时清理 tests/pyc/pip；App 预计 250–300 MB，DMG 约 120–180 MB | P1 |
| G4 | 版本锁定 | Python、voxcpmane2、模型 revision 全部固定；清单带 hash | P0 |
| G5 | 最低系统 | `minimumSystemVersion: 13.0`；运行时再校验 | P0 |
| G6 | 首次运行提示 | 说明模型需下载、占用空间、可随时更换目录 | P1 |

---

## 6. 配置与数据结构

### 6.1 设置文件（`settings.json`，schemaVersion 2）

```json
{
  "schemaVersion": 2,
  "onboarded": true,
  "engine": {
    "mode": "embedded",
    "externalBaseUrl": "http://127.0.0.1:8000",
    "preferredPort": 8000,
    "autoStart": true,
    "lmMode": "single-length",
    "lmPrefillChunkSize": 16,
    "startupWarmupRepeats": 5
  },
  "model": {
    "id": "voxcpm2-ane",
    "dir": "/Users/xxx/Library/Application Support/com.voxstudio/models/VoxCPM2ANE",
    "download": {
      "endpoint": "https://hf-mirror.com",
      "repoId": "seba/VoxCPM2ANE-Preview",
      "revision": "def350ecae1aa3e4028970a5eae8faa7b3800d40",
      "maxWorkers": 4
    }
  },
  "synthesis": {
    "cfgValue": 2.0,
    "inferenceTimesteps": 10,
    "maxLength": 2048,
    "seed": null,
    "normalize": false,
    "controlInstruction": "",
    "volume": 0.9,
    "streamingMode": true,
    "lastVoice": "af_bella"
  }
}
```

迁移规则：旧 `baseUrl` → `engine.externalBaseUrl`；旧 `serverBin` → 外部模式可执行路径；旧顶层合成参数 → `synthesis`。迁移后保留备份 `settings.v1.bak.json`。

### 6.2 模型规格（内置 `model-spec.json`）

```json
{
  "schemaVersion": 1,
  "models": [{
    "id": "voxcpm2-ane",
    "name": "VoxCPM2 ANE",
    "backendVersion": "0.1.2",
    "repoId": "seba/VoxCPM2ANE-Preview",
    "revision": "def350ecae1aa3e4028970a5eae8faa7b3800d40",
    "totalBytes": 3691234567,
    "fileCount": 215,
    "minMacOS": "13.0",
    "recommendedMemoryGB": 16,
    "download": { "maxWorkers": 4, "defaultEndpoint": "https://hf-mirror.com" },
    "requiredPaths": [
      "config.json", "embed_tokens.npy", "caches",
      "base_lm_multifunction.mlmodelc", "residual_lm_fused_multifunction.mlmodelc",
      "feat_encoder.mlmodelc", "locdit_p4_c4.mlmodelc",
      "audio_vae_encoder.mlmodelc", "audio_vae_decoder_lf4.mlmodelc",
      "projections.mlmodelc", "fsq_s4.mlmodelc"
    ],
    "launch": {
      "lmMode": "single-length",
      "lmPrefillChunkSize": 16,
      "startupWarmupRepeats": 5
    }
  }]
}
```

> 文件列表不在 App 内固化，由 `snapshot_download` 自己解析；`requiredPaths` 只用于“装没装好”的快速判断。

### 6.3 安装标记（模型目录内 `.voxstudio-model.json`）

```json
{
  "modelId": "voxcpm2-ane",
  "repoId": "seba/VoxCPM2ANE-Preview",
  "revision": "def350e...",
  "endpoint": "https://hf-mirror.com",
  "installedAt": "2026-12-12T10:00:00Z",
  "appVersion": "1.2.0",
  "fileCount": 215,
  "totalBytes": 3691234567
}
```

只有标记存在且快速校验通过，才认为模型可用。

### 6.4 下载状态（`model-download-state.json`）

记录模型 ID、revision、endpoint、目录、阶段（downloading/paused/verifying/failed）、最近一次进度、更新时间。断点续传由 `huggingface_hub` 的 `.incomplete` 文件负责，状态仅用于 UI 展示。

---

## 7. 目录结构

### 7.1 App 内（只读）

```
VoxStudio.app/Contents/Resources/backend/
├── runtime/
│   ├── bin/python3.12
│   └── lib/python3.12/...
├── site-packages/
│   └── voxcpmane/ numpy/ coremltools/ ...
├── bin/model_fetch.py
├── backend-manifest.json
└── model-spec.json
```

### 7.2 用户数据（可写）

```
~/Library/Application Support/com.voxstudio/
├── settings.json
├── settings.v1.bak.json
├── history.json
├── audio/
├── reference/
├── voices/                 # --cache-dir，自定义音色
├── hf/                     # HF_HOME（离线占位）
├── logs/backend.log
├── model-download-state.json
└── models/
    └── VoxCPM2ANE/         # 默认模型目录（可改到外置盘）
        ├── .voxstudio-model.json
        ├── config.json
        ├── embed_tokens.npy
        ├── caches/
        └── *.mlmodelc/
```

---

## 8. 关键流程

### 8.1 App 启动

```
启动
 ├─ 单实例检查
 ├─ 读取 settings（迁移 v1）
 ├─ 模型快速校验
 │   ├─ 未安装/损坏 → NEED_MODEL（显示引导，不启动引擎）
 │   └─ 可用 → 分配端口 → spawn 后端
 │             ├─ 轮询 /health（最长 6 分钟）
 │             │   ├─ healthy → READY（刷新音色）
 │             │   └─ 超时/进程退出 → FAILED（日志尾部 + 重启/换端口）
 │             └─ 状态/日志事件推送前端
 └─ 显示主界面（遮罩随状态变化）
```

### 8.2 首次下载

```
引导 → 环境自检 → 选目录 → 选下载端点（HF 镜像/官方）→ 预估空间
   → snapshot_download（原生并发/续传/进度回调）
   → 必需路径校验 → 写安装标记 → 自动启动引擎 → 完成
```

失败分支：网络断 → 进程退出并保留 `.incomplete`，下次继续；镜像不可用 → 切换 `HF_ENDPOINT` 重试；磁盘满/无权限 → 停止并给出修复建议；缺文件 → 再次 `snapshot_download` 只补缺失。

### 8.3 退出

`RunEvent::Exit` → SIGTERM → 等待 5 秒 → SIGKILL；确保子进程不残留。下载任务同样取消并落盘状态。

---

## 9. 错误码与用户提示（示例）

| 错误码 | 场景 | 用户提示 / 动作 |
| --- | --- | --- |
| `UNSUPPORTED_CPU` | Intel Mac | “VoxStudio 需要 Apple Silicon（M 系列）芯片” |
| `MACOS_TOO_OLD` | < 13.0 | “请升级到 macOS 13 或更高版本” |
| `DISK_FULL` | 空间不足 | 显示需要/可用空间；“更换目录” |
| `DIR_NOT_WRITABLE` | 权限/只读卷 | “该目录不可写，请选择其他位置” |
| `MIRROR_UNAVAILABLE` | hf-mirror 不可用 | “镜像暂不可用，可切换到 HuggingFace 官方或稍后重试” |
| `NETWORK_OFFLINE` | 无网络 | “网络不可用，已下载部分会保留” |
| `MODEL_CORRUPT` | 校验失败 | “文件校验失败，已自动重试” |
| `MODEL_MISSING_FILES` | 缺文件 | “模型不完整，点击修复（仅补缺失文件）” |
| `PORT_CONFLICT` | 端口占用 | 自动换端口；仍失败则提示 |
| `BACKEND_CRASH` | 进程退出 | 显示 exit code + 日志尾部；“重启” |
| `BACKEND_TIMEOUT` | 加载超时 | “仍在加载，可继续等待或查看日志” |
| `RUNTIME_MISSING` | 安装包损坏 | “运行时缺失，请重新安装 VoxStudio” |
| `LOW_MEMORY` | < 8 GB | 警告，允许继续但提示可能失败 |

---

## 10. 开发排期建议

### MVP（先跑通闭环，约 5–7 个工作日）

1. 内置 CPython 运行时 + 构建脚本（A1/A2/A4）。
2. 引擎生命周期：自动启动、端口、就绪探测、日志、退出清理、单实例（B1–B9、B11/B12）。
3. 模型规格 + 快速校验 + 目录选择（C1/C8/C9/C10）。
4. 模型下载：内置 `model_fetch.py` 复用 `snapshot_download`，接入进度回调与 hf-mirror 端点（C2–C5/C7）。
5. 首启引导最小版：环境自检、选目录、下载、完成（D1–D3、D5–D7、D9）。
6. 设置页引擎/模型卡片（E1/E2/E7）。
7. 前端状态机与门控（F1–F4）。

### 完整版（再 5–8 个工作日）

8. 暂停/取消、本地导入、删除、迁移、旧音色迁移（C6/C11–C15）。
9. 模型修复/更新、诊断导出、性能设置（C14/E4–E6）。
10. 签名/公证/CI/文档（A6/G1–G6）。
11. 稳定性专项：断网、爆盘、外置盘、崩溃恢复、M1 兼容提示。
12. （可选）如果以后确实需要在魔搭分发，再单独加 `modelscope.snapshot_download` 适配器与镜像仓库；不在本期范围。

> 发布前必须在一台**从未安装 Python/uv** 的 Apple Silicon Mac 上做全流程验收。

---

## 11. 验收标准（Definition of Done）

1. 干净 Mac 安装后，不打开终端即可完成模型下载并合成第一句音频。
2. 冷启动从点击图标到可生成 ≤ 90 秒（模型已安装、SSD、默认 warmup）。
3. 断网/退出 App 后重新打开，下载可从断点继续，最终校验通过。
4. 下载过程中杀掉后端或强退 App，不产生“可用”的坏模型；下次启动能识别并修复。
5. 退出 App 后无残留 `voxcpmane`/Python 进程。
6. 引擎崩溃时 UI 有明确错误、日志和重启入口。
7. 8000 端口被占用时仍能自动换端口并正常工作。
8. 模型目录可放在外置磁盘；路径含空格/中文正常。
9. 设置页可完成：查看状态、校验、重下、换目录、删除、导出诊断。
10. 外部后端模式仍可用于开发调试。
11. 安装包签名/公证通过，Gatekeeper 无警告。

---

## 12. 已确认的决策

| # | 决策 | 结论 |
| --- | --- | --- |
| 1 | 后端内置方式 | **内置 CPython 运行时**（约 243 MB） |
| 2 | 模型下载实现 | **复用原始 `huggingface_hub.snapshot_download`**（薄封装 + 进度轮询）；国内用 `HF_ENDPOINT=https://hf-mirror.com`，不自行重写下载器；魔搭不在本期范围 |
| 3 | 推理后端 | **ANE 默认 + MLX 可选**；M4 实测 ANE RTF 0.66 / MLX 0.87，MLX 冷启动快 10 倍；4-bit 供低内存机器 |
| 4 | 最低系统 | **macOS 13**（MLX 模式要求 macOS 14+） |
| 5 | 默认模型目录 | **App Support 默认 + 首启可改** |
| 6 | 首启是否可跳过 | **允许跳过**（未就绪时禁用合成） |
| 7 | 本期范围 | **先 MVP，再完整版** |

> 关于第 2 点：魔搭上的 `OpenBMB/VoxCPM2` 是 PyTorch 基座权重，不是本后端需要的 CoreML/ANE 编译包；两者不能混用。本期按“保持原始实现”只使用 `huggingface_hub`（官方或 HF 镜像）；如果以后确实要上魔搭，需要额外做一套 `modelscope.snapshot_download` 适配器并把模型镜像到魔搭仓库，属于后续扩展。

---

## 12.1 MVP 实施清单（按文件）

> 目标：先跑通“干净 Mac 安装 → 下载模型 → 自动启动 → 合成第一句”。模型下载复用原始 `snapshot_download`，不重写下载器。

### Rust 侧

| 文件 | 工作内容 |
| --- | --- |
| `src-tauri/Cargo.toml` | 新增 `libc`（信号）、`fs2`（磁盘空间）、`tauri-plugin-single-instance`；其余用 Tauri 自带 runtime |
| `src-tauri/src/engine.rs` | `EngineState`：状态机、端口分配、运行时定位、spawn、`/health` 轮询、日志采集、SIGTERM/SIGKILL、崩溃检测、自动 bootstrap |
| `src-tauri/src/model.rs` | 读取 `model-spec.json`、模型状态、快速校验、安装标记、目录检查、磁盘空间、默认目录 |
| `src-tauri/src/download.rs` | 启动内置 `model_fetch.py`、轮询目录计算进度、速度/ETA、暂停/取消、写标记、事件推送、下载日志 |
| `src-tauri/src/model/mod.rs` | 模型状态、快速校验、安装标记读写、目录检查、删除/迁移/本地导入 |

| `src-tauri/src/settings.rs` | settings v2 结构与 v1 迁移 |
| `src-tauri/src/lib.rs` | 注册命令/插件；`RunEvent::Exit` 清理；单实例；启动时按模型状态自动 bootstrap |
| `src-tauri/tauri.conf.json` | `bundle.resources` 映射 `backend/`；CSP 允许 `http://127.0.0.1:*`；`minimumSystemVersion: 13.0` |
| `.gitignore` | 忽略 `src-tauri/backend/`、`.build/` |

### 前端侧

| 文件 | 工作内容 |
| --- | --- |
| `src/lib/engine.ts` | 封装 engine 命令与 `engine://status`、`engine://log` 事件 |
| `src/lib/model.ts` | 封装 model 命令与 `model://progress/done/error` 事件、类型定义 |
| `src/lib/store.ts` | `Settings` v2、默认值、迁移、模型字段 |
| `src/lib/api.ts` | 全部请求改为运行时 `baseUrl` 参数（已基本支持），移除固定 `DEFAULT_BASE_URL` 依赖 |
| `src/App.tsx` | 启动状态机、启动遮罩、动态 baseUrl、未就绪门控、错误横幅、引擎重启 |
| `src/components/Onboarding.tsx` | 首启引导：环境自检、模型选择、目录、下载进度、启动引擎 |




| `src/components/BackendPanel.tsx` | 设置页的引擎卡片、模型卡片、下载设置 |
| `src/components/SettingsView.tsx` | 组合引擎/模型卡片与原有合成参数 |

| `src/styles/app.css` | 引导页、进度、代码块日志等样式 |

### 构建与发布

| 文件 | 工作内容 |
| --- | --- |
| `scripts/backend/build_runtime.sh` | 用 uv 建 3.12 环境、装 ANE + MLX 依赖、复制 runtime/site-packages、内置 tokenizer、写 backend-manifest |
| `scripts/backend/model_fetch.py` | 薄封装 `snapshot_download`；关闭 Xet 以便目录进度可见 |
| `scripts/backend/ane_server.py` | ANE 启动器：把 tokenizer 指向内置文件，其余走原始 `voxcpmane.server` |
| `scripts/backend/mlx_server.py` | MLX 兼容服务：health/voices/speech/stream/clone，1 GB Metal cache 上限 |
| `scripts/backend/model-spec.json` | ANE / MLX 8-bit / MLX 4-bit 模型清单 |
| `scripts/backend/sign_backend.sh` | 对 backend 下 Mach-O 逐个签名 |
| `package.json` | `backend:build`、`tauri:build:full` 脚本；Tauri NPM 包与 Rust 版本对齐 |

---

## 12.2 当前实现状态（2026-12-12）

已完成并验证：

- 内置 CPython 3.12 + `voxcpmane2` + `mlx-audio`，产物约 **613 MB**；`backend/` 已 gitignore。
- ANE 启动器内置 `openbmb/VoxCPM2` tokenizer，断网可启动；MLX 服务实现 `/health`、`/voices`、`/speech`、`/stream`、`/playback`、`/cancel`、音色创建/删除。
- Rust 引擎管理：自动 bootstrap、动态端口、`/health` 就绪探测、stdout/stderr 落盘、崩溃检测、SIGTERM/SIGKILL、单实例、退出清理、父进程看门狗。
- 模型管理：`model-spec.json`、目录选择、磁盘/权限检查、`snapshot_download` 下载、进度轮询、暂停/继续、安装标记、快速校验、本地导入、删除、设置页切换模型。
- 首启引导：环境自检、ANE / MLX 8-bit / MLX 4-bit 选择、目录、下载进度、启动引擎、可跳过。
- 动态 `baseUrl`、CSP 端口通配、启动遮罩、未就绪门控。
- 打包：`VoxStudio.app` 约 **586 MB**，未签名 DMG 约 **173 MB**；签名脚本可 ad-hoc 或 Developer ID 签名，签名后 DMG 约 **275 MB**。
- 实测：M4/16GB 上 ANE RTF 0.66/0.57，MLX 8-bit RTF 0.87/0.66；MLX 常驻约 3.1–3.5 GB；正常退出与 SIGKILL 都不会残留引擎进程。

待办（下一阶段）：

- 在干净 Mac 上完整走一遍“下载 3.7 GB → 校验 → 首句合成”，并压测弱网/断网恢复。
- Developer ID 签名 + 公证；当前只有 ad-hoc 签名。
- M1 的 `--split-base-lm` 兼容包（当前固定的 0.1.2 不支持该参数）。
- 模型目录迁移、增量更新、诊断包导出、日志界面完善。
- MLX 4-bit 实测与自动后端推荐（按芯片/内存/基准）。
- 魔搭分发（需另加 `modelscope.snapshot_download` 与镜像仓库）。

---

## 13. 附录：技术验证记录

- 复制 `cpython-3.12.11-macos-aarch64-none` + `voxcpmane2` 的 site-packages 到临时目录，运行：
  `python3.12 -c "import voxcpmane, numpy, coremltools, fastapi, uvicorn"` → 成功，`sys.prefix` 指向临时目录。
- 以 `--host 127.0.0.1 --port 8123 --model-dir <HF snapshot> --cache-dir /tmp/voxcache --startup-warmup-repeats 0` 启动，约 47 秒后 `/health` 返回 `{"status":"healthy", ...}`，预置音色 28 个。
- HF API `tree/main?recursive=true&expand=true` 提供 LFS sha256；HF 与 hf-mirror 下载均支持 Range（206）。
- 已确认 `huggingface_hub 1.30.0` 的 `snapshot_download` 支持 `repo_id/revision/local_dir/max_workers`；用 `hf-internal-testing/tiny-random-bert` + `HF_ENDPOINT=https://hf-mirror.com` 实测可下载到指定 `local_dir`，并在 `<local_dir>/.cache/huggingface/download` 维护续传状态。
- ModelScope `OpenBMB/VoxCPM2` 文件列表返回 `Sha256`，但内容为 PyTorch 权重，不是 ANE 模型；本期不改用魔搭。 
- `coremltools/libcoremlpython.so` 的 `LC_BUILD_VERSION.minos = 12.3`。
- 服务 `main()` 默认 `--host 0.0.0.0`；传 `--model-dir` 后仍有 HF `caches/*` 回退下载调用（有 try/except）。

### 12.3 二次迭代（2026-12-12）

- 修复模型切换竞态：切换时先停止引擎、立即落盘 settings，再显式 bootstrap；切回已安装模型会自动重启；状态卡不再重复显示“尚未安装模型”。
- 修复历史回放体验：新增跨页面常驻迷你播放器（播放/暂停/进度/停止），历史行显示播放态，回放不再离开当前页；Compose 增加“最近生成”快捷区。
- UI 精修：品牌区、导航分组、页面副标题、安装步骤条、结构化引擎/模型卡片、模型选择卡、页面过渡、焦点态、减少动态效果支持。
- 清理：删除旧版 HF 模型缓存 3.4 GB、`~/.local/bin/voxcpmane2-server`、uv tool 安装 191 MB、旧 `/Applications/VoxStudio.app`、旧自定义音色目录（已迁移）；删除 legacy Rust 后端管理代码、未使用的 opener/os 插件与移动端/Windows 图标；清理构建缓存。

### 12.4 增量解码（A 方案，2026-12-12）

- 新增 `backend/bin/voxcpm_stream.py`：在**单次自回归生成**中按窗口解码 VAE 特征，边生成边吐音频块；不按句重跑，音色不会漂移。
- 解码窗口使用 3 个 patch 重叠，并裁掉因果解码器固定 8 样本尾巴；与一次性完整解码的波形相关系数 **≈1.0**。
- 实测（M4 / MLX 8-bit / 7 步）：
  - 默认音色 14 字：首音 **0.28 s**
  - 克隆音色 14 字：首音 **1.24 s**（含参考编码）
  - 默认音色 1050 字：首音 **2.39 s**，音频块 0.32 s 持续输出
- `/v1/audio/speech/stream` 现在使用单次连续生成；`/v1/audio/speech` 仍为一次性完整返回。
