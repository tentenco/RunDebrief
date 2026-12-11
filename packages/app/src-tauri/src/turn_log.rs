mod antigravity;
mod cursor;

use reqwest::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::Connection;
use std::borrow::Cow;
use std::collections::{BTreeMap, VecDeque};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::Duration;

const DEFAULT_TURN_LIMIT: usize = 20;
const MAX_TURN_LIMIT: usize = 20;
const TURN_LOG_BUF_CAPACITY: usize = 256 * 1024;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SKIPPED_HEADER_BYTES: usize = 16 * 1024;
const MAX_ACCEPTED_TURN_BYTES: usize = 2 * 1024 * 1024;
const MAX_TIMESTAMP_BYTES: usize = 128;
const MAX_RETURNED_PAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_RECONCILIATION_TURNS: usize = 512;
const MAX_RECONCILIATION_BYTES: usize = 16 * 1024 * 1024;
const CLAUDE_MEM_ORIGIN: &str = "http://127.0.0.1:37701";
const CLAUDE_MEM_PAGE_SIZE: usize = 100;
const MAX_CLAUDE_MEM_PAGES: usize = 5;
const MAX_CLAUDE_MEM_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_CLAUDE_MEM_AGGREGATE_BYTES: usize = 2 * 1024 * 1024;
const CLAUDE_MEM_CONNECT_TIMEOUT: Duration = Duration::from_millis(150);
const CLAUDE_MEM_REQUEST_TIMEOUT: Duration = Duration::from_millis(500);
const CLAUDE_MEM_TOTAL_TIMEOUT: Duration = Duration::from_millis(1_500);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTurnLogPage {
    inputs_only: bool,
    parent_session_id: Option<i64>,
    session_id: i64,
    turns: Vec<SessionTurn>,
    total_turns: u64,
    has_earlier: bool,
    skipped_lines: u64,
    limit: usize,
    next_cursor: Option<String>,
    first_cursor: Option<String>,
    source_revision: Option<String>,
    returned_bytes: usize,
    read_bytes: u64,
    continuation_unavailable: bool,
}

impl SessionTurnLogPage {
    pub fn into_inputs_only(mut self) -> Self {
        self.inputs_only = true;
        for turn in &mut self.turns {
            turn.assistant_response = None;
        }
        self.returned_bytes = self
            .turns
            .iter()
            .map(|turn| turn.user_prompt.len() + turn.timestamp.as_ref().map_or(0, String::len))
            .sum();
        self
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionTurn {
    ordinal: u64,
    timestamp: Option<String>,
    prompt_source: PromptSource,
    user_prompt: String,
    assistant_response: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, std::hash::Hash, Serialize)]
#[serde(rename_all = "kebab-case")]
enum PromptSource {
    User,
    System,
    Unconfirmed,
}

struct ParsedTurnLog {
    inputs_only: bool,
    session_id: i64,
    turns: VecDeque<StoredTurn>,
    total_turns: u64,
    skipped_lines: u64,
    hybrid_eligible: bool,
    boundaries: Option<Vec<cursor::TurnBoundary>>,
}

#[derive(Debug, Deserialize)]
struct ClaudeMemVersion {
    version: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeMemPromptPage {
    items: Vec<ClaudeMemPromptItem>,
    has_more: bool,
    offset: usize,
    limit: usize,
}

#[derive(Debug, Deserialize)]
struct ClaudeMemPromptItem {
    content_session_id: String,
    platform_source: String,
    prompt_number: u64,
    prompt_text: String,
    created_at_epoch: i64,
}

#[derive(Debug)]
struct PreferredPrompt {
    prompt_number: u64,
    prompt_text: String,
    created_at_epoch: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SessionTool {
    ClaudeCode,
    Codex,
    Antigravity,
}

#[derive(Debug, Eq, PartialEq)]
pub enum TurnLogError {
    DatabaseUnavailable,
    SessionNotFound,
    SourceUnavailable,
    SourceOutsideAllowedRoot,
    UnsupportedTool,
    ReadFailed,
    AcceptedTurnTooLarge,
    PageTooLarge,
    WorkerFailed,
    StaleCursor,
    PageBudgetExceeded,
    PageBusy,
}

impl TurnLogError {
    pub fn category(&self) -> &'static str {
        match self {
            Self::DatabaseUnavailable => "database_unavailable",
            Self::SessionNotFound => "session_not_found",
            Self::SourceUnavailable => "source_unavailable",
            Self::SourceOutsideAllowedRoot => "source_outside_allowed_root",
            Self::UnsupportedTool => "unsupported_tool",
            Self::ReadFailed => "read_failed",
            Self::AcceptedTurnTooLarge => "accepted_turn_too_large",
            Self::PageTooLarge => "page_too_large",
            Self::WorkerFailed => "worker_failed",
            Self::StaleCursor => "stale_cursor",
            Self::PageBudgetExceeded => "page_budget_exceeded",
            Self::PageBusy => "page_busy",
        }
    }

    pub fn user_message(&self) -> &'static str {
        match self {
            Self::SessionNotFound => "找不到這個 session 的原始紀錄。",
            Self::StaleCursor => "原始紀錄已變更，請重新載入最新對話。",
            Self::PageBudgetExceeded | Self::PageBusy => "無法在安全限制內載入較早對話。",
            Self::AcceptedTurnTooLarge | Self::PageTooLarge => {
                "這個 session 的原始訊息過大，無法在安全限制內完整顯示。"
            }
            Self::SourceOutsideAllowedRoot | Self::UnsupportedTool => {
                "這個 session 的原始紀錄位置不在允許範圍內。"
            }
            Self::DatabaseUnavailable
            | Self::SourceUnavailable
            | Self::ReadFailed
            | Self::WorkerFailed => "無法讀取這個 session 的原始紀錄。",
        }
    }
}

pub async fn load_session_turn_log(
    database_path: &Path,
    home_directory: &Path,
    session_id: i64,
    requested_limit: Option<u32>,
    inputs_only: bool,
) -> Result<SessionTurnLogPage, TurnLogError> {
    if session_id <= 0 {
        return Err(TurnLogError::SessionNotFound);
    }
    let (tool, source_path) = query_session_source(database_path, session_id).await?;
    let source_mapping = source_path.clone();
    let source_path = validate_source_path(home_directory, tool, &source_path)?;
    let limit = requested_limit
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_TURN_LIMIT)
        .clamp(1, MAX_TURN_LIMIT);
    if tool == SessionTool::Antigravity {
        let page =
            antigravity::load_mode(&source_path, session_id, limit, None, inputs_only).await?;
        let (after_tool, after_source) = query_session_source(database_path, session_id).await?;
        if after_tool != tool
            || after_source != source_mapping
            || validate_source_path(home_directory, after_tool, &after_source)? != source_path
        {
            return Err(TurnLogError::StaleCursor);
        }
        antigravity::validate(&page, &source_path)?;
        return Ok(page);
    }
    let content_session_id = if inputs_only {
        None
    } else {
        content_session_id_from_source(tool, &source_path)
    };
    let reconciliation_byte_cap = if content_session_id.is_some() {
        Some(MAX_RECONCILIATION_BYTES)
    } else {
        None
    };

    let expected_path = source_path.clone();
    let raw_turn_log = tauri::async_runtime::spawn_blocking(move || {
        cursor::read_initial_mode(
            &source_path,
            tool,
            session_id,
            limit,
            reconciliation_byte_cap,
            inputs_only,
        )
    });
    let preferred_prompts = match content_session_id {
        Some(content_session_id) => fetch_claude_mem_prompts(tool, &content_session_id).await,
        None => None,
    };
    let (parsed, fingerprint) = raw_turn_log
        .await
        .map_err(|_| TurnLogError::WorkerFailed)??;
    let (current_tool, current_source) = query_session_source(database_path, session_id).await?;
    let canonical = validate_source_path(home_directory, current_tool, &current_source)?;
    if tool != current_tool || canonical != expected_path || current_source != source_mapping {
        return Err(TurnLogError::StaleCursor);
    }
    let mut page = cursor::finish_initial(
        parsed,
        tool,
        canonical.clone(),
        source_mapping,
        fingerprint,
        limit,
        preferred_prompts.as_deref(),
    )?;
    if inputs_only && tool == SessionTool::Codex {
        page.parent_session_id =
            query_parent_session(database_path, home_directory, session_id, &canonical).await;
    }
    Ok(page)
}

async fn query_parent_session(
    database_path: &Path,
    home_directory: &Path,
    session_id: i64,
    source: &Path,
) -> Option<i64> {
    let file = File::open(source).ok()?;
    let mut header = String::new();
    BufReader::new(std::io::Read::take(file, 64 * 1024))
        .read_line(&mut header)
        .ok()?;
    let value: Value = serde_json::from_str(&header).ok()?;
    if value["type"] != "session_meta" {
        return None;
    }
    let metadata = &value["payload"];
    let current = content_session_id_from_source(SessionTool::Codex, source)?;
    if metadata["id"].as_str()? != current {
        return None;
    }
    let parent = metadata["parent_thread_id"]
        .as_str()
        .or_else(|| metadata["source"]["subagent"]["thread_spawn"]["parent_thread_id"].as_str())
        .filter(|parent| is_uuid(parent) && *parent != current)?;
    let options = SqliteConnectOptions::new()
        .filename(database_path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(2));
    let mut connection = SqliteConnection::connect_with(&options).await.ok()?;
    let candidates = sqlx::query_as::<_, (i64, String)>("SELECT parent.id, parent.source_path FROM sessions child JOIN sessions parent ON parent.project_id = child.project_id WHERE child.id = ? AND parent.tool = 'codex' AND parent.id != child.id AND parent.source_path LIKE ? LIMIT 2")
        .bind(session_id).bind(format!("%/rollout-%-{parent}.jsonl")).fetch_all(&mut connection).await.ok();
    let _ = connection.close().await;
    let candidates = candidates?;
    if candidates.len() != 1 {
        return None;
    }
    let (id, mapping) = &candidates[0];
    let canonical =
        validate_source_path(home_directory, SessionTool::Codex, Path::new(mapping)).ok()?;
    (content_session_id_from_source(SessionTool::Codex, &canonical).as_deref() == Some(parent))
        .then_some(*id)
}

pub async fn load_earlier_session_turn_log(
    database_path: &Path,
    home_directory: &Path,
    session_id: i64,
    cursor_token: String,
) -> Result<SessionTurnLogPage, TurnLogError> {
    let (tool, source) = query_session_source(database_path, session_id)
        .await
        .map_err(|_| TurnLogError::StaleCursor)?;
    let canonical = validate_source_path(home_directory, tool, &source)
        .map_err(|_| TurnLogError::StaleCursor)?;
    let result_path = canonical.clone();
    let result_mapping = source.clone();
    let page = if tool == SessionTool::Antigravity {
        antigravity::load(
            &canonical,
            session_id,
            DEFAULT_TURN_LIMIT,
            Some(&cursor_token),
        )
        .await?
    } else {
        tauri::async_runtime::spawn_blocking(move || {
            cursor::read_earlier(session_id, tool, &canonical, &source, &cursor_token)
        })
        .await
        .map_err(|_| TurnLogError::WorkerFailed)??
    };
    let (after_tool, after_source) = query_session_source(database_path, session_id)
        .await
        .map_err(|_| TurnLogError::StaleCursor)?;
    let after_path = validate_source_path(home_directory, after_tool, &after_source)
        .map_err(|_| TurnLogError::StaleCursor)?;
    if after_tool != tool || after_path != result_path || after_source != result_mapping {
        return Err(TurnLogError::StaleCursor);
    }
    if tool == SessionTool::Antigravity {
        antigravity::validate(&page, &after_path)?;
    } else {
        cursor::validate_page_revision(&page, &after_path)?;
    }
    Ok(page)
}

async fn query_session_source(
    database_path: &Path,
    session_id: i64,
) -> Result<(SessionTool, PathBuf), TurnLogError> {
    if !database_path.is_file() {
        return Err(TurnLogError::DatabaseUnavailable);
    }
    let options = SqliteConnectOptions::new()
        .filename(database_path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(2));
    let mut connection = SqliteConnection::connect_with(&options)
        .await
        .map_err(|_| TurnLogError::DatabaseUnavailable)?;
    let row = sqlx::query_as::<_, (Option<String>, Option<String>)>(
        "SELECT tool, source_path FROM sessions WHERE id = ?",
    )
    .bind(session_id)
    .fetch_optional(&mut connection)
    .await
    .map_err(|_| TurnLogError::DatabaseUnavailable)?;
    connection
        .close()
        .await
        .map_err(|_| TurnLogError::DatabaseUnavailable)?;

    let (tool, source_path) = row.ok_or(TurnLogError::SessionNotFound)?;
    let tool = match tool.as_deref() {
        Some("claude-code") => SessionTool::ClaudeCode,
        Some("codex") => SessionTool::Codex,
        Some("antigravity") => SessionTool::Antigravity,
        _ => return Err(TurnLogError::UnsupportedTool),
    };
    let source_path = source_path
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .ok_or(TurnLogError::SourceUnavailable)?;
    Ok((tool, source_path))
}

fn validate_source_path(
    home_directory: &Path,
    tool: SessionTool,
    source_path: &Path,
) -> Result<PathBuf, TurnLogError> {
    let extension = if tool == SessionTool::Antigravity {
        "db"
    } else {
        "jsonl"
    };
    if !source_path.is_absolute() || source_path.extension() != Some(OsStr::new(extension)) {
        return Err(TurnLogError::SourceOutsideAllowedRoot);
    }
    let root = match tool {
        SessionTool::ClaudeCode => home_directory.join(".claude").join("projects"),
        SessionTool::Codex => home_directory.join(".codex").join("sessions"),
        SessionTool::Antigravity => home_directory
            .join(".gemini")
            .join("antigravity-cli")
            .join("conversations"),
    };
    let canonical_root = fs::canonicalize(root).map_err(|_| TurnLogError::SourceUnavailable)?;
    let canonical_source =
        fs::canonicalize(source_path).map_err(|_| TurnLogError::SourceUnavailable)?;
    if !canonical_source.starts_with(&canonical_root) || !canonical_source.is_file() {
        return Err(TurnLogError::SourceOutsideAllowedRoot);
    }
    Ok(canonical_source)
}

fn content_session_id_from_source(tool: SessionTool, source_path: &Path) -> Option<String> {
    let stem = source_path.file_stem()?.to_str()?;
    let candidate = match tool {
        SessionTool::Antigravity => return None,
        SessionTool::ClaudeCode => stem,
        SessionTool::Codex => {
            let remainder = stem.strip_prefix("rollout-")?;
            if remainder.len() != 19 + 1 + 36 {
                return None;
            }
            let (timestamp, suffix) = remainder.split_at(19);
            if !is_codex_filename_timestamp(timestamp) {
                return None;
            }
            suffix.strip_prefix('-')?
        }
    };
    is_uuid(candidate).then(|| candidate.to_ascii_lowercase())
}

fn is_uuid(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    value.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            byte.is_ascii_hexdigit()
        }
    })
}

fn is_codex_filename_timestamp(value: &str) -> bool {
    if value.len() != 19 {
        return false;
    }
    value.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 4 | 7 | 13 | 16) {
            byte == b'-'
        } else if index == 10 {
            byte == b'T'
        } else {
            byte.is_ascii_digit()
        }
    })
}

fn claude_mem_platform(tool: SessionTool) -> &'static str {
    match tool {
        SessionTool::ClaudeCode => "claude",
        SessionTool::Codex => "codex",
        SessionTool::Antigravity => "antigravity",
    }
}

async fn fetch_claude_mem_prompts(
    tool: SessionTool,
    content_session_id: &str,
) -> Option<Vec<PreferredPrompt>> {
    tokio::time::timeout(
        CLAUDE_MEM_TOTAL_TIMEOUT,
        fetch_claude_mem_prompts_at(CLAUDE_MEM_ORIGIN, tool, content_session_id),
    )
    .await
    .ok()
    .flatten()
}

async fn fetch_claude_mem_prompts_at(
    origin: &str,
    tool: SessionTool,
    content_session_id: &str,
) -> Option<Vec<PreferredPrompt>> {
    let client = Client::builder()
        .connect_timeout(CLAUDE_MEM_CONNECT_TIMEOUT)
        .timeout(CLAUDE_MEM_REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .ok()?;
    let mut aggregate_bytes = 0_usize;
    let version_response = client
        .get(format!("{origin}/api/version"))
        .send()
        .await
        .ok()?;
    let version_body = read_bounded_response(version_response).await?;
    aggregate_bytes = aggregate_bytes.checked_add(version_body.len())?;
    if aggregate_bytes > MAX_CLAUDE_MEM_AGGREGATE_BYTES {
        return None;
    }
    let version: ClaudeMemVersion = serde_json::from_slice(&version_body).ok()?;
    if !is_compatible_claude_mem_version(&version.version) {
        return None;
    }

    let platform_source = claude_mem_platform(tool);
    let mut offset = 0_usize;
    let mut prompts = BTreeMap::<u64, PreferredPrompt>::new();
    for _ in 0..MAX_CLAUDE_MEM_PAGES {
        let response = client
            .get(format!("{origin}/api/prompts"))
            .query(&[
                ("offset", offset.to_string()),
                ("limit", CLAUDE_MEM_PAGE_SIZE.to_string()),
                ("platformSource", platform_source.to_owned()),
            ])
            .send()
            .await
            .ok()?;
        let body = read_bounded_response(response).await?;
        aggregate_bytes = aggregate_bytes.checked_add(body.len())?;
        if aggregate_bytes > MAX_CLAUDE_MEM_AGGREGATE_BYTES {
            return None;
        }
        let page: ClaudeMemPromptPage = serde_json::from_slice(&body).ok()?;
        if page.offset != offset
            || page.limit != CLAUDE_MEM_PAGE_SIZE
            || page.items.len() > CLAUDE_MEM_PAGE_SIZE
        {
            return None;
        }
        for item in page.items {
            if item.content_session_id != content_session_id {
                continue;
            }
            if item.platform_source != platform_source
                || item.prompt_number == 0
                || item.prompt_text.trim().is_empty()
                || item.prompt_text.len() > MAX_ACCEPTED_TURN_BYTES
                || prompts.contains_key(&item.prompt_number)
            {
                return None;
            }
            prompts.insert(
                item.prompt_number,
                PreferredPrompt {
                    prompt_number: item.prompt_number,
                    prompt_text: item.prompt_text,
                    created_at_epoch: item.created_at_epoch,
                },
            );
        }
        if prompts.contains_key(&1) {
            return complete_prompt_run(prompts);
        }
        if !page.has_more {
            return None;
        }
        offset = offset.checked_add(CLAUDE_MEM_PAGE_SIZE)?;
    }
    None
}

async fn read_bounded_response(mut response: Response) -> Option<Vec<u8>> {
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|length| length > MAX_CLAUDE_MEM_RESPONSE_BYTES as u64)
    {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len().saturating_add(chunk.len()) > MAX_CLAUDE_MEM_RESPONSE_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}

fn is_compatible_claude_mem_version(version: &str) -> bool {
    let mut parts = version.split('.');
    matches!(
        (
            parts.next().and_then(|value| value.parse::<u64>().ok()),
            parts.next().and_then(|value| value.parse::<u64>().ok()),
            parts.next().and_then(|value| value.parse::<u64>().ok()),
            parts.next(),
        ),
        (Some(13), Some(12), Some(_), None)
    )
}

fn complete_prompt_run(prompts: BTreeMap<u64, PreferredPrompt>) -> Option<Vec<PreferredPrompt>> {
    if prompts.is_empty() {
        return None;
    }
    let ordered = prompts.into_values().collect::<Vec<_>>();
    if ordered
        .iter()
        .enumerate()
        .any(|(index, prompt)| prompt.prompt_number != index as u64 + 1)
        || ordered
            .windows(2)
            .any(|pair| pair[0].created_at_epoch > pair[1].created_at_epoch)
    {
        return None;
    }
    Some(ordered)
}

#[cfg(test)]
fn parse_turn_log<R: BufRead>(
    reader: R,
    tool: SessionTool,
    session_id: i64,
    limit: usize,
) -> Result<SessionTurnLogPage, TurnLogError> {
    let parsed = parse_raw_turn_log(reader, tool, session_id, limit, None)?;
    project_turn_log(parsed, limit, None)
}

fn parse_raw_turn_log<R: BufRead>(
    reader: R,
    tool: SessionTool,
    session_id: i64,
    fallback_limit: usize,
    reconciliation_byte_cap: Option<usize>,
) -> Result<ParsedTurnLog, TurnLogError> {
    parse_raw_turn_log_mode(
        reader,
        tool,
        session_id,
        fallback_limit,
        reconciliation_byte_cap,
        false,
    )
}

fn parse_raw_turn_log_mode<R: BufRead>(
    mut reader: R,
    tool: SessionTool,
    session_id: i64,
    fallback_limit: usize,
    reconciliation_byte_cap: Option<usize>,
    inputs_only: bool,
) -> Result<ParsedTurnLog, TurnLogError> {
    let mut turns = VecDeque::with_capacity(fallback_limit);
    let mut pending: Option<PendingTurn> = None;
    let mut total_turns = 0_u64;
    let mut skipped_lines = 0_u64;
    let mut hybrid_eligible = reconciliation_byte_cap.is_some();
    let mut reconciliation_bytes = 0_usize;
    let mut boundaries = Some(Vec::new());
    let mut pending_start = 0_u64;
    let mut pending_input_end = 0_u64;
    let mut pending_recovered = false;
    let mut source_end = 0_u64;
    let mut skipped_user_start = None;
    let mut retain_completed = |completed: PendingTurn,
                                start: u64,
                                end: u64,
                                input_end: u64,
                                recovered: bool| {
        let mut completed = completed.finish();
        if inputs_only && completed.prompt_source == PromptSource::System {
            return;
        }
        total_turns += 1;
        completed.ordinal = total_turns;
        if inputs_only {
            cursor::record_input_boundary(&mut boundaries, start, input_end, &completed, recovered);
        } else {
            cursor::record_boundary(&mut boundaries, start, end, &completed);
        }
        retain_parsed_turn(
            &mut turns,
            completed,
            fallback_limit,
            reconciliation_byte_cap,
            &mut hybrid_eligible,
            &mut reconciliation_bytes,
        );
    };

    stream_bounded_lines(&mut reader, |line, start, end, oversized_codex_user| {
        source_end = end;
        let recovery_start = skipped_user_start.take();
        let Some(line) = line else {
            if !inputs_only || oversized_codex_user {
                skipped_lines += 1;
            }
            if tool == SessionTool::Codex && oversized_codex_user {
                // A structurally identified user boundary ends the previous action
                // span even when the next event cannot recover the missing input.
                if let Some(completed) = pending.take() {
                    retain_completed(
                        completed,
                        pending_start,
                        start,
                        pending_input_end,
                        pending_recovered,
                    );
                }
                skipped_user_start = Some(start);
            }
            return Ok(());
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            return Ok(());
        }
        if inputs_only {
            match fast_parse_inputs_only_line(
                line,
                tool,
                pending.is_some() || recovery_start.is_some(),
            ) {
                FastInputsLine::Ignored => return Ok(()),
                FastInputsLine::InvalidJson => {
                    skipped_lines += 1;
                    return Ok(());
                }
                FastInputsLine::Accepted(message) => {
                    if let Some(completed) = pending.take() {
                        retain_completed(
                            completed,
                            pending_start,
                            start,
                            pending_input_end,
                            pending_recovered,
                        );
                    }
                    pending_start = start;
                    pending_input_end = end;
                    pending_recovered = false;
                    pending = Some(PendingTurn::new(
                        0,
                        message.timestamp,
                        message.text,
                        message.prompt_source,
                    ));
                    return Ok(());
                }
                FastInputsLine::Fallback => {}
            }
        }
        let value: Value = match serde_json::from_slice(line) {
            Ok(value) => value,
            Err(_) => {
                skipped_lines += 1;
                return Ok(());
            }
        };
        if matches!(tool, SessionTool::Codex) {
            if let Some(turn) = pending.as_mut() {
                if codex_confirms_pending_input(&value, turn) {
                    turn.prompt_source = PromptSource::User;
                }
            }
        }
        if tool == SessionTool::ClaudeCode {
            if let (Some(turn), Some(delivery)) = (pending.as_mut(), claude_queued_delivery(&value))
            {
                if turn.claude_queued && turn.user_prompt == delivery.text {
                    turn.prompt_source = PromptSource::User;
                    return Ok(());
                }
            }
        }
        let recovered = if tool == SessionTool::Codex && recovery_start.is_some() {
            recovered_codex_input(&value)
        } else {
            None
        };
        let message_start = if recovered.is_some() {
            recovery_start.unwrap()
        } else {
            start
        };
        let recovered_input = recovered.is_some();
        let Some(message) = recovered.or_else(|| {
            if inputs_only {
                let role = match tool {
                    SessionTool::ClaudeCode => {
                        value.get("message").and_then(|message| message.get("role"))
                    }
                    _ => value.get("payload").and_then(|payload| payload.get("role")),
                };
                let claude_input_event = tool == SessionTool::ClaudeCode
                    && matches!(
                        value.get("type").and_then(Value::as_str),
                        Some("queue-operation" | "attachment")
                    );
                if role.and_then(Value::as_str) != Some("user") && !claude_input_event {
                    return None;
                }
            }
            accepted_message(&value, tool)
        }) else {
            return Ok(());
        };
        match message.role {
            MessageRole::User => {
                if let Some(completed) = pending.take() {
                    retain_completed(
                        completed,
                        pending_start,
                        start,
                        pending_input_end,
                        pending_recovered,
                    );
                }
                pending_start = if inputs_only && recovered_input {
                    start
                } else {
                    message_start
                };
                pending_input_end = end;
                pending_recovered = recovered_input;
                let mut turn =
                    PendingTurn::new(0, message.timestamp, message.text, message.prompt_source);
                turn.claude_queued = tool == SessionTool::ClaudeCode
                    && value.get("type").and_then(Value::as_str) == Some("queue-operation");
                if tool == SessionTool::Codex && !turn.oversized {
                    // Keep only the current text-only input's exact block sequence.
                    // Image wrappers and malformed blocks cannot establish authorship.
                    turn.codex_text_parts = value
                        .get("payload")
                        .and_then(|payload| payload.get("content"))
                        .and_then(|content| exact_text_parts(content, "input_text"))
                        .map(|parts| parts.into_iter().map(str::to_owned).collect());
                }
                pending = Some(turn);
            }
            MessageRole::Assistant => {
                if let Some(turn) = pending.as_mut() {
                    turn.push_assistant(message.text);
                }
            }
        }
        Ok(())
    })
    .map_err(|_| TurnLogError::ReadFailed)?;

    if let Some(completed) = pending {
        retain_completed(
            completed,
            pending_start,
            source_end,
            pending_input_end,
            pending_recovered,
        );
    }
    Ok(ParsedTurnLog {
        inputs_only,
        session_id,
        turns,
        total_turns,
        skipped_lines,
        hybrid_eligible,
        boundaries,
    })
}

fn project_turn_log(
    parsed: ParsedTurnLog,
    limit: usize,
    preferred_prompts: Option<&[PreferredPrompt]>,
) -> Result<SessionTurnLogPage, TurnLogError> {
    let ParsedTurnLog {
        inputs_only,
        session_id,
        turns,
        total_turns,
        skipped_lines,
        hybrid_eligible,
        ..
    } = parsed;
    let matched_indices = preferred_prompts
        .filter(|_| hybrid_eligible && total_turns == turns.len() as u64)
        .and_then(|prompts| unique_exact_subsequence(&turns, prompts));
    let (turns, projected_total) =
        if let (Some(prompts), Some(indices)) = (preferred_prompts, matched_indices) {
            let index_to_prompt = indices.into_iter().zip(prompts).collect::<BTreeMap<_, _>>();
            let matched = turns
                .into_iter()
                .enumerate()
                .filter_map(|(index, mut turn)| {
                    let prompt = index_to_prompt.get(&index)?;
                    turn.ordinal = prompt.prompt_number;
                    turn.user_prompt.clone_from(&prompt.prompt_text);
                    turn.prompt_source = PromptSource::User;
                    Some(turn)
                })
                .collect::<VecDeque<_>>();
            let total = matched.len() as u64;
            (matched, total)
        } else {
            (turns, total_turns)
        };
    let mut turns = turns;
    while turns.len() > limit {
        turns.pop_front();
    }
    if turns.iter().any(|turn| turn.oversized) {
        return Err(TurnLogError::AcceptedTurnTooLarge);
    }
    let mut page_bytes = turns.iter().map(StoredTurn::retained_bytes).sum::<usize>();
    while page_bytes > MAX_RETURNED_PAGE_BYTES && turns.len() > 1 {
        page_bytes -= turns.pop_front().unwrap().retained_bytes();
    }
    if page_bytes > MAX_RETURNED_PAGE_BYTES {
        return Err(TurnLogError::PageTooLarge);
    }
    let turns = turns
        .into_iter()
        .map(StoredTurn::into_session_turn)
        .collect::<Vec<_>>();
    Ok(SessionTurnLogPage {
        inputs_only,
        parent_session_id: None,
        session_id,
        has_earlier: projected_total > turns.len() as u64,
        turns,
        total_turns: projected_total,
        skipped_lines,
        limit,
        next_cursor: None,
        first_cursor: None,
        source_revision: None,
        returned_bytes: page_bytes,
        read_bytes: 0,
        continuation_unavailable: false,
    })
}

fn unique_exact_subsequence(
    turns: &VecDeque<StoredTurn>,
    prompts: &[PreferredPrompt],
) -> Option<Vec<usize>> {
    if prompts.is_empty() || prompts.len() > turns.len() {
        return None;
    }
    let mut left = Vec::with_capacity(prompts.len());
    let mut cursor = 0_usize;
    for prompt in prompts {
        let index =
            (cursor..turns.len()).find(|index| turns[*index].user_prompt == prompt.prompt_text)?;
        left.push(index);
        cursor = index + 1;
    }

    let mut right = vec![0_usize; prompts.len()];
    let mut end = turns.len();
    for prompt_index in (0..prompts.len()).rev() {
        let index = (0..end)
            .rev()
            .find(|index| turns[*index].user_prompt == prompts[prompt_index].prompt_text)?;
        right[prompt_index] = index;
        end = index;
    }
    (left == right && left.last().copied() == Some(turns.len() - 1)).then_some(left)
}

fn retain_parsed_turn(
    turns: &mut VecDeque<StoredTurn>,
    turn: StoredTurn,
    fallback_limit: usize,
    reconciliation_byte_cap: Option<usize>,
    hybrid_eligible: &mut bool,
    reconciliation_bytes: &mut usize,
) {
    if *hybrid_eligible {
        let turn_bytes = turn.retained_bytes();
        let cap = reconciliation_byte_cap.unwrap_or(0);
        if turn.oversized
            || turns.len() >= MAX_RECONCILIATION_TURNS
            || reconciliation_bytes.saturating_add(turn_bytes) > cap
        {
            *hybrid_eligible = false;
            *reconciliation_bytes = 0;
            retain_recent_turn(turns, turn, fallback_limit);
        } else {
            *reconciliation_bytes += turn_bytes;
            turns.push_back(turn);
        }
    } else {
        retain_recent_turn(turns, turn, fallback_limit);
    }
}

fn retain_recent_turn(turns: &mut VecDeque<StoredTurn>, turn: StoredTurn, limit: usize) {
    turns.push_back(turn);
    while turns.len() > limit {
        turns.pop_front();
    }
}

struct AcceptedMessage {
    role: MessageRole,
    timestamp: Option<String>,
    text: String,
    prompt_source: PromptSource,
}

enum MessageRole {
    User,
    Assistant,
}

fn accepted_message(value: &Value, tool: SessionTool) -> Option<AcceptedMessage> {
    match tool {
        SessionTool::ClaudeCode => accepted_claude_message(value),
        SessionTool::Codex => accepted_codex_message(value),
        SessionTool::Antigravity => None,
    }
}

fn accepted_claude_message(value: &Value) -> Option<AcceptedMessage> {
    let object = value.as_object()?;
    if object.get("isMeta").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    if object.get("type")?.as_str()? == "queue-operation" {
        if object.get("operation")?.as_str()? != "enqueue" {
            return None;
        }
        let text = text_from_content(
            object.get("content")?,
            |kind| matches!(kind, "text" | "input_text"),
            true,
        )?;
        if complete_envelope(&text, "task-notification") {
            return None;
        }
        return Some(AcceptedMessage {
            role: MessageRole::User,
            timestamp: bounded_timestamp(object.get("timestamp")),
            text,
            prompt_source: PromptSource::Unconfirmed,
        });
    }
    if object.get("type")?.as_str()? == "attachment" {
        return claude_queued_delivery(value);
    }
    let role = match object.get("type")?.as_str()? {
        "user" => MessageRole::User,
        "assistant" => MessageRole::Assistant,
        _ => return None,
    };
    let message = object.get("message")?.as_object()?;
    let message_role = message.get("role").and_then(Value::as_str)?;
    if !matches!(
        (&role, message_role),
        (MessageRole::User, "user") | (MessageRole::Assistant, "assistant")
    ) {
        return None;
    }
    let mut text = text_from_content(
        message.get("content")?,
        |block_type| block_type == "text",
        matches!(role, MessageRole::User),
    )?;
    if matches!(role, MessageRole::User) {
        if let Some(arguments) = claude_command_arguments(&text) {
            text = arguments;
        } else if is_claude_command_noise(&text) {
            return None;
        }
    }
    let prompt_source = if object.get("isCompactSummary").and_then(Value::as_bool) == Some(true)
        || complete_envelope(&text, "task-notification")
    {
        PromptSource::System
    } else {
        PromptSource::User
    };
    Some(AcceptedMessage {
        role,
        timestamp: bounded_timestamp(object.get("timestamp")),
        text,
        prompt_source,
    })
}

fn claude_queued_delivery(value: &Value) -> Option<AcceptedMessage> {
    if value.get("isMeta").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    if value.get("type")?.as_str()? != "attachment" {
        return None;
    }
    let attachment = value.get("attachment")?;
    if attachment.get("type")?.as_str()? != "queued_command"
        || attachment.get("humanTurn").and_then(Value::as_bool) != Some(true)
    {
        return None;
    }
    if attachment
        .get("origin")
        .and_then(|origin| origin.get("kind"))
        .and_then(Value::as_str)
        .is_some_and(|kind| kind != "human")
    {
        return None;
    }
    let text = text_from_content(
        attachment.get("prompt")?,
        |kind| matches!(kind, "text" | "input_text"),
        true,
    )?;
    Some(AcceptedMessage {
        role: MessageRole::User,
        timestamp: bounded_timestamp(
            value
                .get("timestamp")
                .or_else(|| attachment.get("timestamp")),
        ),
        text,
        prompt_source: PromptSource::User,
    })
}

fn claude_command_arguments(text: &str) -> Option<String> {
    let body = text.trim_start().strip_prefix("<command-name>")?;
    let (command, tail) = body.split_once("</command-name>")?;
    if !command.starts_with('/') || command.len() < 2 || command.contains(['<', '>', '\n']) {
        return None;
    }
    let tail = consume_envelope(tail, "command-message")?;
    let arguments = tail
        .trim_start()
        .strip_prefix("<command-args>")?
        .trim_end()
        .strip_suffix("</command-args>")?;
    (!arguments.trim().is_empty()).then(|| arguments.to_owned())
}

fn is_claude_command_noise(text: &str) -> bool {
    let trimmed = text.trim_start();
    [
        "<local-command-",
        "<command-name>",
        "<command-message>",
        "<command-args>",
    ]
    .iter()
    .any(|prefix| trimmed.starts_with(prefix))
}

fn accepted_codex_message(value: &Value) -> Option<AcceptedMessage> {
    let object = value.as_object()?;
    if object.get("type")?.as_str()? != "response_item" {
        return None;
    }
    let payload = object.get("payload")?.as_object()?;
    if payload.get("type")?.as_str()? != "message" {
        return None;
    }
    let (role, content_type) = match payload.get("role")?.as_str()? {
        "user" => (MessageRole::User, "input_text"),
        "assistant" => (MessageRole::Assistant, "output_text"),
        _ => return None,
    };
    let text = text_from_content(
        payload.get("content")?,
        |block_type| block_type == content_type,
        matches!(role, MessageRole::User),
    )?;
    let prompt_source = if codex_context_envelope(&text) {
        PromptSource::System
    } else {
        PromptSource::Unconfirmed
    };
    Some(AcceptedMessage {
        role,
        timestamp: bounded_timestamp(object.get("timestamp")),
        text,
        prompt_source,
    })
}

// Classify only complete, anchored provider envelopes; prose and malformed lookalikes
// retain unconfirmed provenance. Classification never edits the retained prompt.
fn consume_envelope<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let opening = format!("<{tag}>");
    let closing = format!("</{tag}>");
    let body = text.trim_start().strip_prefix(&opening)?;
    let end = body.find(&closing)?;
    if body[..end].contains(&opening) {
        return None;
    }
    Some(&body[end + closing.len()..])
}

fn complete_envelope(text: &str, tag: &str) -> bool {
    consume_envelope(text, tag).is_some_and(|tail| tail.trim().is_empty())
}

fn codex_context_envelope(text: &str) -> bool {
    if complete_envelope(text, "environment_context") {
        return true;
    }
    let Some((heading, body)) = text.trim().split_once('\n') else {
        return false;
    };
    let Some(path) = heading.strip_prefix("# AGENTS.md instructions for ") else {
        return false;
    };
    if !path.starts_with('/') || path.trim().len() <= 1 {
        return false;
    }
    let Some(tail) = consume_envelope(body, "INSTRUCTIONS") else {
        return false;
    };
    tail.trim().is_empty() || complete_envelope(tail, "environment_context")
}

// UserMessage completions confirm an existing response_item; they never add a
// turn or search older inputs. Block equality also rejects partial/image matches.
fn codex_confirms_pending_input(value: &Value, turn: &PendingTurn) -> bool {
    if value.get("type").and_then(Value::as_str) != Some("event_msg") || turn.oversized {
        return false;
    }
    let Some(payload) = value.get("payload") else {
        return false;
    };
    match payload.get("type").and_then(Value::as_str) {
        Some("user_message") => payload
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(|message| !message.trim().is_empty() && message == turn.user_prompt),
        Some("item_completed") => {
            let Some(item) = payload.get("item") else {
                return false;
            };
            if item.get("type").and_then(Value::as_str) != Some("UserMessage") {
                return false;
            }
            let Some(expected) = turn.codex_text_parts.as_ref() else {
                return false;
            };
            item.get("content")
                .and_then(|content| exact_text_parts(content, "text"))
                .is_some_and(|actual| {
                    actual
                        .iter()
                        .copied()
                        .eq(expected.iter().map(String::as_str))
                })
        }
        _ => false,
    }
}

// A completed UserMessage is a recovery source only directly after a skipped,
// structurally identified response_item user record. Existing response_item text
// always wins; normal image wrappers are never replaced with an event projection.
fn recovered_codex_input(value: &Value) -> Option<AcceptedMessage> {
    if value.get("type")?.as_str()? != "event_msg" {
        return None;
    }
    let payload = value.get("payload")?;
    if payload.get("type")?.as_str()? != "item_completed" {
        return None;
    }
    let item = payload.get("item")?;
    if item.get("type")?.as_str()? != "UserMessage" {
        return None;
    }
    let mut parts = Vec::new();
    for block in item.get("content")?.as_array()? {
        match block.get("type")?.as_str()? {
            "text" => parts.push(block.get("text")?.as_str()?),
            "local_image" if !block.get("path")?.as_str()?.is_empty() => {}
            _ => return None,
        }
    }
    if !parts.iter().any(|text| !text.trim().is_empty()) {
        return None;
    }
    Some(AcceptedMessage {
        role: MessageRole::User,
        timestamp: bounded_timestamp(value.get("timestamp")),
        text: parts.join("\n\n"),
        prompt_source: PromptSource::User,
    })
}

fn exact_text_parts<'a>(content: &'a Value, block_type: &str) -> Option<Vec<&'a str>> {
    let parts = content
        .as_array()?
        .iter()
        .map(|block| {
            if block.get("type")?.as_str()? != block_type {
                return None;
            }
            block.get("text")?.as_str()
        })
        .collect::<Option<Vec<_>>>()?;
    parts
        .iter()
        .any(|text| !text.trim().is_empty())
        .then_some(parts)
}

fn text_from_content(
    content: &Value,
    accepted_type: impl Fn(&str) -> bool,
    preserve_blank_parts: bool,
) -> Option<String> {
    if let Some(text) = content.as_str() {
        return (!text.trim().is_empty()).then(|| text.to_owned());
    }
    let parts = content
        .as_array()?
        .iter()
        .filter_map(|block| {
            let block = block.as_object()?;
            let block_type = block.get("type")?.as_str()?;
            if !accepted_type(block_type) {
                return None;
            }
            block
                .get("text")
                .and_then(Value::as_str)
                .filter(|text| preserve_blank_parts || !text.trim().is_empty())
                .map(str::to_owned)
        })
        .collect::<Vec<_>>();
    parts
        .iter()
        .any(|part| !part.trim().is_empty())
        .then(|| parts.join("\n\n"))
}

fn bounded_timestamp(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty() && value.len() <= MAX_TIMESTAMP_BYTES)
        .map(str::to_owned)
}

struct PendingTurn {
    ordinal: u64,
    timestamp: Option<String>,
    prompt_source: PromptSource,
    user_prompt: String,
    assistant_parts: Vec<String>,
    assistant_omitted: bool,
    codex_text_parts: Option<Vec<String>>,
    claude_queued: bool,
    accepted_bytes: usize,
    oversized: bool,
}

impl PendingTurn {
    fn new(
        ordinal: u64,
        timestamp: Option<String>,
        user_prompt: String,
        prompt_source: PromptSource,
    ) -> Self {
        let accepted_bytes = user_prompt.len();
        let oversized = accepted_bytes > MAX_ACCEPTED_TURN_BYTES;
        Self {
            ordinal,
            timestamp,
            prompt_source,
            user_prompt: if oversized {
                String::new()
            } else {
                user_prompt
            },
            assistant_parts: Vec::new(),
            assistant_omitted: false,
            codex_text_parts: None,
            claude_queued: false,
            accepted_bytes,
            oversized,
        }
    }

    fn push_assistant(&mut self, text: String) {
        if self.oversized || self.assistant_omitted {
            return;
        }
        let separator_bytes = usize::from(!self.assistant_parts.is_empty()) * 2;
        self.accepted_bytes = self
            .accepted_bytes
            .saturating_add(separator_bytes)
            .saturating_add(text.len());
        if self.accepted_bytes > MAX_ACCEPTED_TURN_BYTES {
            self.assistant_omitted = true;
            self.assistant_parts.clear();
            return;
        }
        if !self.oversized {
            self.assistant_parts.push(text);
        }
    }

    fn finish(self) -> StoredTurn {
        StoredTurn {
            ordinal: self.ordinal,
            timestamp: self.timestamp,
            prompt_source: self.prompt_source,
            user_prompt: self.user_prompt,
            assistant_response: (!self.assistant_parts.is_empty())
                .then(|| self.assistant_parts.join("\n\n")),
            oversized: self.oversized,
        }
    }
}

struct StoredTurn {
    ordinal: u64,
    timestamp: Option<String>,
    prompt_source: PromptSource,
    user_prompt: String,
    assistant_response: Option<String>,
    oversized: bool,
}

impl StoredTurn {
    fn input_hash(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        self.user_prompt.hash(&mut hash);
        self.timestamp.hash(&mut hash);
        self.prompt_source.hash(&mut hash);
        hash.finish()
    }

    fn retained_bytes(&self) -> usize {
        self.timestamp.as_ref().map(String::len).unwrap_or(0)
            + self.user_prompt.len()
            + self
                .assistant_response
                .as_ref()
                .map(String::len)
                .unwrap_or(0)
    }

    fn into_session_turn(self) -> SessionTurn {
        SessionTurn {
            ordinal: self.ordinal,
            timestamp: self.timestamp,
            prompt_source: self.prompt_source,
            user_prompt: self.user_prompt,
            assistant_response: self.assistant_response,
        }
    }
}

// Read the canonical provider header structurally, stopping before its large
// content value. Unknown/reordered/incomplete headers conservatively return false;
// text containing role/type lookalikes cannot masquerade as object keys.
fn oversized_codex_user_header(prefix: &[u8]) -> bool {
    use serde::de::{DeserializeSeed, Error, IgnoredAny, MapAccess, Visitor};
    use std::cell::Cell;
    struct PayloadHeader<'a>(&'a Cell<bool>);
    impl<'de> DeserializeSeed<'de> for PayloadHeader<'_> {
        type Value = ();
        fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            deserializer.deserialize_map(self)
        }
    }
    impl<'de> Visitor<'de> for PayloadHeader<'_> {
        type Value = ();
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("Codex message header")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let mut message = None;
            let mut user = None;
            while let Some(key) = map.next_key::<String>()? {
                match key.as_str() {
                    "type" => message = Some(map.next_value::<String>()? == "message"),
                    "role" => user = Some(map.next_value::<String>()? == "user"),
                    "content" => return Err(A::Error::custom("content precedes canonical header")),
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
                if let (Some(message), Some(user)) = (message, user) {
                    self.0.set(message && user);
                    // Deliberately stop before content; a bounded prefix is not a
                    // complete JSON document and must never be accepted as one.
                    return Err(A::Error::custom("canonical header inspected"));
                }
            }
            Ok(())
        }
    }
    struct RecordVisitor<'a>(&'a Cell<bool>);
    impl<'de> Visitor<'de> for RecordVisitor<'_> {
        type Value = ();
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("Codex response record header")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let mut response_item = false;
            while let Some(key) = map.next_key::<String>()? {
                match key.as_str() {
                    "type" => response_item = map.next_value::<String>()? == "response_item",
                    "payload" if response_item => {
                        return map.next_value_seed(PayloadHeader(self.0))
                    }
                    "payload" => return Err(A::Error::custom("payload precedes canonical header")),
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            Ok(())
        }
    }
    let matched = Cell::new(false);
    let mut deserializer = serde_json::Deserializer::from_slice(prefix);
    let _ = serde::Deserializer::deserialize_map(&mut deserializer, RecordVisitor(&matched));
    matched.get()
}

enum FastInputsLine {
    Ignored,
    Accepted(AcceptedMessage),
    Fallback,
    InvalidJson,
}

fn fast_parse_inputs_only_line(
    line: &[u8],
    tool: SessionTool,
    codex_check_events: bool,
) -> FastInputsLine {
    match tool {
        SessionTool::ClaudeCode => fast_parse_claude_inputs_line(line),
        SessionTool::Codex => fast_parse_codex_inputs_line(line, codex_check_events),
        SessionTool::Antigravity => FastInputsLine::Fallback,
    }
}

struct LossyCowStr;
impl<'de> serde::de::Visitor<'de> for LossyCowStr {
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
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
        Ok(None)
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map
            .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
            .is_some()
        {}
        Ok(None)
    }
}
impl<'de> serde::de::DeserializeSeed<'de> for LossyCowStr {
    type Value = Option<Cow<'de, str>>;
    fn deserialize<D: serde::de::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
}

fn fast_parse_claude_inputs_line(line: &[u8]) -> FastInputsLine {
    use serde::de::{
        DeserializeSeed, Deserializer, Error as DeError, IgnoredAny, MapAccess, SeqAccess, Visitor,
    };

    #[derive(Clone, Copy, Eq, PartialEq)]
    enum ClaudeRecordKind {
        User,
        Other,
    }

    struct LossyBool;
    impl<'de> Visitor<'de> for LossyBool {
        type Value = Option<bool>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("any JSON value")
        }
        fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
            Ok(Some(v))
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
    impl<'de> DeserializeSeed<'de> for LossyBool {
        type Value = Option<bool>;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_any(self)
        }
    }

    struct BlockSeed<'a> {
        fallback: &'a mut bool,
    }
    impl<'de> Visitor<'de> for BlockSeed<'_> {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("content block")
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
            let mut is_text: Option<bool> = None;
            let mut text: Option<Cow<'de, str>> = None;
            let mut saw_type = false;
            let mut saw_text = false;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "type" => {
                        if saw_type {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_type = true;
                        let value = map.next_value_seed(LossyCowStr)?;
                        is_text = Some(value.as_deref() == Some("text"));
                    }
                    "text" => {
                        if saw_text {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_text = true;
                        if is_text == Some(false) {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            text = map.next_value_seed(LossyCowStr)?;
                        }
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            if is_text == Some(true) {
                Ok(text.map(Cow::into_owned))
            } else {
                Ok(None)
            }
        }
    }
    impl<'de> DeserializeSeed<'de> for BlockSeed<'_> {
        type Value = Option<String>;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_any(self)
        }
    }

    struct ContentSeed<'a> {
        fallback: &'a mut bool,
    }
    impl<'de> Visitor<'de> for ContentSeed<'_> {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("message content")
        }
        fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
            Ok((!v.trim().is_empty()).then(|| v.to_owned()))
        }
        fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
            Ok((!v.trim().is_empty()).then_some(v))
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut parts: Vec<String> = Vec::new();
            while let Some(part) = seq.next_element_seed(BlockSeed {
                fallback: self.fallback,
            })? {
                if let Some(text) = part {
                    parts.push(text);
                }
            }
            Ok(parts
                .iter()
                .any(|part| !part.trim().is_empty())
                .then(|| parts.join("\n\n")))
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
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }
    impl<'de> DeserializeSeed<'de> for ContentSeed<'_> {
        type Value = Option<String>;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_any(self)
        }
    }

    struct MessageSeed<'a> {
        fallback: &'a mut bool,
    }
    impl<'de> Visitor<'de> for MessageSeed<'_> {
        type Value = Option<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Claude message object")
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
            let mut role_is_user: Option<bool> = None;
            let mut text: Option<String> = None;
            let mut saw_role = false;
            let mut saw_content = false;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "role" => {
                        if saw_role {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_role = true;
                        let value = map.next_value_seed(LossyCowStr)?;
                        role_is_user = Some(value.as_deref() == Some("user"));
                    }
                    "content" => {
                        if saw_content {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_content = true;
                        if role_is_user == Some(false) {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            text = map.next_value_seed(ContentSeed {
                                fallback: self.fallback,
                            })?;
                        }
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            if role_is_user == Some(true) {
                Ok(text)
            } else {
                Ok(None)
            }
        }
    }
    impl<'de> DeserializeSeed<'de> for MessageSeed<'_> {
        type Value = Option<String>;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_any(self)
        }
    }

    struct RecordSeed<'a> {
        fallback: &'a mut bool,
    }
    impl<'de> Visitor<'de> for RecordSeed<'_> {
        type Value = FastInputsLine;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Claude JSONL record")
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(FastInputsLine::Ignored)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut kind: Option<ClaudeRecordKind> = None;
            let mut is_meta = false;
            let mut is_compact = false;
            let mut timestamp: Option<Cow<'de, str>> = None;
            let mut text: Option<String> = None;
            let mut saw_type = false;
            let mut saw_meta = false;
            let mut saw_compact = false;
            let mut saw_ts = false;
            let mut saw_message = false;

            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "type" => {
                        if saw_type {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_type = true;
                        let value = map.next_value_seed(LossyCowStr)?;
                        kind = Some(match value.as_deref() {
                            Some("user") => ClaudeRecordKind::User,
                            Some("queue-operation" | "attachment") => {
                                *self.fallback = true;
                                return Err(A::Error::custom(""));
                            }
                            _ => ClaudeRecordKind::Other,
                        });
                    }
                    "isMeta" => {
                        if saw_meta {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_meta = true;
                        if kind == Some(ClaudeRecordKind::Other) {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            is_meta = map.next_value_seed(LossyBool)? == Some(true);
                        }
                    }
                    "isCompactSummary" => {
                        if saw_compact {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_compact = true;
                        if kind == Some(ClaudeRecordKind::Other) || is_meta {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            is_compact = map.next_value_seed(LossyBool)? == Some(true);
                        }
                    }
                    "timestamp" => {
                        if saw_ts {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_ts = true;
                        if kind == Some(ClaudeRecordKind::Other) || is_meta {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            timestamp = map.next_value_seed(LossyCowStr)?;
                        }
                    }
                    "message" => {
                        if saw_message {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_message = true;
                        if kind == Some(ClaudeRecordKind::Other) || is_meta {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            text = map.next_value_seed(MessageSeed {
                                fallback: self.fallback,
                            })?;
                        }
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }

            if is_meta || kind != Some(ClaudeRecordKind::User) {
                return Ok(FastInputsLine::Ignored);
            }
            let Some(mut text) = text else {
                return Ok(FastInputsLine::Ignored);
            };
            if let Some(arguments) = claude_command_arguments(&text) {
                text = arguments;
            } else if is_claude_command_noise(&text) {
                return Ok(FastInputsLine::Ignored);
            }
            let prompt_source = if is_compact || complete_envelope(&text, "task-notification") {
                PromptSource::System
            } else {
                PromptSource::User
            };
            let timestamp = timestamp
                .filter(|value| !value.trim().is_empty() && value.len() <= MAX_TIMESTAMP_BYTES)
                .map(Cow::into_owned);
            Ok(FastInputsLine::Accepted(AcceptedMessage {
                role: MessageRole::User,
                timestamp,
                text,
                prompt_source,
            }))
        }
    }
    impl<'de> DeserializeSeed<'de> for RecordSeed<'_> {
        type Value = FastInputsLine;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_any(self)
        }
    }

    let mut fallback = false;
    let mut deserializer = serde_json::Deserializer::from_slice(line);
    let outcome = RecordSeed {
        fallback: &mut fallback,
    }
    .deserialize(&mut deserializer);
    if fallback {
        return FastInputsLine::Fallback;
    }
    match outcome {
        Ok(result) => {
            if deserializer.end().is_ok() {
                result
            } else {
                FastInputsLine::InvalidJson
            }
        }
        Err(_) => FastInputsLine::InvalidJson,
    }
}

fn fast_parse_codex_inputs_line(line: &[u8], check_events: bool) -> FastInputsLine {
    use serde::de::{
        DeserializeSeed, Deserializer, Error as DeError, IgnoredAny, MapAccess, SeqAccess, Visitor,
    };

    #[derive(Clone, Copy, Eq, PartialEq)]
    enum CodexRecordKind {
        ResponseItem,
        EventMsg,
        Other,
    }

    #[derive(Clone, Copy, Eq, PartialEq)]
    enum CodexPayloadKind {
        Message,
        UserEvent,
        Other,
    }

    struct PayloadSeed<'a> {
        fallback: &'a mut bool,
        record_kind: Option<CodexRecordKind>,
        check_events: bool,
    }
    impl<'de> Visitor<'de> for PayloadSeed<'_> {
        type Value = (Option<CodexPayloadKind>, bool);
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Codex payload")
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok((None, false))
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok((None, false))
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok((None, false))
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok((None, false))
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok((None, false))
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok((None, false))
        }
        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok((None, false))
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok((None, false))
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut payload_kind: Option<CodexPayloadKind> = None;
            let mut role_is_user = false;
            let mut saw_type = false;
            let mut saw_role = false;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "type" => {
                        if saw_type {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_type = true;
                        let value = map.next_value_seed(LossyCowStr)?;
                        payload_kind = Some(match value.as_deref() {
                            Some("message") => CodexPayloadKind::Message,
                            Some("user_message" | "item_completed") => CodexPayloadKind::UserEvent,
                            _ => CodexPayloadKind::Other,
                        });
                        if self.check_events
                            && self.record_kind != Some(CodexRecordKind::ResponseItem)
                            && payload_kind == Some(CodexPayloadKind::UserEvent)
                        {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        if self.record_kind != Some(CodexRecordKind::EventMsg)
                            && payload_kind == Some(CodexPayloadKind::Message)
                            && role_is_user
                        {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                    }
                    "role" => {
                        if saw_role {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_role = true;
                        let value = map.next_value_seed(LossyCowStr)?;
                        role_is_user = value.as_deref() == Some("user");
                        if self.record_kind != Some(CodexRecordKind::EventMsg)
                            && payload_kind == Some(CodexPayloadKind::Message)
                            && role_is_user
                        {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            Ok((payload_kind, role_is_user))
        }
    }
    impl<'de> DeserializeSeed<'de> for PayloadSeed<'_> {
        type Value = (Option<CodexPayloadKind>, bool);
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_any(self)
        }
    }

    struct RecordSeed<'a> {
        fallback: &'a mut bool,
        check_events: bool,
    }
    impl<'de> Visitor<'de> for RecordSeed<'_> {
        type Value = FastInputsLine;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("Codex JSONL record")
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_none<E>(self) -> Result<Self::Value, E> {
            Ok(FastInputsLine::Ignored)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(FastInputsLine::Ignored)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut record_kind: Option<CodexRecordKind> = None;
            let mut payload_info: (Option<CodexPayloadKind>, bool) = (None, false);
            let mut saw_type = false;
            let mut saw_payload = false;
            while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                match key.as_ref() {
                    "type" => {
                        if saw_type {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_type = true;
                        let value = map.next_value_seed(LossyCowStr)?;
                        record_kind = Some(match value.as_deref() {
                            Some("response_item") => CodexRecordKind::ResponseItem,
                            Some("event_msg") if self.check_events => CodexRecordKind::EventMsg,
                            _ => CodexRecordKind::Other,
                        });
                    }
                    "payload" => {
                        if saw_payload {
                            *self.fallback = true;
                            return Err(A::Error::custom(""));
                        }
                        saw_payload = true;
                        if record_kind == Some(CodexRecordKind::Other) {
                            map.next_value::<IgnoredAny>()?;
                        } else {
                            payload_info = map.next_value_seed(PayloadSeed {
                                fallback: self.fallback,
                                record_kind,
                                check_events: self.check_events,
                            })?;
                        }
                    }
                    _ => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            let needs_full = match record_kind {
                Some(CodexRecordKind::ResponseItem) => {
                    payload_info.0 == Some(CodexPayloadKind::Message) && payload_info.1
                }
                Some(CodexRecordKind::EventMsg) => {
                    self.check_events && payload_info.0 == Some(CodexPayloadKind::UserEvent)
                }
                _ => false,
            };
            if needs_full {
                *self.fallback = true;
                return Ok(FastInputsLine::Fallback);
            }
            Ok(FastInputsLine::Ignored)
        }
    }
    impl<'de> DeserializeSeed<'de> for RecordSeed<'_> {
        type Value = FastInputsLine;
        fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
            d.deserialize_any(self)
        }
    }

    let mut fallback = false;
    let mut deserializer = serde_json::Deserializer::from_slice(line);
    let outcome = RecordSeed {
        fallback: &mut fallback,
        check_events,
    }
    .deserialize(&mut deserializer);
    if fallback {
        return FastInputsLine::Fallback;
    }
    match outcome {
        Ok(result) => {
            if deserializer.end().is_ok() {
                result
            } else {
                FastInputsLine::InvalidJson
            }
        }
        Err(_) => FastInputsLine::InvalidJson,
    }
}

#[inline]
fn find_newline(bytes: &[u8]) -> Option<usize> {
    let mut i = 0;
    let len = bytes.len();
    const LO: u64 = 0x0101_0101_0101_0101;
    const HI: u64 = 0x8080_8080_8080_8080;
    const NL: u64 = (b'\n' as u64) * LO;
    while i + 8 <= len {
        let word = u64::from_ne_bytes(bytes[i..i + 8].try_into().unwrap());
        let x = word ^ NL;
        if x.wrapping_sub(LO) & !x & HI != 0 {
            for j in 0..8 {
                if bytes[i + j] == b'\n' {
                    return Some(i + j);
                }
            }
        }
        i += 8;
    }
    while i < len {
        if bytes[i] == b'\n' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn stream_bounded_lines<R: BufRead>(
    reader: &mut R,
    mut on_line: impl FnMut(Option<&[u8]>, u64, u64, bool) -> Result<(), TurnLogError>,
) -> io::Result<()> {
    let mut line = Vec::new();
    let mut oversized = false;
    let mut oversized_codex_user = false;
    let mut offset = 0_u64;
    let mut line_start = 0_u64;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if oversized {
                on_line(None, line_start, offset, oversized_codex_user)
                    .map_err(turn_log_io_error)?;
            } else if !line.is_empty() {
                trim_carriage_return(&mut line);
                on_line(Some(&line), line_start, offset, false).map_err(turn_log_io_error)?;
            }
            return Ok(());
        }
        let newline = find_newline(available);
        if !oversized && line.is_empty() {
            if let Some(nl) = newline {
                if nl <= MAX_LINE_BYTES {
                    let content = if nl > 0 && available[nl - 1] == b'\r' {
                        &available[..nl - 1]
                    } else {
                        &available[..nl]
                    };
                    let consumed = nl + 1;
                    let next_offset = offset + consumed as u64;
                    on_line(Some(content), line_start, next_offset, false)
                        .map_err(turn_log_io_error)?;
                    reader.consume(consumed);
                    offset = next_offset;
                    line_start = offset;
                    continue;
                }
            }
        }
        let consumed = newline.map_or(available.len(), |index| index + 1);
        let content_length = newline.unwrap_or(available.len());
        if !oversized {
            if line.len().saturating_add(content_length) > MAX_LINE_BYTES {
                let remaining = MAX_SKIPPED_HEADER_BYTES.saturating_sub(line.len());
                line.extend_from_slice(&available[..content_length.min(remaining)]);
                oversized_codex_user =
                    oversized_codex_user_header(&line[..line.len().min(MAX_SKIPPED_HEADER_BYTES)]);
                oversized = true;
                line.clear();
            } else {
                line.extend_from_slice(&available[..content_length]);
            }
        }
        reader.consume(consumed);
        offset += consumed as u64;
        if newline.is_some() {
            if oversized {
                on_line(None, line_start, offset, oversized_codex_user)
                    .map_err(turn_log_io_error)?;
            } else {
                trim_carriage_return(&mut line);
                on_line(Some(&line), line_start, offset, false).map_err(turn_log_io_error)?;
            }
            line.clear();
            line_start = offset;
            oversized = false;
            oversized_codex_user = false;
        }
    }
}

fn trim_carriage_return(line: &mut Vec<u8>) {
    if line.last() == Some(&b'\r') {
        line.pop();
    }
}

fn turn_log_io_error(error: TurnLogError) -> io::Error {
    io::Error::other(error.category())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sqlx::Connection;
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    use std::io::{Cursor, ErrorKind, Write};
    use std::net::TcpListener;
    use std::os::unix::fs::symlink;
    use std::thread;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    #[test]
    fn claude_pairs_all_text_and_excludes_tool_and_system_noise() {
        let input = json_lines(&[
            json!({"type":"system","message":{"role":"system","content":"noise"}}),
            json!({"type":"user","isMeta":true,"message":{"role":"user","content":"injected system context"}}),
            json!({"type":"user","message":{"role":"user","content":"<local-command-stdout>tool output</local-command-stdout>"}}),
            json!({"type":"user","timestamp":"2026-07-30T01:00:00Z","message":{"role":"user","content":[
                {"type":"text","text":"完整 prompt 第一段"},
                {"type":"tool_result","content":"secret tool output"},
                {"type":"text","text":"完整 prompt 第二段"}
            ]}}),
            json!({"type":"assistant","message":{"role":"assistant","content":[
                {"type":"text","text":"Agent 第一段"},
                {"type":"tool_use","name":"Read","input":{"path":"/tmp/nope"}}
            ]}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"Agent 第二段"}}),
            json!({"type":"user","timestamp":"2026-07-30T01:01:00Z","message":{"role":"user","content":"下一個 prompt"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"下一個回覆"}]}}),
        ]);

        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            11,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();

        assert_eq!(page.total_turns, 2);
        assert_eq!(page.turns.len(), 2);
        assert_eq!(
            page.turns[0].user_prompt,
            "完整 prompt 第一段\n\n完整 prompt 第二段",
        );
        assert_eq!(
            page.turns[0].assistant_response.as_deref(),
            Some("Agent 第一段\n\nAgent 第二段"),
        );
        assert!(!page.turns[0].user_prompt.contains("tool output"));
        assert!(!page.turns[0].user_prompt.contains("system context"));
        assert_eq!(page.turns[1].ordinal, 2);
    }

    #[test]
    fn overlong_timestamp_is_omitted_without_dropping_turn_content() {
        let prompt = "tiny prompt";
        let response = "tiny response";
        let text_bytes = prompt.len() + response.len();
        let input = json_lines(&[
            json!({
                "type":"user",
                "timestamp":"x".repeat(MAX_TIMESTAMP_BYTES + 1),
                "message":{"role":"user","content":prompt}
            }),
            json!({"type":"assistant","message":{"role":"assistant","content":response}}),
        ]);
        let parsed = parse_raw_turn_log(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            12,
            DEFAULT_TURN_LIMIT,
            Some(text_bytes),
        )
        .unwrap();

        assert!(parsed.hybrid_eligible);
        assert_eq!(parsed.turns[0].timestamp, None);
        assert_eq!(parsed.turns[0].retained_bytes(), text_bytes);

        let page = project_turn_log(parsed, DEFAULT_TURN_LIMIT, None).unwrap();
        assert_eq!(page.turns[0].timestamp, None);
        assert_eq!(page.turns[0].user_prompt, prompt);
        assert_eq!(page.turns[0].assistant_response.as_deref(), Some(response),);

        let bounded_timestamp = "2026-07-30T01:00:00Z";
        let bounded_input = json_lines(&[
            json!({
                "type":"user",
                "timestamp":bounded_timestamp,
                "message":{"role":"user","content":prompt}
            }),
            json!({"type":"assistant","message":{"role":"assistant","content":response}}),
        ]);
        let bounded = parse_raw_turn_log(
            Cursor::new(bounded_input),
            SessionTool::ClaudeCode,
            13,
            DEFAULT_TURN_LIMIT,
            Some(text_bytes),
        )
        .unwrap();
        assert!(!bounded.hybrid_eligible);
        assert_eq!(
            bounded.turns[0].retained_bytes(),
            text_bytes + bounded_timestamp.len(),
        );
    }

    #[test]
    fn prompt_provenance_is_per_record_with_anchored_envelopes() {
        let prompts = [
            "# AGENTS.md instructions for /demo\n<INSTRUCTIONS>rules</INSTRUCTIONS>\n<environment_context>cwd</environment_context>",
            "new question", "legacy question", "another question",
            "<environment_context>cwd</environment_context>",
            "Explain <environment_context>cwd</environment_context>",
            "```\n<environment_context>cwd</environment_context>\n```",
            "<environment_context>unfinished",
            "<environment_context>cwd</environment_context> trailing request",
            "# AGENTS.md instructions for /demo\n<INSTRUCTIONS>unfinished",
        ];
        let mut records = Vec::new();
        for (index, prompt) in prompts.iter().enumerate() {
            records.push(json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":prompt}]}}));
            if index == 2 {
                records.push(
                    json!({"type":"event_msg","payload":{"type":"user_message","message":prompt}}),
                );
            }
            records.push(json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":format!("answer {index}")}]}}));
        }
        let page = parse_turn_log(
            Cursor::new(json_lines(&records)),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(page.total_turns, prompts.len() as u64);
        for (index, turn) in page.turns.iter().enumerate() {
            assert_eq!(turn.user_prompt, prompts[index]);
            assert_eq!(turn.ordinal, (index + 1) as u64);
            assert_eq!(
                turn.assistant_response.as_deref(),
                Some(format!("answer {index}").as_str())
            );
            assert_eq!(
                turn.prompt_source,
                match index {
                    0 | 4 => PromptSource::System,
                    2 => PromptSource::User,
                    _ => PromptSource::Unconfirmed,
                }
            );
        }
    }

    #[test]
    fn claude_task_notification_retains_evidence_without_claiming_human() {
        let prompts = [
            "<task-notification>completed task</task-notification>",
            "Explain <task-notification>example</task-notification>",
            "<task-notification>unfinished",
        ];
        let records: Vec<Value> = prompts
            .iter()
            .map(|prompt| json!({"type":"user","message":{"role":"user","content":prompt}}))
            .collect();
        let page = parse_turn_log(
            Cursor::new(json_lines(&records)),
            SessionTool::ClaudeCode,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns[0].prompt_source, PromptSource::System);
        assert_eq!(page.turns[1].prompt_source, PromptSource::User);
        assert_eq!(page.turns[2].prompt_source, PromptSource::User);
        assert_eq!(page.turns[0].user_prompt, prompts[0]);
        assert_eq!(page.turns[2].ordinal, 3);
    }

    #[test]
    fn modern_codex_prompt_keeps_unconfirmed_source_and_response() {
        let prompt = "  Please explain this failure.\n";
        let input = json_lines(&[
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":prompt}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Retained answer"}]}}),
        ]);
        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(page.turns[0].prompt_source).unwrap(),
            json!("unconfirmed")
        );
        assert_eq!(page.turns[0].user_prompt, prompt);
        assert_eq!(page.turns[0].ordinal, 1);
        assert_eq!(
            page.turns[0].assistant_response.as_deref(),
            Some("Retained answer")
        );
    }

    fn modern_user_completion(content: Value) -> Value {
        json!({"type":"event_msg","timestamp":"2026-09-16T01:00:01Z","payload":{
            "type":"item_completed","item":{"type":"UserMessage","id":"fixture-user-message","content":content}
        }})
    }

    fn codex_input(content: Value) -> Value {
        json!({"type":"response_item","timestamp":"2026-09-16T01:00:00Z","payload":{
            "type":"message","role":"user","content":content
        }})
    }

    #[test]
    fn modern_codex_completion_confirms_exact_pending_input_without_duplicate_turns() {
        let prompt = "  原始 input 😀\n```ts\nconst n = 1;\n```\n";
        let completion =
            modern_user_completion(json!([{"type":"text","text":prompt,"text_elements":[]}]));
        let input = json_lines(&[
            codex_input(
                json!([{"type":"input_text","text":"<environment_context>cwd</environment_context>"}]),
            ),
            codex_input(json!([{"type":"input_text","text":prompt}])),
            completion.clone(),
            completion,
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Paired action"}]}}),
            codex_input(json!([{"type":"input_text","text":"legacy input"}])),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"legacy input"}}),
        ]);
        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns.len(), 3);
        assert_eq!(page.turns[0].prompt_source, PromptSource::System);
        assert_eq!(page.turns[1].prompt_source, PromptSource::User);
        assert_eq!(page.turns[1].user_prompt, prompt);
        assert_eq!(
            page.turns[1].timestamp.as_deref(),
            Some("2026-09-16T01:00:00Z")
        );
        assert_eq!(
            page.turns[1].assistant_response.as_deref(),
            Some("Paired action")
        );
        assert_eq!(page.turns[2].prompt_source, PromptSource::User);
        assert_eq!(page.turns[2].ordinal, 3);
    }

    #[test]
    fn modern_codex_multipart_confirmation_preserves_all_text_and_whitespace() {
        let parts = ["first\n", "  \n\t", "", "第二段 😀  "];
        let input = json_lines(&[
            codex_input(json!(parts
                .iter()
                .map(|text| json!({"type":"input_text","text":text}))
                .collect::<Vec<_>>())),
            modern_user_completion(json!(parts
                .iter()
                .map(|text| json!({"type":"text","text":text}))
                .collect::<Vec<_>>())),
        ]);
        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(page.turns[0].user_prompt, parts.join("\n\n"));
        assert_eq!(page.turns[0].prompt_source, PromptSource::User);
        assert_eq!(page.total_turns, 1);
    }

    #[test]
    fn modern_codex_confirmation_rejects_malformed_partial_and_unrelated_events() {
        let prompt = "exact input";
        let invalid_events = [
            modern_user_completion(json!([])),
            modern_user_completion(json!(prompt)),
            modern_user_completion(json!([{"type":"text","text":null}])),
            modern_user_completion(json!([{"type":"text","text":prompt},{"type":"text"}])),
            modern_user_completion(
                json!([{"type":"text","text":prompt},{"type":"local_image","path":"/fixture.png"}]),
            ),
            modern_user_completion(json!([{"type":"text","text":"exact input "}])),
            modern_user_completion(
                json!([{"type":"text","text":"exact"},{"type":"text","text":" input"}]),
            ),
            json!({"type":"event_msg","payload":{"type":"item_started","item":{"type":"UserMessage","content":[{"type":"text","text":prompt}]}}}),
            json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","content":[{"type":"text","text":prompt}]}}}),
            json!({"type":"other","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":prompt}]}}}),
        ];
        for event in invalid_events {
            let input = json_lines(&[
                codex_input(json!([{"type":"input_text","text":prompt}])),
                event,
            ]);
            let page = parse_turn_log(
                Cursor::new(input),
                SessionTool::Codex,
                22,
                DEFAULT_TURN_LIMIT,
            )
            .unwrap();
            assert_eq!(page.total_turns, 1);
            assert_eq!(page.turns[0].user_prompt, prompt);
            assert_eq!(page.turns[0].prompt_source, PromptSource::Unconfirmed);
        }
    }

    #[test]
    fn modern_codex_confirmation_never_searches_older_inputs_or_guesses_image_wrappers() {
        let input = json_lines(&[
            codex_input(json!([{"type":"input_text","text":"older input"}])),
            codex_input(json!([{"type":"input_text","text":"newer input"}])),
            modern_user_completion(json!([{"type":"text","text":"older input"}])),
            codex_input(json!([
                {"type":"input_text","text":"<image name=[Image #1]>"},
                {"type":"input_image","image_url":"data:image/png;base64,fixture"},
                {"type":"input_text","text":"Please inspect this image"}
            ])),
            modern_user_completion(json!([
                {"type":"local_image","path":"/fixture.png"},
                {"type":"text","text":"Please inspect this image"}
            ])),
        ]);
        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(page.total_turns, 3);
        assert!(page
            .turns
            .iter()
            .all(|turn| turn.prompt_source == PromptSource::Unconfirmed));
        assert_eq!(
            page.turns[2].user_prompt,
            "<image name=[Image #1]>\n\nPlease inspect this image"
        );
    }

    #[test]
    fn modern_codex_confirmation_requires_the_same_complete_text_block_sequence() {
        let cases = [
            (
                json!([{"type":"input_text","text":"first"},{"type":"input_text","text":"second"}]),
                json!([{"type":"text","text":"first\n\nsecond"}]),
            ),
            (
                json!([{"type":"input_text","text":"exact"},{"type":"input_text"}]),
                json!([{"type":"text","text":"exact"}]),
            ),
            (
                json!([{"type":"input_image","image_url":"fixture"},{"type":"input_text","text":"exact"}]),
                json!([{"type":"text","text":"exact"}]),
            ),
        ];
        for (response_content, event_content) in cases {
            let input = json_lines(&[
                codex_input(response_content),
                modern_user_completion(event_content),
            ]);
            let page = parse_turn_log(
                Cursor::new(input),
                SessionTool::Codex,
                22,
                DEFAULT_TURN_LIMIT,
            )
            .unwrap();
            assert_eq!(page.total_turns, 1);
            assert_eq!(page.turns[0].prompt_source, PromptSource::Unconfirmed);
        }
    }

    #[test]
    fn modern_codex_confirmation_does_not_bypass_accepted_turn_byte_limit() {
        let prompt = "x".repeat(MAX_ACCEPTED_TURN_BYTES + 1);
        let input = json_lines(&[
            codex_input(json!([{"type":"input_text","text":prompt}])),
            modern_user_completion(json!([{"type":"text","text":prompt}])),
        ]);
        let error = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap_err();
        assert_eq!(error, TurnLogError::AcceptedTurnTooLarge);
    }

    fn canonicalize_oversized_codex_users(input: Vec<u8>) -> Vec<u8> {
        let mut output = Vec::new();
        for line in input
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
        {
            let value: Value = serde_json::from_slice(line).unwrap();
            if line.len() > MAX_LINE_BYTES && value["payload"]["role"] == "user" {
                let content = &value["payload"]["content"];
                output.extend_from_slice(format!(r#"{{"type":"response_item","payload":{{"type":"message","role":"user","content":{content}}}}}"#).as_bytes());
            } else {
                output.extend_from_slice(line);
            }
            output.push(b'\n');
        }
        output
    }

    #[test]
    fn modern_codex_skipped_header_requires_structural_canonical_user_metadata() {
        assert!(oversized_codex_user_header(br#"{"timestamp":"fixture","type":"response_item","payload":{"type":"message","role":"user","content":["#));
        for prefix in [
            br#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":["#.as_slice(),
            br#"{"type":"response_item","payload":{"type":"custom_tool_call_output","output":"user""#.as_slice(),
            br#"{"type":"event_msg","payload":{"type":"message","role":"user""#.as_slice(),
            br#"{"type":"response_item","payload":{"type":"message","role":null"#.as_slice(),
            br#"{"type":"response_item","payload":{"content":"role=user","type":"message","role":"user""#.as_slice(),
            br#"{"type":"response_item","payload":{"type":"message","role":"us"#.as_slice(),
        ] { assert!(!oversized_codex_user_header(prefix)); }
    }

    #[test]
    fn modern_codex_recovers_oversized_input_boundary_without_leaking_responses() {
        let repeated = "  repeated input\n";
        let input = json_lines(&[
            codex_input(json!([{"type":"input_text","text":repeated}])),
            modern_user_completion(json!([{"type":"text","text":repeated}])),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Old action"}]}}),
            codex_input(
                json!([{"type":"input_image","image_url":"x".repeat(MAX_LINE_BYTES)},{"type":"input_text","text":repeated}]),
            ),
            modern_user_completion(
                json!([{"type":"local_image","path":"/fixture.png"},{"type":"text","text":repeated}]),
            ),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Recovered action"}]}}),
            codex_input(json!([{"type":"input_text","text":"next input"}])),
        ]);
        let input = canonicalize_oversized_codex_users(input);
        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.skipped_lines, 1);
        assert_eq!(
            page.turns[0].assistant_response.as_deref(),
            Some("Old action")
        );
        assert_eq!(page.turns[1].user_prompt, repeated);
        assert_eq!(page.turns[1].prompt_source, PromptSource::User);
        assert_eq!(
            page.turns[1].timestamp.as_deref(),
            Some("2026-09-16T01:00:01Z")
        );
        assert_eq!(
            page.turns[1].assistant_response.as_deref(),
            Some("Recovered action")
        );
        assert_eq!(page.turns[2].ordinal, 3);
    }

    #[test]
    fn modern_codex_unrecoverable_oversized_input_never_attaches_actions_to_previous_prompt() {
        for intervening in [
            json!({"type":"event_msg","payload":{"type":"item_started"}}),
            modern_user_completion(json!([{"type":"text","text":null}])),
        ] {
            let input = json_lines(&[
                codex_input(json!([{"type":"input_text","text":"old input"}])),
                codex_input(json!([{"type":"input_image","image_url":"x".repeat(MAX_LINE_BYTES)}])),
                intervening,
                modern_user_completion(
                    json!([{"type":"text","text":"late event cannot recover across unrelated records"}]),
                ),
                json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Must not leak"}]}}),
                codex_input(json!([{"type":"input_text","text":"next input"}])),
            ]);
            let input = canonicalize_oversized_codex_users(input);
            let page = parse_turn_log(
                Cursor::new(input),
                SessionTool::Codex,
                22,
                DEFAULT_TURN_LIMIT,
            )
            .unwrap();
            assert_eq!(page.total_turns, 2);
            assert_eq!(page.turns[0].assistant_response, None);
            assert_eq!(page.turns[1].user_prompt, "next input");
        }
    }

    #[test]
    fn modern_codex_oversized_tool_or_assistant_records_never_create_extra_user_turns() {
        for oversized in [
            json!({"type":"response_item","payload":{"type":"custom_tool_call_output","output":"x".repeat(MAX_LINE_BYTES)}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"x".repeat(MAX_LINE_BYTES)}]}}),
        ] {
            let input = json_lines(&[
                codex_input(json!([{"type":"input_text","text":"original"}])),
                oversized,
                modern_user_completion(json!([{"type":"text","text":"original"}])),
                json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Still paired"}]}}),
            ]);
            let page = parse_turn_log(
                Cursor::new(input),
                SessionTool::Codex,
                22,
                DEFAULT_TURN_LIMIT,
            )
            .unwrap();
            assert_eq!(page.total_turns, 1);
            assert_eq!(page.turns[0].user_prompt, "original");
            assert_eq!(
                page.turns[0].assistant_response.as_deref(),
                Some("Still paired")
            );
        }
    }

    #[test]
    fn modern_codex_completion_can_confirm_a_literal_context_envelope() {
        let prompt = "<environment_context>literal user input</environment_context>";
        let input = json_lines(&[
            codex_input(json!([{"type":"input_text","text":prompt}])),
            modern_user_completion(json!([{"type":"text","text":prompt}])),
        ]);
        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();
        assert_eq!(page.turns[0].prompt_source, PromptSource::User);
        assert_eq!(page.turns[0].user_prompt, prompt);
    }

    #[test]
    fn codex_pairs_response_items_and_ignores_function_and_developer_noise() {
        let input = json_lines(&[
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>system context</environment_context>"}]}}),
            json!({"type":"response_item","timestamp":"2026-07-30T02:00:00Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Codex prompt"}]}}),
            json!({"type":"event_msg","payload":{"type":"user_message","message":"Codex prompt"}}),
            json!({"type":"response_item","payload":{"type":"function_call","name":"exec","arguments":"secret"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"system noise"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"第一個 response"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"第二個 response"}]}}),
        ]);

        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            22,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();

        assert_eq!(page.total_turns, 2);
        assert_eq!(page.turns[0].prompt_source, PromptSource::System);
        assert_eq!(page.turns[1].prompt_source, PromptSource::User);
        assert_eq!(page.turns[1].user_prompt, "Codex prompt");
        assert_eq!(
            page.turns[1].assistant_response.as_deref(),
            Some("第一個 response\n\n第二個 response"),
        );
    }

    #[test]
    fn canonical_filename_derives_only_recognized_claude_and_codex_session_ids() {
        let session_id = "019fabc5-2c1a-7ad2-a564-a3d9c8fd5aad";
        assert_eq!(
            content_session_id_from_source(
                SessionTool::ClaudeCode,
                Path::new(&format!("/tmp/{session_id}.jsonl")),
            )
            .as_deref(),
            Some(session_id),
        );
        assert_eq!(
            content_session_id_from_source(
                SessionTool::Codex,
                Path::new(&format!(
                    "/tmp/rollout-2026-07-30T12-34-56-{session_id}.jsonl"
                )),
            )
            .as_deref(),
            Some(session_id),
        );
        assert!(content_session_id_from_source(
            SessionTool::ClaudeCode,
            Path::new("/tmp/session.jsonl"),
        )
        .is_none());
        assert!(content_session_id_from_source(
            SessionTool::Codex,
            Path::new(&format!(
                "/tmp/not-rollout-2026-07-30T12-34-56-{session_id}.jsonl"
            )),
        )
        .is_none());
        assert!(content_session_id_from_source(
            SessionTool::Codex,
            Path::new(&format!(
                "/tmp/rollout-2026-07-30-12-34-56-{session_id}.jsonl"
            )),
        )
        .is_none());
    }

    #[test]
    fn preferred_prompts_select_unique_nine_of_eleven_raw_turns_with_raw_responses() {
        let human_raw_indices = [1_usize, 2, 4, 5, 6, 7, 9, 10, 11];
        let mut values = Vec::new();
        for raw_index in 1..=11 {
            let prompt = if human_raw_indices.contains(&raw_index) {
                format!("human prompt {raw_index}")
            } else {
                format!("injected context {raw_index}")
            };
            values.push(json!({
                "type":"user",
                "timestamp":format!("2026-07-30T12:{raw_index:02}:00Z"),
                "message":{"role":"user","content":prompt}
            }));
            values.push(json!({
                "type":"assistant",
                "message":{"role":"assistant","content":format!("raw response {raw_index}")}
            }));
        }
        let preferred = human_raw_indices
            .iter()
            .enumerate()
            .map(|(index, raw_index)| PreferredPrompt {
                prompt_number: index as u64 + 1,
                prompt_text: format!("human prompt {raw_index}"),
                created_at_epoch: 1_000 + index as i64,
            })
            .collect::<Vec<_>>();
        let parsed = parse_raw_turn_log(
            Cursor::new(json_lines(&values)),
            SessionTool::ClaudeCode,
            81,
            DEFAULT_TURN_LIMIT,
            Some(MAX_RECONCILIATION_BYTES),
        )
        .unwrap();

        let page = project_turn_log(parsed, DEFAULT_TURN_LIMIT, Some(&preferred)).unwrap();

        assert_eq!(page.total_turns, 9);
        assert_eq!(page.turns.len(), 9);
        assert!(page
            .turns
            .iter()
            .all(|turn| !turn.user_prompt.contains("injected context")));
        assert_eq!(page.turns[2].ordinal, 3);
        assert_eq!(page.turns[2].user_prompt, "human prompt 4");
        assert_eq!(
            page.turns[2].assistant_response.as_deref(),
            Some("raw response 4"),
        );
    }

    #[test]
    fn codex_preferred_prompts_keep_only_exact_human_turns_and_raw_pairings() {
        let input = json_lines(&[
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Codex human one"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Codex response one"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"injected Codex context"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Codex human two"}]}}),
            json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Codex response two"}]}}),
        ]);
        let preferred = vec![
            preferred_prompt(1, "Codex human one"),
            preferred_prompt(2, "Codex human two"),
        ];
        let parsed = parse_raw_turn_log(
            Cursor::new(input),
            SessionTool::Codex,
            84,
            DEFAULT_TURN_LIMIT,
            Some(MAX_RECONCILIATION_BYTES),
        )
        .unwrap();

        let page = project_turn_log(parsed, DEFAULT_TURN_LIMIT, Some(&preferred)).unwrap();

        assert_eq!(page.total_turns, 2);
        assert_eq!(page.turns[0].user_prompt, "Codex human one");
        assert_eq!(
            page.turns[1].assistant_response.as_deref(),
            Some("Codex response two"),
        );
        assert!(page
            .turns
            .iter()
            .all(|turn| !turn.user_prompt.contains("injected")));
    }

    #[test]
    fn mismatch_and_ambiguous_duplicate_prompt_runs_fall_back_to_raw_turns() {
        let mismatch_input = json_lines(&[
            json!({"type":"user","message":{"role":"user","content":"human one"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"response one"}}),
            json!({"type":"user","message":{"role":"user","content":"injected context"}}),
            json!({"type":"user","message":{"role":"user","content":"human two"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"response two"}}),
        ]);
        let mismatched = vec![
            preferred_prompt(1, "human one"),
            preferred_prompt(2, "different second prompt"),
        ];
        let parsed = parse_raw_turn_log(
            Cursor::new(mismatch_input),
            SessionTool::ClaudeCode,
            82,
            DEFAULT_TURN_LIMIT,
            Some(MAX_RECONCILIATION_BYTES),
        )
        .unwrap();
        let page = project_turn_log(parsed, DEFAULT_TURN_LIMIT, Some(&mismatched)).unwrap();
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns[1].user_prompt, "injected context");

        let duplicate_input = json_lines(&[
            json!({"type":"user","message":{"role":"user","content":"same prompt"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"first pairing"}}),
            json!({"type":"user","message":{"role":"user","content":"same prompt"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"second pairing"}}),
        ]);
        let duplicate = vec![preferred_prompt(1, "same prompt")];
        let parsed = parse_raw_turn_log(
            Cursor::new(duplicate_input),
            SessionTool::ClaudeCode,
            83,
            DEFAULT_TURN_LIMIT,
            Some(MAX_RECONCILIATION_BYTES),
        )
        .unwrap();
        let page = project_turn_log(parsed, DEFAULT_TURN_LIMIT, Some(&duplicate)).unwrap();
        assert_eq!(page.total_turns, 2);
    }

    #[test]
    fn stale_preferred_prefix_falls_back_when_raw_has_a_newer_user_turn() {
        let input = json_lines(&[
            json!({"type":"user","message":{"role":"user","content":"human A"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"response A"}}),
            json!({"type":"user","message":{"role":"user","content":"human B"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"response B"}}),
            json!({"type":"user","message":{"role":"user","content":"human C"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"response C"}}),
        ]);
        let stale = vec![
            preferred_prompt(1, "human A"),
            preferred_prompt(2, "human B"),
        ];
        let parsed = parse_raw_turn_log(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            85,
            DEFAULT_TURN_LIMIT,
            Some(MAX_RECONCILIATION_BYTES),
        )
        .unwrap();

        let page = project_turn_log(parsed, DEFAULT_TURN_LIMIT, Some(&stale)).unwrap();

        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns.len(), 3);
        assert_eq!(page.turns[2].user_prompt, "human C");
        assert_eq!(
            page.turns[2].assistant_response.as_deref(),
            Some("response C"),
        );
    }

    #[test]
    fn reconciliation_byte_cap_disables_hybrid_and_keeps_rolling_raw_fallback() {
        let values = (1..=4)
            .flat_map(|index| {
                [
                    json!({"type":"user","message":{"role":"user","content":format!("prompt-{index}-123456")}}),
                    json!({"type":"assistant","message":{"role":"assistant","content":format!("response-{index}-123456")}}),
                ]
            })
            .collect::<Vec<_>>();
        let preferred = (1..=4)
            .map(|index| preferred_prompt(index, &format!("prompt-{index}-123456")))
            .collect::<Vec<_>>();
        let parsed = parse_raw_turn_log(
            Cursor::new(json_lines(&values)),
            SessionTool::ClaudeCode,
            86,
            2,
            Some(48),
        )
        .unwrap();

        assert!(!parsed.hybrid_eligible);
        assert_eq!(parsed.total_turns, 4);
        assert_eq!(parsed.turns.len(), 2);
        assert_eq!(parsed.turns[0].user_prompt, "prompt-3-123456");
        assert_eq!(parsed.turns[1].user_prompt, "prompt-4-123456");

        let page = project_turn_log(parsed, 2, Some(&preferred)).unwrap();
        assert_eq!(page.total_turns, 4);
        assert_eq!(page.turns.len(), 2);
        assert_eq!(page.turns[0].ordinal, 3);
        assert_eq!(page.turns[1].user_prompt, "prompt-4-123456");
    }

    #[test]
    fn claude_mem_contract_uses_only_supported_pagination_and_platform_parameters() {
        let session_id = "019fabc5-2c1a-7ad2-a564-a3d9c8fd5aad";
        for (tool, expected_platform) in [
            (SessionTool::ClaudeCode, "claude"),
            (SessionTool::Codex, "codex"),
        ] {
            let prompt_page = json!({
                "items":[{
                    "id":1,
                    "content_session_id":session_id,
                    "project":"fixture",
                    "platform_source":expected_platform,
                    "prompt_number":1,
                    "prompt_text":"exact human prompt",
                    "created_at":"2026-07-30T12:00:00.000Z",
                    "created_at_epoch":1_000
                }],
                "hasMore":false,
                "offset":0,
                "limit":CLAUDE_MEM_PAGE_SIZE
            })
            .to_string();
            let (origin, server) = serve_http(vec![
                json_response(r#"{"version":"13.12.4"}"#),
                json_response(&prompt_page),
            ]);

            let prompts = tauri::async_runtime::block_on(fetch_claude_mem_prompts_at(
                &origin, tool, session_id,
            ))
            .unwrap();
            let requests = server.join().unwrap();

            assert_eq!(prompts.len(), 1);
            assert_eq!(prompts[0].prompt_text, "exact human prompt");
            assert_eq!(requests[0], "GET /api/version HTTP/1.1");
            assert!(requests[1].starts_with("GET /api/prompts?"));
            assert!(requests[1].contains("offset=0"));
            assert!(requests[1].contains("limit=100"));
            assert!(requests[1].contains(&format!("platformSource={expected_platform}")));
            assert!(!requests[1].contains("session"));
            assert!(!requests[1].contains("project"));
        }
    }

    #[test]
    fn unavailable_malformed_version_incompatible_and_oversized_api_fall_back() {
        let session_id = "019fabc5-2c1a-7ad2-a564-a3d9c8fd5aad";
        let unavailable = tauri::async_runtime::block_on(fetch_claude_mem_prompts_at(
            "http://127.0.0.1:1",
            SessionTool::ClaudeCode,
            session_id,
        ));
        assert!(unavailable.is_none());

        let (origin, server) = serve_http(vec![
            json_response(r#"{"version":"13.12.4"}"#),
            json_response(r#"{"items":"malformed"}"#),
        ]);
        assert!(tauri::async_runtime::block_on(fetch_claude_mem_prompts_at(
            &origin,
            SessionTool::ClaudeCode,
            session_id,
        ))
        .is_none());
        server.join().unwrap();

        let (origin, server) = serve_http(vec![json_response(r#"{"version":"14.0.0"}"#)]);
        assert!(tauri::async_runtime::block_on(fetch_claude_mem_prompts_at(
            &origin,
            SessionTool::ClaudeCode,
            session_id,
        ))
        .is_none());
        server.join().unwrap();

        let (origin, server) = serve_http(vec![
            json_response(r#"{"version":"13.12.4"}"#),
            oversized_response(MAX_CLAUDE_MEM_RESPONSE_BYTES + 1),
        ]);
        assert!(tauri::async_runtime::block_on(fetch_claude_mem_prompts_at(
            &origin,
            SessionTool::ClaudeCode,
            session_id,
        ))
        .is_none());
        server.join().unwrap();
    }

    #[test]
    #[ignore = "D-008 host action: read-only live DB, canonical JSONL, and localhost API smoke"]
    fn real_hybrid_source_matches_by_counts_and_hashes_without_content_output() {
        tauri::async_runtime::block_on(async {
            let session_id = std::env::var("DEBRIEF_D008_SESSION_ID")
                .ok()
                .and_then(|value| value.parse::<i64>().ok())
                .filter(|value| *value > 0)
                .expect("set DEBRIEF_D008_SESSION_ID to a mapped Debrief session");
            let home = PathBuf::from(std::env::var_os("HOME").expect("HOME is required"));
            let database = home.join(".debrief").join("debrief.db");
            let (tool, indexed_source) = query_session_source(&database, session_id).await.unwrap();
            let source = validate_source_path(&home, tool, &indexed_source).unwrap();
            let content_session_id =
                content_session_id_from_source(tool, &source).expect("recognized canonical name");
            let preferred = fetch_claude_mem_prompts(tool, &content_session_id)
                .await
                .expect("mapped claude-mem prompt run");
            let file = File::open(source).unwrap();
            let raw = parse_raw_turn_log(
                BufReader::new(file),
                tool,
                session_id,
                DEFAULT_TURN_LIMIT,
                Some(MAX_RECONCILIATION_BYTES),
            )
            .unwrap();
            assert!(raw.hybrid_eligible);
            assert_eq!(raw.total_turns, raw.turns.len() as u64);
            let indices =
                unique_exact_subsequence(&raw.turns, &preferred).expect("unique exact alignment");
            let visible_start = indices.len().saturating_sub(DEFAULT_TURN_LIMIT);
            let expected_hashes = indices[visible_start..]
                .iter()
                .zip(&preferred[visible_start..])
                .map(|(raw_index, prompt)| {
                    turn_content_hash(
                        &prompt.prompt_text,
                        raw.turns[*raw_index].assistant_response.as_deref(),
                    )
                })
                .collect::<Vec<_>>();
            let raw_count = raw.total_turns;
            let page = project_turn_log(raw, DEFAULT_TURN_LIMIT, Some(&preferred)).unwrap();
            let actual_hashes = page
                .turns
                .iter()
                .map(|turn| {
                    turn_content_hash(&turn.user_prompt, turn.assistant_response.as_deref())
                })
                .collect::<Vec<_>>();

            assert_eq!(page.total_turns, preferred.len() as u64);
            assert!(raw_count >= page.total_turns);
            assert_eq!(actual_hashes, expected_hashes);
        });
    }

    #[test]
    #[ignore = "Opt-in read-only live DB and canonical JSONL check; no network or private content output"]
    fn real_modern_codex_inputs_match_native_pages_without_content_output() {
        tauri::async_runtime::block_on(async {
            let session_ids = std::env::var("DEBRIEF_PROMPT_FIRST_SESSION_IDS").expect(
                "set DEBRIEF_PROMPT_FIRST_SESSION_IDS to comma-separated mapped Codex session IDs",
            );
            let home = PathBuf::from(std::env::var_os("HOME").expect("HOME is required"));
            let database = home.join(".debrief").join("debrief.db");
            for session_id in session_ids
                .split(',')
                .map(|id| id.parse::<i64>().expect("positive session ID"))
            {
                assert!(session_id > 0);
                let (tool, mapping) = query_session_source(&database, session_id).await.unwrap();
                assert_eq!(tool, SessionTool::Codex);
                let source = validate_source_path(&home, tool, &mapping).unwrap();
                // Independently inspect provider fields. All content comparisons
                // assert booleans, so even failures never print private source text.
                struct ExpectedInput {
                    text: String,
                    timestamp: Option<String>,
                    confirmed: bool,
                    responses: Vec<String>,
                    recovered: bool,
                }
                let mut expected = Vec::<ExpectedInput>::new();
                let mut pending_index: Option<usize> = None;
                let mut pending_parts: Option<Vec<String>> = None;
                let mut pending_recovery = false;
                let mut modern_events = 0;
                let mut skipped = 0;
                stream_bounded_lines(
                    &mut BufReader::new(File::open(&source).unwrap()),
                    |line, _, _, skipped_user| {
                        let recover = std::mem::take(&mut pending_recovery);
                        let Some(line) = line else {
                            skipped += 1;
                            if skipped_user {
                                pending_index = None;
                                pending_parts = None;
                                pending_recovery = true;
                            }
                            return Ok(());
                        };
                        if line.iter().all(u8::is_ascii_whitespace) {
                            return Ok(());
                        }
                        let Ok(value) = serde_json::from_slice::<Value>(line) else {
                            skipped += 1;
                            return Ok(());
                        };
                        let payload = &value["payload"];
                        if value["type"] == "response_item" && payload["type"] == "message" {
                            let blocks = payload["content"]
                                .as_array()
                                .expect("fixture session uses content arrays");
                            if payload["role"] == "user" {
                                let text: Vec<&str> = blocks
                                    .iter()
                                    .filter(|block| block["type"] == "input_text")
                                    .filter_map(|block| block["text"].as_str())
                                    .collect();
                                if text.iter().any(|text| !text.trim().is_empty()) {
                                    expected.push(ExpectedInput {
                                        text: text.join("\n\n"),
                                        timestamp: value["timestamp"].as_str().map(str::to_owned),
                                        confirmed: false,
                                        responses: Vec::new(),
                                        recovered: false,
                                    });
                                    pending_index = Some(expected.len() - 1);
                                    pending_parts = blocks
                                        .iter()
                                        .map(|block| {
                                            if block["type"] == "input_text" {
                                                block["text"].as_str().map(str::to_owned)
                                            } else {
                                                None
                                            }
                                        })
                                        .collect();
                                }
                            } else if payload["role"] == "assistant" {
                                let parts: Vec<&str> = blocks
                                    .iter()
                                    .filter(|block| block["type"] == "output_text")
                                    .filter_map(|block| block["text"].as_str())
                                    .filter(|text| !text.trim().is_empty())
                                    .collect();
                                if !parts.is_empty() {
                                    if let Some(index) = pending_index {
                                        expected[index].responses.push(parts.join("\n\n"));
                                    }
                                }
                            }
                        }
                        if value["type"] == "event_msg"
                            && payload["type"] == "item_completed"
                            && payload["item"]["type"] == "UserMessage"
                        {
                            modern_events += 1;
                            let blocks = payload["item"]["content"]
                                .as_array()
                                .expect("UserMessage content array");
                            let actual: Option<Vec<String>> = blocks
                                .iter()
                                .map(|block| {
                                    if block["type"] == "text" {
                                        block["text"].as_str().map(str::to_owned)
                                    } else {
                                        None
                                    }
                                })
                                .collect();
                            if recover {
                                assert!(blocks.iter().all(|block| (block["type"] == "text"
                                    && block["text"].is_string())
                                    || (block["type"] == "local_image"
                                        && block["path"].is_string())));
                                let text: Vec<&str> = blocks
                                    .iter()
                                    .filter(|block| block["type"] == "text")
                                    .map(|block| block["text"].as_str().unwrap())
                                    .collect();
                                assert!(text.iter().any(|text| !text.trim().is_empty()));
                                expected.push(ExpectedInput {
                                    text: text.join("\n\n"),
                                    timestamp: value["timestamp"].as_str().map(str::to_owned),
                                    confirmed: true,
                                    responses: Vec::new(),
                                    recovered: true,
                                });
                                pending_index = Some(expected.len() - 1);
                            } else if pending_parts.is_some() && actual == pending_parts {
                                if let Some(index) = pending_index {
                                    expected[index].confirmed = true;
                                }
                            }
                        }
                        Ok(())
                    },
                )
                .unwrap();
                assert!(modern_events > 0);
                let (parsed, fingerprint) = cursor::read_initial(
                    &source,
                    tool,
                    session_id,
                    MAX_TURN_LIMIT,
                    Some(MAX_RECONCILIATION_BYTES),
                )
                .unwrap();
                assert!(
                    parsed.hybrid_eligible,
                    "live fixture exceeds bounded aggregate-verification budget"
                );
                assert_eq!(parsed.turns.len(), expected.len());
                for turn in &parsed.turns {
                    let input = &expected[turn.ordinal as usize - 1];
                    assert!(turn.user_prompt == input.text);
                    assert!(turn.timestamp == input.timestamp);
                    assert!(
                        turn.assistant_response
                            == (!input.responses.is_empty()).then(|| input.responses.join("\n\n"))
                    );
                    assert_eq!(turn.prompt_source == PromptSource::User, input.confirmed);
                }
                let native_total = parsed.turns.len();
                let mut page = cursor::finish_initial(
                    parsed,
                    tool,
                    source.clone(),
                    mapping.clone(),
                    fingerprint,
                    MAX_TURN_LIMIT,
                    None,
                )
                .unwrap();
                assert_eq!(page.total_turns, expected.len() as u64);
                assert_eq!(page.skipped_lines, skipped);
                let (mut loaded, mut confirmed, mut unconfirmed, mut system) = (0, 0, 0, 0);
                let mut earlier_budget_exceeded = false;
                loop {
                    assert!(page.returned_bytes <= MAX_RETURNED_PAGE_BYTES);
                    for turn in &page.turns {
                        let input = &expected[turn.ordinal as usize - 1];
                        assert!(
                            turn.user_prompt == input.text,
                            "prompt bytes differ: session {session_id}, ordinal {}",
                            turn.ordinal
                        );
                        assert!(
                            turn.timestamp == input.timestamp,
                            "timestamp differs: session {session_id}, ordinal {}",
                            turn.ordinal
                        );
                        let response =
                            (!input.responses.is_empty()).then(|| input.responses.join("\n\n"));
                        assert!(
                            turn.assistant_response == response,
                            "response pairing differs: session {session_id}, ordinal {}",
                            turn.ordinal
                        );
                        assert_eq!(turn.prompt_source == PromptSource::User, input.confirmed);
                        match turn.prompt_source {
                            PromptSource::User => confirmed += 1,
                            PromptSource::Unconfirmed => unconfirmed += 1,
                            PromptSource::System => system += 1,
                        }
                        loaded += 1;
                    }
                    let Some(token) = page.next_cursor else {
                        break;
                    };
                    match cursor::read_earlier(session_id, tool, &source, &mapping, &token) {
                        Ok(earlier) => page = earlier,
                        Err(TurnLogError::PageBudgetExceeded) => {
                            earlier_budget_exceeded = true;
                            break;
                        }
                        Err(error) => panic!("live earlier page failed: {}", error.category()),
                    }
                }
                if !earlier_budget_exceeded {
                    assert_eq!(loaded, expected.len());
                }
                assert!(confirmed > 0);
                let recovered = expected.iter().filter(|input| input.recovered).count();
                let recovered_responses: usize = expected
                    .iter()
                    .filter(|input| input.recovered)
                    .map(|input| input.responses.len())
                    .sum();
                println!("prompt_first_native session={session_id} native_turns_verified={native_total} paged_turns_verified={loaded} earlier_budget_exceeded={earlier_budget_exceeded} modern_events={modern_events} confirmed={confirmed} unconfirmed={unconfirmed} system={system} skipped_lines={skipped} recovered={recovered} recovered_response_records={recovered_responses} exact_prompt_bytes=true exact_timestamps=true exact_response_pairing=true");
            }
        });
    }

    #[test]
    #[ignore = "Read-only canonical input verification; no prompt text output"]
    fn real_original_inputs_match_input_only_pages_without_content_output() {
        tauri::async_runtime::block_on(async {
            let ids = std::env::var("DEBRIEF_INPUT_SESSION_IDS").expect("set session IDs");
            let home = PathBuf::from(std::env::var_os("HOME").unwrap());
            let database = home.join(".debrief/debrief.db");
            for id in ids.split(',').map(|id| id.parse::<i64>().unwrap()) {
                let (tool, mapping) = query_session_source(&database, id).await.unwrap();
                assert_eq!(tool, SessionTool::Codex);
                let path = validate_source_path(&home, tool, &mapping).unwrap();
                let mut expected = Vec::new();
                stream_bounded_lines(
                    &mut BufReader::new(File::open(&path).unwrap()),
                    |line, _, _, _| {
                        let Some(line) = line else {
                            return Ok(());
                        };
                        let Ok(value) = serde_json::from_slice::<Value>(line) else {
                            return Ok(());
                        };
                        let payload = &value["payload"];
                        if value["type"] != "response_item"
                            || payload["type"] != "message"
                            || payload["role"] != "user"
                        {
                            return Ok(());
                        }
                        let Some(content) = payload["content"].as_array() else {
                            return Ok(());
                        };
                        let parts: Vec<&str> = content
                            .iter()
                            .filter(|block| block["type"] == "input_text")
                            .filter_map(|block| block["text"].as_str())
                            .collect();
                        if !parts.iter().any(|part| !part.trim().is_empty()) {
                            return Ok(());
                        }
                        let prompt = parts.join("\n\n");
                        if !codex_context_envelope(&prompt) {
                            expected.push((prompt, value["timestamp"].as_str().map(str::to_owned)));
                        }
                        Ok(())
                    },
                )
                .unwrap();
                let mut page = load_session_turn_log(&database, &home, id, Some(20), true)
                    .await
                    .unwrap();
                let header: Value = serde_json::from_str(
                    &BufReader::new(File::open(&path).unwrap())
                        .lines()
                        .next()
                        .unwrap()
                        .unwrap(),
                )
                .unwrap();
                if header["payload"]["parent_thread_id"].as_str().is_some() {
                    assert!(
                        page.parent_session_id.is_some(),
                        "missing parent input route for session {id}"
                    );
                }
                let mut loaded = Vec::new();
                let mut skipped = page.skipped_lines;
                loop {
                    assert!(page.inputs_only);
                    assert_eq!(
                        page.total_turns,
                        expected.len() as u64,
                        "input count differs for session {id}"
                    );
                    for turn in &page.turns {
                        let source = &expected[turn.ordinal as usize - 1];
                        assert!(
                            turn.user_prompt == source.0,
                            "input bytes differ for session {id}"
                        );
                        assert!(
                            turn.timestamp == source.1,
                            "input timestamp differs for session {id}"
                        );
                        assert!(turn.assistant_response.is_none());
                        loaded.push(turn.ordinal);
                    }
                    let Some(cursor) = page.next_cursor else {
                        break;
                    };
                    page = load_earlier_session_turn_log(&database, &home, id, cursor)
                        .await
                        .unwrap();
                    skipped = skipped.max(page.skipped_lines);
                }
                loaded.sort_unstable();
                assert_eq!(loaded, (1..=expected.len() as u64).collect::<Vec<_>>());
                println!("input_retention session={id} verified_inputs={} original_bytes=true original_timestamps=true assistant_output=false skipped_input_records={skipped}", expected.len());
            }
        });
    }

    #[test]
    #[ignore = "Read-only recovered Claude input comparison; no private input output"]
    fn real_claude_original_inputs_match_recovery_without_content_output() {
        tauri::async_runtime::block_on(async {
            let id = std::env::var("DEBRIEF_CLAUDE_INPUT_SESSION_ID")
                .unwrap()
                .parse::<i64>()
                .unwrap();
            let expected_path = std::env::var_os("DEBRIEF_EXPECTED_INPUTS_FILE").unwrap();
            let expected: Vec<Value> = BufReader::new(File::open(expected_path).unwrap())
                .lines()
                .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
                .collect();
            let home = PathBuf::from(std::env::var_os("HOME").unwrap());
            let mut page =
                load_session_turn_log(&home.join(".debrief/debrief.db"), &home, id, Some(20), true)
                    .await
                    .unwrap();
            assert!(page.inputs_only);
            assert_eq!(page.total_turns, expected.len() as u64);
            let mut verified = 0;
            loop {
                for turn in &page.turns {
                    let input = &expected[turn.ordinal as usize - 1];
                    assert!(
                        turn.user_prompt == input["text"].as_str().unwrap(),
                        "original input bytes differ at ordinal {}",
                        turn.ordinal
                    );
                    assert!(
                        turn.timestamp.as_deref() == input["timestamp"].as_str(),
                        "original timestamp differs at ordinal {}",
                        turn.ordinal
                    );
                    assert_eq!(turn.prompt_source, PromptSource::User);
                    assert!(turn.assistant_response.is_none());
                    verified += 1;
                }
                let Some(cursor) = page.next_cursor else {
                    break;
                };
                page = load_earlier_session_turn_log(
                    &home.join(".debrief/debrief.db"),
                    &home,
                    id,
                    cursor,
                )
                .await
                .unwrap();
            }
            assert_eq!(verified, expected.len());
            println!("claude_input_recovery session={id} verified_inputs={verified} exact_text=true exact_timestamps=true includes_queued_inputs=true includes_command_args=true compact_summaries=false");
        });
    }

    #[test]
    fn returns_only_the_latest_bounded_turn_page() {
        let input = json_lines(
            &(1..=4)
                .flat_map(|ordinal| {
                    [
                        json!({"type":"user","message":{"role":"user","content":format!("prompt {ordinal}")}}),
                        json!({"type":"assistant","message":{"role":"assistant","content":format!("response {ordinal}")}}),
                    ]
                })
                .collect::<Vec<_>>(),
        );

        let page = parse_turn_log(Cursor::new(input), SessionTool::ClaudeCode, 33, 2).unwrap();

        assert_eq!(page.total_turns, 4);
        assert!(page.has_earlier);
        assert_eq!(
            page.turns
                .iter()
                .map(|turn| turn.ordinal)
                .collect::<Vec<_>>(),
            vec![3, 4],
        );
    }

    #[test]
    fn oversized_line_is_discarded_before_later_valid_turns() {
        let mut input = vec![b'x'; MAX_LINE_BYTES + 1];
        input.push(b'\n');
        input.extend(json_lines(&[
            json!({"type":"user","message":{"role":"user","content":"still visible"}}),
            json!({"type":"assistant","message":{"role":"assistant","content":"still paired"}}),
        ]));

        let page = parse_turn_log(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            44,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap();

        assert_eq!(page.skipped_lines, 1);
        assert_eq!(page.turns.len(), 1);
        assert_eq!(page.turns[0].user_prompt, "still visible");
        assert_eq!(
            page.turns[0].assistant_response.as_deref(),
            Some("still paired"),
        );
    }

    #[test]
    fn claude_input_history_keeps_queued_requests_and_goal_args_without_compaction_summaries() {
        let queued = "  Rebuild the original game\n\n保留空白 🌏  ";
        let goal = "  Original goal\n\tkeep these bytes  ";
        let input = json_lines(&[
            json!({"type":"user","timestamp":"2026-11-09T01:00:00Z","message":{"role":"user","content":"first original input"}}),
            json!({"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-09T01:01:00Z","content":queued}),
            json!({"type":"queue-operation","operation":"remove","timestamp":"2026-11-09T01:01:01Z","content":queued,"commandUuid":"queued-1","reason":"absorbed_mid_turn"}),
            json!({"type":"attachment","timestamp":"2026-11-09T01:01:01Z","attachment":{"type":"queued_command","prompt":queued,"humanTurn":true,"origin":{"kind":"human"},"source_uuid":"queued-1"}}),
            json!({"type":"attachment","timestamp":"2026-11-09T01:01:02Z","attachment":{"type":"queued_command","prompt":"Agent completion is not user input","origin":{"kind":"agent"}}}),
            json!({"type":"user","timestamp":"2026-11-09T01:02:00Z","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"message":{"role":"user","content":"COMPACTION_SUMMARY_MUST_NOT_REPLACE_INPUT"}}),
            json!({"type":"user","timestamp":"2026-11-09T01:03:00Z","message":{"role":"user","content":format!("<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>{goal}</command-args>")}}),
            json!({"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal set: duplicated output</local-command-stdout>"}}),
            json!({"type":"user","isMeta":true,"message":{"role":"user","content":"automated hook instructions"}}),
            json!({"type":"queue-operation","operation":"enqueue","content":"<task-notification>Agent completed</task-notification>"}),
        ]);
        let parsed = parse_raw_turn_log_mode(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            9464,
            20,
            None,
            true,
        )
        .unwrap();
        let page = project_turn_log(parsed, 20, None).unwrap();
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns[0].user_prompt, "first original input");
        assert_eq!(page.turns[1].user_prompt, queued);
        assert_eq!(
            page.turns[1].timestamp.as_deref(),
            Some("2026-11-09T01:01:00Z")
        );
        assert_eq!(page.turns[1].prompt_source, PromptSource::User);
        assert_eq!(page.turns[2].user_prompt, goal);
        assert!(page
            .turns
            .iter()
            .all(|turn| turn.assistant_response.is_none()));
    }

    #[test]
    fn claude_repeated_queue_inputs_stay_distinct_and_unconfirmed_inputs_remain_visible() {
        let text = "same exact user request";
        let input = json_lines(&[
            json!({"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-09T01:00:00Z","content":text}),
            json!({"type":"attachment","attachment":{"type":"queued_command","prompt":text,"humanTurn":true,"origin":{"kind":"human"}}}),
            json!({"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-09T02:00:00Z","content":text}),
            json!({"type":"attachment","attachment":{"type":"queued_command","prompt":text,"humanTurn":true,"origin":{"kind":"human"}}}),
            json!({"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-09T03:00:00Z","content":"queued but not delivered yet"}),
            json!({"type":"attachment","isMeta":true,"attachment":{"type":"queued_command","prompt":"queued but not delivered yet","humanTurn":true,"origin":{"kind":"human"}}}),
        ]);
        let parsed = parse_raw_turn_log_mode(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            11,
            20,
            None,
            true,
        )
        .unwrap();
        let page = project_turn_log(parsed, 20, None).unwrap();
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns[0].user_prompt, text);
        assert_eq!(page.turns[1].user_prompt, text);
        assert_ne!(page.turns[0].timestamp, page.turns[1].timestamp);
        assert_eq!(page.turns[2].prompt_source, PromptSource::Unconfirmed);
    }

    #[test]
    fn claude_keeps_standalone_human_delivery_blank_blocks_and_literal_summary_prose() {
        let input = json_lines(&[
            json!({"type":"attachment","timestamp":"2026-11-09T01:00:00Z","attachment":{"type":"queued_command","prompt":"exact human delivery","humanTurn":true,"origin":{"kind":"human"}}}),
            json!({"type":"user","timestamp":"2026-11-09T02:00:00Z","message":{"role":"user","content":[{"type":"text","text":"first"},{"type":"text","text":"  \t"},{"type":"text","text":"last"}]}}),
            json!({"type":"user","timestamp":"2026-11-09T03:00:00Z","message":{"role":"user","content":"This session is being continued: a literal user quote"}}),
        ]);
        let parsed = parse_raw_turn_log_mode(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            11,
            20,
            None,
            true,
        )
        .unwrap();
        let page = project_turn_log(parsed, 20, None).unwrap();
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns[0].prompt_source, PromptSource::User);
        assert_eq!(page.turns[1].user_prompt, "first\n\n  \t\n\nlast");
        assert_eq!(page.turns[2].prompt_source, PromptSource::User);
    }

    #[test]
    fn long_assistant_output_never_clears_original_input_or_timestamp() {
        let prompt = "  長任務原始輸入\n保留空白與時間 🌏  ";
        let timestamp = "2026-11-09T01:23:45.678Z";
        let mut turn = PendingTurn::new(
            1,
            Some(timestamp.to_owned()),
            prompt.to_owned(),
            PromptSource::User,
        );
        for _ in 0..4 {
            turn.push_assistant("x".repeat(MAX_ACCEPTED_TURN_BYTES / 2));
        }
        let stored = turn.finish();
        assert_eq!(stored.user_prompt, prompt);
        assert_eq!(stored.timestamp.as_deref(), Some(timestamp));
        assert!(!stored.oversized);
        assert_eq!(stored.assistant_response, None);
    }

    #[test]
    fn input_only_pages_preserve_repeated_prompts_timestamps_and_confirmed_literal_context() {
        let prompt = "  # 原始輸入\n\n```ts\nconst value = 1;\n```\n\t🌏  ";
        let timestamp = "2026-11-09T01:23:45.678Z";
        let mut records = vec![
            json!({"timestamp":timestamp,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":prompt}]}}),
            modern_user_completion(json!([{"type":"text","text":prompt}])),
        ];
        for _ in 0..4 {
            records.push(json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"x".repeat(MAX_ACCEPTED_TURN_BYTES)}]}}));
        }
        records.push(json!({"timestamp":"2026-11-09T02:00:00Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":prompt}]}}));
        for _ in 0..30 {
            records.push(codex_input(json!([{"type":"input_text","text":"<environment_context>injected</environment_context>"}])));
        }
        let literal = "<environment_context>user literal</environment_context>";
        records.push(codex_input(json!([{"type":"input_text","text":literal}])));
        records.push(modern_user_completion(
            json!([{"type":"text","text":literal}]),
        ));
        let parsed = parse_raw_turn_log_mode(
            Cursor::new(json_lines(&records)),
            SessionTool::Codex,
            11,
            20,
            None,
            true,
        )
        .unwrap();
        let page = project_turn_log(parsed, 20, None).unwrap();
        assert!(page.inputs_only);
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns[0].user_prompt, prompt);
        assert_eq!(page.turns[0].timestamp.as_deref(), Some(timestamp));
        assert_eq!(page.turns[0].prompt_source, PromptSource::User);
        assert_eq!(page.turns[1].user_prompt, prompt);
        assert_eq!(
            page.turns[1].timestamp.as_deref(),
            Some("2026-11-09T02:00:00Z")
        );
        assert_eq!(page.turns[2].user_prompt, literal);
        assert_eq!(page.turns[2].prompt_source, PromptSource::User);
        assert!(page
            .turns
            .iter()
            .all(|turn| turn.assistant_response.is_none()));
        assert!(page.returned_bytes < 1024);
    }

    #[test]
    fn accepted_turn_over_safety_cap_returns_truthful_error() {
        let input = json_lines(&[json!({
            "type":"user",
            "message":{"role":"user","content":"x".repeat(MAX_ACCEPTED_TURN_BYTES + 1)}
        })]);

        let error = parse_turn_log(
            Cursor::new(input),
            SessionTool::ClaudeCode,
            55,
            DEFAULT_TURN_LIMIT,
        )
        .unwrap_err();

        assert_eq!(error, TurnLogError::AcceptedTurnTooLarge);
        assert!(!error.user_message().contains('/'));
    }

    #[test]
    fn canonical_source_must_match_tool_root_and_jsonl_extension() {
        let home = temp_directory("turn-log-path");
        let claude_root = home.join(".claude").join("projects").join("fixture");
        let codex_root = home.join(".codex").join("sessions");
        let outside = home.join("outside");
        fs::create_dir_all(&claude_root).unwrap();
        fs::create_dir_all(&codex_root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let claude_source = claude_root.join("session.jsonl");
        let codex_source = codex_root.join("rollout.jsonl");
        let wrong_extension = claude_root.join("session.txt");
        let outside_source = outside.join("session.jsonl");
        fs::write(&claude_source, b"").unwrap();
        fs::write(&codex_source, b"").unwrap();
        fs::write(&wrong_extension, b"").unwrap();
        fs::write(&outside_source, b"").unwrap();
        let escaped_link = claude_root.join("escaped.jsonl");
        symlink(&outside_source, &escaped_link).unwrap();

        assert_eq!(
            validate_source_path(&home, SessionTool::ClaudeCode, &claude_source).unwrap(),
            fs::canonicalize(&claude_source).unwrap(),
        );
        assert!(matches!(
            validate_source_path(&home, SessionTool::Codex, &claude_source),
            Err(TurnLogError::SourceOutsideAllowedRoot),
        ));
        assert!(matches!(
            validate_source_path(&home, SessionTool::ClaudeCode, &wrong_extension),
            Err(TurnLogError::SourceOutsideAllowedRoot),
        ));
        assert!(matches!(
            validate_source_path(&home, SessionTool::ClaudeCode, &escaped_link),
            Err(TurnLogError::SourceOutsideAllowedRoot),
        ));

        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn source_is_resolved_only_from_a_read_only_database_session_row() {
        tauri::async_runtime::block_on(async {
            let directory = temp_directory("turn-log-db");
            fs::create_dir_all(&directory).unwrap();
            let database_path = directory.join("debrief.db");
            let source_path = directory.join("session.jsonl");
            fs::write(&source_path, b"").unwrap();
            let options = SqliteConnectOptions::new()
                .filename(&database_path)
                .create_if_missing(true);
            let mut connection = SqliteConnection::connect_with(&options).await.unwrap();
            sqlx::raw_sql(include_str!("../../../core/migrations/001_initial.sql"))
                .execute(&mut connection)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO projects (id, path, name) VALUES (1, '/tmp/project', 'Project')",
            )
            .execute(&mut connection)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO sessions (id, project_id, tool, source_path)
                 VALUES (71, 1, 'codex', ?)",
            )
            .bind(source_path.to_string_lossy().to_string())
            .execute(&mut connection)
            .await
            .unwrap();
            connection.close().await.unwrap();

            let (tool, resolved) = query_session_source(&database_path, 71).await.unwrap();
            assert_eq!(tool, SessionTool::Codex);
            assert_eq!(resolved, source_path);
            assert_eq!(
                query_session_source(&database_path, 72).await.unwrap_err(),
                TurnLogError::SessionNotFound,
            );

            fs::remove_dir_all(directory).unwrap();
        });
    }

    fn json_lines(values: &[Value]) -> Vec<u8> {
        values
            .iter()
            .flat_map(|value| {
                let mut encoded = serde_json::to_vec(value).unwrap();
                encoded.push(b'\n');
                encoded
            })
            .collect()
    }

    fn preferred_prompt(prompt_number: u64, prompt_text: &str) -> PreferredPrompt {
        PreferredPrompt {
            prompt_number,
            prompt_text: prompt_text.to_owned(),
            created_at_epoch: prompt_number as i64,
        }
    }

    fn turn_content_hash(prompt: &str, assistant: Option<&str>) -> u64 {
        let mut hasher = DefaultHasher::new();
        prompt.hash(&mut hasher);
        assistant.hash(&mut hasher);
        hasher.finish()
    }

    fn serve_http(responses: Vec<Vec<u8>>) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for response in responses {
                let deadline = Instant::now() + Duration::from_secs(2);
                let (mut stream, _) = loop {
                    match listener.accept() {
                        Ok(connection) => break connection,
                        Err(error)
                            if error.kind() == ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => panic!("bounded fixture accept failed: {error}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(1)))
                    .unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(1)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                requests.push(request_line.trim_end().to_owned());
                let mut headers_complete = false;
                for _ in 0..64 {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    if header == "\r\n" || header.is_empty() {
                        headers_complete = true;
                        break;
                    }
                }
                assert!(headers_complete, "bounded fixture header limit exceeded");
                stream.write_all(&response).unwrap();
            }
            requests
        });
        (format!("http://{address}"), handle)
    }

    fn json_response(body: &str) -> Vec<u8> {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len(),
        )
        .into_bytes()
    }

    fn oversized_response(content_length: usize) -> Vec<u8> {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {content_length}\r\nConnection: close\r\n\r\n",
        )
        .into_bytes()
    }

    fn temp_directory(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("debrief-{label}-{}-{nonce}", std::process::id(),))
    }

    #[test]
    fn fast_inputs_only_path_matches_full_parse_on_turns_ordinals_hashes_and_skips() {
        // Claude fixture covering user prompts, tool_result noise, progress noise,
        // reordered keys, duplicate keys, malformed JSON, queue-operation, attachment,
        // command args, compact summaries, isMeta, and blank text blocks.
        let mut claude_bytes = Vec::new();
        let claude_lines: &[&str] = &[
            r#"{"type":"progress","timestamp":"2026-08-01T00:00:00Z","data":{"chunk":"noise"}}"#,
            r#"{"type":"user","timestamp":"2026-08-01T00:01:00Z","message":{"role":"user","content":"first prompt"}}"#,
            r#"{"type":"assistant","timestamp":"2026-08-01T00:01:01Z","message":{"role":"assistant","content":[{"type":"text","text":"reply 1"}]}}"#,
            r#"{"type":"user","timestamp":"2026-08-01T00:01:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"huge tool output"}]}}"#,
            r#"{"message":{"content":[{"text":"reordered block","type":"text"},{"type":"text","text":"  \t"},{"type":"text","text":"tail"}],"role":"user"},"timestamp":"2026-08-01T00:02:00Z","type":"user"}"#,
            r#"{"type":"progress","type":"user","timestamp":"2026-08-01T00:02:30Z","message":{"role":"user","content":"duplicate key wins"}}"#,
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"meta skipped"}}"#,
            r#"{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"compact skipped"}}"#,
            r#"{"type":"user","timestamp":"2026-08-01T00:03:00Z","message":{"role":"user","content":"<command-name>/goal</command-name><command-message>goal</command-message><command-args>extracted arg</command-args>"}}"#,
            r#"{"type":"queue-operation","operation":"enqueue","timestamp":"2026-08-01T00:04:00Z","content":"queued item"}"#,
            r#"{"type":"attachment","timestamp":"2026-08-01T00:04:01Z","attachment":{"type":"queued_command","prompt":"queued item","humanTurn":true,"origin":{"kind":"human"}}}"#,
            r#"not-valid-json{"#,
            r#"{"type":"progress","trailing":}"#,
            r#"{"type":"user","message":{"role":"user","content":123}}"#,
            r#"42"#,
            r#"[1,2,3]"#,
        ];
        for raw in claude_lines {
            claude_bytes.extend_from_slice(raw.as_bytes());
            claude_bytes.push(b'\n');
        }

        let fast_claude = parse_raw_turn_log_mode(
            Cursor::new(&claude_bytes),
            SessionTool::ClaudeCode,
            701,
            20,
            None,
            true,
        )
        .unwrap();
        let full_claude = parse_raw_turn_log_mode(
            Cursor::new(&claude_bytes),
            SessionTool::ClaudeCode,
            701,
            20,
            None,
            false,
        )
        .unwrap();
        let expected_claude_turns: Vec<&StoredTurn> = full_claude
            .turns
            .iter()
            .filter(|turn| turn.prompt_source != PromptSource::System)
            .collect();
        assert_eq!(fast_claude.skipped_lines, full_claude.skipped_lines);
        assert_eq!(fast_claude.skipped_lines, 2);
        assert_eq!(fast_claude.total_turns, expected_claude_turns.len() as u64);
        assert_eq!(fast_claude.turns.len(), expected_claude_turns.len());
        for (idx, (fast_turn, full_turn)) in fast_claude
            .turns
            .iter()
            .zip(expected_claude_turns.iter())
            .enumerate()
        {
            assert_eq!(fast_turn.ordinal, idx as u64 + 1);
            assert_eq!(fast_turn.user_prompt, full_turn.user_prompt);
            assert_eq!(fast_turn.timestamp, full_turn.timestamp);
            assert_eq!(fast_turn.prompt_source, full_turn.prompt_source);
            assert_eq!(fast_turn.input_hash(), full_turn.input_hash());
            assert!(fast_turn.assistant_response.is_none());
        }

        // Codex fixture covering user messages, assistant/tool noise, confirmations,
        // reordered keys, system envelopes, and malformed JSON.
        let mut codex_bytes = Vec::new();
        let codex_lines: &[&str] = &[
            r#"{"type":"session_meta","payload":{"id":"abc"}}"#,
            r#"{"type":"response_item","timestamp":"2026-08-01T01:00:00Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>sys</environment_context>"}]}}"#,
            r#"{"type":"response_item","timestamp":"2026-08-01T01:01:00Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"codex prompt 1"}]}}"#,
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"codex prompt 1"}}"#,
            r#"{"type":"response_item","payload":{"type":"function_call_output","output":"big tool output"}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"codex answer 1"}]}}"#,
            r#"{"payload":{"role":"user","content":[{"type":"input_text","text":"codex prompt 2"}],"type":"message"},"timestamp":"2026-08-01T01:02:00Z","type":"response_item"}"#,
            r#"{"payload":{"item":{"content":[{"text":"codex prompt 2","type":"text"}],"type":"UserMessage"},"type":"item_completed"},"type":"event_msg"}"#,
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total":100}}}"#,
            r#"broken codex json"#,
        ];
        for raw in codex_lines {
            codex_bytes.extend_from_slice(raw.as_bytes());
            codex_bytes.push(b'\n');
        }
        let fast_codex = parse_raw_turn_log_mode(
            Cursor::new(&codex_bytes),
            SessionTool::Codex,
            702,
            20,
            None,
            true,
        )
        .unwrap();
        let full_codex = parse_raw_turn_log_mode(
            Cursor::new(&codex_bytes),
            SessionTool::Codex,
            702,
            20,
            None,
            false,
        )
        .unwrap();
        let expected_codex_turns: Vec<&StoredTurn> = full_codex
            .turns
            .iter()
            .filter(|turn| turn.prompt_source != PromptSource::System)
            .collect();
        assert_eq!(fast_codex.skipped_lines, full_codex.skipped_lines);
        assert_eq!(fast_codex.skipped_lines, 1);
        assert_eq!(fast_codex.total_turns, expected_codex_turns.len() as u64);
        assert_eq!(fast_codex.turns.len(), expected_codex_turns.len());
        for (idx, (fast_turn, full_turn)) in fast_codex
            .turns
            .iter()
            .zip(expected_codex_turns.iter())
            .enumerate()
        {
            assert_eq!(fast_turn.ordinal, idx as u64 + 1);
            assert_eq!(fast_turn.user_prompt, full_turn.user_prompt);
            assert_eq!(fast_turn.timestamp, full_turn.timestamp);
            assert_eq!(fast_turn.prompt_source, full_turn.prompt_source);
            assert_eq!(fast_turn.input_hash(), full_turn.input_hash());
            assert!(fast_turn.assistant_response.is_none());
        }
    }

    #[test]
    #[ignore = "Empirical benchmark: 40MB Claude JSONL inputs_only load"]
    fn bench_turn_log_inputs_only_40mb() {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let dir = temp_directory("bench-turn-log-40mb");
        fs::create_dir_all(&dir).unwrap();
        let _guard = TempDirGuard(dir.clone());
        let source_path = dir.join("session-40mb.jsonl");

        const TURNS: usize = 200;
        const NOISE_PER_TURN: usize = 24; // 4,800 noise lines * ~8.4KB ~= 40MB
        let noise_payload = "x".repeat(8_200);
        {
            let file = File::create(&source_path).unwrap();
            let mut writer = std::io::BufWriter::with_capacity(256 * 1024, file);
            for turn in 0..TURNS {
                let ts = format!("2026-08-01T00:{:02}:{:02}Z", (turn / 60) % 60, turn % 60);
                let user_line = serde_json::to_vec(&json!({
                    "type": "user",
                    "timestamp": ts,
                    "message": {
                        "role": "user",
                        "content": format!("Benchmark user prompt #{turn}: inspect turn log streaming performance.")
                    }
                }))
                .unwrap();
                writer.write_all(&user_line).unwrap();
                writer.write_all(b"\n").unwrap();

                let assistant_line = serde_json::to_vec(&json!({
                    "type": "assistant",
                    "timestamp": ts,
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": format!("Assistant answer for turn #{turn}.")}]
                    }
                }))
                .unwrap();
                writer.write_all(&assistant_line).unwrap();
                writer.write_all(b"\n").unwrap();

                for n in 0..NOISE_PER_TURN {
                    let noise = if n % 2 == 0 {
                        json!({
                            "type": "progress",
                            "timestamp": ts,
                            "data": {"status": "running", "chunk": noise_payload}
                        })
                    } else {
                        json!({
                            "type": "user",
                            "timestamp": ts,
                            "message": {
                                "role": "user",
                                "content": [{"type": "tool_result", "tool_use_id": format!("tu_{turn}_{n}"), "content": noise_payload}]
                            }
                        })
                    };
                    let bytes = serde_json::to_vec(&noise).unwrap();
                    writer.write_all(&bytes).unwrap();
                    writer.write_all(b"\n").unwrap();
                }
            }
            writer.flush().unwrap();
        }

        let file_bytes = fs::metadata(&source_path).unwrap().len();
        let run_once = || {
            let (parsed, fingerprint) = cursor::read_initial_mode(
                &source_path,
                SessionTool::ClaudeCode,
                900_001,
                DEFAULT_TURN_LIMIT,
                None,
                true,
            )
            .unwrap();
            cursor::finish_initial(
                parsed,
                SessionTool::ClaudeCode,
                source_path.clone(),
                source_path.clone(),
                fingerprint,
                DEFAULT_TURN_LIMIT,
                None,
            )
            .unwrap()
        };

        // Warmup
        let warm = run_once();
        assert_eq!(warm.total_turns, TURNS as u64);
        assert_eq!(warm.turns.len(), DEFAULT_TURN_LIMIT);
        assert!(warm.inputs_only);

        let iterations = 5;
        let mut raw_ms = Vec::with_capacity(iterations);
        for _ in 0..iterations {
            let start = Instant::now();
            let page = run_once();
            let ms = (start.elapsed().as_secs_f64() * 1_000.0 * 1_000.0).round() / 1_000.0;
            assert_eq!(page.total_turns, TURNS as u64);
            assert_eq!(page.turns.len(), DEFAULT_TURN_LIMIT);
            raw_ms.push(ms);
        }
        let mut sorted = raw_ms.clone();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let p50 = sorted[((sorted.len() as f64 * 0.5).ceil() as usize).saturating_sub(1)];
        let p95 = sorted[((sorted.len() as f64 * 0.95).ceil() as usize).saturating_sub(1)];
        let mean = ((raw_ms.iter().sum::<f64>() / raw_ms.len() as f64) * 1_000.0).round() / 1_000.0;
        let report = json!({
            "name": "bench_turn_log_inputs_only_40mb",
            "fileBytes": file_bytes,
            "totalTurns": TURNS,
            "returnedTurns": DEFAULT_TURN_LIMIT,
            "iterations": iterations,
            "p50Ms": p50,
            "p95Ms": p95,
            "meanMs": mean,
            "minMs": sorted[0],
            "maxMs": sorted[sorted.len() - 1],
            "rawMs": raw_ms,
        });
        println!("BENCH_JSON:{report}");
    }
}
