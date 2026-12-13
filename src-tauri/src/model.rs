use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSpec {
    pub id: String,
    pub engine: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub repo_id: String,
    pub revision: String,
    pub total_bytes: u64,
    #[serde(default)]
    pub file_count: u32,
    #[serde(default)]
    pub min_macos: String,
    #[serde(default)]
    pub min_memory_gb: u32,
    #[serde(default)]
    pub recommended_memory_gb: u32,
    #[serde(default)]
    pub default_voice: String,
    #[serde(default)]
    pub capabilities: serde_json::Value,
    #[serde(default)]
    pub required_paths: Vec<String>,
    #[serde(default)]
    pub launch: serde_json::Value,
    #[serde(default)]
    pub download: DownloadSpec,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSpec {
    #[serde(default)]
    pub max_workers: u32,
    #[serde(default)]
    pub default_endpoint: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct SpecFile {
    models: Vec<ModelSpec>,
}

pub fn backend_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("VOXSTUDIO_BACKEND_DIR") {
        let p = PathBuf::from(dir);
        if p.join("runtime/bin/python3.12").exists() || p.join("model-spec.json").exists() {
            return Some(p);
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        let p = res.join("backend");
        if p.exists() {
            return Some(p);
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("backend");
    if dev.exists() {
        return Some(dev);
    }
    None
}

pub fn load_specs(app: &tauri::AppHandle) -> Vec<ModelSpec> {
    let candidates = [
        backend_dir(app).map(|p| p.join("model-spec.json")),
        Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/backend/model-spec.json")),
    ];
    for path in candidates.into_iter().flatten() {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(file) = serde_json::from_str::<SpecFile>(&raw) {
                return file.models;
            }
        }
    }
    Vec::new()
}

pub fn find_spec(app: &tauri::AppHandle, id: &str) -> Option<ModelSpec> {
    load_specs(app).into_iter().find(|m| m.id == id)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub id: String,
    pub engine: String,
    pub name: String,
    pub description: String,
    pub dir: String,
    pub installed: bool,
    pub valid: bool,
    pub total_bytes: u64,
    pub on_disk_bytes: u64,
    pub file_count: u32,
    pub revision: String,
    pub installed_revision: Option<String>,
    pub endpoint: Option<String>,
    pub installed_at: Option<String>,
    pub missing: Vec<String>,
    pub min_macos: String,
    pub min_memory_gb: u32,
    pub recommended_memory_gb: u32,
    pub default_voice: String,
    pub capabilities: serde_json::Value,
    pub repo_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub model_id: String,
    pub repo_id: String,
    pub revision: String,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub installed_at: String,
    #[serde(default)]
    pub file_count: u32,
    #[serde(default)]
    pub total_bytes: u64,
}

pub fn marker_path(dir: &Path) -> PathBuf {
    dir.join(".voxstudio-model.json")
}

pub fn read_marker(dir: &Path) -> Option<Marker> {
    let raw = std::fs::read_to_string(marker_path(dir)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn write_marker(dir: &Path, marker: &Marker) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(".voxstudio-model.json.tmp");
    let raw = serde_json::to_string_pretty(marker).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, marker_path(dir)).map_err(|e| e.to_string())
}

pub fn missing_paths(dir: &Path, spec: &ModelSpec) -> Vec<String> {
    spec.required_paths
        .iter()
        .filter(|p| !dir.join(p).exists())
        .cloned()
        .collect()
}

pub fn dir_size(dir: &Path) -> u64 {
    fn walk(path: &Path, total: &mut u64) {
        let Ok(rd) = std::fs::read_dir(path) else {
            return;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if let Ok(md) = entry.metadata() {
                if md.is_dir() {
                    walk(&p, total);
                } else if md.is_file() {
                    *total += md.len();
                }
            }
        }
    }
    let mut total = 0;
    walk(dir, &mut total);
    total
}

pub fn status(_app: &tauri::AppHandle, spec: &ModelSpec, dir: &Path) -> ModelStatus {
    let marker = read_marker(dir);
    let missing = missing_paths(dir, spec);
    let installed = marker.is_some();
    let revision_ok = marker
        .as_ref()
        .map(|m| m.revision == spec.revision)
        .unwrap_or(false);
    let valid = installed && revision_ok && missing.is_empty();

    ModelStatus {
        id: spec.id.clone(),
        engine: spec.engine.clone(),
        name: spec.name.clone(),
        description: spec.description.clone(),
        dir: dir.to_string_lossy().to_string(),
        installed,
        valid,
        total_bytes: spec.total_bytes,
        on_disk_bytes: dir_size(dir),
        file_count: spec.file_count,
        revision: spec.revision.clone(),
        installed_revision: marker.as_ref().map(|m| m.revision.clone()),
        endpoint: marker.as_ref().map(|m| m.endpoint.clone()),
        installed_at: marker.as_ref().map(|m| m.installed_at.clone()),
        missing,
        min_macos: spec.min_macos.clone(),
        min_memory_gb: spec.min_memory_gb,
        recommended_memory_gb: spec.recommended_memory_gb,
        default_voice: spec.default_voice.clone(),
        capabilities: spec.capabilities.clone(),
        repo_id: spec.repo_id.clone(),
    }
}

pub fn default_dir(app: &tauri::AppHandle, spec: &ModelSpec) -> PathBuf {
    super::settings::app_data_dir(app)
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("models")
        .join(&spec.id)
}

pub fn ensure_writable(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("无法创建目录：{}", e))?;
    let probe = dir.join(".voxstudio-write-test");
    std::fs::write(&probe, b"ok").map_err(|e| format!("目录不可写：{}", e))?;
    let _ = std::fs::remove_file(probe);
    Ok(())
}

pub fn available_space(dir: &Path) -> u64 {
    let mut p = dir;
    while !p.exists() {
        match p.parent() {
            Some(parent) => p = parent,
            None => return 0,
        }
    }
    fs2::available_space(p).unwrap_or(0)
}
