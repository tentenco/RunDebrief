use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::Serialize;
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{Connection, Row};
use std::borrow::Cow;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const RANGE_DAYS: u64 = 30;
const MAX_SOURCE_ENTRIES: usize = 2_000;
const MAX_MODEL_ROWS: i64 = 200;
const MAX_JSON_BYTES: u64 = 8 * 1024 * 1024;
const MAX_ANTIGRAVITY_BLOB_BYTES: i64 = 4 * 1024 * 1024;
const MAX_DSH_COMPRESSED_BYTES: u64 = 16 * 1024 * 1024;
const MAX_DSH_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
const MAX_MODEL_LENGTH: usize = 160;
const MAX_OBSERVATION_CACHE_ENTRIES: usize = 512;
const DSH_BUF_CAPACITY: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum LocalToolUsageState {
    Available,
    Partial,
    MetadataUnavailable,
    Missing,
    Unreadable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum LocalToolUsageSource {
    CcSwitch,
    GrokNative,
    DeepseekNative,
    MuseNative,
    AntigravityNative,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalModelUsage {
    model: Option<String>,
    total_tokens: u64,
    request_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalToolUsage {
    tool: &'static str,
    source: LocalToolUsageSource,
    state: LocalToolUsageState,
    indexed_sessions: u64,
    observed_sessions: u64,
    request_count: u64,
    total_tokens: Option<u64>,
    last_activity_at_epoch_seconds: Option<i64>,
    models: Vec<LocalModelUsage>,
}

#[derive(Default)]
struct NativeUsage {
    grok: Option<LocalToolUsage>,
    deepseek: Option<LocalToolUsage>,
    muse: Option<LocalToolUsage>,
}

#[derive(Default)]
pub(crate) struct MuseIndex {
    sessions: HashMap<String, i64>,
    session_hashes: HashMap<u64, i64>,
    in_range: u64,
}

type ObservationCacheKey = (PathBuf, u64, i128);

/// Bounded in-memory cache of numeric usage observations only.
/// Never stores prompts, responses, credentials, or serialized paths.
#[derive(Clone)]
enum CachedObservation {
    Grok {
        total_tokens: Option<u64>,
        request_count: u64,
        model: Option<String>,
    },
    Deepseek {
        observation: DshObservation,
        computed_cutoff: i64,
        earliest_time: Option<i64>,
    },
    Muse {
        total_tokens: Option<u64>,
        model: Option<String>,
        session_id_hash: Option<u64>,
    },
    Antigravity {
        observation: AntigravityObservation,
        computed_cutoff: i64,
        earliest_time: Option<i64>,
    },
}

#[derive(Clone, Default)]
struct AntigravityObservation {
    total_tokens: u64,
    request_count: u64,
    last_activity: Option<i64>,
    models: Vec<LocalModelUsage>,
}

#[derive(Default)]
struct ObservationCache {
    entries: HashMap<ObservationCacheKey, CachedObservation>,
    order: VecDeque<ObservationCacheKey>,
}

impl ObservationCache {
    fn get(&self, key: &ObservationCacheKey) -> Option<&CachedObservation> {
        self.entries.get(key)
    }

    fn insert(&mut self, key: ObservationCacheKey, value: CachedObservation) {
        if let Some(existing) = self.entries.get_mut(&key) {
            *existing = value;
            return;
        }
        while self.entries.len() >= MAX_OBSERVATION_CACHE_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            } else {
                self.entries.clear();
                break;
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, value);
    }
}

static OBSERVATION_CACHE: OnceLock<Mutex<ObservationCache>> = OnceLock::new();

fn observation_cache() -> &'static Mutex<ObservationCache> {
    OBSERVATION_CACHE.get_or_init(|| Mutex::new(ObservationCache::default()))
}

fn cache_get(key: &ObservationCacheKey) -> Option<CachedObservation> {
    observation_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(key).cloned())
}

fn cache_put(key: ObservationCacheKey, value: CachedObservation) {
    if let Ok(mut cache) = observation_cache().lock() {
        cache.insert(key, value);
    }
}

fn mtime_nanos(metadata: &fs::Metadata) -> i128 {
    i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec())
}

fn hash_identifier(value: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
pub(crate) async fn load_local_tool_usage(home: &Path) -> Vec<LocalToolUsage> {
    let cutoff = cutoff_epoch_seconds();
    let cc_switch_path = home.join(".cc-switch/cc-switch.db");
    let muse_index_path = home.join(".local/share/muse/session-index.db");
    let muse_handle =
        tauri::async_runtime::spawn(async move { load_muse_index(&muse_index_path, cutoff).await });
    let proxy_usage = load_cc_switch_usage(&cc_switch_path, cutoff).await;
    let muse_index = muse_handle.await.unwrap_or_default();
    finish_local_tool_usage(home, cutoff, proxy_usage, muse_index).await
}

pub(crate) async fn finish_local_tool_usage(
    home: &Path,
    cutoff: i64,
    mut proxy_usage: HashMap<String, LocalToolUsage>,
    muse_index: MuseIndex,
) -> Vec<LocalToolUsage> {
    let skip_grok = proxy_usage.contains_key("grokbuild");
    let skip_antigravity = proxy_usage.contains_key("gemini");

    let native_home = home.to_path_buf();
    let native_handle = tokio::task::spawn_blocking(move || {
        load_native_usage(&native_home, cutoff, muse_index, skip_grok)
    });
    let antigravity_native = if skip_antigravity {
        None
    } else {
        load_antigravity_native_async(&home.join(".gemini/antigravity-cli/conversations"), cutoff)
            .await
    };
    let native = native_handle.await.unwrap_or_default();

    vec![
        proxy_usage
            .remove("grokbuild")
            .or(native.grok)
            .unwrap_or_else(|| empty_usage("grok", LocalToolUsageSource::GrokNative)),
        native
            .deepseek
            .unwrap_or_else(|| empty_usage("deepseek", LocalToolUsageSource::DeepseekNative)),
        native
            .muse
            .unwrap_or_else(|| empty_usage("muse", LocalToolUsageSource::MuseNative)),
        proxy_usage
            .remove("gemini")
            .or(antigravity_native)
            .unwrap_or_else(|| {
                empty_usage(
                    "gemini-antigravity",
                    LocalToolUsageSource::AntigravityNative,
                )
            }),
    ]
}

pub(crate) fn cutoff_epoch_seconds() -> i64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    now.saturating_sub((RANGE_DAYS - 1) * 24 * 60 * 60) as i64
}

fn empty_usage(tool: &'static str, source: LocalToolUsageSource) -> LocalToolUsage {
    LocalToolUsage {
        tool,
        source,
        state: LocalToolUsageState::Missing,
        indexed_sessions: 0,
        observed_sessions: 0,
        request_count: 0,
        total_tokens: None,
        last_activity_at_epoch_seconds: None,
        models: Vec::new(),
    }
}

#[cfg(test)]
async fn load_cc_switch_usage(path: &Path, cutoff: i64) -> HashMap<String, LocalToolUsage> {
    if !path.is_file() {
        return HashMap::new();
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(2));
    let Ok(mut connection) = SqliteConnection::connect_with(&options).await else {
        return HashMap::new();
    };
    load_cc_switch_usage_from_connection(&mut connection, cutoff).await
}

pub(crate) async fn load_cc_switch_usage_from_connection(
    connection: &mut SqliteConnection,
    cutoff: i64,
) -> HashMap<String, LocalToolUsage> {
    let rows = sqlx::query(
        r#"
        WITH filtered AS (
          SELECT *
            FROM proxy_request_logs
           WHERE app_type IN ('grokbuild', 'gemini')
             AND created_at >= ?
        ),
        app_totals AS (
          SELECT app_type,
                 COUNT(DISTINCT NULLIF(session_id, '')) AS session_count
            FROM filtered
           GROUP BY app_type
        ),
        model_totals AS (
          SELECT
            app_type,
            substr(model, 1, 160) AS model,
            COUNT(*) AS request_count,
            SUM(
              COALESCE(input_tokens, 0) +
              COALESCE(output_tokens, 0) +
              COALESCE(cache_read_tokens, 0) +
              COALESCE(cache_creation_tokens, 0)
            ) AS total_tokens,
            MAX(created_at) AS last_activity_at
          FROM filtered
          GROUP BY app_type, model
        )
        SELECT model_totals.*, app_totals.session_count
          FROM model_totals
          JOIN app_totals USING (app_type)
         ORDER BY app_type, total_tokens DESC
        LIMIT ?
        "#,
    )
    .bind(cutoff)
    .bind(MAX_MODEL_ROWS)
    .fetch_all(connection)
    .await;
    let Ok(rows) = rows else {
        return HashMap::new();
    };

    let mut by_tool = HashMap::<String, LocalToolUsage>::new();
    for row in rows {
        let Ok(app_type) = row.try_get::<String, _>("app_type") else {
            continue;
        };
        let tool = match app_type.as_str() {
            "grokbuild" => "grok",
            "gemini" => "gemini-antigravity",
            _ => continue,
        };
        let total_tokens = non_negative_u64(
            row.try_get::<Option<i64>, _>("total_tokens")
                .ok()
                .flatten()
                .unwrap_or(0),
        );
        let request_count = non_negative_u64(
            row.try_get::<Option<i64>, _>("request_count")
                .ok()
                .flatten()
                .unwrap_or(0),
        );
        let session_count = non_negative_u64(
            row.try_get::<Option<i64>, _>("session_count")
                .ok()
                .flatten()
                .unwrap_or(0),
        );
        let model = row
            .try_get::<Option<String>, _>("model")
            .ok()
            .flatten()
            .and_then(|value| presentation_value(&value));
        let usage = by_tool
            .entry(app_type.clone())
            .or_insert_with(|| LocalToolUsage {
                tool,
                source: LocalToolUsageSource::CcSwitch,
                state: LocalToolUsageState::Available,
                indexed_sessions: 0,
                observed_sessions: 0,
                request_count: 0,
                total_tokens: Some(0),
                last_activity_at_epoch_seconds: None,
                models: Vec::new(),
            });
        // The app-level distinct session total repeats on every model row. Keep
        // it once so a session that changed models is not counted twice.
        usage.indexed_sessions = usage.indexed_sessions.max(session_count);
        usage.observed_sessions = usage.observed_sessions.max(session_count);
        usage.request_count = usage.request_count.saturating_add(request_count);
        usage.total_tokens = Some(usage.total_tokens.unwrap_or(0).saturating_add(total_tokens));
        usage.last_activity_at_epoch_seconds = later(
            usage.last_activity_at_epoch_seconds,
            row.try_get::<Option<i64>, _>("last_activity_at")
                .ok()
                .flatten()
                .filter(|value| *value > 0),
        );
        usage.models.push(LocalModelUsage {
            model,
            total_tokens,
            request_count,
        });
    }
    by_tool
}

pub(crate) async fn load_muse_index(path: &Path, cutoff: i64) -> MuseIndex {
    if !path.is_file() {
        return MuseIndex::default();
    }
    // Keep read_only(true) WITHOUT immutable(true) so live WAL writes remain visible.
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(2));
    let Ok(mut connection) = SqliteConnection::connect_with(&options).await else {
        return MuseIndex::default();
    };
    let rows = sqlx::query(
        r#"
        SELECT session_id,
               COALESCE(msp_updated_at_us, updated_at_us) AS updated_at_us
          FROM sessions
         WHERE COALESCE(msp_updated_at_us, updated_at_us) >= ?
         ORDER BY COALESCE(msp_updated_at_us, updated_at_us) DESC
         LIMIT ?
        "#,
    )
    .bind(cutoff.saturating_mul(1_000_000))
    .bind(MAX_SOURCE_ENTRIES as i64)
    .fetch_all(&mut connection)
    .await;
    let Ok(rows) = rows else {
        return MuseIndex::default();
    };
    let mut index = MuseIndex::default();
    for row in rows {
        let Ok(session_id) = row.try_get::<String, _>("session_id") else {
            continue;
        };
        let Some(session_id) = presentation_value(&session_id) else {
            continue;
        };
        let updated_at = row
            .try_get::<Option<i64>, _>("updated_at_us")
            .ok()
            .flatten()
            .unwrap_or(0)
            / 1_000_000;
        index
            .session_hashes
            .insert(hash_identifier(&session_id), updated_at);
        index.sessions.insert(session_id, updated_at);
    }
    index.in_range = index.sessions.len() as u64;
    index
}

fn load_native_usage(
    home: &Path,
    cutoff: i64,
    muse_index: MuseIndex,
    skip_grok: bool,
) -> NativeUsage {
    NativeUsage {
        grok: if skip_grok {
            None
        } else {
            load_grok_native(&home.join(".grok/sessions"), cutoff)
        },
        deepseek: load_deepseek_native(&home.join(".dsh/sessions"), cutoff),
        muse: load_muse_native(
            &home.join(".local/share/muse/sessions/.msp-view-v1"),
            cutoff,
            muse_index,
        ),
    }
}

fn load_grok_native(root: &Path, cutoff: i64) -> Option<LocalToolUsage> {
    if !root.is_dir() {
        return None;
    }
    let mut usage = empty_usage("grok", LocalToolUsageSource::GrokNative);
    let mut models = HashMap::<String, LocalModelUsage>::new();
    let mut unreadable = false;
    let mut visited = 0usize;
    for project in bounded_directories(root) {
        for session in bounded_directories(&project) {
            if visited >= MAX_SOURCE_ENTRIES {
                unreadable = true;
                break;
            }
            visited += 1;
            let path = session.join("usage.json");
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => continue,
            };
            if !metadata.file_type().is_file() {
                continue;
            }
            let modified = metadata.mtime();
            if modified < cutoff {
                continue;
            }
            usage.indexed_sessions = usage.indexed_sessions.saturating_add(1);
            if metadata.len() > MAX_JSON_BYTES {
                unreadable = true;
                continue;
            }
            let key = (path.clone(), metadata.len(), mtime_nanos(&metadata));
            let (total_tokens, request_count, model) = match cache_get(&key) {
                Some(CachedObservation::Grok {
                    total_tokens,
                    request_count,
                    model,
                }) => (total_tokens, request_count, model),
                _ => {
                    let parsed = match read_bounded_bytes(&path, metadata.len())
                        .and_then(|bytes| parse_grok_usage(&bytes))
                    {
                        Ok(parsed) => parsed,
                        Err(()) => {
                            unreadable = true;
                            continue;
                        }
                    };
                    cache_put(
                        key,
                        CachedObservation::Grok {
                            total_tokens: parsed.0,
                            request_count: parsed.1,
                            model: parsed.2.clone(),
                        },
                    );
                    parsed
                }
            };
            let Some(total_tokens) = total_tokens else {
                continue;
            };
            usage.observed_sessions = usage.observed_sessions.saturating_add(1);
            usage.request_count = usage.request_count.saturating_add(request_count);
            usage.total_tokens = Some(usage.total_tokens.unwrap_or(0).saturating_add(total_tokens));
            usage.last_activity_at_epoch_seconds =
                later(usage.last_activity_at_epoch_seconds, Some(modified));
            add_model(&mut models, model, total_tokens, request_count);
        }
    }
    finish_native_usage(usage, models, unreadable)
}

fn load_deepseek_native(root: &Path, cutoff: i64) -> Option<LocalToolUsage> {
    if !root.is_dir() {
        return None;
    }
    let mut usage = empty_usage("deepseek", LocalToolUsageSource::DeepseekNative);
    let mut models = HashMap::<String, LocalModelUsage>::new();
    let mut unreadable = false;
    let mut visited = 0usize;
    for project in bounded_directories(root) {
        for session in bounded_directories(&project) {
            if visited >= MAX_SOURCE_ENTRIES {
                unreadable = true;
                break;
            }
            visited += 1;
            let v3 = session.join("session.v3.jsonl.zstd");
            let (path, metadata) = match fs::metadata(&v3).ok().filter(|meta| meta.is_file()) {
                Some(meta) => (v3, meta),
                None => {
                    let legacy = session.join("session.jsonl.zstd");
                    match fs::metadata(&legacy).ok().filter(|meta| meta.is_file()) {
                        Some(meta) => (legacy, meta),
                        None => continue,
                    }
                }
            };
            if metadata.mtime() < cutoff {
                continue;
            }
            match read_dsh_session(&path, &metadata, cutoff) {
                Ok(observation) => {
                    if observation.last_activity.is_none() {
                        continue;
                    }
                    usage.indexed_sessions = usage.indexed_sessions.saturating_add(1);
                    usage.last_activity_at_epoch_seconds = later(
                        usage.last_activity_at_epoch_seconds,
                        observation.last_activity,
                    );
                    if observation.total_tokens == 0 && observation.request_count == 0 {
                        continue;
                    }
                    usage.observed_sessions = usage.observed_sessions.saturating_add(1);
                    usage.request_count = usage
                        .request_count
                        .saturating_add(observation.request_count);
                    usage.total_tokens = Some(
                        usage
                            .total_tokens
                            .unwrap_or(0)
                            .saturating_add(observation.total_tokens),
                    );
                    for model in observation.models {
                        add_model(
                            &mut models,
                            model.model,
                            model.total_tokens,
                            model.request_count,
                        );
                    }
                }
                Err(()) => unreadable = true,
            }
        }
    }
    finish_native_usage(usage, models, unreadable)
}

#[derive(Clone, Default)]
struct DshObservation {
    total_tokens: u64,
    request_count: u64,
    last_activity: Option<i64>,
    models: Vec<LocalModelUsage>,
}

fn read_dsh_session(
    path: &Path,
    metadata: &fs::Metadata,
    cutoff: i64,
) -> Result<DshObservation, ()> {
    if !metadata.is_file() || metadata.len() > MAX_DSH_COMPRESSED_BYTES {
        return Err(());
    }
    let key = (path.to_path_buf(), metadata.len(), mtime_nanos(metadata));
    if let Some(CachedObservation::Deepseek {
        observation,
        computed_cutoff,
        earliest_time,
    }) = cache_get(&key)
    {
        if computed_cutoff == cutoff
            || (computed_cutoff <= cutoff && earliest_time.is_some_and(|t| t >= cutoff))
        {
            return Ok(observation);
        }
    }
    let decoder =
        zstd::stream::read::Decoder::new(File::open(path).map_err(|_| ())?).map_err(|_| ())?;
    let (observation, earliest_time) =
        read_dsh_jsonl_with_bounds(BufReader::with_capacity(DSH_BUF_CAPACITY, decoder), cutoff)?;
    cache_put(
        key,
        CachedObservation::Deepseek {
            observation: observation.clone(),
            computed_cutoff: cutoff,
            earliest_time,
        },
    );
    Ok(observation)
}

#[cfg(test)]
fn read_dsh_jsonl<R: BufRead>(reader: R, cutoff: i64) -> Result<DshObservation, ()> {
    read_dsh_jsonl_with_bounds(reader, cutoff).map(|(observation, _)| observation)
}

fn read_dsh_jsonl_with_bounds<R: BufRead>(
    mut reader: R,
    cutoff: i64,
) -> Result<(DshObservation, Option<i64>), ()> {
    let mut observation = DshObservation::default();
    let mut earliest_time: Option<i64> = None;
    let mut models = HashMap::<String, LocalModelUsage>::new();
    let mut line = Vec::with_capacity(4096);
    let mut decoded_bytes = 0usize;
    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line).map_err(|_| ())?;
        if read == 0 {
            break;
        }
        decoded_bytes = decoded_bytes.saturating_add(read);
        if decoded_bytes > MAX_DSH_DECOMPRESSED_BYTES {
            return Err(());
        }
        let Ok(parsed) = parse_dsh_line(&line) else {
            continue;
        };
        let timestamp = normalize_epoch_seconds(parsed.time);
        if let Some(ts) = timestamp {
            earliest_time = Some(earliest_time.map_or(ts, |min| min.min(ts)));
            if ts >= cutoff {
                observation.last_activity = later(observation.last_activity, Some(ts));
            }
        }
        if !parsed.is_assistant_message || !timestamp.is_some_and(|value| value >= cutoff) {
            continue;
        }
        let Some(total_tokens) = parsed.total_tokens else {
            continue;
        };
        observation.total_tokens = observation.total_tokens.saturating_add(total_tokens);
        observation.request_count = observation.request_count.saturating_add(1);
        add_model(&mut models, parsed.model, total_tokens, 1);
    }
    observation.models = sorted_models(models);
    Ok((observation, earliest_time))
}

fn load_muse_native(root: &Path, cutoff: i64, index: MuseIndex) -> Option<LocalToolUsage> {
    if !root.is_dir() && index.in_range == 0 {
        return None;
    }
    let mut usage = empty_usage("muse", LocalToolUsageSource::MuseNative);
    usage.indexed_sessions = index.in_range;
    let mut models = HashMap::<String, LocalModelUsage>::new();
    let mut unreadable = false;
    let mut fallback_indexed = 0u64;
    for session in bounded_directories(root) {
        let dir_index_ts = session
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| index.sessions.get(name).copied());
        let head_path = session.join("HEAD.json");
        let head_meta = match fs::symlink_metadata(&head_path) {
            Ok(meta) if meta.file_type().is_file() && meta.len() <= MAX_JSON_BYTES => meta,
            _ => {
                unreadable = true;
                continue;
            }
        };
        let snapshot_id = match read_bounded_bytes(&head_path, head_meta.len())
            .and_then(|bytes| parse_muse_head(&bytes))
        {
            Ok(Some(id)) if safe_identifier(&id) => id,
            _ => {
                unreadable = true;
                continue;
            }
        };
        let snapshot_path = session.join(format!("snapshot-{snapshot_id}.json"));
        let snap_meta = match fs::symlink_metadata(&snapshot_path) {
            Ok(meta) if meta.file_type().is_file() && meta.len() <= MAX_JSON_BYTES => meta,
            _ => {
                unreadable = true;
                continue;
            }
        };
        let snap_mtime = snap_meta.mtime();
        if dir_index_ts.is_none() && snap_mtime < cutoff {
            continue;
        }
        let key = (
            snapshot_path.clone(),
            snap_meta.len(),
            mtime_nanos(&snap_meta),
        );
        let (total_tokens, model, session_id_hash) = match cache_get(&key) {
            Some(CachedObservation::Muse {
                total_tokens,
                model,
                session_id_hash,
            }) => (total_tokens, model, session_id_hash),
            _ => {
                let parsed = match read_bounded_bytes(&snapshot_path, snap_meta.len())
                    .and_then(|bytes| parse_muse_snapshot(&bytes))
                {
                    Ok(parsed) => parsed,
                    Err(()) => {
                        unreadable = true;
                        continue;
                    }
                };
                cache_put(
                    key,
                    CachedObservation::Muse {
                        total_tokens: parsed.0,
                        model: parsed.1.clone(),
                        session_id_hash: parsed.2,
                    },
                );
                parsed
            }
        };
        let last_activity = dir_index_ts
            .or_else(|| session_id_hash.and_then(|hash| index.session_hashes.get(&hash).copied()))
            .or(Some(snap_mtime));
        if !last_activity.is_some_and(|value| value >= cutoff) {
            continue;
        }
        fallback_indexed = fallback_indexed.saturating_add(1);
        let Some(total_tokens) = total_tokens else {
            continue;
        };
        usage.observed_sessions = usage.observed_sessions.saturating_add(1);
        usage.total_tokens = Some(usage.total_tokens.unwrap_or(0).saturating_add(total_tokens));
        usage.last_activity_at_epoch_seconds =
            later(usage.last_activity_at_epoch_seconds, last_activity);
        // A current Muse snapshot has cumulative token usage, but it does not
        // expose an allowlisted request count. Keep that count unknown (zero)
        // and let the UI label the observed session count instead.
        add_model(&mut models, model, total_tokens, 0);
    }
    if usage.indexed_sessions == 0 {
        usage.indexed_sessions = fallback_indexed;
    }
    finish_native_usage(usage, models, unreadable)
}

#[cfg(test)]
fn load_antigravity_native(root: &Path, cutoff: i64) -> Option<LocalToolUsage> {
    tauri::async_runtime::block_on(load_antigravity_native_async(root, cutoff))
}

async fn load_antigravity_native_async(root: &Path, cutoff: i64) -> Option<LocalToolUsage> {
    if !root.is_dir() {
        return None;
    }
    let mut usage = empty_usage(
        "gemini-antigravity",
        LocalToolUsageSource::AntigravityNative,
    );
    let mut models = HashMap::<String, LocalModelUsage>::new();
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.take(MAX_SOURCE_ENTRIES).flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("db") {
            continue;
        }
        let Ok(db_meta) = fs::metadata(&path) else {
            continue;
        };
        let mut wal_path = path.as_os_str().to_owned();
        wal_path.push("-wal");
        let wal_meta = fs::metadata(Path::new(&wal_path)).ok();
        let modified = wal_meta
            .as_ref()
            .map_or(db_meta.mtime(), |wal| db_meta.mtime().max(wal.mtime()));
        if modified < cutoff {
            continue;
        }
        usage.indexed_sessions = usage.indexed_sessions.saturating_add(1);
        usage.last_activity_at_epoch_seconds =
            later(usage.last_activity_at_epoch_seconds, Some(modified));

        let combined_size = db_meta
            .len()
            .saturating_add(wal_meta.as_ref().map_or(0, fs::Metadata::len));
        let combined_mtime = wal_meta.as_ref().map_or(mtime_nanos(&db_meta), |wal| {
            mtime_nanos(&db_meta).max(mtime_nanos(wal))
        });
        let key = (path.clone(), combined_size, combined_mtime);
        let observation = match cache_get(&key) {
            Some(CachedObservation::Antigravity {
                observation,
                computed_cutoff,
                earliest_time,
            }) if computed_cutoff == cutoff
                || (computed_cutoff <= cutoff && earliest_time.is_some_and(|t| t >= cutoff)) =>
            {
                Some(observation)
            }
            _ => match read_antigravity_db_usage(&path, cutoff).await {
                Ok((observation, earliest_time)) => {
                    cache_put(
                        key,
                        CachedObservation::Antigravity {
                            observation: observation.clone(),
                            computed_cutoff: cutoff,
                            earliest_time,
                        },
                    );
                    Some(observation)
                }
                Err(()) => None,
            },
        };
        let Some(observation) = observation else {
            continue;
        };
        if observation.total_tokens == 0 && observation.request_count == 0 {
            continue;
        }
        usage.observed_sessions = usage.observed_sessions.saturating_add(1);
        usage.request_count = usage
            .request_count
            .saturating_add(observation.request_count);
        usage.total_tokens = Some(
            usage
                .total_tokens
                .unwrap_or(0)
                .saturating_add(observation.total_tokens),
        );
        usage.last_activity_at_epoch_seconds = later(
            usage.last_activity_at_epoch_seconds,
            observation.last_activity,
        );
        for model in observation.models {
            add_model(
                &mut models,
                model.model,
                model.total_tokens,
                model.request_count,
            );
        }
    }
    finish_native_usage(usage, models, false)
}

async fn read_antigravity_db_usage(
    path: &Path,
    cutoff: i64,
) -> Result<(AntigravityObservation, Option<i64>), ()> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_millis(500));
    let mut connection = SqliteConnection::connect_with(&options)
        .await
        .map_err(|_| ())?;

    let mut model_by_enum = HashMap::<u64, String>::new();
    if let Ok(gen_rows) = sqlx::query(
        "SELECT data FROM gen_metadata WHERE data IS NOT NULL AND length(data) <= ? ORDER BY idx ASC",
    )
    .bind(MAX_ANTIGRAVITY_BLOB_BYTES)
    .fetch_all(&mut connection)
    .await
    {
        for row in gen_rows {
            if let Ok(data) = row.try_get::<Vec<u8>, _>("data") {
                if let Some((model_enum, model_name)) = parse_antigravity_gen_model(&data) {
                    model_by_enum.insert(model_enum, model_name);
                }
            }
        }
    }

    let step_rows = sqlx::query(
        "SELECT idx, metadata FROM steps WHERE step_type IN (15, 23) AND status IN (3, 5, 6, 7) AND step_format = 0 AND metadata IS NOT NULL AND length(metadata) <= ? ORDER BY idx ASC",
    )
    .bind(MAX_ANTIGRAVITY_BLOB_BYTES)
    .fetch_all(&mut connection)
    .await
    .map_err(|_| ())?;
    let _ = connection.close().await;

    let mut observation = AntigravityObservation::default();
    let mut earliest_time: Option<i64> = None;
    let mut models = HashMap::<String, LocalModelUsage>::new();
    let mut seen_response_ids = HashSet::<String>::new();

    for row in step_rows {
        let Ok(step_idx) = row.try_get::<i64, _>("idx") else {
            continue;
        };
        let Ok(metadata) = row.try_get::<Vec<u8>, _>("metadata") else {
            continue;
        };
        let Some(parsed) = parse_antigravity_step_usage(&metadata, step_idx, &model_by_enum) else {
            continue;
        };
        if let Some(ts) = parsed.timestamp_secs {
            earliest_time = Some(earliest_time.map_or(ts, |min| min.min(ts)));
            if ts < cutoff {
                continue;
            }
            observation.last_activity = later(observation.last_activity, Some(ts));
        }
        if !seen_response_ids.insert(parsed.response_key) {
            continue;
        }
        observation.total_tokens = observation.total_tokens.saturating_add(parsed.total_tokens);
        observation.request_count = observation.request_count.saturating_add(1);
        add_model(&mut models, parsed.model, parsed.total_tokens, 1);
    }
    observation.models = sorted_models(models);
    Ok((observation, earliest_time))
}

struct ParsedAntigravityStep {
    response_key: String,
    model: Option<String>,
    total_tokens: u64,
    timestamp_secs: Option<i64>,
}

#[derive(Clone, Copy)]
enum ProtoVal<'a> {
    Int(u64),
    Bytes(&'a [u8]),
}

fn parse_proto_fields(input: &[u8]) -> Option<Vec<(u32, ProtoVal<'_>)>> {
    fn read_varint(input: &[u8], i: &mut usize) -> Option<u64> {
        let mut value = 0_u64;
        for shift in (0..70).step_by(7) {
            let byte = *input.get(*i)?;
            *i += 1;
            if shift == 63 && byte > 1 {
                return None;
            }
            value |= u64::from(byte & 127) << shift;
            if byte < 128 {
                return Some(value);
            }
        }
        None
    }
    let mut i = 0;
    let mut fields = Vec::new();
    while i < input.len() {
        if fields.len() >= 100_000 {
            return None;
        }
        let key = read_varint(input, &mut i)?;
        let field = u32::try_from(key >> 3).ok()?;
        if field == 0 {
            return None;
        }
        match key & 7 {
            0 => fields.push((field, ProtoVal::Int(read_varint(input, &mut i)?))),
            wire @ (1 | 2 | 5) => {
                let len = match wire {
                    2 => usize::try_from(read_varint(input, &mut i)?).ok()?,
                    1 => 8,
                    _ => 4,
                };
                let end = i.checked_add(len)?;
                let slice = input.get(i..end)?;
                if wire == 2 {
                    fields.push((field, ProtoVal::Bytes(slice)));
                }
                i = end;
            }
            _ => return None,
        }
    }
    Some(fields)
}

fn proto_bytes<'a>(fields: &[(u32, ProtoVal<'a>)], number: u32) -> Option<&'a [u8]> {
    fields.iter().find_map(|(f, v)| {
        if *f == number {
            if let ProtoVal::Bytes(bytes) = v {
                return Some(*bytes);
            }
        }
        None
    })
}

fn proto_int(fields: &[(u32, ProtoVal<'_>)], number: u32) -> Option<u64> {
    fields.iter().find_map(|(f, v)| {
        if *f == number {
            if let ProtoVal::Int(value) = v {
                return Some(*value);
            }
        }
        None
    })
}

fn parse_antigravity_gen_model(data: &[u8]) -> Option<(u64, String)> {
    let outer = parse_proto_fields(data)?;
    let inner = parse_proto_fields(proto_bytes(&outer, 1)?)?;
    let model_enum = proto_int(&inner, 3)?;
    let raw_name = std::str::from_utf8(proto_bytes(&inner, 19)?).ok()?;
    let model_name = presentation_value(raw_name)?;
    Some((model_enum, model_name))
}

fn parse_antigravity_step_usage(
    metadata: &[u8],
    step_idx: i64,
    model_by_enum: &HashMap<u64, String>,
) -> Option<ParsedAntigravityStep> {
    let fields = parse_proto_fields(metadata)?;
    let usage = parse_proto_fields(proto_bytes(&fields, 9)?)?;
    let base_input = proto_int(&usage, 2);
    let output = proto_int(&usage, 3);
    let cache_read = proto_int(&usage, 5);
    if base_input.is_none() && output.is_none() && cache_read.is_none() {
        return None;
    }
    let total_tokens = base_input
        .unwrap_or(0)
        .saturating_add(cache_read.unwrap_or(0))
        .saturating_add(output.unwrap_or(0));
    let model_enum = proto_int(&usage, 1).or_else(|| proto_int(&fields, 11));
    let model = model_enum.and_then(|id| model_by_enum.get(&id).cloned());
    let response_key = proto_bytes(&usage, 7)
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
        .and_then(presentation_value)
        .unwrap_or_else(|| format!("step:{step_idx}"));
    let timestamp_secs = proto_bytes(&fields, 1)
        .and_then(parse_proto_fields)
        .and_then(|ts_fields| proto_int(&ts_fields, 1))
        .and_then(|secs| i64::try_from(secs).ok());
    Some(ParsedAntigravityStep {
        response_key,
        model,
        total_tokens,
        timestamp_secs,
    })
}

fn read_bounded_bytes(path: &Path, expected_len: u64) -> Result<Vec<u8>, ()> {
    if expected_len > MAX_JSON_BYTES {
        return Err(());
    }
    let mut bytes = Vec::with_capacity(expected_len as usize);
    File::open(path)
        .map_err(|_| ())?
        .take(MAX_JSON_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > MAX_JSON_BYTES {
        return Err(());
    }
    Ok(bytes)
}

struct LossyCowStr;
impl<'de> Visitor<'de> for LossyCowStr {
    type Value = Option<Cow<'de, str>>;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Self::Value, E> {
        Ok(Some(Cow::Borrowed(v)))
    }
    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
        Ok(Some(Cow::Owned(v.to_owned())))
    }
    fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
        Ok(Some(Cow::Owned(v)))
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }
}
impl<'de> DeserializeSeed<'de> for LossyCowStr {
    type Value = Option<Cow<'de, str>>;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
}

struct LossyU64;
impl<'de> Visitor<'de> for LossyU64 {
    type Value = Option<u64>;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(Some(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(u64::try_from(v).ok())
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }
}
impl<'de> DeserializeSeed<'de> for LossyU64 {
    type Value = Option<u64>;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
}

struct LossyI64;
impl<'de> Visitor<'de> for LossyI64 {
    type Value = Option<i64>;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(Some(v))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(i64::try_from(v).ok())
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }
}
impl<'de> DeserializeSeed<'de> for LossyI64 {
    type Value = Option<i64>;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
}

struct LossyObject<S>(S);
impl<'de, S> Visitor<'de> for LossyObject<S>
where
    S: Visitor<'de>,
    S::Value: Default,
{
    type Value = S::Value;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        self.0.expecting(f)
    }
    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
        self.0.visit_map(map)
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(Default::default())
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(Default::default())
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(Default::default())
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(Default::default())
    }
    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(Default::default())
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(Default::default())
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(Default::default())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Default::default())
    }
}
impl<'de, S> DeserializeSeed<'de> for LossyObject<S>
where
    S: Visitor<'de>,
    S::Value: Default,
{
    type Value = S::Value;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
}

fn deserialize_slice_seed<'de, S: DeserializeSeed<'de>>(
    bytes: &'de [u8],
    seed: S,
) -> Result<S::Value, ()> {
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let value = seed.deserialize(&mut deserializer).map_err(|_| ())?;
    deserializer.end().map_err(|_| ())?;
    Ok(value)
}

fn parse_grok_usage(bytes: &[u8]) -> Result<(Option<u64>, u64, Option<String>), ()> {
    struct SessionVisitor;
    impl<'de> Visitor<'de> for SessionVisitor {
        type Value = (Option<u64>, u64, Option<String>);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Grok session usage")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut total_tokens = None;
            let mut model_calls = 0;
            let mut primary_model = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "totalTokens" => total_tokens = map.next_value_seed(LossyU64)?,
                    "modelCalls" => model_calls = map.next_value_seed(LossyU64)?.unwrap_or(0),
                    "primaryModelId" => {
                        primary_model = map
                            .next_value_seed(LossyCowStr)?
                            .as_deref()
                            .and_then(presentation_value);
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            Ok((total_tokens, model_calls, primary_model))
        }
    }
    struct RootVisitor;
    impl<'de> Visitor<'de> for RootVisitor {
        type Value = (Option<u64>, u64, Option<String>);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Grok usage file")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut session = (None, 0, None);
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "session" {
                    session = map.next_value_seed(LossyObject(SessionVisitor))?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(session)
        }
    }
    deserialize_slice_seed(bytes, LossyObject(RootVisitor))
}

#[derive(Default)]
struct ParsedDshLine {
    time: Option<i64>,
    is_assistant_message: bool,
    total_tokens: Option<u64>,
    model: Option<String>,
}

fn parse_dsh_line(bytes: &[u8]) -> Result<ParsedDshLine, ()> {
    struct UsageVisitor;
    impl<'de> Visitor<'de> for UsageVisitor {
        type Value = Option<u64>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("dsh usage")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut total_tokens = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "totalTokens" {
                    total_tokens = map.next_value_seed(LossyU64)?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(total_tokens)
        }
    }
    struct ModelFieldVisitor;
    impl<'de> Visitor<'de> for ModelFieldVisitor {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("nested model object")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut model = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "model" {
                    model = map
                        .next_value_seed(LossyCowStr)?
                        .as_deref()
                        .and_then(presentation_value);
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(model)
        }
    }
    struct MessageVisitor;
    impl<'de> Visitor<'de> for MessageVisitor {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("dsh message")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut model = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "source" {
                    model = map.next_value_seed(LossyObject(ModelFieldVisitor))?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(model)
        }
    }
    struct OuterSourceVisitor;
    impl<'de> Visitor<'de> for OuterSourceVisitor {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("dsh outer source")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut model = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "model" {
                    model = map.next_value_seed(LossyObject(ModelFieldVisitor))?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(model)
        }
    }
    #[derive(Default)]
    struct ParsedData {
        total_tokens: Option<u64>,
        direct_model: Option<String>,
        message_model: Option<String>,
        source_model: Option<String>,
    }
    struct DataVisitor;
    impl<'de> Visitor<'de> for DataVisitor {
        type Value = ParsedData;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("dsh data")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut out = ParsedData::default();
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "usage" => out.total_tokens = map.next_value_seed(LossyObject(UsageVisitor))?,
                    "model" => {
                        out.direct_model = map
                            .next_value_seed(LossyCowStr)?
                            .as_deref()
                            .and_then(presentation_value);
                    }
                    "message" => {
                        out.message_model = map.next_value_seed(LossyObject(MessageVisitor))?;
                    }
                    "source" => {
                        out.source_model = map.next_value_seed(LossyObject(OuterSourceVisitor))?;
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            Ok(out)
        }
    }
    struct RootVisitor;
    impl<'de> Visitor<'de> for RootVisitor {
        type Value = ParsedDshLine;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("dsh JSONL record")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut record_type: Option<bool> = None;
            let mut time = None;
            let mut data: Option<ParsedData> = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "type" => {
                        let value = map.next_value_seed(LossyCowStr)?;
                        record_type = Some(value.as_deref() == Some("assistant/message"));
                    }
                    "time" => time = map.next_value_seed(LossyI64)?,
                    "data" => {
                        if record_type == Some(false) {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            data = Some(map.next_value_seed(LossyObject(DataVisitor))?);
                        }
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            let is_assistant_message = record_type == Some(true);
            let (total_tokens, model) = if is_assistant_message {
                if let Some(data) = data {
                    (
                        data.total_tokens,
                        data.direct_model
                            .or(data.message_model)
                            .or(data.source_model),
                    )
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            };
            Ok(ParsedDshLine {
                time,
                is_assistant_message,
                total_tokens,
                model,
            })
        }
    }
    deserialize_slice_seed(bytes, LossyObject(RootVisitor))
}

fn parse_muse_head(bytes: &[u8]) -> Result<Option<String>, ()> {
    struct HeadVisitor;
    impl<'de> Visitor<'de> for HeadVisitor {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Muse HEAD.json")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut latest = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "latest_snapshot_id" {
                    latest = map.next_value_seed(LossyCowStr)?.map(Cow::into_owned);
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(latest)
        }
    }
    deserialize_slice_seed(bytes, LossyObject(HeadVisitor))
}

type MuseSnapshot = (Option<u64>, Option<String>, Option<u64>);

fn parse_muse_snapshot(bytes: &[u8]) -> Result<MuseSnapshot, ()> {
    struct CumulativeVisitor;
    impl<'de> Visitor<'de> for CumulativeVisitor {
        type Value = Option<u64>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Muse cumulative usage")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut total = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "totalTokens" {
                    total = map.next_value_seed(LossyU64)?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(total)
        }
    }
    struct TokenUsageVisitor;
    impl<'de> Visitor<'de> for TokenUsageVisitor {
        type Value = (Option<u64>, Option<String>);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Muse tokenUsage")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut total = None;
            let mut model = None;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "cumulative" => {
                        total = map.next_value_seed(LossyObject(CumulativeVisitor))?;
                    }
                    "modelId" => {
                        model = map
                            .next_value_seed(LossyCowStr)?
                            .as_deref()
                            .and_then(presentation_value);
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            Ok((total, model))
        }
    }
    struct CurrentStateVisitor;
    impl<'de> Visitor<'de> for CurrentStateVisitor {
        type Value = (Option<u64>, Option<String>);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Muse current_state")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut usage = (None, None);
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "tokenUsage" {
                    usage = map.next_value_seed(LossyObject(TokenUsageVisitor))?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(usage)
        }
    }
    struct ViewMaterializationVisitor;
    impl<'de> Visitor<'de> for ViewMaterializationVisitor {
        type Value = (Option<u64>, Option<String>);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Muse view_materialization")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut usage = (None, None);
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "current_state" {
                    usage = map.next_value_seed(LossyObject(CurrentStateVisitor))?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(usage)
        }
    }
    struct ContinuationVisitor;
    impl<'de> Visitor<'de> for ContinuationVisitor {
        type Value = (Option<u64>, Option<String>);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Muse continuation")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut usage = (None, None);
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                if key.as_ref() == "view_materialization" {
                    usage = map.next_value_seed(LossyObject(ViewMaterializationVisitor))?;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(usage)
        }
    }
    struct SnapshotVisitor;
    impl<'de> Visitor<'de> for SnapshotVisitor {
        type Value = (Option<u64>, Option<String>, Option<u64>);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Muse snapshot")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut session_id_hash = None;
            let mut usage = (None, None);
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "session_id" => {
                        session_id_hash = map
                            .next_value_seed(LossyCowStr)?
                            .as_deref()
                            .and_then(presentation_value)
                            .map(|value| hash_identifier(&value));
                    }
                    "continuation" => {
                        usage = map.next_value_seed(LossyObject(ContinuationVisitor))?;
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            Ok((usage.0, usage.1, session_id_hash))
        }
    }
    deserialize_slice_seed(bytes, LossyObject(SnapshotVisitor))
}

fn finish_native_usage(
    mut usage: LocalToolUsage,
    models: HashMap<String, LocalModelUsage>,
    unreadable: bool,
) -> Option<LocalToolUsage> {
    usage.models = sorted_models(models);
    usage.state = if usage.observed_sessions > 0 {
        if unreadable || usage.observed_sessions < usage.indexed_sessions {
            LocalToolUsageState::Partial
        } else {
            LocalToolUsageState::Available
        }
    } else if usage.indexed_sessions > 0 {
        if unreadable {
            LocalToolUsageState::Unreadable
        } else {
            LocalToolUsageState::MetadataUnavailable
        }
    } else if unreadable {
        LocalToolUsageState::Unreadable
    } else {
        LocalToolUsageState::Missing
    };
    Some(usage)
}

fn bounded_directories(root: &Path) -> Vec<PathBuf> {
    fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .take(MAX_SOURCE_ENTRIES)
        .flatten()
        .filter_map(|entry| {
            entry
                .file_type()
                .ok()
                .filter(|kind| kind.is_dir())
                .map(|_| entry.path())
        })
        .collect()
}

fn normalize_epoch_seconds(value: Option<i64>) -> Option<i64> {
    let value = value.filter(|value| *value > 0)?;
    Some(if value > 10_000_000_000 {
        value / 1_000
    } else {
        value
    })
}

fn safe_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub(crate) fn presentation_value(value: &str) -> Option<String> {
    let value = value
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_MODEL_LENGTH)
        .collect::<String>();
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

pub(crate) fn non_negative_u64(value: i64) -> u64 {
    u64::try_from(value.max(0)).unwrap_or(0)
}

pub(crate) fn later(left: Option<i64>, right: Option<i64>) -> Option<i64> {
    match (left, right) {
        (Some(left), Some(right)) => Some(left.max(right)),
        (left, right) => left.or(right),
    }
}

fn add_model(
    models: &mut HashMap<String, LocalModelUsage>,
    model: Option<String>,
    total_tokens: u64,
    request_count: u64,
) {
    let key = model.clone().unwrap_or_default();
    let current = models.entry(key).or_insert_with(|| LocalModelUsage {
        model,
        total_tokens: 0,
        request_count: 0,
    });
    current.total_tokens = current.total_tokens.saturating_add(total_tokens);
    current.request_count = current.request_count.saturating_add(request_count);
}

fn sorted_models(models: HashMap<String, LocalModelUsage>) -> Vec<LocalModelUsage> {
    let mut models = models.into_values().collect::<Vec<_>>();
    models.sort_by(|left, right| {
        right
            .total_tokens
            .cmp(&left.total_tokens)
            .then_with(|| left.model.cmp(&right.model))
    });
    models.truncate(MAX_MODEL_ROWS as usize);
    models
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn cc_switch_precedes_native_grok_and_deduplicates_cross_model_sessions() {
        tauri::async_runtime::block_on(async {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let home = std::env::temp_dir()
                .join(format!("debrief-local-tool-{}-{nonce}", std::process::id()));
            let cc_switch = home.join(".cc-switch");
            let native = home.join(".grok/sessions/project/session");
            fs::create_dir_all(&cc_switch).unwrap();
            fs::create_dir_all(&native).unwrap();
            fs::write(
                native.join("usage.json"),
                r#"{"session":{"totalTokens":9999,"modelCalls":9,"primaryModelId":"native"}}"#,
            )
            .unwrap();

            let database = cc_switch.join("cc-switch.db");
            let options = SqliteConnectOptions::new()
                .filename(&database)
                .create_if_missing(true);
            let mut connection = SqliteConnection::connect_with(&options).await.unwrap();
            sqlx::query(
                r#"
                CREATE TABLE proxy_request_logs (
                  app_type TEXT,
                  model TEXT,
                  session_id TEXT,
                  input_tokens INTEGER,
                  output_tokens INTEGER,
                  cache_read_tokens INTEGER,
                  cache_creation_tokens INTEGER,
                  created_at INTEGER
                )
                "#,
            )
            .execute(&mut connection)
            .await
            .unwrap();
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            for (model, input, output, cache_read, cache_creation) in
                [("grok-a", 10, 5, 1, 2), ("grok-b", 20, 10, 0, 0)]
            {
                sqlx::query(
                    r#"
                    INSERT INTO proxy_request_logs VALUES
                      ('grokbuild', ?, 'shared-session', ?, ?, ?, ?, ?)
                    "#,
                )
                .bind(model)
                .bind(input)
                .bind(output)
                .bind(cache_read)
                .bind(cache_creation)
                .bind(now)
                .execute(&mut connection)
                .await
                .unwrap();
            }
            drop(connection);

            let usages = load_local_tool_usage(&home).await;
            let grok = usages.iter().find(|usage| usage.tool == "grok").unwrap();
            assert_eq!(grok.source, LocalToolUsageSource::CcSwitch);
            assert_eq!(grok.total_tokens, Some(48));
            assert_eq!(grok.request_count, 2);
            assert_eq!(grok.indexed_sessions, 1);
            assert_eq!(grok.observed_sessions, 1);
            assert_eq!(grok.models.len(), 2);

            fs::remove_dir_all(&home).unwrap();
        });
    }

    #[test]
    #[ignore = "Opt-in read-only live usage-source check; prints aggregate counts only"]
    fn real_local_usage_sources_return_the_fixed_tool_set() {
        tauri::async_runtime::block_on(async {
            let home = PathBuf::from(std::env::var_os("HOME").expect("HOME is required"));
            let usages = load_local_tool_usage(&home).await;
            assert_eq!(
                usages.iter().map(|usage| usage.tool).collect::<Vec<_>>(),
                ["grok", "deepseek", "muse", "gemini-antigravity"]
            );
            for usage in usages {
                println!(
                    "local_usage tool={} state={:?} source={:?} indexed={} observed={} requests={} total_tokens={:?}",
                    usage.tool,
                    usage.state,
                    usage.source,
                    usage.indexed_sessions,
                    usage.observed_sessions,
                    usage.request_count,
                    usage.total_tokens
                );
            }
        });
    }

    #[test]
    fn dsh_parser_counts_top_level_usage_once_and_ignores_old_records() {
        let payload = concat!(
            "{\"type\":\"assistant/message\",\"time\":2000000000000,\"data\":{\"message\":{\"source\":{\"model\":\"deepseek-v4\"}},\"usage\":{\"totalTokens\":42},\"stream\":[{\"chunk\":{\"usage\":{\"totalTokens\":42}}}]}}\n",
            "{\"type\":\"assistant/message\",\"time\":1000,\"data\":{\"model\":\"old\",\"usage\":{\"totalTokens\":999}}}\n",
        );
        let result = read_dsh_jsonl(Cursor::new(payload), 1_500_000_000).unwrap();
        assert_eq!(result.total_tokens, 42);
        assert_eq!(result.request_count, 1);
        assert_eq!(result.models[0].model.as_deref(), Some("deepseek-v4"));
    }

    #[test]
    fn native_state_keeps_unknown_sessions_out_of_the_total() {
        let usage = LocalToolUsage {
            tool: "muse",
            source: LocalToolUsageSource::MuseNative,
            state: LocalToolUsageState::Missing,
            indexed_sessions: 4,
            observed_sessions: 1,
            request_count: 1,
            total_tokens: Some(120),
            last_activity_at_epoch_seconds: Some(2_000_000_000),
            models: Vec::new(),
        };
        let result = finish_native_usage(usage, HashMap::new(), false).unwrap();
        assert_eq!(result.state, LocalToolUsageState::Partial);
        assert_eq!(result.total_tokens, Some(120));
    }

    #[test]
    fn antigravity_activity_never_becomes_an_estimated_token_total() {
        let directory = std::env::temp_dir().join(format!(
            "debrief-antigravity-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("conversation.db"), b"activity").unwrap();
        let result = load_antigravity_native(&directory, 0).unwrap();
        assert_eq!(result.state, LocalToolUsageState::MetadataUnavailable);
        assert_eq!(result.indexed_sessions, 1);
        assert_eq!(result.total_tokens, None);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn antigravity_native_reads_protobuf_token_usage_and_gen_metadata_models() {
        fn enc_varint(mut v: u64, out: &mut Vec<u8>) {
            while v >= 0x80 {
                out.push(((v & 0x7f) as u8) | 0x80);
                v >>= 7;
            }
            out.push(v as u8);
        }
        fn f_int(num: u32, v: u64) -> Vec<u8> {
            let mut out = Vec::new();
            enc_varint(u64::from(num) << 3, &mut out);
            enc_varint(v, &mut out);
            out
        }
        fn f_bytes(num: u32, data: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            enc_varint((u64::from(num) << 3) | 2, &mut out);
            enc_varint(data.len() as u64, &mut out);
            out.extend_from_slice(data);
            out
        }

        tauri::async_runtime::block_on(async {
            let directory = std::env::temp_dir().join(format!(
                "debrief-antigravity-proto-{}",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&directory).unwrap();
            let db_path = directory.join("session.db");
            let mut conn = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&db_path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::raw_sql(
                "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB);
                 CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);",
            )
            .execute(&mut conn)
            .await
            .unwrap();
            let mut inner_gen = Vec::new();
            inner_gen.extend(f_int(3, 1535));
            inner_gen.extend(f_bytes(19, b"gemini-4-neon"));
            let gen_blob = f_bytes(1, &inner_gen);
            sqlx::query("INSERT INTO gen_metadata VALUES (0, ?, ?)")
                .bind(&gen_blob)
                .bind(gen_blob.len() as i64)
                .execute(&mut conn)
                .await
                .unwrap();

            let now_secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs();
            let ts = f_bytes(1, &f_int(1, now_secs));
            let mut u1 = Vec::new();
            u1.extend(f_int(1, 1535));
            u1.extend(f_int(2, 10_000));
            u1.extend(f_int(3, 500));
            u1.extend(f_bytes(7, b"resp-a"));
            let mut meta1 = ts.clone();
            meta1.extend(f_bytes(9, &u1));

            let mut u2 = Vec::new();
            u2.extend(f_int(1, 1535));
            u2.extend(f_int(2, 2_000));
            u2.extend(f_int(3, 300));
            u2.extend(f_int(5, 10_000));
            u2.extend(f_bytes(7, b"resp-b"));
            let mut meta2 = ts;
            meta2.extend(f_bytes(9, &u2));

            for (idx, meta) in [(0_i64, &meta1), (1_i64, &meta2)] {
                sqlx::query("INSERT INTO steps VALUES (?, 15, 3, 0, ?, X'')")
                    .bind(idx)
                    .bind(meta)
                    .execute(&mut conn)
                    .await
                    .unwrap();
            }
            conn.close().await.unwrap();

            let result = load_antigravity_native_async(&directory, 0).await.unwrap();
            assert_eq!(result.state, LocalToolUsageState::Available);
            assert_eq!(result.indexed_sessions, 1);
            assert_eq!(result.observed_sessions, 1);
            assert_eq!(result.request_count, 2);
            assert_eq!(result.total_tokens, Some(22_800));
            assert_eq!(result.models.len(), 1);
            assert_eq!(result.models[0].model.as_deref(), Some("gemini-4-neon"));
            assert_eq!(result.models[0].total_tokens, 22_800);
            fs::remove_dir_all(directory).unwrap();
        });
    }

    #[test]
    fn muse_index_reads_live_uncheckpointed_wal_sessions() {
        tauri::async_runtime::block_on(async {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("debrief-muse-wal-{}-{nonce}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            let db_path = dir.join("session-index.db");
            let mut conn = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&db_path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::raw_sql(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE sessions (
                   session_id TEXT PRIMARY KEY,
                   updated_at_us INTEGER,
                   msp_updated_at_us INTEGER
                 );",
            )
            .execute(&mut conn)
            .await
            .unwrap();
            let now_secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            // Insert while WAL writer remains open and uncheckpointed.
            sqlx::query("INSERT INTO sessions VALUES ('live-wal-session', ?, ?)")
                .bind(now_secs * 1_000_000)
                .bind(now_secs * 1_000_000)
                .execute(&mut conn)
                .await
                .unwrap();

            let index = load_muse_index(&db_path, now_secs - 3600).await;
            assert_eq!(index.in_range, 1);
            assert!(index.sessions.contains_key("live-wal-session"));

            conn.close().await.unwrap();
            fs::remove_dir_all(&dir).unwrap();
        });
    }

    #[test]
    #[ignore = "Empirical benchmark: DeepSeek zstd + Muse snapshots + CC Switch local_tool_usage"]
    fn bench_local_tool_usage_zstd_muse() {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        tauri::async_runtime::block_on(async {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let home = std::env::temp_dir().join(format!(
                "debrief-bench-local-usage-{}-{nonce}",
                std::process::id()
            ));
            fs::create_dir_all(&home).unwrap();
            let _guard = TempDirGuard(home.clone());

            let now_sys = SystemTime::now();
            let now_secs = now_sys.duration_since(UNIX_EPOCH).unwrap().as_secs() as i64;
            let old_sys = now_sys - Duration::from_secs(60 * 24 * 60 * 60);
            let old_secs = now_secs - 60 * 24 * 60 * 60;

            // 1. CC Switch SQLite (covers grokbuild + gemini)
            let cc_switch_dir = home.join(".cc-switch");
            fs::create_dir_all(&cc_switch_dir).unwrap();
            let cc_db_path = cc_switch_dir.join("cc-switch.db");
            let mut cc_conn = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&cc_db_path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::query(
                "CREATE TABLE proxy_request_logs (
                   app_type TEXT, model TEXT, session_id TEXT,
                   input_tokens INTEGER, output_tokens INTEGER,
                   cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
                   created_at INTEGER
                 )",
            )
            .execute(&mut cc_conn)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO proxy_request_logs VALUES
                   ('grokbuild', 'grok-4', 'gs-1', 1000, 500, 100, 0, ?),
                   ('gemini', 'gemini-2.5-pro', 'ag-1', 2000, 800, 200, 0, ?)",
            )
            .bind(now_secs)
            .bind(now_secs)
            .execute(&mut cc_conn)
            .await
            .unwrap();
            cc_conn.close().await.unwrap();

            // 2. Native Grok (40 usage.json files, shadowed by CC Switch) & Antigravity (40 .db files)
            for i in 0..40 {
                let gdir = home.join(format!(".grok/sessions/proj-{i}/sess-{i}"));
                fs::create_dir_all(&gdir).unwrap();
                fs::write(
                    gdir.join("usage.json"),
                    r#"{"session":{"totalTokens":500,"modelCalls":3,"primaryModelId":"grok-native"}}"#,
                )
                .unwrap();
            }
            let agy_dir = home.join(".gemini/antigravity-cli/conversations");
            fs::create_dir_all(&agy_dir).unwrap();
            for i in 0..40 {
                fs::write(agy_dir.join(format!("conv-{i}.db")), b"placeholder").unwrap();
            }

            // 3. DeepSeek .zstd sessions: 25 old (60 days ago mtime & timestamps) + 5 recent
            const DSH_OLD: usize = 25;
            const DSH_RECENT: usize = 5;
            let noise_chunk = "d".repeat(1_800);
            let build_dsh_zstd = |ts_secs: i64| -> Vec<u8> {
                let mut raw = String::with_capacity(220 * 1024);
                for line_idx in 0..100 {
                    if line_idx % 20 == 0 {
                        raw.push_str(&format!(
                            "{{\"type\":\"assistant/message\",\"time\":{},\"data\":{{\"model\":\"deepseek-v4\",\"usage\":{{\"totalTokens\":100}},\"content\":\"{}\"}}}}\n",
                            ts_secs * 1_000,
                            noise_chunk
                        ));
                    } else {
                        raw.push_str(&format!(
                            "{{\"type\":\"tool/output\",\"time\":{},\"data\":{{\"stdout\":\"{}\"}}}}\n",
                            ts_secs * 1_000,
                            noise_chunk
                        ));
                    }
                }
                zstd::stream::encode_all(raw.as_bytes(), 1).unwrap()
            };
            let old_zstd = build_dsh_zstd(old_secs);
            let recent_zstd = build_dsh_zstd(now_secs);
            for i in 0..(DSH_OLD + DSH_RECENT) {
                let is_old = i < DSH_OLD;
                let sdir = home.join(format!(".dsh/sessions/proj-{}/sess-{i}", i % 5));
                fs::create_dir_all(&sdir).unwrap();
                let zpath = sdir.join("session.v3.jsonl.zstd");
                fs::write(&zpath, if is_old { &old_zstd } else { &recent_zstd }).unwrap();
                if is_old {
                    let f = fs::OpenOptions::new().write(true).open(&zpath).unwrap();
                    f.set_modified(old_sys).unwrap();
                }
            }

            // 4. Muse session-index.db + 30 snapshots (25 old + 5 recent, ~300KB JSON each)
            const MUSE_OLD: usize = 25;
            const MUSE_RECENT: usize = 5;
            let muse_root = home.join(".local/share/muse");
            let muse_views = muse_root.join("sessions/.msp-view-v1");
            fs::create_dir_all(&muse_views).unwrap();
            let muse_db_path = muse_root.join("session-index.db");
            let mut muse_conn = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&muse_db_path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::query(
                "CREATE TABLE sessions (
                   session_id TEXT PRIMARY KEY,
                   updated_at_us INTEGER,
                   msp_updated_at_us INTEGER
                 )",
            )
            .execute(&mut muse_conn)
            .await
            .unwrap();

            let large_pad = "m".repeat(300 * 1024);
            for i in 0..(MUSE_OLD + MUSE_RECENT) {
                let is_old = i < MUSE_OLD;
                let sid = format!("muse-sess-{i:03}");
                let ts_us = (if is_old { old_secs } else { now_secs }) * 1_000_000;
                sqlx::query("INSERT INTO sessions VALUES (?, ?, ?)")
                    .bind(&sid)
                    .bind(ts_us)
                    .bind(ts_us)
                    .execute(&mut muse_conn)
                    .await
                    .unwrap();

                let sdir = muse_views.join(&sid);
                fs::create_dir_all(&sdir).unwrap();
                fs::write(sdir.join("HEAD.json"), r#"{"latest_snapshot_id":"snap1"}"#).unwrap();
                let snap_path = sdir.join("snapshot-snap1.json");
                fs::write(
                    &snap_path,
                    format!(
                        "{{\"session_id\":\"{sid}\",\"continuation\":{{\"view_materialization\":{{\"current_state\":{{\"tokenUsage\":{{\"modelId\":\"muse-v1\",\"cumulative\":{{\"totalTokens\":250}}}},\"pad\":\"{large_pad}\"}}}}}}}}"
                    ),
                )
                .unwrap();
                if is_old {
                    let f = fs::OpenOptions::new().write(true).open(&snap_path).unwrap();
                    f.set_modified(old_sys).unwrap();
                }
            }
            muse_conn.close().await.unwrap();

            // Warmup & verify exact semantics
            let warm = load_local_tool_usage(&home).await;
            let find = |usages: &[LocalToolUsage], name: &str| {
                usages.iter().find(|u| u.tool == name).unwrap().clone()
            };
            assert_eq!(find(&warm, "grok").source, LocalToolUsageSource::CcSwitch);
            assert_eq!(find(&warm, "deepseek").observed_sessions, DSH_RECENT as u64);
            assert_eq!(
                find(&warm, "deepseek").total_tokens,
                Some((DSH_RECENT as u64) * 500)
            );
            assert_eq!(find(&warm, "muse").observed_sessions, MUSE_RECENT as u64);
            assert_eq!(
                find(&warm, "muse").total_tokens,
                Some((MUSE_RECENT as u64) * 250)
            );
            assert_eq!(
                find(&warm, "gemini-antigravity").source,
                LocalToolUsageSource::CcSwitch
            );

            let iterations = 5;
            let mut raw_ms = Vec::with_capacity(iterations);
            for _ in 0..iterations {
                let t0 = std::time::Instant::now();
                let usages = load_local_tool_usage(&home).await;
                let ms = (t0.elapsed().as_secs_f64() * 1_000.0 * 1_000.0).round() / 1_000.0;
                assert_eq!(
                    find(&usages, "deepseek").observed_sessions,
                    DSH_RECENT as u64
                );
                assert_eq!(find(&usages, "muse").observed_sessions, MUSE_RECENT as u64);
                raw_ms.push(ms);
            }
            let mut sorted = raw_ms.clone();
            sorted.sort_by(|a, b| a.total_cmp(b));
            let p50 = sorted[((sorted.len() as f64 * 0.5).ceil() as usize).saturating_sub(1)];
            let p95 = sorted[((sorted.len() as f64 * 0.95).ceil() as usize).saturating_sub(1)];
            let mean =
                ((raw_ms.iter().sum::<f64>() / raw_ms.len() as f64) * 1_000.0).round() / 1_000.0;
            let report = serde_json::json!({
                "name": "bench_local_tool_usage_zstd_muse",
                "fixture": {
                    "dshOldSessions": DSH_OLD,
                    "dshRecentSessions": DSH_RECENT,
                    "museOldSnapshots": MUSE_OLD,
                    "museRecentSnapshots": MUSE_RECENT,
                    "nativeGrokFiles": 40,
                    "nativeAntigravityFiles": 40,
                    "ccSwitchPresent": true
                },
                "iterations": iterations,
                "p50Ms": p50,
                "p95Ms": p95,
                "meanMs": mean,
                "minMs": sorted[0],
                "maxMs": sorted[sorted.len() - 1],
                "rawMs": raw_ms,
            });
            println!("BENCH_JSON:{report}");
        });
    }
}
