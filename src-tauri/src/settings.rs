use std::path::PathBuf;

use serde::Deserialize;
use tauri::Manager;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfig {
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_backend")]
    pub backend: String,
    #[serde(default = "default_port")]
    pub preferred_port: u16,
    #[serde(default = "default_true")]
    pub auto_start: bool,
    #[serde(default = "default_lm_mode")]
    pub lm_mode: String,
    #[serde(default = "default_chunk")]
    pub lm_prefill_chunk_size: u16,
    #[serde(default = "default_warmup")]
    pub startup_warmup_repeats: u8,
    #[serde(default = "default_external_url")]
    pub external_base_url: String,
    #[serde(default)]
    pub external_bin: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfig {
    #[serde(default = "default_model_id")]
    pub id: String,
    #[serde(default)]
    pub dir: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub schema_version: u32,
    pub onboarded: bool,
    pub engine: EngineConfig,
    pub model: ModelConfig,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            schema_version: 2,
            onboarded: false,
            engine: EngineConfig::default(),
            model: ModelConfig::default(),
        }
    }
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            backend: default_backend(),
            preferred_port: default_port(),
            auto_start: true,
            lm_mode: default_lm_mode(),
            lm_prefill_chunk_size: default_chunk(),
            startup_warmup_repeats: default_warmup(),
            external_base_url: default_external_url(),
            external_bin: String::new(),
        }
    }
}

impl Default for ModelConfig {
    fn default() -> Self {
        Self {
            id: default_model_id(),
            dir: String::new(),
        }
    }
}

fn default_mode() -> String {
    "embedded".into()
}
fn default_backend() -> String {
    "ane".into()
}
fn default_port() -> u16 {
    8000
}
fn default_true() -> bool {
    true
}
fn default_lm_mode() -> String {
    "single-length".into()
}
fn default_chunk() -> u16 {
    16
}
fn default_warmup() -> u8 {
    5
}
fn default_external_url() -> String {
    "http://127.0.0.1:8000".into()
}
fn default_model_id() -> String {
    "voxcpm2-ane".into()
}

pub fn app_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

pub fn load(app: &tauri::AppHandle) -> AppSettings {
    let path = match app_data_dir(app) {
        Ok(d) => d.join("settings.json"),
        Err(_) => return AppSettings::default(),
    };
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return AppSettings::default(),
    };
    let value: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return AppSettings::default(),
    };

    let mut settings: AppSettings = serde_json::from_value(value.clone()).unwrap_or_default();

    // v1 compatibility: flat baseUrl / serverBin.
    if let Some(url) = value.get("baseUrl").and_then(|v| v.as_str()) {
        if settings.engine.external_base_url == default_external_url() && !url.is_empty() {
            settings.engine.external_base_url = url.to_string();
        }
    }
    if let Some(bin) = value.get("serverBin").and_then(|v| v.as_str()) {
        if settings.engine.external_bin.is_empty() {
            settings.engine.external_bin = bin.to_string();
        }
    }
    settings
}
