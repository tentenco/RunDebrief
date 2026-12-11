//! Ephemeral offsets only. No prompt/response content survives in this registry.
use super::*;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

pub(super) const MAX_METADATA_TURNS: usize = 20_000;
const MAX_REGISTRY_SESSIONS: usize = 5;
const MAX_EARLIER_INPUT_BYTES: u64 = 32 * 1024 * 1024;
const EARLIER_DEADLINE: Duration = Duration::from_secs(2);

#[derive(Clone, Debug)]
pub(super) struct TurnBoundary {
    start: u64,
    end: u64,
    ordinal: u64,
    bytes: usize,
    oversized: bool,
    confirmed_projection: bool,
    recovered_input: bool,
    input_hash: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Fingerprint {
    dev: u64,
    inode: u64,
    len: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}
impl Fingerprint {
    fn accepts(&self, current: &Self, inputs_only: bool) -> bool {
        if inputs_only {
            self.dev == current.dev && self.inode == current.inode && current.len >= self.len
        } else {
            self == current
        }
    }

    fn matches_source(&self, path: &Path, inputs_only: bool) -> bool {
        Self::read_path(path).is_ok_and(|current| self.accepts(&current, inputs_only))
    }
    fn read(file: &File) -> Result<Self, TurnLogError> {
        let m = file.metadata().map_err(|_| TurnLogError::ReadFailed)?;
        Ok(Self::from_metadata(&m))
    }
    fn read_path(path: &Path) -> Result<Self, TurnLogError> {
        let m = fs::metadata(path).map_err(|_| TurnLogError::StaleCursor)?;
        Ok(Self::from_metadata(&m))
    }
    fn from_metadata(m: &fs::Metadata) -> Self {
        Self {
            dev: m.dev(),
            inode: m.ino(),
            len: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        }
    }
}

#[derive(Clone)]
struct Entry {
    inputs_only: bool,
    revision: String,
    session_id: i64,
    tool: SessionTool,
    path: PathBuf,
    source_mapping: PathBuf,
    fingerprint: Fingerprint,
    boundaries: Arc<Vec<TurnBoundary>>,
    skipped_lines: u64,
    limit: usize,
    busy: bool,
}
static REGISTRY: OnceLock<Mutex<VecDeque<Entry>>> = OnceLock::new();
static REVISION: AtomicU64 = AtomicU64::new(1);
fn registry() -> &'static Mutex<VecDeque<Entry>> {
    REGISTRY.get_or_init(|| Mutex::new(VecDeque::new()))
}

pub(super) fn record_boundary(
    boundaries: &mut Option<Vec<TurnBoundary>>,
    start: u64,
    end: u64,
    turn: &StoredTurn,
) {
    let Some(entries) = boundaries else {
        return;
    };
    if entries.len() == MAX_METADATA_TURNS {
        *boundaries = None;
        return;
    }
    entries.push(TurnBoundary {
        start,
        end,
        ordinal: turn.ordinal,
        bytes: turn.retained_bytes(),
        oversized: turn.oversized,
        confirmed_projection: false,
        recovered_input: false,
        input_hash: None,
    });
}

pub(super) fn record_input_boundary(
    boundaries: &mut Option<Vec<TurnBoundary>>,
    start: u64,
    end: u64,
    turn: &StoredTurn,
    recovered: bool,
) {
    record_boundary(boundaries, start, end, turn);
    if let Some(boundary) = boundaries.as_mut().and_then(|entries| entries.last_mut()) {
        boundary.confirmed_projection = turn.prompt_source == PromptSource::User;
        boundary.recovered_input = recovered;
        boundary.input_hash = Some(turn.input_hash());
    }
}

#[cfg(test)]
pub(super) fn read_initial(
    path: &Path,
    tool: SessionTool,
    session_id: i64,
    limit: usize,
    reconciliation_cap: Option<usize>,
) -> Result<(ParsedTurnLog, Fingerprint), TurnLogError> {
    read_initial_mode(path, tool, session_id, limit, reconciliation_cap, false)
}

pub(super) fn read_initial_mode(
    path: &Path,
    tool: SessionTool,
    session_id: i64,
    limit: usize,
    reconciliation_cap: Option<usize>,
    inputs_only: bool,
) -> Result<(ParsedTurnLog, Fingerprint), TurnLogError> {
    let file = File::open(path).map_err(|_| TurnLogError::SourceUnavailable)?;
    let fingerprint = Fingerprint::read(&file)?;
    let buf_cap = (fingerprint.len as usize).clamp(8 * 1024, TURN_LOG_BUF_CAPACITY);
    let parsed = parse_raw_turn_log_mode(
        BufReader::with_capacity(
            buf_cap,
            (&file).take(if inputs_only {
                fingerprint.len
            } else {
                u64::MAX
            }),
        ),
        tool,
        session_id,
        limit,
        reconciliation_cap,
        inputs_only,
    )?;
    if !fingerprint.accepts(&Fingerprint::read(&file)?, inputs_only)
        || !fingerprint.matches_source(path, inputs_only)
    {
        return Err(TurnLogError::StaleCursor);
    }
    Ok((parsed, fingerprint))
}

pub(super) fn finish_initial(
    mut parsed: ParsedTurnLog,
    tool: SessionTool,
    path: PathBuf,
    source_mapping: PathBuf,
    fingerprint: Fingerprint,
    limit: usize,
    preferred: Option<&[PreferredPrompt]>,
) -> Result<SessionTurnLogPage, TurnLogError> {
    let inputs_only = parsed.inputs_only;
    let initial_current = Fingerprint::read_path(&path)?;
    if !fingerprint.accepts(&initial_current, inputs_only) {
        return Err(TurnLogError::StaleCursor);
    }
    let projection = preferred
        .filter(|_| parsed.hybrid_eligible && parsed.total_turns == parsed.turns.len() as u64)
        .and_then(|prompts| {
            unique_exact_subsequence(&parsed.turns, prompts).map(|indices| (indices, prompts))
        });
    let boundaries = parsed.boundaries.take().map(|raw| match projection {
        Some((indices, prompts)) => indices
            .into_iter()
            .zip(prompts)
            .map(|(index, prompt)| {
                let mut boundary = raw[index].clone();
                boundary.ordinal = prompt.prompt_number;
                boundary.confirmed_projection = true;
                boundary
            })
            .collect(),
        None => raw,
    });
    let mut page = project_turn_log(parsed, limit, preferred)?;
    let mut verified_input_bytes = 0_u64;
    if inputs_only {
        let current = Fingerprint::read_path(&path)?;
        if !fingerprint.accepts(&current, true) {
            return Err(TurnLogError::StaleCursor);
        }
        // When the file's full Fingerprint (dev, inode, len, mtime, ctime) is strictly
        // unchanged since read_initial_mode, every accepted turn was already parsed and
        // hashed from those exact bytes. Only seek and re-verify when the file grew/changed.
        if current != fingerprint {
            if let Some(boundaries) = boundaries.as_ref() {
                let mut file = File::open(&path).map_err(|_| TurnLogError::StaleCursor)?;
                for turn in &page.turns {
                    let boundary = boundaries
                        .binary_search_by_key(&turn.ordinal, |boundary| boundary.ordinal)
                        .ok()
                        .map(|index| &boundaries[index])
                        .ok_or(TurnLogError::StaleCursor)?;
                    let span = boundary
                        .end
                        .checked_sub(boundary.start)
                        .filter(|span| *span <= MAX_EARLIER_INPUT_BYTES)
                        .ok_or(TurnLogError::PageBudgetExceeded)?;
                    file.seek(SeekFrom::Start(boundary.start))
                        .map_err(|_| TurnLogError::ReadFailed)?;
                    let buf_cap = (span as usize).clamp(8 * 1024, TURN_LOG_BUF_CAPACITY);
                    let actual = read_boundary_turn(
                        BufReader::with_capacity(buf_cap, (&mut file).take(span)),
                        tool,
                        page.session_id,
                        boundary,
                    )?;
                    verified_input_bytes += span;
                    if boundary.input_hash != Some(actual.input_hash()) {
                        return Err(TurnLogError::StaleCursor);
                    }
                }
            } else {
                return Err(TurnLogError::StaleCursor);
            }
            if !fingerprint.matches_source(&path, true) {
                return Err(TurnLogError::StaleCursor);
            }
        }
    }
    let mut entries = registry().lock().map_err(|_| TurnLogError::WorkerFailed)?;
    entries.retain(|entry| entry.session_id != page.session_id);
    let revision = format!("turns-{}", REVISION.fetch_add(1, Ordering::Relaxed));
    page.source_revision = Some(revision.clone());
    page.read_bytes = fingerprint.len.saturating_add(verified_input_bytes);
    let Some(boundaries) = boundaries else {
        page.continuation_unavailable = page.has_earlier;
        return Ok(page);
    };
    if page.has_earlier {
        let oldest = page.turns.first().ok_or(TurnLogError::ReadFailed)?.ordinal;
        let before = boundaries
            .iter()
            .position(|boundary| boundary.ordinal == oldest)
            .ok_or(TurnLogError::ReadFailed)?;
        page.next_cursor = Some(format!("{revision}:{before}"));
        if inputs_only {
            page.first_cursor = Some(format!("{revision}:1"));
        }
    }
    entries.push_back(Entry {
        inputs_only,
        revision,
        session_id: page.session_id,
        tool,
        path,
        source_mapping,
        fingerprint,
        boundaries: Arc::new(boundaries),
        skipped_lines: page.skipped_lines,
        limit,
        busy: false,
    });
    while entries.len() > MAX_REGISTRY_SESSIONS {
        entries.pop_front();
    }
    Ok(page)
}

pub(super) fn validate_page_revision(
    page: &SessionTurnLogPage,
    path: &Path,
) -> Result<(), TurnLogError> {
    let entries = registry().lock().map_err(|_| TurnLogError::WorkerFailed)?;
    let entry = entries
        .iter()
        .find(|entry| {
            Some(&entry.revision) == page.source_revision.as_ref()
                && entry.session_id == page.session_id
        })
        .ok_or(TurnLogError::StaleCursor)?;
    if entry.path != path || !entry.fingerprint.matches_source(path, entry.inputs_only) {
        return Err(TurnLogError::StaleCursor);
    }
    Ok(())
}

struct BusyLease(String);
impl Drop for BusyLease {
    fn drop(&mut self) {
        if let Ok(mut entries) = registry().lock() {
            if let Some(entry) = entries.iter_mut().find(|entry| entry.revision == self.0) {
                entry.busy = false;
            }
        }
    }
}

struct DeadlineReader<R> {
    reader: R,
    started: Instant,
    revision: String,
}
impl<R: Read> Read for DeadlineReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.started.elapsed() >= EARLIER_DEADLINE {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "page deadline"));
        }
        let current = registry()
            .lock()
            .map(|entries| entries.iter().any(|entry| entry.revision == self.revision))
            .unwrap_or(false);
        if !current {
            return Err(io::Error::other("stale cursor"));
        }
        self.reader.read(buffer)
    }
}

pub(super) fn read_earlier(
    session_id: i64,
    tool: SessionTool,
    path: &Path,
    source_mapping: &Path,
    token: &str,
) -> Result<SessionTurnLogPage, TurnLogError> {
    read_earlier_started(
        session_id,
        tool,
        path,
        source_mapping,
        token,
        Instant::now(),
    )
}
fn read_earlier_started(
    session_id: i64,
    tool: SessionTool,
    path: &Path,
    source_mapping: &Path,
    token: &str,
    started: Instant,
) -> Result<SessionTurnLogPage, TurnLogError> {
    if token.len() > 100 {
        return Err(TurnLogError::StaleCursor);
    }
    let (revision, before) = token.split_once(':').ok_or(TurnLogError::StaleCursor)?;
    let before = before
        .parse::<usize>()
        .map_err(|_| TurnLogError::StaleCursor)?;
    let entry = {
        let mut entries = registry().lock().map_err(|_| TurnLogError::WorkerFailed)?;
        let index = entries
            .iter()
            .position(|entry| {
                entry.revision == revision
                    && entry.session_id == session_id
                    && entry.tool == tool
                    && entry.path == path
                    && entry.source_mapping == source_mapping
            })
            .ok_or(TurnLogError::StaleCursor)?;
        let entry = &mut entries[index];
        if before == 0 || before >= entry.boundaries.len() {
            return Err(TurnLogError::StaleCursor);
        }
        if entry.busy {
            return Err(TurnLogError::PageBusy);
        }
        entry.busy = true;
        entry.clone()
    };
    let _lease = BusyLease(revision.to_owned());
    let mut file = File::open(path).map_err(|_| TurnLogError::StaleCursor)?;
    if !entry
        .fingerprint
        .accepts(&Fingerprint::read(&file)?, entry.inputs_only)
        || !entry.fingerprint.matches_source(path, entry.inputs_only)
    {
        return Err(TurnLogError::StaleCursor);
    }
    let mut start = before;
    let mut input_bytes = 0_u64;
    let mut output_bytes = 0_usize;
    for boundary in entry.boundaries[..before].iter().rev().take(entry.limit) {
        let span = boundary
            .end
            .checked_sub(boundary.start)
            .ok_or(TurnLogError::StaleCursor)?;
        if boundary.oversized || boundary.bytes > MAX_ACCEPTED_TURN_BYTES + MAX_TIMESTAMP_BYTES {
            if start == before {
                return Err(TurnLogError::AcceptedTurnTooLarge);
            }
            break;
        }
        if input_bytes + span > MAX_EARLIER_INPUT_BYTES
            || output_bytes + boundary.bytes > MAX_RETURNED_PAGE_BYTES
        {
            if start == before {
                return Err(TurnLogError::PageBudgetExceeded);
            }
            break;
        }
        input_bytes += span;
        output_bytes += boundary.bytes;
        start -= 1;
    }
    let mut turns = Vec::with_capacity(before - start);
    for boundary in &entry.boundaries[start..before] {
        if started.elapsed() >= EARLIER_DEADLINE {
            return Err(TurnLogError::PageBudgetExceeded);
        }
        file.seek(SeekFrom::Start(boundary.start))
            .map_err(|_| TurnLogError::ReadFailed)?;
        let span = boundary.end - boundary.start;
        let buf_cap = (span as usize).clamp(8 * 1024, TURN_LOG_BUF_CAPACITY);
        let reader = DeadlineReader {
            reader: (&mut file).take(span),
            started,
            revision: revision.to_owned(),
        };
        let parsed = read_boundary_turn(
            BufReader::with_capacity(buf_cap, reader),
            tool,
            session_id,
            boundary,
        );
        if started.elapsed() >= EARLIER_DEADLINE {
            return Err(TurnLogError::PageBudgetExceeded);
        }
        if !entry
            .fingerprint
            .accepts(&Fingerprint::read(&file)?, entry.inputs_only)
            || !entry.fingerprint.matches_source(path, entry.inputs_only)
        {
            return Err(TurnLogError::StaleCursor);
        }
        if !registry()
            .lock()
            .map_err(|_| TurnLogError::WorkerFailed)?
            .iter()
            .any(|candidate| candidate.revision == revision)
        {
            return Err(TurnLogError::StaleCursor);
        }
        let mut turn = parsed?;
        if turn.oversized || turn.retained_bytes() != boundary.bytes {
            return Err(TurnLogError::StaleCursor);
        }
        turn.ordinal = boundary.ordinal;
        if boundary.confirmed_projection {
            turn.prompt_source = PromptSource::User;
        }
        if entry.inputs_only && boundary.input_hash != Some(turn.input_hash()) {
            return Err(TurnLogError::StaleCursor);
        }
        turns.push(turn.into_session_turn());
    }
    if !entry
        .fingerprint
        .accepts(&Fingerprint::read(&file)?, entry.inputs_only)
        || !entry.fingerprint.matches_source(path, entry.inputs_only)
    {
        return Err(TurnLogError::StaleCursor);
    }
    let page = SessionTurnLogPage {
        inputs_only: entry.inputs_only,
        parent_session_id: None,
        session_id,
        turns,
        total_turns: entry.boundaries.len() as u64,
        has_earlier: start > 0,
        skipped_lines: entry.skipped_lines,
        limit: entry.limit,
        next_cursor: (start > 0).then(|| format!("{revision}:{start}")),
        first_cursor: (entry.inputs_only && start > 0).then(|| format!("{revision}:1")),
        source_revision: Some(revision.to_owned()),
        returned_bytes: output_bytes,
        read_bytes: input_bytes,
        continuation_unavailable: false,
    };
    validate_page_revision(&page, path)?;
    if started.elapsed() >= EARLIER_DEADLINE {
        return Err(TurnLogError::PageBudgetExceeded);
    }
    Ok(page)
}

fn read_boundary_turn<R: BufRead>(
    reader: R,
    tool: SessionTool,
    session_id: i64,
    boundary: &TurnBoundary,
) -> Result<StoredTurn, TurnLogError> {
    let mut parsed = if boundary.recovered_input {
        parse_recovered_input(reader, session_id)?
    } else {
        parse_raw_turn_log(reader, tool, session_id, 1, None)?
    };
    if parsed.total_turns != 1 {
        return Err(TurnLogError::StaleCursor);
    }
    let mut turn = parsed.turns.pop_front().ok_or(TurnLogError::ReadFailed)?;
    if boundary.confirmed_projection {
        turn.prompt_source = PromptSource::User;
    }
    Ok(turn)
}

fn parse_recovered_input<R: BufRead>(
    mut reader: R,
    session_id: i64,
) -> Result<ParsedTurnLog, TurnLogError> {
    let mut turns = VecDeque::new();
    stream_bounded_lines(&mut reader, |line, _, _, _| {
        let line = line.ok_or(TurnLogError::ReadFailed)?;
        let value: Value = serde_json::from_slice(line).map_err(|_| TurnLogError::ReadFailed)?;
        let message = recovered_codex_input(&value).ok_or(TurnLogError::ReadFailed)?;
        turns.push_back(
            PendingTurn::new(1, message.timestamp, message.text, message.prompt_source).finish(),
        );
        Ok(())
    })
    .map_err(|_| TurnLogError::ReadFailed)?;
    Ok(ParsedTurnLog {
        inputs_only: true,
        session_id,
        total_turns: turns.len() as u64,
        turns,
        skipped_lines: 0,
        hybrid_eligible: false,
        boundaries: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;
    static TEST_LOCK: Mutex<()> = Mutex::new(());
    static TEMP_ID: AtomicU64 = AtomicU64::new(1);
    struct Fixture {
        directory: PathBuf,
        path: PathBuf,
        tool: SessionTool,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    #[test]
    fn first_input_cursor_jumps_over_all_intermediate_pages() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let fixture = Fixture::new(SessionTool::ClaudeCode, 87, false);
        let (parsed, fingerprint) =
            read_initial_mode(&fixture.path, fixture.tool, 111101, 20, None, true).unwrap();
        let page = finish_initial(
            parsed,
            fixture.tool,
            fixture.path.clone(),
            fixture.path.clone(),
            fingerprint,
            20,
            None,
        )
        .unwrap();
        assert_eq!(page.turns[0].ordinal, 68);
        let first = read_earlier(
            111101,
            fixture.tool,
            &fixture.path,
            &fixture.path,
            page.first_cursor.as_deref().unwrap(),
        )
        .unwrap();
        assert_eq!(first.turns.len(), 1);
        assert_eq!(first.turns[0].ordinal, 1);
        assert!(first.read_bytes < 1024);
        assert_eq!(first.source_revision, page.source_revision);
        assert!(!first.has_earlier);
    }

    #[test]
    fn input_only_snapshot_survives_appends_but_rejects_rewritten_original_input() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let fixture = Fixture::new(SessionTool::Codex, 2, false);
        let (parsed, fingerprint) =
            read_initial_mode(&fixture.path, fixture.tool, 11011, 1, None, true).unwrap();
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&fixture.path)
            .unwrap();
        writeln!(file, "{}", json!({"timestamp":"2026-11-09T03:00:00Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"new appended input"}]}})).unwrap();
        drop(file);
        let page = finish_initial(
            parsed,
            fixture.tool,
            fixture.path.clone(),
            fixture.path.clone(),
            fingerprint,
            1,
            None,
        )
        .unwrap();
        assert_eq!(page.total_turns, 2);
        let token = page.next_cursor.as_deref().unwrap();
        let earlier =
            read_earlier(11011, fixture.tool, &fixture.path, &fixture.path, token).unwrap();
        assert_eq!(earlier.turns[0].ordinal, 1);
        let source = fs::read_to_string(&fixture.path).unwrap();
        let rewritten = source.replacen("original prompt 1", "modified prompt 1", 1);
        assert_eq!(source.len(), rewritten.len());
        fs::write(&fixture.path, rewritten).unwrap();
        assert_eq!(
            read_earlier(11011, fixture.tool, &fixture.path, &fixture.path, token).unwrap_err(),
            TurnLogError::StaleCursor
        );
        let (parsed, fingerprint) =
            read_initial_mode(&fixture.path, fixture.tool, 11011, 1, None, true).unwrap();
        let refreshed = finish_initial(
            parsed,
            fixture.tool,
            fixture.path.clone(),
            fixture.path.clone(),
            fingerprint,
            1,
            None,
        )
        .unwrap();
        assert_eq!(refreshed.total_turns, 3);
        assert_eq!(refreshed.turns[0].user_prompt, "new appended input");
    }

    #[test]
    fn input_only_cursor_reads_original_input_without_crossing_long_action_output() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let fixture = Fixture::new(SessionTool::Codex, 0, false);
        let first = serde_json::json!({"timestamp":"2026-11-09T01:00:00Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"  original long-task input\n🌏  "}]}});
        let mut file = File::create(&fixture.path).unwrap();
        writeln!(file, "{first}").unwrap();
        let output = serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call_output","output":"x".repeat(MAX_LINE_BYTES + 64)}});
        for _ in 0..9 {
            writeln!(file, "{output}").unwrap();
        }
        writeln!(file, "{}", serde_json::json!({"timestamp":"2026-11-09T02:00:00Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"next input"}]}})).unwrap();
        drop(file);
        let (parsed, fingerprint) =
            read_initial_mode(&fixture.path, fixture.tool, 11009, 1, None, true).unwrap();
        let page = finish_initial(
            parsed,
            fixture.tool,
            fixture.path.clone(),
            fixture.path.clone(),
            fingerprint,
            1,
            None,
        )
        .unwrap();
        assert!(page.inputs_only);
        assert_eq!(page.total_turns, 2);
        assert_eq!(page.skipped_lines, 0);
        let earlier = read_earlier(
            11009,
            fixture.tool,
            &fixture.path,
            &fixture.path,
            page.next_cursor.as_deref().unwrap(),
        )
        .unwrap();
        assert_eq!(earlier.turns.len(), 1);
        assert_eq!(
            earlier.turns[0].user_prompt,
            "  original long-task input\n🌏  "
        );
        assert_eq!(
            earlier.turns[0].timestamp.as_deref(),
            Some("2026-11-09T01:00:00Z")
        );
        assert!(earlier.turns[0].assistant_response.is_none());
        assert!(earlier.read_bytes < 1024);
        assert!(!earlier.has_earlier);
    }

    #[test]
    fn input_only_cursor_replays_recovered_multimodal_input_and_confirmation() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let fixture = Fixture::new(SessionTool::Codex, 0, false);
        let mut file = File::create(&fixture.path).unwrap();
        file.write_all(b"{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":").unwrap();
        serde_json::to_writer(&mut file, &json!([{"type":"input_image","image_url":"x".repeat(MAX_LINE_BYTES)},{"type":"input_text","text":"  recovered input 🌏  "}])).unwrap();
        file.write_all(b"}}\n").unwrap();
        writeln!(file, "{}", json!({"timestamp":"2026-11-09T01:00:00.001Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"  recovered input 🌏  "}]}}})).unwrap();
        writeln!(file, "{}", json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>user literal</environment_context>"}]}})).unwrap();
        writeln!(file, "{}", json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"<environment_context>user literal</environment_context>"}]}}})).unwrap();
        writeln!(file, "{}", json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"latest"}]}})).unwrap();
        drop(file);
        let (parsed, fingerprint) =
            read_initial_mode(&fixture.path, fixture.tool, 11010, 1, None, true).unwrap();
        let mut page = finish_initial(
            parsed,
            fixture.tool,
            fixture.path.clone(),
            fixture.path.clone(),
            fingerprint,
            1,
            None,
        )
        .unwrap();
        assert_eq!(page.total_turns, 3);
        page = read_earlier(
            11010,
            fixture.tool,
            &fixture.path,
            &fixture.path,
            page.next_cursor.as_deref().unwrap(),
        )
        .unwrap();
        assert_eq!(page.turns[0].prompt_source, PromptSource::User);
        assert_eq!(
            page.turns[0].user_prompt,
            "<environment_context>user literal</environment_context>"
        );
        page = read_earlier(
            11010,
            fixture.tool,
            &fixture.path,
            &fixture.path,
            page.next_cursor.as_deref().unwrap(),
        )
        .unwrap();
        assert_eq!(page.turns[0].prompt_source, PromptSource::User);
        assert_eq!(page.turns[0].user_prompt, "  recovered input 🌏  ");
        assert_eq!(
            page.turns[0].timestamp.as_deref(),
            Some("2026-11-09T01:00:00.001Z")
        );
        assert!(page.read_bytes < 1024);
    }
    impl Fixture {
        fn new(tool: SessionTool, count: usize, large: bool) -> Self {
            let directory = std::env::temp_dir().join(format!(
                "debrief-cursor-{}-{}",
                std::process::id(),
                TEMP_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&directory).unwrap();
            let path = directory.join("fixture.jsonl");
            let mut file = File::create(&path).unwrap();
            for index in 1..=count {
                let prompt = if large {
                    "界".repeat(400_000)
                } else {
                    format!("original prompt {index} 界 😀\\nexact")
                };
                let response = format!("answer {index} — 重複 timestamp");
                let (user, assistant) = match tool {
                    SessionTool::ClaudeCode => (
                        json!({"type":"user","timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":prompt}}),
                        json!({"type":"assistant","message":{"role":"assistant","content":response}}),
                    ),
                    SessionTool::Antigravity => unreachable!("SQLite sources use their own pager"),
                    SessionTool::Codex => (
                        json!({"type":"response_item","timestamp":"2026-01-01T00:00:00Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":prompt}]}}),
                        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":response}]}}),
                    ),
                };
                writeln!(file, "{user}").unwrap();
                if tool == SessionTool::Codex && index % 3 == 0 {
                    writeln!(file, "{}", json!({"type":"event_msg","payload":{"type":"user_message","message":prompt}})).unwrap();
                }
                if tool == SessionTool::Codex && index % 3 == 1 {
                    writeln!(file, "{}", json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":format!("fixture-{index}"),"content":[{"type":"text","text":prompt,"text_elements":[]}]}}})).unwrap();
                }
                writeln!(file, "{assistant}\r").unwrap();
                if index % 11 == 0 {
                    writeln!(file, "malformed record").unwrap();
                }
            }
            Self {
                directory,
                path,
                tool,
            }
        }
        fn initial(
            &self,
            id: i64,
            limit: usize,
            preferred: Option<&[PreferredPrompt]>,
        ) -> SessionTurnLogPage {
            let (parsed, fingerprint) = read_initial(
                &self.path,
                self.tool,
                id,
                limit,
                Some(MAX_RECONCILIATION_BYTES),
            )
            .unwrap();
            finish_initial(
                parsed,
                self.tool,
                self.path.clone(),
                self.path.clone(),
                fingerprint,
                limit,
                preferred,
            )
            .unwrap()
        }
        fn earlier(&self, id: i64, cursor: &str) -> Result<SessionTurnLogPage, TurnLogError> {
            read_earlier(id, self.tool, &self.path, &self.path, cursor)
        }
    }

    #[test]
    fn reconstructs_both_providers_in_exact_pages_without_prefix_rescan() {
        let _guard = TEST_LOCK.lock().unwrap();
        for tool in [SessionTool::ClaudeCode, SessionTool::Codex] {
            let fixture = Fixture::new(tool, 87, false);
            let mut page = fixture.initial(8001, 20, None);
            assert_eq!(page.turns.first().unwrap().ordinal, 68);
            let file_bytes = fs::metadata(&fixture.path).unwrap().len();
            let mut turns = page.turns;
            let mut reads = 0;
            while let Some(cursor) = page.next_cursor {
                page = fixture.earlier(8001, &cursor).unwrap();
                assert!(page.read_bytes < file_bytes / 3);
                assert!(page.read_bytes <= MAX_EARLIER_INPUT_BYTES);
                assert!(page.returned_bytes <= MAX_RETURNED_PAGE_BYTES);
                assert!(page.turns.len() <= 20);
                reads += 1;
                let mut older = page.turns;
                older.append(&mut turns);
                turns = older;
            }
            assert_eq!(reads, 4);
            assert_eq!(turns.len(), 87);
            for (index, turn) in turns.iter().enumerate() {
                assert_eq!(turn.ordinal, index as u64 + 1);
                assert_eq!(
                    turn.user_prompt,
                    format!("original prompt {} 界 😀\\nexact", index + 1)
                );
                assert_eq!(
                    turn.assistant_response.as_deref(),
                    Some(format!("answer {} — 重複 timestamp", index + 1).as_str())
                );
                assert_eq!(
                    turn.prompt_source,
                    if tool == SessionTool::ClaudeCode || (index + 1) % 3 != 2 {
                        PromptSource::User
                    } else {
                        PromptSource::Unconfirmed
                    }
                );
            }
        }
    }

    #[test]
    fn replays_recovered_modern_input_from_oversized_boundary_on_earlier_page() {
        let _guard = TEST_LOCK.lock().unwrap();
        let fixture = Fixture::new(SessionTool::Codex, 1, false);
        let mut file = File::options().append(true).open(&fixture.path).unwrap();
        let prompt = "  exact recovered input\n";
        let content = json!([{"type":"input_image","image_url":"x".repeat(MAX_LINE_BYTES)},{"type":"input_text","text":prompt}]);
        writeln!(file, r#"{{"type":"response_item","payload":{{"type":"message","role":"user","content":{content}}}}}"#).unwrap();
        writeln!(file, "{}", json!({"type":"event_msg","timestamp":"2026-09-16T01:00:00Z","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"local_image","path":"/fixture.png"},{"type":"text","text":prompt}]}}})).unwrap();
        writeln!(file, "{}", json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Recovered action"}]}})).unwrap();
        writeln!(file, "{}", json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"latest"}]}})).unwrap();
        drop(file);
        let page = fixture.initial(8010, 1, None);
        assert_eq!(page.total_turns, 3);
        assert_eq!(page.turns[0].ordinal, 3);
        let recovered = fixture
            .earlier(8010, page.next_cursor.as_deref().unwrap())
            .unwrap();
        assert_eq!(recovered.turns[0].ordinal, 2);
        assert_eq!(recovered.turns[0].user_prompt, prompt);
        assert_eq!(recovered.turns[0].prompt_source, PromptSource::User);
        assert_eq!(
            recovered.turns[0].assistant_response.as_deref(),
            Some("Recovered action")
        );
        assert!(recovered.read_bytes > MAX_LINE_BYTES as u64);
        let oldest = fixture
            .earlier(8010, recovered.next_cursor.as_deref().unwrap())
            .unwrap();
        assert_eq!(oldest.turns[0].ordinal, 1);
        assert_eq!(
            oldest.turns[0].assistant_response.as_deref(),
            Some("answer 1 — 重複 timestamp")
        );
        assert!(oldest.next_cursor.is_none());
    }

    #[test]
    fn freezes_verified_hybrid_mapping_and_source_pairings_across_pages() {
        let _guard = TEST_LOCK.lock().unwrap();
        let fixture = Fixture::new(SessionTool::Codex, 100, false);
        let raw_indices: Vec<usize> = (1..=100).filter(|index| index % 5 != 1).collect();
        let preferred: Vec<PreferredPrompt> = raw_indices
            .iter()
            .enumerate()
            .map(|(index, raw)| PreferredPrompt {
                prompt_number: index as u64 + 1,
                prompt_text: format!("original prompt {raw} 界 😀\\nexact"),
                created_at_epoch: index as i64,
            })
            .collect();
        let mut page = fixture.initial(8002, 20, Some(&preferred));
        assert_eq!(page.total_turns, 80);
        let mut all = page.turns;
        drop(preferred); // Subsequent reads do not fetch or retain projection text.
        while let Some(cursor) = page.next_cursor {
            page = fixture.earlier(8002, &cursor).unwrap();
            let mut earlier = page.turns;
            earlier.append(&mut all);
            all = earlier;
        }
        assert_eq!(all.len(), 80);
        for (index, turn) in all.iter().enumerate() {
            assert_eq!(turn.ordinal, index as u64 + 1);
            assert_eq!(turn.prompt_source, PromptSource::User);
            assert_eq!(
                turn.assistant_response.as_deref(),
                Some(format!("answer {} — 重複 timestamp", raw_indices[index]).as_str())
            );
        }
    }

    #[test]
    fn rejects_changed_source_wrong_mapping_invalid_cursor_and_eviction() {
        let _guard = TEST_LOCK.lock().unwrap();
        let fixture = Fixture::new(SessionTool::ClaudeCode, 45, false);
        let page = fixture.initial(8003, 20, None);
        let cursor = page.next_cursor.unwrap();
        assert_eq!(
            fixture.earlier(99, &cursor).unwrap_err(),
            TurnLogError::StaleCursor
        );
        assert_eq!(
            fixture.earlier(8003, "turns-0:999999999999").unwrap_err(),
            TurnLogError::StaleCursor
        );
        assert_eq!(
            read_earlier(
                8003,
                fixture.tool,
                &fixture.path,
                Path::new("/other/mapping"),
                &cursor
            )
            .unwrap_err(),
            TurnLogError::StaleCursor
        );
        File::options()
            .append(true)
            .open(&fixture.path)
            .unwrap()
            .write_all(b"\n")
            .unwrap();
        assert_eq!(
            fixture.earlier(8003, &cursor).unwrap_err(),
            TurnLogError::StaleCursor
        );
        let page = fixture.initial(8003, 20, None);
        let replacement = fixture.directory.join("replacement");
        fs::copy(&fixture.path, &replacement).unwrap();
        fs::rename(replacement, &fixture.path).unwrap();
        assert_eq!(
            fixture
                .earlier(8003, page.next_cursor.as_deref().unwrap())
                .unwrap_err(),
            TurnLogError::StaleCursor
        );
        let page = fixture.initial(8003, 20, None);
        for id in 9000..9005 {
            fixture.initial(id, 20, None);
        }
        assert_eq!(
            fixture
                .earlier(8003, page.next_cursor.as_deref().unwrap())
                .unwrap_err(),
            TurnLogError::StaleCursor
        );
        assert!(registry().lock().unwrap().len() <= MAX_REGISTRY_SESSIONS);
    }

    #[test]
    fn bounds_large_unicode_pages_and_native_deadline() {
        let _guard = TEST_LOCK.lock().unwrap();
        let fixture = Fixture::new(SessionTool::ClaudeCode, 12, true);
        let page = fixture.initial(8004, 20, None);
        assert!(page.turns.len() < 12);
        assert!(page.returned_bytes <= MAX_RETURNED_PAGE_BYTES);
        let cursor = page.next_cursor.unwrap();
        assert_eq!(
            read_earlier_started(
                8004,
                fixture.tool,
                &fixture.path,
                &fixture.path,
                &cursor,
                Instant::now() - Duration::from_secs(3)
            )
            .unwrap_err(),
            TurnLogError::PageBudgetExceeded
        );
        let earlier = fixture.earlier(8004, &cursor).unwrap();
        assert_eq!(earlier.turns.len() + page.turns.len(), 12);
        assert!(earlier
            .turns
            .iter()
            .all(|turn| turn.user_prompt.len() == 1_200_000));
        assert!(earlier.returned_bytes <= MAX_RETURNED_PAGE_BYTES);
        assert!(earlier.read_bytes <= MAX_EARLIER_INPUT_BYTES);
    }

    #[test]
    fn oversized_noise_and_input_budget_never_truncate_accepted_turns() {
        let _guard = TEST_LOCK.lock().unwrap();
        for noise_size in [MAX_LINE_BYTES + 10, MAX_EARLIER_INPUT_BYTES as usize + 10] {
            let fixture = Fixture::new(SessionTool::Codex, 45, false);
            let original = fs::read(&fixture.path).unwrap();
            let first_line_end = original.iter().position(|byte| *byte == b'\n').unwrap() + 1;
            let mut file = File::create(&fixture.path).unwrap();
            file.write_all(&original[..first_line_end]).unwrap();
            file.write_all(&vec![b'x'; noise_size]).unwrap();
            file.write_all(b"\n").unwrap();
            file.write_all(&original[first_line_end..]).unwrap();
            drop(file);
            let mut page = fixture.initial(8006, 20, None);
            assert_eq!(page.skipped_lines, 5);
            let mut loaded = page.turns.len();
            while let Some(cursor) = page.next_cursor {
                match fixture.earlier(8006, &cursor) {
                    Ok(next) => {
                        assert!(next.read_bytes <= MAX_EARLIER_INPUT_BYTES);
                        loaded += next.turns.len();
                        page = next;
                    }
                    Err(error) => {
                        assert_eq!(error, TurnLogError::PageBudgetExceeded);
                        assert!(noise_size > MAX_EARLIER_INPUT_BYTES as usize);
                        assert_eq!(loaded, 44);
                        break;
                    }
                }
            }
            if noise_size < MAX_EARLIER_INPUT_BYTES as usize {
                assert_eq!(loaded, 45);
            }
        }
    }

    #[test]
    fn collapses_native_overlap_and_invalidates_old_latest_revision() {
        let _guard = TEST_LOCK.lock().unwrap();
        let fixture = Fixture::new(SessionTool::Codex, 45, false);
        let page = fixture.initial(8007, 20, None);
        let cursor = page.next_cursor.unwrap();
        registry()
            .lock()
            .unwrap()
            .iter_mut()
            .find(|entry| entry.session_id == 8007)
            .unwrap()
            .busy = true;
        assert_eq!(
            fixture.earlier(8007, &cursor).unwrap_err(),
            TurnLogError::PageBusy
        );
        registry()
            .lock()
            .unwrap()
            .iter_mut()
            .find(|entry| entry.session_id == 8007)
            .unwrap()
            .busy = false;
        assert!(fixture.earlier(8007, &cursor).is_ok());
        fixture.initial(8007, 20, None);
        assert_eq!(
            fixture.earlier(8007, &cursor).unwrap_err(),
            TurnLogError::StaleCursor
        );
    }

    #[test]
    fn rejects_mutation_after_initial_read_and_bounds_metadata() {
        let _guard = TEST_LOCK.lock().unwrap();
        let fixture = Fixture::new(SessionTool::Codex, 30, false);
        let (parsed, fingerprint) =
            read_initial(&fixture.path, fixture.tool, 8005, 20, None).unwrap();
        File::options()
            .append(true)
            .open(&fixture.path)
            .unwrap()
            .write_all(b"\n")
            .unwrap();
        assert_eq!(
            finish_initial(
                parsed,
                fixture.tool,
                fixture.path.clone(),
                fixture.path.clone(),
                fingerprint,
                20,
                None
            )
            .unwrap_err(),
            TurnLogError::StaleCursor
        );
        let turn = PendingTurn::new(1, None, "tiny".to_owned(), PromptSource::User).finish();
        let mut boundaries = Some(Vec::new());
        for _ in 0..MAX_METADATA_TURNS {
            record_boundary(&mut boundaries, 0, 10, &turn);
        }
        assert_eq!(boundaries.as_ref().unwrap().len(), MAX_METADATA_TURNS);
        record_boundary(&mut boundaries, 0, 10, &turn);
        assert!(boundaries.is_none());
    }
}
