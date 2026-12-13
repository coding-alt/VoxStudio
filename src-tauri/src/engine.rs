use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Emitter, Manager};

use crate::model::{self, ModelSpec};
use crate::settings;

const MAX_LOG_LINES: usize = 500;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub state: String,
    pub backend: String,
    pub base_url: Option<String>,
    pub port: Option<u16>,
    pub pid: Option<u32>,
    pub managed: bool,
    pub message: String,
    pub model_id: Option<String>,
    pub model_dir: Option<String>,
    pub started_at: Option<u64>,
}

impl Default for EngineStatus {
    fn default() -> Self {
        Self {
            state: "stopped".into(),
            backend: "ane".into(),
            base_url: None,
            port: None,
            pid: None,
            managed: false,
            message: "未启动".into(),
            model_id: None,
            model_dir: None,
            started_at: None,
        }
    }
}

pub struct EngineState {
    pub status: Mutex<EngineStatus>,
    pub child: Mutex<Option<Child>>,
    pub logs: Mutex<VecDeque<String>>,
    pub busy: Mutex<bool>,
}

impl Default for EngineState {
    fn default() -> Self {
        Self {
            status: Mutex::new(EngineStatus::default()),
            child: Mutex::new(None),
            logs: Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES)),
            busy: Mutex::new(false),
        }
    }
}

pub fn current(state: &EngineState) -> EngineStatus {
    state.status.lock().map(|s| s.clone()).unwrap_or_default()
}

fn set_status(app: &tauri::AppHandle, state: &EngineState, value: EngineStatus) {
    if let Ok(mut guard) = state.status.lock() {
        *guard = value.clone();
    }
    let _ = app.emit("engine://status", &value);
}

fn set_busy(state: &EngineState, value: bool) {
    if let Ok(mut guard) = state.busy.lock() {
        *guard = value;
    }
}

fn log_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = settings::app_data_dir(app).ok()?.join("logs");
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("backend.log"))
}

fn rotate_log(path: &Path) {
    if let Ok(md) = std::fs::metadata(path) {
        if md.len() > 5 * 1024 * 1024 {
            let old = path.with_extension("log.1");
            let _ = std::fs::remove_file(&old);
            let _ = std::fs::rename(path, old);
        }
    }
}

fn push_log(app: &tauri::AppHandle, state: &EngineState, line: String) {
    let line = line.trim_end().to_string();
    if line.is_empty() {
        return;
    }
    if let Ok(mut logs) = state.logs.lock() {
        if logs.len() >= MAX_LOG_LINES {
            logs.pop_front();
        }
        logs.push_back(line.clone());
    }
    if let Some(path) = log_path(app) {
        rotate_log(&path);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(f, "{}", line);
        }
    }
    let _ = app.emit("engine://log", &line);
}

fn is_port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

pub fn pick_port(preferred: u16) -> u16 {
    if preferred > 0 && is_port_free(preferred) {
        return preferred;
    }
    for p in 8890..8990 {
        if is_port_free(p) {
            return p;
        }
    }
    TcpListener::bind(("127.0.0.1", 0))
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(8890)
}

fn health_ready(port: u16) -> bool {
    let addr = format!("127.0.0.1:{}", port);
    let mut stream = match TcpStream::connect_timeout(
        &addr
            .parse()
            .unwrap_or_else(|_| "127.0.0.1:8000".parse().unwrap()),
        Duration::from_millis(400),
    ) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let req = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.contains("\"status\":\"healthy\"") || buf.contains("\"status\": \"healthy\"")
}

fn probe_url(url: &str) -> bool {
    let host_port = url
        .replace("http://", "")
        .replace("https://", "")
        .trim_end_matches('/')
        .to_string();
    let (host, port) = host_port
        .rsplit_once(':')
        .map(|(h, p)| (h, p.parse::<u16>().unwrap_or(80)))
        .unwrap_or((host_port.as_str(), 80));
    if host != "127.0.0.1" && host != "localhost" {
        return false;
    }
    health_ready(port)
}

fn memory_gb() -> u64 {
    Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .trim()
                .parse::<u64>()
                .ok()
        })
        .map(|b| b / 1024 / 1024 / 1024)
        .unwrap_or(0)
}

fn macos_major() -> u32 {
    Command::new("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .trim()
                .split('.')
                .next()
                .and_then(|s| s.parse().ok())
        })
        .unwrap_or(0)
}

fn spawn_and_watch(
    app: tauri::AppHandle,
    backend: String,
    spec: ModelSpec,
    model_dir: PathBuf,
    port: u16,
    cmd: Command,
) -> Result<EngineStatus, String> {
    let state = app.state::<EngineState>();
    let mut cmd = cmd;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONNOUSERSITE", "1")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("HF_HUB_OFFLINE", "1")
        .env(
            "HF_HOME",
            settings::app_data_dir(&app).unwrap_or_default().join("hf"),
        )
        .env("HF_HUB_DISABLE_TELEMETRY", "1")
        .env("TOKENIZERS_PARALLELISM", "false");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let dir_string = model_dir.to_string_lossy().to_string();
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动语音引擎失败：{}", e))?;
    let pid = child.id();

    if let Some(out) = child.stdout.take() {
        let app2 = app.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(out);
            for line in reader.lines().map_while(Result::ok) {
                let st = app2.state::<EngineState>();
                push_log(&app2, &st, line);
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let app2 = app.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(err);
            for line in reader.lines().map_while(Result::ok) {
                let st = app2.state::<EngineState>();
                push_log(&app2, &st, line);
            }
        });
    }

    {
        let mut guard = state.child.lock().map_err(|e| e.to_string())?;
        *guard = Some(child);
    }

    let base_url = format!("http://127.0.0.1:{}", port);
    let status = EngineStatus {
        state: "loading".into(),
        backend: backend.clone(),
        base_url: Some(base_url),
        port: Some(port),
        pid: Some(pid),
        managed: true,
        message: "正在加载语音模型…".into(),
        model_id: Some(spec.id.clone()),
        model_dir: Some(dir_string.clone()),
        started_at: Some(now_millis()),
    };
    set_status(&app, &state, status.clone());

    // Watch for readiness / crash / timeout.
    let app2 = app.clone();
    std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(360);
        loop {
            let st = app2.state::<EngineState>();
            let (exited, exit_message) = {
                let mut guard = match st.child.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                match guard.as_mut() {
                    Some(child) => match child.try_wait() {
                        Ok(Some(code)) => (true, code.to_string()),
                        Ok(None) => (false, String::new()),
                        Err(e) => (true, e.to_string()),
                    },
                    None => (true, "进程句柄已丢失".to_string()),
                }
            };

            if health_ready(port) {
                set_busy(&st, false);
                set_status(
                    &app2,
                    &st,
                    EngineStatus {
                        state: "ready".into(),
                        backend: backend.clone(),
                        base_url: Some(format!("http://127.0.0.1:{}", port)),
                        port: Some(port),
                        pid: Some(pid),
                        managed: true,
                        message: "语音引擎已就绪".into(),
                        model_id: Some(spec.id.clone()),
                        model_dir: Some(dir_string.clone()),
                        started_at: Some(now_millis()),
                    },
                );
                break;
            }

            if exited {
                set_busy(&st, false);
                set_status(
                    &app2,
                    &st,
                    EngineStatus {
                        state: "error".into(),
                        backend: backend.clone(),
                        base_url: None,
                        port: None,
                        pid: None,
                        managed: true,
                        message: format!("语音引擎已退出（{}）。请查看日志。", exit_message),
                        model_id: Some(spec.id.clone()),
                        model_dir: None,
                        started_at: None,
                    },
                );
                break;
            }

            if Instant::now() >= deadline {
                set_busy(&st, false);
                set_status(
                    &app2,
                    &st,
                    EngineStatus {
                        state: "error".into(),
                        backend,
                        base_url: Some(format!("http://127.0.0.1:{}", port)),
                        port: Some(port),
                        pid: Some(pid),
                        managed: true,
                        message: "加载模型超时，请查看日志或重试".into(),
                        model_id: Some(spec.id.clone()),
                        model_dir: None,
                        started_at: None,
                    },
                );
                break;
            }

            std::thread::sleep(Duration::from_millis(400));
        }
    });

    Ok(status)
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn first_spec(app: &tauri::AppHandle, backend: &str) -> Option<ModelSpec> {
    model::load_specs(app)
        .into_iter()
        .find(|m| m.engine == backend)
}

pub fn start(
    app: &tauri::AppHandle,
    backend_override: Option<String>,
    model_dir_override: Option<String>,
    port_override: Option<u16>,
) -> Result<EngineStatus, String> {
    let state = app.state::<EngineState>();

    {
        let mut busy = state.busy.lock().map_err(|e| e.to_string())?;
        if *busy {
            return Ok(current(&state));
        }
        *busy = true;
    }

    if std::env::consts::ARCH != "aarch64" {
        set_busy(&state, false);
        let status = EngineStatus {
            state: "error".into(),
            backend: "ane".into(),
            message: "VoxStudio 需要 Apple Silicon（M 系列）芯片".into(),
            ..Default::default()
        };
        set_status(app, &state, status.clone());
        return Ok(status);
    }

    let settings = settings::load(app);
    if settings.engine.mode == "external" {
        let online = probe_url(&settings.engine.external_base_url);
        let status = EngineStatus {
            state: if online {
                "ready".into()
            } else {
                "error".into()
            },
            backend: "external".into(),
            base_url: if online {
                Some(settings.engine.external_base_url.clone())
            } else {
                None
            },
            port: None,
            pid: None,
            managed: false,
            message: if online {
                "已连接外部语音引擎".into()
            } else {
                "无法连接外部语音引擎".into()
            },
            model_id: None,
            model_dir: None,
            started_at: None,
        };
        set_status(app, &state, status.clone());
        set_busy(&state, false);
        return Ok(status);
    }

    let backend = backend_override
        .filter(|b| !b.trim().is_empty())
        .unwrap_or_else(|| settings.engine.backend.clone());

    if backend == "mlx" && macos_major() < 14 {
        set_busy(&state, false);
        let status = EngineStatus {
            state: "error".into(),
            backend: "mlx".into(),
            base_url: None,
            port: None,
            pid: None,
            managed: false,
            message: "MLX 模式需要 macOS 14 或更高版本".into(),
            model_id: None,
            model_dir: None,
            started_at: None,
        };
        set_status(app, &state, status.clone());
        return Ok(status);
    }

    let spec = model::find_spec(app, &settings.model.id)
        .filter(|s| s.engine == backend)
        .or_else(|| first_spec(app, &backend));

    let Some(spec) = spec else {
        set_busy(&state, false);
        return Err(format!("找不到 {} 后端的模型配置", backend));
    };

    let dir = match model_dir_override.filter(|d| !d.trim().is_empty()) {
        Some(d) => PathBuf::from(d),
        None => {
            if backend == settings.engine.backend && !settings.model.dir.trim().is_empty() {
                PathBuf::from(settings.model.dir.trim())
            } else {
                model::default_dir(app, &spec)
            }
        }
    };

    let dir_string = dir.to_string_lossy().to_string();
    {
        let cur = current(&state);
        if cur.state == "ready"
            && cur.backend == backend
            && cur.model_id.as_deref() == Some(spec.id.as_str())
            && cur.model_dir.as_deref() == Some(dir_string.as_str())
        {
            set_busy(&state, false);
            return Ok(cur);
        }
        if cur.state == "loading"
            && cur.backend == backend
            && cur.model_id.as_deref() == Some(spec.id.as_str())
        {
            set_busy(&state, false);
            return Ok(cur);
        }
    }

    let model_status = model::status(app, &spec, &dir);
    if !model_status.valid {
        set_busy(&state, false);
        let status = EngineStatus {
            state: "need_model".into(),
            backend: backend.clone(),
            base_url: None,
            port: None,
            pid: None,
            managed: false,
            message: if model_status.installed {
                "模型文件不完整，请修复或重新下载".into()
            } else {
                "尚未安装语音模型".into()
            },
            model_id: Some(spec.id.clone()),
            model_dir: None,
            started_at: None,
        };
        set_status(app, &state, status.clone());
        return Ok(status);
    }

    let gb = memory_gb();
    if gb > 0 && gb < spec.min_memory_gb as u64 {
        set_busy(&state, false);
        let status = EngineStatus {
            state: "error".into(),
            backend,
            base_url: None,
            port: None,
            pid: None,
            managed: false,
            message: format!("内存不足：建议至少 {} GB", spec.min_memory_gb),
            model_id: Some(spec.id.clone()),
            model_dir: None,
            started_at: None,
        };
        set_status(app, &state, status.clone());
        return Ok(status);
    }

    let port = port_override
        .filter(|p| *p > 0)
        .unwrap_or(settings.engine.preferred_port);
    let port = pick_port(port);
    let backend_dir = model::backend_dir(app);

    let mut cmd;
    if let Some(bdir) = backend_dir.filter(|d| d.join("runtime/bin/python3.12").exists()) {
        let py = bdir.join("runtime/bin/python3.12");
        cmd = Command::new(py);
        if spec.engine == "mlx" {
            let server = bdir.join("bin/mlx_server.py");
            if !server.exists() {
                set_busy(&state, false);
                return Err("缺少 MLX 服务脚本，请重新构建运行时".into());
            }
            cmd.arg(server)
                .arg("--host")
                .arg("127.0.0.1")
                .arg("--port")
                .arg(port.to_string())
                .arg("--model-dir")
                .arg(&dir)
                .arg("--voices-dir")
                .arg(
                    settings::app_data_dir(app)
                        .map_err(|e| e.to_string())?
                        .join("voices"),
                );
            if spec
                .launch
                .get("warmup")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                cmd.arg("--warmup");
            }
        } else {
            let ane_script = bdir.join("bin/ane_server.py");
            if ane_script.exists() {
                cmd.arg(ane_script);
            } else {
                cmd.arg("-m").arg("voxcpmane.server");
            }
            cmd.arg("--host")
                .arg("127.0.0.1")
                .arg("--port")
                .arg(port.to_string())
                .arg("--model-dir")
                .arg(&dir)
                .arg("--cache-dir")
                .arg(
                    settings::app_data_dir(app)
                        .map_err(|e| e.to_string())?
                        .join("voices"),
                )
                .arg("--lm-mode")
                .arg(&settings.engine.lm_mode)
                .arg("--lm-prefill-chunk-size")
                .arg(settings.engine.lm_prefill_chunk_size.to_string())
                .arg("--startup-warmup-repeats")
                .arg(settings.engine.startup_warmup_repeats.to_string());
        }
        cmd.current_dir(settings::app_data_dir(app).map_err(|e| e.to_string())?);
    } else if spec.engine == "ane" {
        // Developer fallback: use a system-installed voxcpmane2-server.
        let bin = if !settings.engine.external_bin.trim().is_empty() {
            settings.engine.external_bin.trim().to_string()
        } else {
            "voxcpmane2-server".to_string()
        };
        cmd = Command::new(bin);
        cmd.arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .arg("--model-dir")
            .arg(&dir)
            .arg("--cache-dir")
            .arg(
                settings::app_data_dir(app)
                    .map_err(|e| e.to_string())?
                    .join("voices"),
            )
            .arg("--lm-mode")
            .arg(&settings.engine.lm_mode);
    } else {
        set_busy(&state, false);
        return Err("内置运行时不存在，请先执行 npm run backend:build".into());
    }

    let result = spawn_and_watch(app.clone(), backend, spec, dir, port, cmd);
    if result.is_err() {
        set_busy(&state, false);
    }
    result
}

pub fn stop(app: &tauri::AppHandle) -> Result<EngineStatus, String> {
    let state = app.state::<EngineState>();
    let child = {
        let mut guard = state.child.lock().map_err(|e| e.to_string())?;
        guard.take()
    };
    if let Some(mut child) = child {
        let pid = child.id() as i32;
        #[cfg(unix)]
        unsafe {
            libc::kill(-pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                _ => {
                    if Instant::now() >= deadline {
                        #[cfg(unix)]
                        unsafe {
                            libc::kill(-pid, libc::SIGKILL);
                        }
                        let _ = child.wait();
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
        }
    }
    set_busy(&state, false);
    let status = EngineStatus {
        state: "stopped".into(),
        message: "语音引擎已停止".into(),
        ..Default::default()
    };
    set_status(app, &state, status.clone());
    Ok(status)
}

pub fn bootstrap(app: &tauri::AppHandle) -> Result<EngineStatus, String> {
    let state = app.state::<EngineState>();
    let settings = settings::load(app);
    if settings.engine.mode == "external" {
        let online = probe_url(&settings.engine.external_base_url);
        let status = EngineStatus {
            state: if online {
                "ready".into()
            } else {
                "error".into()
            },
            backend: "external".into(),
            base_url: if online {
                Some(settings.engine.external_base_url)
            } else {
                None
            },
            managed: false,
            message: if online {
                "已连接外部语音引擎".into()
            } else {
                "无法连接外部语音引擎".into()
            },
            ..Default::default()
        };
        set_status(app, &state, status.clone());
        return Ok(status);
    }

    if !settings.engine.auto_start {
        return Ok(current(&state));
    }

    let spec = model::find_spec(app, &settings.model.id);
    let Some(spec) = spec else {
        return Ok(current(&state));
    };
    let dir = if !settings.model.dir.trim().is_empty() {
        PathBuf::from(settings.model.dir.trim())
    } else {
        model::default_dir(app, &spec)
    };
    let ms = model::status(app, &spec, &dir);
    if !ms.valid {
        let status = EngineStatus {
            state: "need_model".into(),
            backend: spec.engine.clone(),
            message: if ms.installed {
                "模型文件不完整，请修复".into()
            } else {
                "尚未安装语音模型".into()
            },
            model_id: Some(spec.id.clone()),
            ..Default::default()
        };
        set_status(app, &state, status.clone());
        return Ok(status);
    }
    start(app, Some(spec.engine), None, None)
}

pub fn logs(state: &EngineState, lines: usize) -> Vec<String> {
    state
        .logs
        .lock()
        .map(|l| {
            let n = lines.min(l.len());
            l.iter().skip(l.len() - n).cloned().collect()
        })
        .unwrap_or_default()
}

pub fn open_log(app: &tauri::AppHandle) -> Result<(), String> {
    let path = log_path(app).ok_or("无法定位日志文件")?;
    if !path.exists() {
        std::fs::write(&path, b"").map_err(|e| e.to_string())?;
    }
    Command::new("open")
        .arg(&path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}
