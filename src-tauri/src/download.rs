use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Emitter, Manager};

use crate::model::{self, ModelSpec};

pub struct DownloadState {
    pub job: Mutex<Option<DownloadJob>>,
    pub running: Mutex<bool>,
    pub logs: Mutex<VecDeque<String>>,
}

pub struct DownloadJob {
    pub child: Child,
    pub model_id: String,
    pub dir: PathBuf,
    pub endpoint: String,
    pub total: u64,
}

impl Default for DownloadState {
    fn default() -> Self {
        Self {
            job: Mutex::new(None),
            running: Mutex::new(false),
            logs: Mutex::new(VecDeque::with_capacity(120)),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSnapshot {
    pub running: bool,
    pub model_id: String,
    pub dir: String,
    pub endpoint: String,
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: f64,
    pub speed_bps: u64,
    pub eta_seconds: Option<u64>,
    pub message: String,
}

impl Default for DownloadSnapshot {
    fn default() -> Self {
        Self {
            running: false,
            model_id: String::new(),
            dir: String::new(),
            endpoint: String::new(),
            phase: "idle".into(),
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 0.0,
            speed_bps: 0,
            eta_seconds: None,
            message: String::new(),
        }
    }
}

fn emit(app: &tauri::AppHandle, event: &str, payload: impl Serialize + Clone) {
    let _ = app.emit(event, payload);
}

fn log_line(app: &tauri::AppHandle, line: String) {
    let line = line.trim_end().to_string();
    if line.is_empty() {
        return;
    }
    {
        let state = app.state::<DownloadState>();
        if let Ok(mut logs) = state.logs.lock() {
            if logs.len() >= 200 {
                logs.pop_front();
            }
            logs.push_back(line.clone());
        };
    }
    if let Ok(dir) = crate::settings::app_data_dir(app) {
        let dir = dir.join("logs");
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("download.log"))
        {
            let _ = writeln!(f, "{}", line);
        }
    }
    let _ = app.emit("model://log", &line);
}

fn log_tail(app: &tauri::AppHandle, n: usize) -> String {
    let state = app.state::<DownloadState>();
    state
        .logs
        .lock()
        .map(|l| {
            let start = l.len().saturating_sub(n);
            l.iter().skip(start).cloned().collect::<Vec<_>>().join("\n")
        })
        .unwrap_or_default()
}

pub fn start(
    app: &tauri::AppHandle,
    model_id: String,
    dir: Option<String>,
    endpoint: Option<String>,
) -> Result<DownloadSnapshot, String> {
    let state = app.state::<DownloadState>();
    {
        let mut running = state.running.lock().map_err(|e| e.to_string())?;
        if *running {
            return Ok(snapshot(app));
        }
        *running = true;
    }

    let result = start_inner(app, &model_id, dir, endpoint);
    if result.is_err() {
        if let Ok(mut running) = state.running.lock() {
            *running = false;
        }
    }
    result
}

fn start_inner(
    app: &tauri::AppHandle,
    model_id: &str,
    dir: Option<String>,
    endpoint: Option<String>,
) -> Result<DownloadSnapshot, String> {
    let spec = model::find_spec(app, model_id).ok_or_else(|| format!("未知模型：{}", model_id))?;
    let dir = match dir.filter(|d| !d.trim().is_empty()) {
        Some(d) => PathBuf::from(d),
        None => model::default_dir(app, &spec),
    };
    model::ensure_writable(&dir)?;

    let endpoint = endpoint
        .filter(|e| !e.trim().is_empty())
        .unwrap_or_else(|| {
            if spec.download.default_endpoint.is_empty() {
                "https://hf-mirror.com".to_string()
            } else {
                spec.download.default_endpoint.clone()
            }
        });
    if !endpoint.starts_with("https://") {
        return Err("下载地址必须是 https://".into());
    }

    let existing = model::dir_size(&dir);
    let need = spec.total_bytes.saturating_sub(existing);
    let free = model::available_space(&dir);
    if free < need + 512 * 1024 * 1024 {
        return Err(format!(
            "磁盘空间不足：还需要约 {:.1} GB，当前可用 {:.1} GB",
            (need as f64) / 1e9,
            (free as f64) / 1e9
        ));
    }

    let backend = model::backend_dir(app).ok_or("缺少内置运行时")?;
    let py = backend.join("runtime/bin/python3.12");
    let script = backend.join("bin/model_fetch.py");
    if !py.exists() || !script.exists() {
        return Err("内置运行时缺失，请重新构建".into());
    }

    let workers = if spec.download.max_workers == 0 {
        4
    } else {
        spec.download.max_workers
    };

    let mut cmd = Command::new(py);
    cmd.arg(script)
        .arg("--repo-id")
        .arg(&spec.repo_id)
        .arg("--revision")
        .arg(&spec.revision)
        .arg("--target")
        .arg(&dir)
        .arg("--endpoint")
        .arg(&endpoint)
        .arg("--max-workers")
        .arg(workers.to_string())
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONNOUSERSITE", "1")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("HF_HUB_DISABLE_TELEMETRY", "1")
        .env(
            "HF_HOME",
            crate::settings::app_data_dir(app)
                .unwrap_or_default()
                .join("hf"),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd.spawn().map_err(|e| format!("启动下载失败：{}", e))?;
    let pid = child.id();

    if let Some(out) = child.stdout.take() {
        let app2 = app.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                log_line(&app2, line);
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let app2 = app.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                log_line(&app2, line);
            }
        });
    }

    let snapshot = DownloadSnapshot {
        running: true,
        model_id: spec.id.clone(),
        dir: dir.to_string_lossy().to_string(),
        endpoint: endpoint.clone(),
        phase: "downloading".into(),
        downloaded_bytes: existing,
        total_bytes: spec.total_bytes,
        percent: (existing as f64 / spec.total_bytes.max(1) as f64) * 100.0,
        speed_bps: 0,
        eta_seconds: None,
        message: "正在下载模型…".into(),
    };

    {
        let state = app.state::<DownloadState>();
        let mut job = state.job.lock().map_err(|e| e.to_string())?;
        *job = Some(DownloadJob {
            child,
            model_id: spec.id.clone(),
            dir: dir.clone(),
            endpoint: endpoint.clone(),
            total: spec.total_bytes,
        });
    }

    emit(app, "model://progress", snapshot.clone());

    let app2 = app.clone();
    let spec2: ModelSpec = spec.clone();
    std::thread::spawn(move || {
        watch_download(app2, spec2, dir, endpoint, pid, existing);
    });

    Ok(snapshot)
}

fn watch_download(
    app: tauri::AppHandle,
    spec: ModelSpec,
    dir: PathBuf,
    endpoint: String,
    _pid: u32,
    initial: u64,
) {
    let start = Instant::now();
    let mut last_bytes = initial;
    let mut last_time = Instant::now();
    let mut speed = 0u64;

    loop {
        let state = app.state::<DownloadState>();
        let (exited, success, exit_message, cancelled) = {
            let mut guard = match state.job.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            match guard.as_mut() {
                Some(job) => match job.child.try_wait() {
                    Ok(Some(code)) => (true, code.success(), code.to_string(), false),
                    Ok(None) => (false, false, String::new(), false),
                    Err(e) => (true, false, e.to_string(), false),
                },
                None => (true, false, String::new(), true),
            }
        };

        if cancelled {
            if let Ok(mut running) = state.running.lock() {
                *running = false;
            }
            return;
        }

        let bytes = model::dir_size(&dir);
        let now = Instant::now();
        let dt = now.duration_since(last_time).as_secs_f64();
        if dt >= 0.4 {
            let delta = bytes.saturating_sub(last_bytes);
            speed = (delta as f64 / dt) as u64;
            last_bytes = bytes;
            last_time = now;
        }
        let pct = (bytes as f64 / spec.total_bytes.max(1) as f64) * 100.0;
        let eta = if speed > 0 {
            Some(spec.total_bytes.saturating_sub(bytes) / speed)
        } else {
            None
        };

        let progress = DownloadSnapshot {
            running: !exited,
            model_id: spec.id.clone(),
            dir: dir.to_string_lossy().to_string(),
            endpoint: endpoint.clone(),
            phase: if exited {
                "verifying".into()
            } else {
                "downloading".into()
            },
            downloaded_bytes: bytes,
            total_bytes: spec.total_bytes,
            percent: pct.min(100.0),
            speed_bps: speed,
            eta_seconds: eta,
            message: if exited {
                "下载完成，正在校验…".into()
            } else {
                "正在下载模型…".into()
            },
        };
        emit(&app, "model://progress", progress);

        if exited {
            // Drop the child handle before processing the result.
            {
                let mut guard = match state.job.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                *guard = None;
            }
            if let Ok(mut running) = state.running.lock() {
                *running = false;
            }

            let missing = model::missing_paths(&dir, &spec);
            if !missing.is_empty() {
                let msg = format!(
                    "下载未完成：缺少 {} 个文件{}",
                    missing.len(),
                    if exit_message.is_empty() {
                        String::new()
                    } else {
                        format!("（{}）", exit_message)
                    }
                );
                emit(
                    &app,
                    "model://error",
                    serde_json::json!({ "modelId": spec.id, "message": msg }),
                );
                return;
            }
            if !success {
                let msg = format!("下载进程退出：{}\n{}", exit_message, log_tail(&app, 8));
                emit(
                    &app,
                    "model://error",
                    serde_json::json!({ "modelId": spec.id, "message": msg }),
                );
                return;
            }

            let marker = model::Marker {
                model_id: spec.id.clone(),
                repo_id: spec.repo_id.clone(),
                revision: spec.revision.clone(),
                endpoint: endpoint.clone(),
                installed_at: now_rfc3339(),
                file_count: spec.file_count,
                total_bytes: spec.total_bytes,
            };
            // Remove orphaned partial files from earlier interrupted attempts.
            let partial_dir = dir.join(".cache/huggingface/download");
            if let Ok(rd) = std::fs::read_dir(&partial_dir) {
                for entry in rd.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.ends_with(".incomplete") || name.ends_with(".lock") {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
            if let Err(e) = model::write_marker(&dir, &marker) {
                emit(
                    &app,
                    "model://error",
                    serde_json::json!({ "modelId": spec.id, "message": e }),
                );
                return;
            }

            emit(
                &app,
                "model://done",
                serde_json::json!({
                    "modelId": spec.id,
                    "dir": dir.to_string_lossy(),
                    "elapsedSeconds": start.elapsed().as_secs(),
                }),
            );
            return;
        }

        if start.elapsed() > Duration::from_secs(6 * 60 * 60) {
            let _ = app.emit(
                "model://error",
                serde_json::json!({ "modelId": spec.id, "message": "下载超时" }),
            );
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn now_rfc3339() -> String {
    // Avoid extra dependencies: this format is only informational.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{}", secs)
}

pub fn cancel(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<DownloadState>();
    let mut guard = state.job.lock().map_err(|e| e.to_string())?;
    if let Some(job) = guard.as_mut() {
        let pid = job.child.id() as i32;
        #[cfg(unix)]
        unsafe {
            libc::kill(-pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match job.child.try_wait() {
                Ok(Some(_)) => break,
                _ if Instant::now() >= deadline => {
                    #[cfg(unix)]
                    unsafe {
                        libc::kill(-pid, libc::SIGKILL);
                    }
                    let _ = job.child.wait();
                    break;
                }
                _ => std::thread::sleep(Duration::from_millis(150)),
            }
        }
    }
    *guard = None;
    if let Ok(mut running) = state.running.lock() {
        *running = false;
    }
    emit(
        app,
        "model://cancelled",
        serde_json::json!({ "message": "已暂停下载，已下载内容会保留" }),
    );
    Ok(())
}

pub fn snapshot(app: &tauri::AppHandle) -> DownloadSnapshot {
    let state = app.state::<DownloadState>();
    let Ok(guard) = state.job.lock() else {
        return DownloadSnapshot::default();
    };
    let Some(job) = guard.as_ref() else {
        let running = state.running.lock().map(|r| *r).unwrap_or(false);
        return DownloadSnapshot {
            running,
            phase: if running {
                "starting".into()
            } else {
                "idle".into()
            },
            ..Default::default()
        };
    };
    let bytes = model::dir_size(&job.dir);
    DownloadSnapshot {
        running: true,
        model_id: job.model_id.clone(),
        dir: job.dir.to_string_lossy().to_string(),
        endpoint: job.endpoint.clone(),
        phase: "downloading".into(),
        downloaded_bytes: bytes,
        total_bytes: job.total,
        percent: (bytes as f64 / job.total.max(1) as f64) * 100.0,
        speed_bps: 0,
        eta_seconds: None,
        message: "正在下载模型…".into(),
    }
}
