use std::path::PathBuf;
use std::process::Command;

use base64::Engine;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

mod download;
mod engine;
mod model;
mod settings;

// ─────────────────────────────────────────────────────────────
// 路径与存储
// ─────────────────────────────────────────────────────────────

fn storage_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn audio_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = storage_dir(app)?.join("audio");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn reference_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = storage_dir(app)?.join("reference");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[tauri::command]
fn storage_path(app: tauri::AppHandle) -> Result<String, String> {
    storage_dir(&app).map(|p| p.to_string_lossy().to_string())
}

// ─────────────────────────────────────────────────────────────
// 持久化：历史索引 / 设置（JSON 文件）
// ─────────────────────────────────────────────────────────────

#[tauri::command]
fn read_json(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    let path = storage_dir(&app)?.join(&name);
    if !path.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    Ok(Some(content))
}

#[tauri::command]
fn write_json(app: tauri::AppHandle, name: String, content: String) -> Result<(), String> {
    let path = storage_dir(&app)?.join(&name);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, content).map_err(|e| e.to_string())
}

/// 以 base64 写入历史音频，返回落盘绝对路径
#[tauri::command]
fn save_audio(app: tauri::AppHandle, id: String, data: String) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    let path = audio_dir(&app)?.join(format!("{}.wav", sanitize(&id)));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn read_audio(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let path = audio_dir(&app)?.join(format!("{}.wav", sanitize(&id)));
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
fn delete_audio(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let path = audio_dir(&app)?.join(format!("{}.wav", sanitize(&id)));
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn clear_audio_dir(app: tauri::AppHandle) -> Result<(), String> {
    let dir = audio_dir(&app)?;
    for entry in std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        if entry.path().is_file() {
            std::fs::remove_file(entry.path()).ok();
        }
    }
    Ok(())
}

fn sanitize(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

// ─────────────────────────────────────────────────────────────
// 参考音频导入
// ─────────────────────────────────────────────────────────────

/// 通过原生对话框挑选参考音频，返回真实绝对路径。
/// webview 内的 <input type=file> 只能拿到文件名，拿不到路径，
/// 而后端创建音色需要服务器可读的绝对路径，因此必须由原生层完成。
#[tauri::command]
async fn pick_audio_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("选择参考音频")
        .add_filter(
            "音频文件",
            &["wav", "mp3", "m4a", "flac", "aiff", "aif", "caf"],
        )
        .pick_file(move |picked| {
            let _ = tx.send(
                picked.and_then(|p| p.as_path().map(|path| path.to_string_lossy().to_string())),
            );
        });

    let result = match rx.recv() {
        Ok(v) => Ok(v),
        Err(e) => Err(format!("对话框无响应: {}", e)),
    };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_focus();
    }
    result
}

/// 把用户选中的参考音频复制到应用数据目录后再交给后端。
///
/// 关键点：macOS 的 Powerbox 授权是「按进程」授予的。通过原生对话框选中的
/// 文件，系统只授权给本应用进程；真正读取它的是 Python 后端进程，会拿不到
/// 权限。先复制到 Application Support 目录即可绕开这个跨进程权限问题，
/// 同时避免用户删除/移动原文件后音色失效。
#[tauri::command]
fn import_reference(app: tauri::AppHandle, src: String) -> Result<String, String> {
    let src_path = PathBuf::from(&src);
    if !src_path.exists() {
        return Err("源文件不存在".to_string());
    }
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("wav")
        .to_lowercase();

    let file_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("reference")
        .to_string();
    let stem = sanitize(
        file_name
            .rsplit_once('.')
            .map(|(s, _)| s)
            .unwrap_or("reference"),
    );
    let dest = reference_dir(&app)?.join(format!("{}-{}.{}", stem, timestamp(), ext));

    std::fs::copy(&src_path, &dest).map_err(|e| format!("复制失败（可能没有读取权限）: {}", e))?;
    Ok(dest.to_string_lossy().to_string())
}

/// 把内存中的录音（麦克风录制产物，WAV base64）写入参考目录，
/// 返回可被后端读取的绝对路径，供创建自定义音色使用。
#[tauri::command]
fn save_reference(app: tauri::AppHandle, id: String, data: String) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("音频解码失败: {}", e))?;
    let name = sanitize(&id);
    let dest = reference_dir(&app)?.join(format!("{}-{}.wav", name, timestamp()));
    std::fs::write(&dest, bytes).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().to_string())
}

fn timestamp() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

// ─────────────────────────────────────────────────────────────
// 导出
// ─────────────────────────────────────────────────────────────

/// 弹出系统保存面板，把音频写到用户指定位置
#[tauri::command]
async fn export_audio(
    app: tauri::AppHandle,
    default_name: String,
    data: String,
) -> Result<Option<String>, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("导出音频")
        .set_file_name(&default_name)
        .add_filter("WAV 音频", &["wav"])
        .save_file(move |target| {
            let _ = tx.send(
                target.and_then(|p| p.as_path().map(|path| path.to_string_lossy().to_string())),
            );
        });

    match rx.recv() {
        Ok(Some(path)) => {
            let mut target = PathBuf::from(path);
            if target.extension().is_none() {
                target.set_extension("wav");
            }
            std::fs::write(&target, bytes).map_err(|e| e.to_string())?;
            Ok(Some(target.to_string_lossy().to_string()))
        }
        Ok(None) => Ok(None),
        Err(e) => Err(format!("对话框无响应: {}", e)),
    }
}

#[tauri::command]
fn reveal_in_finder(path: String) -> Result<(), String> {
    Command::new("open")
        .arg("-R")
        .arg(&path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ─────────────────────────────────────────────────────────────
// 引擎 / 模型（新）
// ─────────────────────────────────────────────────────────────

#[tauri::command]
fn engine_bootstrap(app: tauri::AppHandle) -> Result<engine::EngineStatus, String> {
    engine::bootstrap(&app)
}

#[tauri::command]
fn engine_status(state: tauri::State<'_, engine::EngineState>) -> engine::EngineStatus {
    engine::current(&state)
}

#[tauri::command]
fn engine_start(
    app: tauri::AppHandle,
    backend: Option<String>,
    model_dir: Option<String>,
    port: Option<u16>,
) -> Result<engine::EngineStatus, String> {
    engine::start(&app, backend, model_dir, port)
}

#[tauri::command]
async fn engine_stop(app: tauri::AppHandle) -> Result<engine::EngineStatus, String> {
    tauri::async_runtime::spawn_blocking(move || engine::stop(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn engine_logs(state: tauri::State<'_, engine::EngineState>, lines: Option<usize>) -> Vec<String> {
    engine::logs(&state, lines.unwrap_or(200))
}

#[tauri::command]
fn engine_open_log(app: tauri::AppHandle) -> Result<(), String> {
    engine::open_log(&app)
}

#[tauri::command]
fn model_list(app: tauri::AppHandle) -> Vec<model::ModelSpec> {
    model::load_specs(&app)
}

#[tauri::command]
fn model_status(
    app: tauri::AppHandle,
    model_id: Option<String>,
    dir: Option<String>,
) -> Result<model::ModelStatus, String> {
    let cfg = settings::load(&app);
    let id = model_id.unwrap_or_else(|| cfg.model.id.clone());
    let spec = model::find_spec(&app, &id).ok_or_else(|| format!("未知模型：{}", id))?;
    let path = match dir.filter(|d| !d.trim().is_empty()) {
        Some(d) => PathBuf::from(d),
        None if id == cfg.model.id && !cfg.model.dir.trim().is_empty() => {
            PathBuf::from(cfg.model.dir.trim())
        }
        None => model::default_dir(&app, &spec),
    };
    Ok(model::status(&app, &spec, &path))
}

#[tauri::command]
async fn model_choose_dir(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("选择模型存放目录")
        .pick_folder(move |picked| {
            let _ =
                tx.send(picked.and_then(|p| p.as_path().map(|p| p.to_string_lossy().to_string())));
        });
    let result = match rx.recv() {
        Ok(v) => Ok(v),
        Err(e) => Err(format!("对话框无响应: {}", e)),
    };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_focus();
    }
    result
}

#[tauri::command]
fn model_start_download(
    app: tauri::AppHandle,
    model_id: String,
    dir: Option<String>,
    endpoint: Option<String>,
) -> Result<download::DownloadSnapshot, String> {
    download::start(&app, model_id, dir, endpoint)
}

#[tauri::command]
async fn model_cancel_download(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || download::cancel(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn model_download_status(app: tauri::AppHandle) -> download::DownloadSnapshot {
    download::snapshot(&app)
}

#[tauri::command]
fn model_verify(
    app: tauri::AppHandle,
    model_id: Option<String>,
    dir: Option<String>,
) -> Result<model::ModelStatus, String> {
    model_status(app, model_id, dir)
}

#[tauri::command]
fn model_import(
    app: tauri::AppHandle,
    model_id: String,
    dir: String,
) -> Result<model::ModelStatus, String> {
    let spec =
        model::find_spec(&app, &model_id).ok_or_else(|| format!("未知模型：{}", model_id))?;
    let path = PathBuf::from(&dir);
    if !path.is_dir() {
        return Err("目录不存在".into());
    }
    let missing = model::missing_paths(&path, &spec);
    if !missing.is_empty() {
        return Err(format!("目录不完整，缺少：{}", missing.join("、")));
    }
    let marker = model::Marker {
        model_id: spec.id.clone(),
        repo_id: spec.repo_id.clone(),
        revision: spec.revision.clone(),
        endpoint: "local".into(),
        installed_at: format!(
            "{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        ),
        file_count: spec.file_count,
        total_bytes: spec.total_bytes,
    };
    model::write_marker(&path, &marker)?;
    Ok(model::status(&app, &spec, &path))
}

#[tauri::command]
async fn model_delete(
    app: tauri::AppHandle,
    model_id: String,
    dir: Option<String>,
) -> Result<model::ModelStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = settings::load(&app);
        let spec =
            model::find_spec(&app, &model_id).ok_or_else(|| format!("未知模型：{}", model_id))?;
        let path = match dir.filter(|d| !d.trim().is_empty()) {
            Some(d) => PathBuf::from(d),
            None if !cfg.model.dir.trim().is_empty() => PathBuf::from(cfg.model.dir.trim()),
            None => model::default_dir(&app, &spec),
        };
        if model::read_marker(&path).is_none() {
            return Err("不是 VoxStudio 模型目录，拒绝删除".into());
        }
        for rel in &spec.required_paths {
            let p = path.join(rel);
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
            } else if p.exists() {
                let _ = std::fs::remove_file(&p);
            }
        }
        let _ = std::fs::remove_file(model::marker_path(&path));
        let _ = std::fs::remove_dir_all(path.join(".cache/huggingface"));
        Ok(model::status(&app, &spec, &path))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn system_info() -> serde_json::Value {
    let mem = Command::new("sysctl")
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
        .unwrap_or(0);
    let macos = Command::new("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let chip = Command::new("sysctl")
        .args(["-n", "machdep.cpu.brand_string"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    serde_json::json!({
        "arch": std::env::consts::ARCH,
        "chip": chip,
        "macos": macos,
        "memoryGB": mem,
        "appleSilicon": std::env::consts::ARCH == "aarch64",
    })
}

// ─────────────────────────────────────────────────────────────
// 应用入口
// ─────────────────────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_focus();
            }
        }))
        .manage(engine::EngineState::default())
        .manage(download::DownloadState::default())
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let _ = engine::bootstrap(&handle);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            storage_path,
            read_json,
            write_json,
            save_audio,
            read_audio,
            delete_audio,
            clear_audio_dir,
            pick_audio_file,
            import_reference,
            save_reference,
            export_audio,
            reveal_in_finder,
            engine_bootstrap,
            engine_status,
            engine_start,
            engine_stop,
            engine_logs,
            engine_open_log,
            model_list,
            model_status,
            model_choose_dir,
            model_start_download,
            model_cancel_download,
            model_download_status,
            model_verify,
            model_import,
            model_delete,
            system_info,
        ])
        .build(tauri::generate_context!())
        .expect("启动 VoxStudio 失败");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let _ = download::cancel(app_handle);
            let _ = engine::stop(app_handle);
        }
    });
}
