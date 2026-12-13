# VoxStudio

> 基于 Tauri 2 的 macOS 语音克隆桌面工作台。内置 Python 运行时，用户无需安装 Python / uv；首次启动在 App 内下载模型即可使用。

## 功能特性

- **文本转语音合成**：流式合成，边生成边播放
- **音色库浏览与试听**：ANE 后端内置 28 个预置音色
- **自定义音色克隆**：上传参考音频，或直接在 App 内用麦克风录制
- **双推理后端**：CoreML / Apple Neural Engine（默认，RTF 更低）与 MLX / Metal（冷启动快、可 4-bit 省内存）
- **历史记录**：生成记录回放、导出为 WAV
- **波形可视化**：实时波形展示
- **参数调节**：CFG、推理步数、最大长度、语速音量等
- **模型管理**：首启向导、目录选择、断点续传、校验、修复、删除
- **服务监控**：引擎状态、启动阶段、日志查看、自动回收

## 架构

| 层 | 技术 |
| --- | --- |
| 前端 | React 18 + TypeScript + Vite 5 |
| 客户端 | Tauri 2（Rust） |
| 内置运行时 | CPython 3.12 + `voxcpmane2`（ANE）+ `mlx-audio`（MLX），约 600 MB |
| 模型 | 用户目录，按后端选择下载（3–4 GB） |

```
React UI
  ↕ engine://status / model://progress
Rust（EngineManager / ModelManager / Downloader）
  ├─ 启动 127.0.0.1:<空闲端口>
  ├─ ANE: python -m voxcpmane.server --model-dir ...
  └─ MLX: python bin/mlx_server.py --model-dir ...
        ↓
模型目录（默认 ~/Library/Application Support/com.voxstudio/models/<model-id>）
```

模型下载直接复用后端同款 `huggingface_hub.snapshot_download`，支持断点续传；国内默认走 `HF_ENDPOINT=https://hf-mirror.com`。

## 性能（Apple M4 / 16 GB，同一段中文，48 kHz）

| 后端 | 模型加载 | RTF（10 步） | RTF（7 步） | 特点 |
| --- | --- | --- | --- | --- |
| CoreML / ANE | ~30–55 s | **0.66** | **0.57** | 预置 28 音色、真流式 |
| MLX 8-bit | ~4 s（+warmup 约 24 s） | 0.87 | 0.66 | 冷启动快、自定义克隆 |
| MLX 4-bit | ~4 s | 未测 | 未测 | 2.3 GB，适合低内存 |

> MLX 加载后会把 Metal 缓存限制在 1 GB，实测常驻内存约 3.5 GB，避免 16 GB 机器进入 swap。
> 默认推荐 ANE（合成速度最快）；MLX 适合追求启动速度/低内存，或后续跟进社区优化。

## 环境要求（开发）

- macOS 13+（MLX 模式需要 macOS 14+）
- Apple Silicon（ANE / MLX 均不支持 Intel）
- Rust 工具链（rustc / cargo）1.77+
- Node.js 18+ 与 npm
- 构建后端运行时需要 [uv](https://docs.astral.sh/uv/)

## 开发与运行

```bash
# 1. 安装前端依赖
npm install

# 2. 构建内置 Python 运行时（约 600 MB，写入 src-tauri/backend/，已 gitignore）
npm run backend:build

# 3. 开发模式
npm run tauri:dev
```

首次启动会自动打开模型安装向导：选择后端（ANE / MLX）、选择目录、下载模型，完成后自动拉起引擎。

如果只想调前端，`npm run dev` 仍可在浏览器中预览界面（原生能力降级）。

## 打包

```bash
npm run tauri:build:full
# 等价于 npm run backend:build && npm run tauri:build

# 发布前签名（无 Developer ID 时使用 ad-hoc）
APPLE_SIGNING_IDENTITY="Developer ID Application: ..." \
  ./scripts/backend/sign_backend.sh \
  src-tauri/target/release/bundle/macos/VoxStudio.app

# 注意：tauri build 生成的 DMG 在签名之前，正式分发请在签名后重新打 DMG：
APP=src-tauri/target/release/bundle/macos/VoxStudio.app
STAGE=$(mktemp -d); cp -R "$APP" "$STAGE/"; ln -s /Applications "$STAGE/Applications"
hdiutil create -volname VoxStudio -srcfolder "$STAGE" -ov -format UDZO VoxStudio.dmg
```

> 内置 Python 里有大量 `.so/.dylib`，必须用 `sign_backend.sh` 逐个签名；只让 Tauri 自动签名会导致 `codesign --verify --deep` 失败。

产物：

- `src-tauri/target/release/bundle/macos/VoxStudio.app`
- `src-tauri/target/release/bundle/dmg/VoxStudio_1.0.0_aarch64.dmg`

## 模型

| 模型 | 仓库 | 大小 | 说明 |
| --- | --- | --- | --- |
| `voxcpm2-ane` | `seba/VoxCPM2ANE-Preview` | 3.69 GB | CoreML / ANE，28 预置音色 |
| `voxcpm2-mlx-8bit` | `mlx-community/VoxCPM2-8bit` | 3.23 GB | MLX，推荐 12 GB+ 内存 |
| `voxcpm2-mlx-4bit` | `mlx-community/VoxCPM2-4bit` | 2.30 GB | MLX，低内存 |

- 模型清单在 `scripts/backend/model-spec.json`，可继续新增模型而不用改代码。
- 下载失败/中断会保留已下内容，再次开始自动续传。
- 模型安装标记为 `.voxstudio-model.json`；删除模型不会删除自定义克隆音色。

> 说明：魔搭（ModelScope）上目前只有 PyTorch 基座 `OpenBMB/VoxCPM2`，不是 ANE 的 CoreML 包；本期按原始实现使用 `huggingface_hub`（官方/HF 镜像）。如需从魔搭分发，需要另加 `modelscope.snapshot_download` 适配器并上传 ANE 模型。

## 目录结构

```
VoxStudio/
├── src/                          # React 前端
│   ├── components/               # 工作台 / 设置 / 音色库 / 首启引导 …
│   └── lib/                      # api / engine / model / store / native
├── src-tauri/                    # Tauri / Rust
│   ├── src/engine.rs             # 引擎生命周期、端口、日志、看护
│   ├── src/model.rs              # 模型规格、校验、标记
│   ├── src/download.rs           # snapshot_download 封装与进度
│   ├── src/settings.rs           # settings v2
│   ├── backend/                  # 构建产物（gitignore）
│   └── tauri.conf.json
├── scripts/backend/
│   ├── build_runtime.sh          # 构建内置 Python + 依赖 + tokenizer
│   ├── ane_server.py             # ANE 启动器（内置 tokenizer）
│   ├── mlx_server.py             # MLX 兼容服务
│   ├── model_fetch.py            # 模型下载入口
│   ├── model-spec.json           # 模型清单
│   └── sign_backend.sh           # 嵌套运行时签名
└── docs/embedded-backend-design.md
```

## 已知问题

### Tauri 2.11.5 的 DMG 打包 bug

`tauri build` 末尾生成 dmg 时可能报错，但 `.app` 已打包完成、完全可用。可用 `hdiutil` 兜底：

```bash
APP=src-tauri/target/release/bundle/macos/VoxStudio.app
STAGE=$(mktemp -d); cp -R "$APP" "$STAGE/"; ln -s /Applications "$STAGE/Applications"
hdiutil create -volname VoxStudio -srcfolder "$STAGE" -ov -format UDZO VoxStudio.dmg
```

### 主线程不可阻塞

Tauri 同步命令运行在主线程。带 `sleep` / 阻塞 IO / 子进程 `wait` 的逻辑必须放 `async` + `spawn_blocking`，否则 macOS 会弹风火轮。

### 首次加载模型

ANE 冷启动约 30–60 秒；启动期间窗口显示“正在启动语音引擎”遮罩，不要强制退出。退出 App 时 Rust 会 SIGTERM/SIGKILL 回收引擎进程。

## 许可证

暂未指定开源许可证。如需开源，请自行在仓库中添加 `LICENSE` 文件。
