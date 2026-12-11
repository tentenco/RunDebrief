use serde::Serialize;
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection, Row, SqliteConnection};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;

const DEFAULT_WINDOW_MINUTES: u32 = 120;
const MIN_WINDOW_MINUTES: u32 = 15;
const MAX_WINDOW_MINUTES: u32 = 72 * 60;
const MAX_RECOVERY_ITEMS: usize = 60;
const TAIL_READ_BYTES: u64 = 48 * 1024;
const PRE_REBOOT_CLOCK_SLACK_SECONDS: i64 = 30;
const MAX_SNIPPET_CHARS: usize = 280;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoverySnapshot {
    pub boot_time_epoch_seconds: Option<i64>,
    pub boot_time_iso: Option<String>,
    pub window_minutes: u32,
    pub loaded_at_iso: String,
    pub items: Vec<RecoveryItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryItem {
    pub session_id: i64,
    pub project_id: i64,
    pub project_name: String,
    pub project_path: String,
    pub project_client: Option<String>,
    pub tool: String,
    pub external_session_id: Option<String>,
    pub git_branch: Option<String>,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub last_activity_epoch_seconds: Option<i64>,
    pub seconds_before_boot: Option<i64>,
    pub signal: String,
    pub in_flight_reason: Option<String>,
    pub live_pid: Option<i64>,
    pub live_tool: Option<String>,
    pub last_user_prompt: Option<String>,
    pub state_summary: Option<String>,
    pub open_items: Vec<String>,
    pub next_steps: Vec<String>,
    pub blocked: bool,
    pub blocked_reason: Option<String>,
    pub summary_id: Option<i64>,
    pub acknowledged: bool,
}

#[derive(Debug, Default)]
struct TailInspection {
    in_flight: bool,
    in_flight_reason: Option<String>,
    last_user_prompt: Option<String>,
    last_assistant_snippet: Option<String>,
}

#[derive(Debug, Default)]
struct ExtractionFallback {
    digest: Option<String>,
    last_user_prompt: Option<String>,
}

#[tauri::command]
pub async fn get_recovery_snapshot(
    app: AppHandle,
    window_minutes: Option<u32>,
) -> Result<RecoverySnapshot, String> {
    let database = crate::database_path(&app)?;
    let clamped = window_minutes
        .unwrap_or(DEFAULT_WINDOW_MINUTES)
        .clamp(MIN_WINDOW_MINUTES, MAX_WINDOW_MINUTES);
    let boot_epoch = read_system_boot_time();
    load_recovery_snapshot_at(&database, boot_epoch, now_epoch_seconds(), clamped).await
}

pub fn read_system_boot_time() -> Option<i64> {
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("/usr/sbin/sysctl")
            .args(["-n", "kern.boottime"])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        parse_sysctl_boottime(&text)
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

pub fn parse_sysctl_boottime(raw: &str) -> Option<i64> {
    let sec_pos = raw.find("sec")?;
    let after_sec = &raw[sec_pos + 3..];
    let eq_pos = after_sec.find('=')?;
    let digits = after_sec[eq_pos + 1..]
        .trim_start()
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect::<String>();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok()
}

pub fn is_valid_external_session_id(value: &str) -> bool {
    let len = value.len();
    (8..=128).contains(&len)
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub fn extract_external_session_id(tool: &str, source_path: &str) -> Option<String> {
    let stem = Path::new(source_path).file_stem()?.to_str()?.trim();
    if stem.is_empty() {
        return None;
    }
    match tool {
        "claude-code" | "antigravity" => {
            if is_valid_external_session_id(stem) {
                Some(stem.to_owned())
            } else {
                None
            }
        }
        "codex" => {
            // Codex rollout filenames end with a 36-char UUID:
            // rollout-2026-12-10T16-20-18-00000003-0000-4000-8000-000000000003
            if let Some(uuid) = extract_trailing_uuid(stem) {
                return Some(uuid.to_owned());
            }
            if is_valid_external_session_id(stem) {
                Some(stem.to_owned())
            } else {
                None
            }
        }
        _ => None,
    }
}

fn extract_trailing_uuid(stem: &str) -> Option<&str> {
    if stem.len() < 36 {
        return None;
    }
    let candidate = stem.get(stem.len() - 36..)?;
    let bytes = candidate.as_bytes();
    let hyphens = [8usize, 13, 18, 23];
    for (idx, byte) in bytes.iter().enumerate() {
        if hyphens.contains(&idx) {
            if *byte != b'-' {
                return None;
            }
        } else if !byte.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(candidate)
}

pub fn validated_resume_cli_parts(
    tool: &str,
    external_session_id: Option<&str>,
) -> Result<(&'static str, Option<String>), String> {
    let cleaned_id = match external_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            if !is_valid_external_session_id(id) {
                return Err("Session identifier contains invalid characters.".to_owned());
            }
            Some(id.to_owned())
        }
        None => None,
    };

    let base = match (tool, cleaned_id.is_some()) {
        ("claude-code", true) => "claude --resume",
        ("claude-code", false) => "claude --continue",
        ("codex", true) => "codex resume",
        ("codex", false) => "codex resume --last",
        ("antigravity", true) => "agy --conversation",
        ("antigravity", false) => "agy --continue",
        _ => return Err("Unsupported agent tool for terminal resumption.".to_owned()),
    };
    Ok((base, cleaned_id))
}

pub async fn load_recovery_snapshot_at(
    db_path: &Path,
    boot_epoch: Option<i64>,
    now_epoch: i64,
    window_minutes: u32,
) -> Result<RecoverySnapshot, String> {
    if !db_path.is_file() {
        return Ok(RecoverySnapshot {
            boot_time_epoch_seconds: boot_epoch,
            boot_time_iso: boot_epoch.map(format_epoch_utc),
            window_minutes,
            loaded_at_iso: format_epoch_utc(now_epoch),
            items: Vec::new(),
        });
    }

    let options = SqliteConnectOptions::new()
        .filename(db_path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(2));
    let mut conn = SqliteConnection::connect_with(&options)
        .await
        .map_err(|error| format!("Could not open Debrief database for recovery: {error}"))?;

    let window_seconds = i64::from(window_minutes) * 60;
    let boot_start = boot_epoch.map(|boot| boot.saturating_sub(window_seconds));
    let boot_end = boot_epoch.map(|boot| boot.saturating_add(PRE_REBOOT_CLOCK_SLACK_SECONDS));
    let rows = sqlx::query(
        r#"
WITH activity AS (
  SELECT s.id, s.project_id, s.tool, s.source_path, s.started_at, s.ended_at, s.git_branch,
         unixepoch(COALESCE(s.ended_at, s.started_at)) AS active_at
    FROM sessions s
    JOIN projects p ON p.id = s.project_id
   WHERE COALESCE(p.hidden, 0) = 0
),
eligible AS (
  SELECT *, COALESCE(active_at BETWEEN ?1 AND ?2, 0) AS before_boot
    FROM activity
   WHERE active_at BETWEEN ?1 AND ?2 OR active_at BETWEEN ?3 AND ?4
),
ranked_tool_sessions AS (
  SELECT *,
         ROW_NUMBER() OVER (
           PARTITION BY project_id, tool, before_boot
           ORDER BY active_at DESC, id DESC
         ) AS tool_rank,
         COUNT(*) OVER (PARTITION BY project_id, tool) AS tool_count
    FROM eligible
),
candidate_sessions AS MATERIALIZED (
  SELECT *
    FROM ranked_tool_sessions
   WHERE before_boot OR tool_rank = 1
   ORDER BY before_boot DESC, active_at DESC, id DESC
   LIMIT 120
),
ranked_primary_summaries AS (
  SELECT sm.id AS summary_id,
         sm.session_id,
         ROW_NUMBER() OVER (
           PARTITION BY sm.session_id
           ORDER BY COALESCE(sm.generated_at, '') DESC, sm.id DESC
         ) AS sm_rank
    FROM summaries sm
   WHERE sm.model <> 'rules-extraction'
     AND sm.session_id IN (SELECT id FROM candidate_sessions)
),
ranked_extractions AS (
  SELECT sm.id AS extraction_id,
         sm.session_id,
         ROW_NUMBER() OVER (
           PARTITION BY sm.session_id
           ORDER BY COALESCE(sm.generated_at, '') DESC, sm.id DESC
         ) AS ext_rank
    FROM summaries sm
   WHERE sm.model = 'rules-extraction'
     AND sm.session_id IN (SELECT id FROM candidate_sessions)
)
SELECT cs.id AS session_id,
       cs.tool_rank, cs.tool_count, cs.active_at,
       cs.project_id,
       p.name AS project_name,
       p.path AS project_path,
       p.client AS project_client,
       cs.tool,
       cs.source_path,
       cs.started_at,
       cs.ended_at,
       cs.git_branch,
       sm.id AS summary_id,
       sm.model AS summary_model,
       sm.state_summary AS summary_state,
       sm.open_items AS summary_open_items,
       sm.next_steps AS summary_next_steps,
       sm.blocked AS summary_blocked,
       sm.blocked_reason AS summary_blocked_reason,
       sm.acknowledged AS summary_acknowledged,
       ext.state_summary AS extraction_state,
       unixepoch(live.detected_at) AS live_at,
       live.pid AS live_pid,
       live.tool AS live_tool
  FROM candidate_sessions cs
  JOIN projects p ON p.id = cs.project_id
  LEFT JOIN ranked_primary_summaries rps ON rps.session_id = cs.id AND rps.sm_rank = 1
  LEFT JOIN summaries sm ON sm.id = rps.summary_id
  LEFT JOIN ranked_extractions re ON re.session_id = cs.id AND re.ext_rank = 1
  LEFT JOIN summaries ext ON ext.id = re.extraction_id
  LEFT JOIN live_status live ON live.project_id = cs.project_id
 ORDER BY COALESCE(cs.ended_at, cs.started_at, '') DESC, cs.id DESC
        "#,
    )
    .bind(boot_start)
    .bind(boot_end)
    .bind(now_epoch.saturating_sub(window_seconds))
    .bind(now_epoch.saturating_add(PRE_REBOOT_CLOCK_SLACK_SECONDS))
    .fetch_all(&mut conn)
    .await
    .map_err(|error| format!("Could not query recent sessions for recovery: {error}"))?;

    let _ = conn.close().await;

    let mut items = Vec::new();
    let mut seen_sessions = HashSet::new();

    for row in rows {
        let session_id: i64 = row.try_get("session_id").unwrap_or_default();
        if !seen_sessions.insert(session_id) {
            continue;
        }
        let project_id: i64 = row.try_get("project_id").unwrap_or_default();
        let project_name: String = row.try_get("project_name").unwrap_or_default();
        let project_path: String = row.try_get("project_path").unwrap_or_default();
        let project_client: Option<String> = row.try_get("project_client").ok().flatten();
        let tool: String = row.try_get("tool").unwrap_or_default();
        let source_path: Option<String> = row.try_get("source_path").ok().flatten();
        let started_at: Option<String> = row.try_get("started_at").ok().flatten();
        let ended_at: Option<String> = row.try_get("ended_at").ok().flatten();
        let git_branch: Option<String> = row.try_get("git_branch").ok().flatten();
        let summary_id: Option<i64> = row.try_get("summary_id").ok().flatten();
        let summary_state: Option<String> = row.try_get("summary_state").ok().flatten();
        let summary_open_items: Option<String> = row.try_get("summary_open_items").ok().flatten();
        let summary_next_steps: Option<String> = row.try_get("summary_next_steps").ok().flatten();
        let blocked: bool = row
            .try_get::<Option<i64>, _>("summary_blocked")
            .ok()
            .flatten()
            .unwrap_or(0)
            != 0;
        let blocked_reason: Option<String> = row.try_get("summary_blocked_reason").ok().flatten();
        let acknowledged: bool = row
            .try_get::<Option<i64>, _>("summary_acknowledged")
            .ok()
            .flatten()
            .unwrap_or(0)
            != 0;
        let extraction_state: Option<String> = row.try_get("extraction_state").ok().flatten();
        let live_pid: Option<i64> = row.try_get("live_pid").ok().flatten();
        let live_tool: Option<String> = row.try_get("live_tool").ok().flatten();

        let last_activity_epoch: Option<i64> = row.try_get("active_at").ok();
        let live_at: Option<i64> = row.try_get("live_at").ok().flatten();
        let only_candidate = row.try_get::<i64, _>("tool_count").ok() == Some(1);
        let older_sibling = row.try_get::<i64, _>("tool_rank").unwrap_or(1) > 1;
        let tool_active = live_pid.is_some()
            && live_tool.as_deref() == Some(tool.as_str())
            && boot_epoch.is_none_or(|boot| live_at.is_some_and(|seen| seen >= boot));

        let seconds_before_boot = match (boot_epoch, last_activity_epoch) {
            (Some(boot), Some(activity)) if activity <= boot + PRE_REBOOT_CLOCK_SLACK_SECONDS => {
                Some((boot - activity).max(0))
            }
            _ => None,
        };

        let was_near_reboot = seconds_before_boot
            .map(|delta| delta <= window_seconds)
            .unwrap_or(false);
        let within_recent_window = last_activity_epoch
            .map(|activity| now_epoch.saturating_sub(activity) <= window_seconds)
            .unwrap_or(false);

        let is_running_this_tool = tool_active && (!was_near_reboot || only_candidate);
        if is_running_this_tool && !was_near_reboot {
            continue;
        }
        // Only inspect file tails for sessions within reboot window OR recent window
        if !was_near_reboot && !within_recent_window {
            continue;
        }

        let extraction = extraction_state
            .as_deref()
            .map(parse_extraction_fallback)
            .unwrap_or_default();

        let tail = if let Some(path) = source_path.as_deref() {
            inspect_session_tail(&tool, Path::new(path)).await
        } else {
            TailInspection::default()
        };

        if older_sibling && !tail.in_flight {
            continue;
        }
        let signal = classify_signal(
            was_near_reboot,
            is_running_this_tool,
            tail.in_flight,
            within_recent_window,
        );
        let Some(signal) = signal else {
            continue;
        };

        let last_user_prompt = tail
            .last_user_prompt
            .or(extraction.last_user_prompt)
            .map(|text| truncate_snippet(&text, MAX_SNIPPET_CHARS));

        let clean_state = summary_state
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_snippet(s, MAX_SNIPPET_CHARS))
            .or_else(|| {
                extraction
                    .digest
                    .as_deref()
                    .map(|s| truncate_snippet(s, MAX_SNIPPET_CHARS))
            })
            .or_else(|| {
                tail.last_assistant_snippet
                    .as_deref()
                    .map(|s| truncate_snippet(s, MAX_SNIPPET_CHARS))
            });

        let external_session_id = source_path
            .as_deref()
            .and_then(|path| extract_external_session_id(&tool, path));

        items.push(RecoveryItem {
            session_id,
            project_id,
            project_name,
            project_path,
            project_client,
            tool,
            external_session_id,
            git_branch,
            started_at,
            ended_at,
            last_activity_epoch_seconds: last_activity_epoch,
            seconds_before_boot,
            signal: signal.to_owned(),
            in_flight_reason: tail.in_flight_reason,
            live_pid,
            live_tool,
            last_user_prompt,
            state_summary: clean_state,
            open_items: parse_json_string_array(summary_open_items.as_deref()),
            next_steps: parse_json_string_array(summary_next_steps.as_deref()),
            blocked,
            blocked_reason,
            summary_id,
            acknowledged,
        });
    }

    items.sort_by(|a, b| {
        signal_rank(&a.signal)
            .cmp(&signal_rank(&b.signal))
            .then_with(|| match (a.seconds_before_boot, b.seconds_before_boot) {
                (Some(da), Some(db)) => da.cmp(&db),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => b
                    .last_activity_epoch_seconds
                    .cmp(&a.last_activity_epoch_seconds),
            })
            .then_with(|| b.session_id.cmp(&a.session_id))
    });
    items.truncate(MAX_RECOVERY_ITEMS);

    Ok(RecoverySnapshot {
        boot_time_epoch_seconds: boot_epoch,
        boot_time_iso: boot_epoch.map(format_epoch_utc),
        window_minutes,
        loaded_at_iso: format_epoch_utc(now_epoch),
        items,
    })
}

fn classify_signal(
    was_near_reboot: bool,
    is_running_this_tool: bool,
    tail_in_flight: bool,
    within_recent_window: bool,
) -> Option<&'static str> {
    if was_near_reboot && is_running_this_tool {
        Some("restarted")
    } else if !is_running_this_tool && was_near_reboot {
        Some("pre-reboot")
    } else if !is_running_this_tool && tail_in_flight {
        Some("in-flight")
    } else if !is_running_this_tool && within_recent_window {
        Some("recent-stopped")
    } else {
        None
    }
}

fn signal_rank(signal: &str) -> u8 {
    match signal {
        "pre-reboot" => 0,
        "in-flight" => 1,
        "restarted" => 2,
        "recent-stopped" => 3,
        _ => 4,
    }
}

fn parse_extraction_fallback(raw: &str) -> ExtractionFallback {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        let trimmed = raw.trim();
        return ExtractionFallback {
            digest: (!trimmed.is_empty()).then(|| trimmed.to_owned()),
            last_user_prompt: None,
        };
    };
    let digest = val
        .get("digest")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let last_user_prompt = val
        .get("messages")
        .and_then(|v| v.as_array())
        .and_then(|msgs| {
            msgs.iter().rev().find_map(|msg| {
                if msg.get("role").and_then(|r| r.as_str()) != Some("user") {
                    return None;
                }
                msg.get("text")
                    .and_then(|t| t.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !is_system_noise_prompt(s))
                    .map(str::to_owned)
            })
        });

    ExtractionFallback {
        digest,
        last_user_prompt,
    }
}

async fn inspect_session_tail(tool: &str, path: &Path) -> TailInspection {
    if !path.is_file() {
        return TailInspection::default();
    }
    match tool {
        "claude-code" => inspect_claude_tail(path),
        "codex" => inspect_codex_tail(path),
        "antigravity" => inspect_antigravity_tail(path).await,
        _ => TailInspection::default(),
    }
}

fn read_tail_lines(path: &Path, max_bytes: u64) -> Vec<String> {
    let Ok(meta) = fs::metadata(path) else {
        return Vec::new();
    };
    let len = meta.len();
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let start = len.saturating_sub(max_bytes);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::with_capacity((len - start).min(max_bytes) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.lines();
    // Drop first potentially truncated line when we seeked mid-file
    if start > 0 {
        let _ = lines.next();
    }
    lines.map(str::to_owned).collect()
}

fn inspect_claude_tail(path: &Path) -> TailInspection {
    let lines = read_tail_lines(path, TAIL_READ_BYTES);
    let mut result = TailInspection::default();
    let mut saw_pending_queue = false;
    let mut last_meaningful_kind: Option<&'static str> = None;

    for line in &lines {
        let Ok(obj) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let entry_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match entry_type {
            "last-prompt" => {
                if let Some(prompt) = obj
                    .get("lastPrompt")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !is_system_noise_prompt(s))
                {
                    result.last_user_prompt = Some(prompt.to_owned());
                }
            }
            "queue-operation" => {
                saw_pending_queue = true;
                last_meaningful_kind = Some("queue");
            }
            "user" => {
                let is_compact = obj
                    .get("isCompactSummary")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !is_compact {
                    if let Some(text) = extract_claude_message_text(&obj) {
                        if !is_system_noise_prompt(&text) {
                            result.last_user_prompt = Some(text);
                            last_meaningful_kind = Some("user");
                            saw_pending_queue = false;
                        }
                    } else if has_claude_tool_result(&obj) {
                        last_meaningful_kind = Some("tool-result");
                    }
                }
            }
            "assistant" => {
                let stop_reason = obj
                    .pointer("/message/stop_reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if let Some(text) = extract_claude_message_text(&obj) {
                    result.last_assistant_snippet = Some(text);
                }
                if stop_reason == "tool_use" || has_claude_tool_use(&obj) {
                    last_meaningful_kind = Some("tool-use");
                } else if stop_reason == "end_turn" {
                    last_meaningful_kind = Some("assistant-done");
                    saw_pending_queue = false;
                }
            }
            _ => {}
        }
    }

    match last_meaningful_kind {
        Some("tool-use") => {
            result.in_flight = true;
            result.in_flight_reason = Some("tool-call-interrupted".to_owned());
        }
        Some("tool-result") => {
            result.in_flight = true;
            result.in_flight_reason = Some("awaiting-agent-continuation".to_owned());
        }
        Some("user") => {
            result.in_flight = true;
            result.in_flight_reason = Some("prompt-unanswered".to_owned());
        }
        Some("queue") if saw_pending_queue => {
            result.in_flight = true;
            result.in_flight_reason = Some("queued-task-interrupted".to_owned());
        }
        _ => {}
    }

    result
}

fn extract_claude_message_text(obj: &serde_json::Value) -> Option<String> {
    let content = obj.pointer("/message/content")?;
    if let Some(s) = content.as_str() {
        let trimmed = s.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    let arr = content.as_array()?;
    let mut parts = Vec::new();
    for item in arr {
        if item.get("type").and_then(|t| t.as_str()) == Some("text") {
            if let Some(text) = item.get("text").and_then(|t| t.as_str()) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed);
                }
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

fn has_claude_tool_use(obj: &serde_json::Value) -> bool {
    obj.pointer("/message/content")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .any(|item| item.get("type").and_then(|t| t.as_str()) == Some("tool_use"))
        })
        .unwrap_or(false)
}

fn has_claude_tool_result(obj: &serde_json::Value) -> bool {
    obj.pointer("/message/content")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .any(|item| item.get("type").and_then(|t| t.as_str()) == Some("tool_result"))
        })
        .unwrap_or(false)
}

fn inspect_codex_tail(path: &Path) -> TailInspection {
    let lines = read_tail_lines(path, TAIL_READ_BYTES);
    let mut result = TailInspection::default();
    let mut last_kind: Option<&'static str> = None;

    for line in &lines {
        let Ok(obj) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let entry_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let payload = obj.get("payload");
        let payload_type = payload
            .and_then(|p| p.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        if entry_type == "event_msg" {
            match payload_type {
                "user_message" => {
                    if let Some(msg) = payload
                        .and_then(|p| p.get("message"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !is_system_noise_prompt(s))
                    {
                        result.last_user_prompt = Some(msg.to_owned());
                        last_kind = Some("user");
                    }
                }
                "agent_message" => {
                    if let Some(msg) = payload
                        .and_then(|p| p.get("message"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        result.last_assistant_snippet = Some(msg.to_owned());
                        last_kind = Some("assistant-done");
                    }
                }
                "task_complete" => {
                    last_kind = Some("assistant-done");
                }
                "exec_command_begin" | "agent_reasoning" => {
                    last_kind = Some("tool-use");
                }
                _ => {}
            }
        } else if entry_type == "response_item" {
            match payload_type {
                "function_call" | "custom_tool_call" => {
                    last_kind = Some("tool-use");
                }
                "function_call_output" | "custom_tool_call_output" => {
                    last_kind = Some("tool-result");
                }
                "message" => {
                    let role = payload
                        .and_then(|p| p.get("role"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let text = payload
                        .and_then(|p| p.get("content"))
                        .and_then(|c| c.as_array())
                        .and_then(|arr| {
                            let joined: Vec<&str> = arr
                                .iter()
                                .filter_map(|item| item.get("text").and_then(|t| t.as_str()))
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .collect();
                            (!joined.is_empty()).then(|| joined.join("\n"))
                        });
                    if role == "user" {
                        if let Some(t) = text.filter(|s| !is_system_noise_prompt(s)) {
                            result.last_user_prompt = Some(t);
                            last_kind = Some("user");
                        }
                    } else if role == "assistant" {
                        if let Some(t) = text {
                            result.last_assistant_snippet = Some(t);
                            last_kind = Some("assistant-done");
                        }
                    }
                }
                _ => {}
            }
        }
    }

    match last_kind {
        Some("tool-use") => {
            result.in_flight = true;
            result.in_flight_reason = Some("tool-call-interrupted".to_owned());
        }
        Some("tool-result") => {
            result.in_flight = true;
            result.in_flight_reason = Some("awaiting-agent-continuation".to_owned());
        }
        Some("user") => {
            result.in_flight = true;
            result.in_flight_reason = Some("prompt-unanswered".to_owned());
        }
        _ => {}
    }

    result
}

async fn inspect_antigravity_tail(path: &Path) -> TailInspection {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_millis(500));
    let Ok(mut conn) = SqliteConnection::connect_with(&options).await else {
        return TailInspection::default();
    };
    let rows = sqlx::query("SELECT step_type, status FROM steps ORDER BY idx DESC LIMIT 2")
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();
    let _ = conn.close().await;

    let mut result = TailInspection::default();
    if let Some(latest) = rows.first() {
        let step_type: i64 = latest.try_get("step_type").unwrap_or(0);
        let status: i64 = latest.try_get("status").unwrap_or(0);
        // Antigravity step statuses: 3 = DONE, 5 = ERROR/CANCELLED, 6 = SKIPPED, 7 = ABORTED;
        // 1/2/4 represent pending/running/waiting mid-flight states.
        if matches!(status, 1 | 2 | 4) {
            result.in_flight = true;
            result.in_flight_reason = Some("tool-call-interrupted".to_owned());
        } else if step_type == 14 {
            result.in_flight = true;
            result.in_flight_reason = Some("prompt-unanswered".to_owned());
        }
    }
    result
}

fn is_system_noise_prompt(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.starts_with("<task-notification>")
        || trimmed.starts_with("<environment_context")
        || trimmed.starts_with("# AGENTS.md")
        || trimmed.starts_with("<SYSTEM_MESSAGE>")
}

fn parse_json_string_array(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(raw)
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .take(5)
        .collect()
}

fn truncate_snippet(value: &str, max_chars: usize) -> String {
    let collapsed = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn now_epoch_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
fn parse_iso_to_epoch(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;

    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let days = days_from_civil(year, month, day);
    let mut epoch = days * 86_400 + hour * 3_600 + minute * 60 + second.min(59);

    // Optional timezone suffix after fractional seconds
    let rest = &s[19..];
    let tz_part = if let Some(stripped) = rest.strip_prefix('.') {
        let frac_len = stripped.bytes().take_while(|b| b.is_ascii_digit()).count();
        &stripped[frac_len..]
    } else {
        rest
    };

    if tz_part.len() >= 6 && (tz_part.starts_with('+') || tz_part.starts_with('-')) {
        let sign: i64 = if tz_part.starts_with('+') { 1 } else { -1 };
        let tz_h: i64 = tz_part.get(1..3)?.parse().ok()?;
        let tz_m: i64 = tz_part.get(4..6)?.parse().ok()?;
        epoch -= sign * (tz_h * 3_600 + tz_m * 60);
    }

    Some(epoch)
}

#[cfg(test)]
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn format_epoch_utc(epoch: i64) -> String {
    let days = epoch.div_euclid(86_400);
    let secs = epoch.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs / 3_600;
    let minute = (secs % 3_600) / 60;
    let second = secs % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn parses_macos_sysctl_boottime_and_roundtrips_iso() {
        let raw = "{ sec = 1796963237, usec = 645451 } Fri Dec 11 12:27:17 2026\n";
        let epoch = parse_sysctl_boottime(raw).unwrap();
        assert_eq!(epoch, 1796963237);
        let iso = format_epoch_utc(epoch);
        assert_eq!(iso, "2026-12-11T04:27:17Z");
        assert_eq!(parse_iso_to_epoch(&iso), Some(epoch));
        assert_eq!(parse_iso_to_epoch("2026-12-11T12:27:17+08:00"), Some(epoch));
    }

    #[test]
    fn extracts_external_session_ids_for_all_three_tools() {
        assert_eq!(
            extract_external_session_id(
                "claude-code",
                "/Users/demo/.claude/projects/-tmp-app/00000001-0000-4000-8000-000000000001.jsonl"
            )
            .as_deref(),
            Some("00000001-0000-4000-8000-000000000001")
        );
        assert_eq!(
            extract_external_session_id(
                "codex",
                "/Users/demo/.codex/sessions/2026/12/10/rollout-2026-12-10T16-20-18-00000003-0000-4000-8000-000000000003.jsonl"
            )
            .as_deref(),
            Some("00000003-0000-4000-8000-000000000003")
        );
        assert_eq!(
            extract_external_session_id(
                "antigravity",
                "/Users/demo/.gemini/antigravity-cli/conversations/00000002-0000-4000-8000-000000000002.db"
            )
            .as_deref(),
            Some("00000002-0000-4000-8000-000000000002")
        );
    }

    #[test]
    fn validates_resume_cli_parts_and_blocks_injection() {
        assert_eq!(
            validated_resume_cli_parts("claude-code", Some("00000001-0000-4000-8000-000000000001"))
                .unwrap(),
            (
                "claude --resume",
                Some("00000001-0000-4000-8000-000000000001".to_owned())
            )
        );
        assert_eq!(
            validated_resume_cli_parts("codex", Some("00000003-0000-4000-8000-000000000003"))
                .unwrap(),
            (
                "codex resume",
                Some("00000003-0000-4000-8000-000000000003".to_owned())
            )
        );
        assert_eq!(
            validated_resume_cli_parts("antigravity", Some("00000002-0000-4000-8000-000000000002"))
                .unwrap(),
            (
                "agy --conversation",
                Some("00000002-0000-4000-8000-000000000002".to_owned())
            )
        );
        assert!(validated_resume_cli_parts("claude-code", Some("abc; rm -rf /")).is_err());
        assert!(validated_resume_cli_parts("unknown-tool", None).is_err());
        assert!(validated_resume_cli_parts("codex", Some("--latest")).is_err());
        assert_eq!(
            extract_trailing_uuid(&format!("中{}", "0".repeat(35))),
            None
        );
    }

    #[test]
    fn detects_interrupted_claude_and_codex_tails_and_builds_recovery_snapshot() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("debrief-recovery-test-{nonce}"));
        fs::create_dir_all(&dir).unwrap();

        let claude_path = dir.join("00000001-0000-4000-8000-000000000001.jsonl");
        fs::write(
            &claude_path,
            concat!(
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"Translate all blog posts to zh-TW\"}}\n",
                "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"stop_reason\":\"tool_use\",\"content\":[{\"type\":\"text\",\"text\":\"Translating remaining 6 articles now.\"},{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"Write\"}]}}\n",
                "{\"type\":\"queue-operation\",\"operation\":\"dequeue\",\"timestamp\":\"2026-12-11T04:25:27Z\"}\n"
            ),
        )
        .unwrap();

        let claude_tail = inspect_claude_tail(&claude_path);
        assert!(claude_tail.in_flight);
        assert_eq!(
            claude_tail.last_user_prompt.as_deref(),
            Some("Translate all blog posts to zh-TW")
        );

        let codex_path =
            dir.join("rollout-2026-12-11T04-20-00-00000003-0000-4000-8000-000000000003.jsonl");
        fs::write(
            &codex_path,
            concat!(
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Fix Safari checkout redirect bug\"}}\n",
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"function_call\",\"name\":\"shell\"}}\n"
            ),
        )
        .unwrap();
        let codex_tail = inspect_codex_tail(&codex_path);
        assert!(codex_tail.in_flight);
        assert_eq!(
            codex_tail.in_flight_reason.as_deref(),
            Some("tool-call-interrupted")
        );
        assert_eq!(
            codex_tail.last_user_prompt.as_deref(),
            Some("Fix Safari checkout redirect bug")
        );

        // End-to-end SQLite recovery snapshot check
        let db_path: PathBuf = dir.join("debrief.db");
        tauri::async_runtime::block_on(async {
            let options = SqliteConnectOptions::new()
                .filename(&db_path)
                .create_if_missing(true);
            let mut conn = SqliteConnection::connect_with(&options).await.unwrap();
            sqlx::raw_sql(include_str!("../../../core/migrations/001_initial.sql"))
                .execute(&mut conn)
                .await
                .unwrap();
            sqlx::query("INSERT INTO projects (id, path, name, pinned, hidden) VALUES (1, '/tmp/alpha', 'Alpha', 0, 0), (2, '/tmp/beta', 'Beta', 0, 0)")
                .execute(&mut conn)
                .await
                .unwrap();
            sqlx::query("INSERT INTO sessions (id, project_id, tool, source_path, started_at, ended_at, git_branch) VALUES (10, 1, 'claude-code', ?, '2026-12-11T04:00:00Z', '2026-12-11T04:25:27Z', 'feat/i18n'), (11, 2, 'codex', ?, '2026-12-11T04:10:00Z', '2026-12-11T04:26:50Z', 'main')")
                .bind(claude_path.to_str().unwrap())
                .bind(codex_path.to_str().unwrap())
                .execute(&mut conn)
                .await
                .unwrap();
            sqlx::query("INSERT INTO live_status (project_id, pid, tool, detected_at) VALUES (2, 9999, 'codex', '2026-12-11T04:30:00Z')")
                .execute(&mut conn)
                .await
                .unwrap();
            conn.close().await.unwrap();

            let boot_epoch = parse_iso_to_epoch("2026-12-11T04:27:17Z").unwrap();
            let now_epoch = parse_iso_to_epoch("2026-12-11T05:00:00Z").unwrap();
            let snapshot = load_recovery_snapshot_at(&db_path, Some(boot_epoch), now_epoch, 120)
                .await
                .unwrap();

            assert_eq!(snapshot.items.len(), 2);
            // Alpha (not running) should rank first as pre-reboot
            assert_eq!(snapshot.items[0].project_name, "Alpha");
            assert_eq!(snapshot.items[0].signal, "pre-reboot");
            assert_eq!(snapshot.items[0].seconds_before_boot, Some(110));
            assert_eq!(
                snapshot.items[0].external_session_id.as_deref(),
                Some("00000001-0000-4000-8000-000000000001")
            );
            // Beta (already live) should be marked restarted
            assert_eq!(snapshot.items[1].project_name, "Beta");
            assert_eq!(snapshot.items[1].signal, "restarted");
            assert_eq!(snapshot.items[1].live_pid, Some(9999));

            let sibling = dir.join("00000004-0000-4000-8000-000000000004.jsonl");
            fs::copy(&codex_path, &sibling).unwrap();
            let mut writer =
                SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(&db_path))
                    .await
                    .unwrap();
            sqlx::query("INSERT INTO sessions (id, project_id, tool, source_path, started_at, ended_at) VALUES (12, 2, 'codex', ?, '2026-12-11T04:10:00Z', '2026-12-11T04:26:25.100Z'), (13, 2, 'codex', '/tmp/other.jsonl', '2026-12-11T04:31:00Z', '2026-12-11T04:57:30Z')")
                .bind(sibling.to_str().unwrap())
                .execute(&mut writer).await.unwrap();
            writer.close().await.unwrap();
            let multiple = load_recovery_snapshot_at(&db_path, Some(boot_epoch), now_epoch, 120)
                .await
                .unwrap();
            assert_eq!(
                multiple
                    .items
                    .iter()
                    .map(|item| item.session_id)
                    .collect::<Vec<_>>(),
                vec![11, 12, 10]
            );
            assert!(multiple
                .items
                .iter()
                .all(|item| item.signal == "pre-reboot"));
            let without_boot = load_recovery_snapshot_at(&db_path, None, now_epoch, 120)
                .await
                .unwrap();
            assert_eq!(without_boot.items.len(), 1);
            assert_eq!(without_boot.items[0].signal, "in-flight");
        });

        let _ = fs::remove_dir_all(dir);
    }
}
