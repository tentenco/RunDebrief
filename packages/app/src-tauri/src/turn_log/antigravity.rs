//! Read the CLI's SQLite snapshots. Only typed user/answer fields are exposed.
use super::*;
use sqlx::Row;
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

const MAX_SOURCE_PAGE_BYTES: i64 = 32 * 1024 * 1024;
#[derive(Clone, Debug, PartialEq, Eq)]
struct Stamp {
    dev: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}
fn stamp(path: &Path) -> Option<Stamp> {
    let m = fs::metadata(path).ok()?;
    Some(Stamp {
        dev: m.dev(),
        inode: m.ino(),
        size: m.len(),
        modified: (m.mtime(), m.mtime_nsec()),
        changed: (m.ctime(), m.ctime_nsec()),
    })
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct Revision {
    db: Stamp,
    wal: Option<Stamp>,
}
impl Revision {
    fn accepts(&self, current: &Self, inputs_only: bool) -> bool {
        if !inputs_only {
            return self == current;
        }
        if self == current {
            return true;
        }
        if self.db.dev != current.db.dev
            || self.db.inode != current.db.inode
            || current.db.size < self.db.size
        {
            return false;
        }
        match (&self.wal, &current.wal) {
            // Rollback-journal mode: require strict size growth to reject same-size rewrites.
            (None, None) => current.db.size > self.db.size,
            // WAL file appeared due to new append writes.
            (None, Some(_)) => true,
            // WAL mode: same WAL inode and monotonic growth in WAL or DB.
            (Some(prev), Some(cur)) => {
                prev.dev == cur.dev
                    && prev.inode == cur.inode
                    && cur.size >= prev.size
                    && (cur.size > prev.size || current.db.size > self.db.size)
            }
            // WAL disappeared (checkpoint/truncation/replacement).
            (Some(_), None) => false,
        }
    }
}
fn revision(path: &Path) -> Result<Revision, TurnLogError> {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    Ok(Revision {
        db: stamp(path).ok_or(TurnLogError::SourceUnavailable)?,
        wal: stamp(Path::new(&wal)),
    })
}
#[derive(Clone)]
struct Entry {
    session: i64,
    path: PathBuf,
    revision: Revision,
    token: String,
    limit: usize,
    total: u64,
    max_idx: i64,
    inputs_only: bool,
}
static REGISTRY: OnceLock<Mutex<VecDeque<Entry>>> = OnceLock::new();
static COUNTER: AtomicU64 = AtomicU64::new(1);
fn registry() -> &'static Mutex<VecDeque<Entry>> {
    REGISTRY.get_or_init(|| Mutex::new(VecDeque::new()))
}
pub(super) fn validate(page: &SessionTurnLogPage, path: &Path) -> Result<(), TurnLogError> {
    let entries = registry().lock().map_err(|_| TurnLogError::WorkerFailed)?;
    let entry = entries
        .iter()
        .find(|e| {
            e.session == page.session_id
                && e.path == path
                && Some(&e.token) == page.source_revision.as_ref()
        })
        .ok_or(TurnLogError::StaleCursor)?;
    if !entry.revision.accepts(&revision(path)?, entry.inputs_only) {
        return Err(TurnLogError::StaleCursor);
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Field<'a> {
    Int(u64),
    Bytes(&'a [u8]),
}
fn fields(input: &[u8]) -> Result<Vec<(u32, Field<'_>)>, TurnLogError> {
    if input.len() > MAX_LINE_BYTES {
        return Err(TurnLogError::AcceptedTurnTooLarge);
    }
    fn varint(input: &[u8], i: &mut usize) -> Result<u64, TurnLogError> {
        let mut v = 0_u64;
        for shift in (0..70).step_by(7) {
            let b = *input.get(*i).ok_or(TurnLogError::ReadFailed)?;
            *i += 1;
            if shift == 63 && b > 1 {
                return Err(TurnLogError::ReadFailed);
            }
            v |= ((b & 127) as u64) << shift;
            if b < 128 {
                return Ok(v);
            }
        }
        Err(TurnLogError::ReadFailed)
    }
    let mut i = 0;
    let mut out = Vec::new();
    while i < input.len() {
        if out.len() >= 100_000 {
            return Err(TurnLogError::ReadFailed);
        }
        let key = varint(input, &mut i)?;
        let field = u32::try_from(key >> 3).map_err(|_| TurnLogError::ReadFailed)?;
        if field == 0 {
            return Err(TurnLogError::ReadFailed);
        }
        match key & 7 {
            0 => out.push((field, Field::Int(varint(input, &mut i)?))),
            wire @ (1 | 2 | 5) => {
                let n = if wire == 2 {
                    usize::try_from(varint(input, &mut i)?).map_err(|_| TurnLogError::ReadFailed)?
                } else if wire == 1 {
                    8
                } else {
                    4
                };
                let end = i.checked_add(n).ok_or(TurnLogError::ReadFailed)?;
                let bytes = input.get(i..end).ok_or(TurnLogError::ReadFailed)?;
                if wire == 2 {
                    out.push((field, Field::Bytes(bytes)));
                }
                i = end;
            }
            _ => return Err(TurnLogError::ReadFailed),
        }
    }
    Ok(out)
}
fn bytes<'a>(values: &[(u32, Field<'a>)], field: u32) -> Option<&'a [u8]> {
    values.iter().find_map(|(f, v)| {
        if *f == field {
            if let Field::Bytes(b) = v {
                Some(*b)
            } else {
                None
            }
        } else {
            None
        }
    })
}
fn integer(values: &[(u32, Field<'_>)], field: u32) -> Option<u64> {
    values.iter().find_map(|(f, v)| {
        if *f == field {
            if let Field::Int(n) = v {
                Some(*n)
            } else {
                None
            }
        } else {
            None
        }
    })
}
fn message(payload: &[u8], user: bool) -> Result<Option<String>, TurnLogError> {
    let values = fields(payload)?;
    let Some(body) = bytes(&values, if user { 19 } else { 20 }) else {
        return Ok(None);
    };
    let nested = fields(body)?;
    let Some(text) = bytes(&nested, if user { 2 } else { 1 }) else {
        return Ok(None);
    };
    let text = std::str::from_utf8(text).map_err(|_| TurnLogError::ReadFailed)?;
    Ok((!text.trim().is_empty()).then(|| text.to_owned()))
}
fn timestamp_ms(metadata: &[u8]) -> Result<Option<i64>, TurnLogError> {
    let values = fields(metadata)?;
    let Some(ts) = bytes(&values, 1) else {
        return Ok(None);
    };
    let parts = fields(ts)?;
    let nanos = integer(&parts, 2).unwrap_or(0);
    if nanos >= 1_000_000_000 {
        return Ok(None);
    }
    let Some(secs) = integer(&parts, 1).filter(|s| *s <= 253_402_300_799) else {
        return Ok(None);
    };
    // Round half away from zero to milliseconds to match SQLite's strftime('%f').
    let rounded_ms = (nanos + 500_000) / 1_000_000;
    Ok(Some((secs as i64) * 1_000 + (rounded_ms as i64)))
}

fn format_unix_ms_utc(unix_ms: i64) -> Option<String> {
    let total_secs = unix_ms.div_euclid(1_000);
    let millis = unix_ms.rem_euclid(1_000) as u32;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400) as u32;

    // Howard Hinnant's civil_from_days algorithm (proleptic Gregorian calendar).
    let z = days.checked_add(719_468)?;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = y + i64::from(month <= 2);
    if !(0..=9999).contains(&year) {
        return None;
    }

    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}

enum CursorTarget {
    Latest,
    Before(i64),
    First,
}

pub(super) async fn load(
    path: &Path,
    session: i64,
    limit: usize,
    cursor: Option<&str>,
) -> Result<SessionTurnLogPage, TurnLogError> {
    load_mode(path, session, limit, cursor, false).await
}

pub(super) async fn load_mode(
    path: &Path,
    session: i64,
    limit: usize,
    cursor: Option<&str>,
    inputs_only: bool,
) -> Result<SessionTurnLogPage, TurnLogError> {
    tokio::time::timeout(
        Duration::from_secs(2),
        load_inner(path, session, limit, cursor, inputs_only),
    )
    .await
    .map_err(|_| TurnLogError::PageBudgetExceeded)?
}

async fn load_inner(
    path: &Path,
    session: i64,
    limit: usize,
    cursor: Option<&str>,
    requested_inputs_only: bool,
) -> Result<SessionTurnLogPage, TurnLogError> {
    let source_revision = revision(path)?;
    let (target, retained) = if let Some(token) = cursor {
        if token.len() > 100 {
            return Err(TurnLogError::StaleCursor);
        }
        let (rev, selector) = token.rsplit_once(':').ok_or(TurnLogError::StaleCursor)?;
        let entry = registry()
            .lock()
            .map_err(|_| TurnLogError::WorkerFailed)?
            .iter()
            .find(|e| e.session == session && e.path == path && e.token == rev)
            .cloned()
            .ok_or(TurnLogError::StaleCursor)?;
        if !entry.revision.accepts(&source_revision, entry.inputs_only) {
            return Err(TurnLogError::StaleCursor);
        }
        let target = if selector == "first" {
            CursorTarget::First
        } else {
            let before = selector
                .parse::<i64>()
                .map_err(|_| TurnLogError::StaleCursor)?;
            if before <= 0 {
                return Err(TurnLogError::StaleCursor);
            }
            CursorTarget::Before(before)
        };
        (target, Some(entry))
    } else {
        (CursorTarget::Latest, None)
    };
    let inputs_only = retained
        .as_ref()
        .map(|e| e.inputs_only)
        .unwrap_or(requested_inputs_only);
    let limit = retained.as_ref().map(|e| e.limit).unwrap_or(limit);
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(Duration::from_millis(500));
    let mut connection = SqliteConnection::connect_with(&options)
        .await
        .map_err(|_| TurnLogError::ReadFailed)?;
    let mut tx = connection
        .begin()
        .await
        .map_err(|_| TurnLogError::ReadFailed)?;

    let (total, max_idx, inputs, first_ordinal, range_end) = match target {
        CursorTarget::Latest => {
            let (total, max_idx): (i64, i64) = sqlx::query_as(
                "SELECT COUNT(*), COALESCE(MAX(idx), 0) FROM steps WHERE step_type = 14 AND status = 3",
            )
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| TurnLogError::ReadFailed)?;
            let mut inputs: Vec<i64> = if total > 0 {
                sqlx::query_scalar(
                    "SELECT idx FROM steps WHERE step_type = 14 AND status = 3 ORDER BY idx DESC LIMIT ?",
                )
                .bind(limit as i64)
                .fetch_all(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            } else {
                Vec::new()
            };
            inputs.reverse();
            let first_ordinal = if inputs.is_empty() {
                0
            } else {
                (total as u64).saturating_sub(inputs.len() as u64) + 1
            };
            let range_end = if inputs_only {
                inputs
                    .last()
                    .copied()
                    .map_or(0, |last| last.saturating_add(1))
            } else {
                i64::MAX
            };
            (total as u64, max_idx, inputs, first_ordinal, range_end)
        }
        CursorTarget::Before(before) => {
            let entry = retained.as_ref().ok_or(TurnLogError::StaleCursor)?;
            let (total, count_before, next_after): (i64, i64, i64) = if inputs_only {
                sqlx::query_as(
                    "SELECT COUNT(*), COALESCE(SUM(CASE WHEN idx < ? THEN 1 ELSE 0 END), 0), COALESCE(MIN(CASE WHEN idx >= ? THEN idx END), 9223372036854775807) FROM steps WHERE step_type = 14 AND status = 3 AND idx <= ?",
                )
                .bind(before)
                .bind(before)
                .bind(entry.max_idx)
                .fetch_one(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            } else {
                sqlx::query_as(
                    "SELECT COUNT(*), COALESCE(SUM(CASE WHEN idx < ? THEN 1 ELSE 0 END), 0), COALESCE(MIN(CASE WHEN idx >= ? THEN idx END), 9223372036854775807) FROM steps WHERE step_type = 14 AND status = 3",
                )
                .bind(before)
                .bind(before)
                .fetch_one(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            };
            if entry.total != total as u64 || count_before <= 0 {
                return Err(TurnLogError::StaleCursor);
            }
            let mut inputs: Vec<i64> = if inputs_only {
                sqlx::query_scalar(
                    "SELECT idx FROM steps WHERE step_type = 14 AND status = 3 AND idx < ? AND idx <= ? ORDER BY idx DESC LIMIT ?",
                )
                .bind(before)
                .bind(entry.max_idx)
                .bind(limit as i64)
                .fetch_all(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            } else {
                sqlx::query_scalar(
                    "SELECT idx FROM steps WHERE step_type = 14 AND status = 3 AND idx < ? ORDER BY idx DESC LIMIT ?",
                )
                .bind(before)
                .bind(limit as i64)
                .fetch_all(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            };
            inputs.reverse();
            if inputs.is_empty() {
                return Err(TurnLogError::StaleCursor);
            }
            let first_ordinal = (count_before as u64).saturating_sub(inputs.len() as u64) + 1;
            let range_end = if inputs_only {
                inputs
                    .last()
                    .copied()
                    .map_or(0, |last| last.saturating_add(1))
            } else {
                next_after
            };
            (
                total as u64,
                entry.max_idx,
                inputs,
                first_ordinal,
                range_end,
            )
        }
        CursorTarget::First => {
            let entry = retained.as_ref().ok_or(TurnLogError::StaleCursor)?;
            let total: i64 = if inputs_only {
                sqlx::query_scalar(
                    "SELECT COUNT(*) FROM steps WHERE step_type = 14 AND status = 3 AND idx <= ?",
                )
                .bind(entry.max_idx)
                .fetch_one(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            } else {
                sqlx::query_scalar("SELECT COUNT(*) FROM steps WHERE step_type = 14 AND status = 3")
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(|_| TurnLogError::ReadFailed)?
            };
            if entry.total != total as u64 {
                return Err(TurnLogError::StaleCursor);
            }
            let first_two: Vec<i64> = if inputs_only {
                sqlx::query_scalar(
                    "SELECT idx FROM steps WHERE step_type = 14 AND status = 3 AND idx <= ? ORDER BY idx ASC LIMIT 1",
                )
                .bind(entry.max_idx)
                .fetch_all(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            } else {
                sqlx::query_scalar(
                    "SELECT idx FROM steps WHERE step_type = 14 AND status = 3 ORDER BY idx ASC LIMIT 2",
                )
                .fetch_all(&mut *tx)
                .await
                .map_err(|_| TurnLogError::ReadFailed)?
            };
            let Some(&first_idx) = first_two.first() else {
                return Err(TurnLogError::StaleCursor);
            };
            let range_end = if inputs_only {
                first_idx.saturating_add(1)
            } else {
                first_two.get(1).copied().unwrap_or(i64::MAX)
            };
            (
                total as u64,
                entry.max_idx,
                vec![first_idx],
                1_u64,
                range_end,
            )
        }
    };

    let mut turns = Vec::with_capacity(inputs.len());
    let mut returned_bytes = 0usize;
    let mut read_bytes = 0_u64;

    if let Some(&range_start) = inputs.first() {
        let (size, too_large): (i64, i64) = if inputs_only {
            sqlx::query_as(
                "SELECT COALESCE(SUM(length(metadata) + length(step_payload)), 0), COALESCE(SUM(CASE WHEN length(metadata) > ? OR length(step_payload) > ? OR step_format <> 0 THEN 1 ELSE 0 END), 0) FROM steps WHERE idx >= ? AND idx < ? AND step_type = 14 AND status = 3",
            )
            .bind(MAX_LINE_BYTES as i64)
            .bind(MAX_LINE_BYTES as i64)
            .bind(range_start)
            .bind(range_end)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| TurnLogError::ReadFailed)?
        } else {
            sqlx::query_as(
                "SELECT COALESCE(SUM(length(metadata) + length(step_payload)), 0), COALESCE(SUM(CASE WHEN length(metadata) > ? OR length(step_payload) > ? OR step_format <> 0 THEN 1 ELSE 0 END), 0) FROM steps WHERE idx >= ? AND idx < ? AND step_type IN (14, 15) AND status = 3",
            )
            .bind(MAX_LINE_BYTES as i64)
            .bind(MAX_LINE_BYTES as i64)
            .bind(range_start)
            .bind(range_end)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| TurnLogError::ReadFailed)?
        };
        if size > MAX_SOURCE_PAGE_BYTES {
            return Err(TurnLogError::PageBudgetExceeded);
        }
        if too_large > 0 {
            return Err(TurnLogError::AcceptedTurnTooLarge);
        }
        read_bytes = size.max(0) as u64;

        let rows = if inputs_only {
            sqlx::query(
                "SELECT idx, step_type, metadata, step_payload FROM steps WHERE idx >= ? AND idx < ? AND step_type = 14 AND status = 3 ORDER BY idx ASC",
            )
            .bind(range_start)
            .bind(range_end)
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| TurnLogError::ReadFailed)?
        } else {
            sqlx::query(
                "SELECT idx, step_type, metadata, step_payload FROM steps WHERE idx >= ? AND idx < ? AND step_type IN (14, 15) AND status = 3 ORDER BY idx ASC",
            )
            .bind(range_start)
            .bind(range_end)
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| TurnLogError::ReadFailed)?
        };

        struct ActiveTurn {
            ordinal: u64,
            timestamp: Option<String>,
            prompt: String,
            responses: Vec<String>,
            turn_bytes: usize,
        }

        let mut flush_turn = |active: ActiveTurn| -> Result<(), TurnLogError> {
            let response = (!active.responses.is_empty()).then(|| active.responses.join("\n\n"));
            let page_bytes = active.prompt.len()
                + response.as_ref().map(String::len).unwrap_or(0)
                + active.timestamp.as_ref().map(String::len).unwrap_or(0);
            if page_bytes > MAX_ACCEPTED_TURN_BYTES + MAX_TIMESTAMP_BYTES {
                return Err(TurnLogError::AcceptedTurnTooLarge);
            }
            returned_bytes += page_bytes;
            if returned_bytes > MAX_RETURNED_PAGE_BYTES {
                return Err(TurnLogError::PageTooLarge);
            }
            turns.push(SessionTurn {
                ordinal: active.ordinal,
                timestamp: active.timestamp,
                prompt_source: PromptSource::User,
                user_prompt: active.prompt,
                assistant_response: response,
            });
            Ok(())
        };

        let mut active: Option<ActiveTurn> = None;
        let mut input_pos = 0usize;
        for row in &rows {
            let row_idx: i64 = row.try_get("idx").map_err(|_| TurnLogError::ReadFailed)?;
            let user = row
                .try_get::<i64, _>("step_type")
                .map_err(|_| TurnLogError::ReadFailed)?
                == 14;
            if user {
                if let Some(completed) = active.take() {
                    flush_turn(completed)?;
                }
                while input_pos < inputs.len() && inputs[input_pos] < row_idx {
                    input_pos += 1;
                }
                if inputs.get(input_pos).copied() != Some(row_idx) {
                    continue;
                }
                let ordinal = first_ordinal + input_pos as u64;
                input_pos += 1;
                let payload: &[u8] = row
                    .try_get("step_payload")
                    .map_err(|_| TurnLogError::ReadFailed)?;
                let Some(text) = message(payload, true)? else {
                    continue;
                };
                if text.len() > MAX_ACCEPTED_TURN_BYTES {
                    return Err(TurnLogError::AcceptedTurnTooLarge);
                }
                let metadata: &[u8] = row
                    .try_get("metadata")
                    .map_err(|_| TurnLogError::ReadFailed)?;
                let time = timestamp_ms(metadata)?.and_then(format_unix_ms_utc);
                active = Some(ActiveTurn {
                    ordinal,
                    timestamp: time,
                    turn_bytes: text.len(),
                    prompt: text,
                    responses: Vec::new(),
                });
            } else if !inputs_only {
                if let Some(current) = active.as_mut() {
                    let payload: &[u8] = row
                        .try_get("step_payload")
                        .map_err(|_| TurnLogError::ReadFailed)?;
                    if let Some(text) = message(payload, false)? {
                        current.turn_bytes += text.len();
                        if current.turn_bytes > MAX_ACCEPTED_TURN_BYTES {
                            return Err(TurnLogError::AcceptedTurnTooLarge);
                        }
                        current.responses.push(text);
                    }
                }
            }
        }
        if let Some(completed) = active.take() {
            flush_turn(completed)?;
        }
    }

    let has_earlier = !inputs.is_empty() && first_ordinal > 1;
    tx.commit().await.map_err(|_| TurnLogError::ReadFailed)?;
    connection
        .close()
        .await
        .map_err(|_| TurnLogError::ReadFailed)?;
    if !source_revision.accepts(&revision(path)?, inputs_only) {
        return Err(TurnLogError::StaleCursor);
    }
    let mut entries = registry().lock().map_err(|_| TurnLogError::WorkerFailed)?;
    let token = if let Some(entry) = retained {
        if !entries.iter().any(|e| e.token == entry.token) {
            return Err(TurnLogError::StaleCursor);
        }
        entry.token
    } else {
        let token = format!("agy-{}", COUNTER.fetch_add(1, Ordering::Relaxed));
        entries.retain(|e| e.session != session);
        entries.push_back(Entry {
            session,
            path: path.to_owned(),
            revision: source_revision,
            token: token.clone(),
            limit,
            total,
            max_idx,
            inputs_only,
        });
        while entries.len() > 5 {
            entries.pop_front();
        }
        token
    };
    Ok(SessionTurnLogPage {
        inputs_only,
        parent_session_id: None,
        session_id: session,
        turns,
        total_turns: total,
        has_earlier,
        skipped_lines: 0,
        limit,
        next_cursor: has_earlier.then(|| format!("{token}:{}", inputs[0])),
        first_cursor: has_earlier.then(|| format!("{token}:first")),
        source_revision: Some(token),
        returned_bytes,
        read_bytes,
        continuation_unavailable: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }
    async fn fixture() -> (PathBuf, SqliteConnection) {
        let root = std::env::temp_dir().join(format!(
            "debrief-agy-test-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("fixture.db");
        let mut db = SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(&path)
                .create_if_missing(true),
        )
        .await
        .unwrap();
        sqlx::raw_sql("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)").execute(&mut db).await.unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../core/fixtures/antigravity/conversation.json"
        ))
        .unwrap();
        for step in fixture["steps"].as_array().unwrap() {
            sqlx::query("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)")
                .bind(step["idx"].as_i64().unwrap())
                .bind(step["step_type"].as_i64().unwrap())
                .bind(step["status"].as_i64().unwrap())
                .bind(step["step_format"].as_i64().unwrap())
                .bind(unhex(step["metadata"].as_str().unwrap()))
                .bind(unhex(step["step_payload"].as_str().unwrap()))
                .execute(&mut db)
                .await
                .unwrap();
        }
        (path, db)
    }
    #[test]
    fn sqlite_pages_keep_exact_prompts_and_answers_and_reject_stale_revisions() {
        tauri::async_runtime::block_on(async {
            let (path, mut db) = fixture().await;
            let latest = load(&path, 910_001, 1, None).await.unwrap();
            assert_eq!(latest.total_turns, 2);
            assert_eq!(latest.turns.len(), 1);
            assert_eq!(latest.turns[0].ordinal, 2);
            assert_eq!(latest.turns[0].user_prompt, "再加上驗證。");
            assert_eq!(latest.turns[0].assistant_response, None);
            assert_eq!(latest.turns[0].prompt_source, PromptSource::User);
            let earlier = load(&path, 910_001, 1, latest.next_cursor.as_deref())
                .await
                .unwrap();
            assert_eq!(earlier.turns[0].ordinal, 1);
            assert_eq!(earlier.turns[0].user_prompt, "請修正登入問題。");
            assert_eq!(
                earlier.turns[0].timestamp.as_deref(),
                Some("2026-10-12T00:00:00.123Z")
            );
            assert_eq!(
                earlier.turns[0].assistant_response.as_deref(),
                Some("已修正登入流程。\n\n```ts\nreturn true;\n```")
            );
            assert!(!earlier.has_earlier);
            assert_eq!(
                load(&path, 910_002, 1, latest.next_cursor.as_deref())
                    .await
                    .err(),
                Some(TurnLogError::StaleCursor)
            );
            sqlx::query("UPDATE steps SET status = 3 WHERE idx = 6")
                .execute(&mut db)
                .await
                .unwrap();
            assert_eq!(
                load(&path, 910_001, 1, latest.next_cursor.as_deref())
                    .await
                    .err(),
                Some(TurnLogError::StaleCursor)
            );
            let refreshed = load(&path, 910_001, 1, None).await.unwrap();
            assert_eq!(
                refreshed.turns[0].assistant_response.as_deref(),
                Some("正在產生回覆")
            );
            db.close().await.unwrap();
            fs::remove_dir_all(path.parent().unwrap()).unwrap();
        });
    }
    #[test]
    fn unsupported_encoding_and_oversized_source_are_rejected() {
        tauri::async_runtime::block_on(async {
            let (path, mut db) = fixture().await;
            sqlx::query("UPDATE steps SET step_format = 1 WHERE idx = 0")
                .execute(&mut db)
                .await
                .unwrap();
            assert_eq!(
                load(&path, 910_003, 20, None).await.err(),
                Some(TurnLogError::AcceptedTurnTooLarge)
            );
            sqlx::query(
                "UPDATE steps SET step_format = 0, step_payload = zeroblob(?) WHERE idx = 0",
            )
            .bind((MAX_LINE_BYTES + 1) as i64)
            .execute(&mut db)
            .await
            .unwrap();
            assert_eq!(
                load(&path, 910_003, 20, None).await.err(),
                Some(TurnLogError::AcceptedTurnTooLarge)
            );
            db.close().await.unwrap();
            fs::remove_dir_all(path.parent().unwrap()).unwrap();
        });
    }
    #[test]
    #[ignore = "Opt-in read-only Antigravity native source smoke against an isolated Debrief database"]
    fn local_cli_sources_open_through_native_app_command_without_content_output() {
        tauri::async_runtime::block_on(async {
            let db_path = PathBuf::from(
                std::env::var("DEBRIEF_ANTIGRAVITY_SMOKE_DB").expect("isolated database required"),
            );
            let home = PathBuf::from(
                std::env::var("DEBRIEF_ANTIGRAVITY_SMOKE_HOME").expect("source home required"),
            );
            let mut db = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&db_path)
                    .read_only(true)
                    .create_if_missing(false),
            )
            .await
            .unwrap();
            let ids: Vec<i64> =
                sqlx::query_scalar("SELECT id FROM sessions WHERE tool = 'antigravity'")
                    .fetch_all(&mut db)
                    .await
                    .unwrap();
            db.close().await.unwrap();
            assert!(!ids.is_empty());
            let mut total = 0;
            let mut returned = 0;
            for id in &ids {
                let page = load_session_turn_log(&db_path, &home, *id, Some(20), false)
                    .await
                    .unwrap_or_else(|error| panic!("native source session {id}: {error:?}"));
                total += page.total_turns;
                returned += page.turns.len();
                assert!(page
                    .turns
                    .iter()
                    .all(|t| t.prompt_source == PromptSource::User));
                if let Some(cursor) = page.next_cursor {
                    let earlier = load_earlier_session_turn_log(&db_path, &home, *id, cursor)
                        .await
                        .unwrap();
                    assert_eq!(earlier.total_turns, page.total_turns);
                    assert!(
                        earlier.turns.last().unwrap().ordinal < page.turns.first().unwrap().ordinal
                    );
                }
            }
            println!("Antigravity native smoke: {} sessions, {total} source inputs, {returned} inputs returned; no content printed", ids.len());
        });
    }
    #[test]
    fn malformed_wire_data_never_becomes_prompt_text() {
        assert!(fields(&[0]).is_err());
        assert!(fields(&[0x0a, 5, 1]).is_err());
        assert!(fields(&[0x08, 0xff]).is_err());
        assert!(message(&[0x0a, 2, b'o', b'k'], true).unwrap().is_none());
    }

    #[test]
    fn format_unix_ms_utc_matches_sqlite_strftime_across_edge_cases() {
        tauri::async_runtime::block_on(async {
            let mut db =
                SqliteConnection::connect_with(&SqliteConnectOptions::new().filename(":memory:"))
                    .await
                    .unwrap();
            let cases: &[(i64, &str)] = &[
                (0, "1970-01-01T00:00:00.000Z"),
                (1_791_763_200_123, "2026-10-12T00:00:00.123Z"),
                (951_782_400_500, "2000-02-29T00:00:00.500Z"), // leap century
                (1_709_164_800_999, "2024-02-29T00:00:00.999Z"), // leap year
                (4_107_542_400_000, "2100-03-01T00:00:00.000Z"), // non-leap century
                (-250, "1969-12-31T23:59:59.750Z"),            // negative sub-second
                (-86_400_001, "1969-12-30T23:59:59.999Z"),     // negative multi-day
                (253_402_300_799_999, "9999-12-31T23:59:59.999Z"),
            ];
            for &(ms, expected) in cases {
                let actual = format_unix_ms_utc(ms).unwrap();
                assert_eq!(actual, expected, "ms={ms}");
                let sqlite: Option<String> = sqlx::query_scalar(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ? / 1000.0, 'unixepoch')",
                )
                .bind(ms as f64)
                .fetch_one(&mut db)
                .await
                .unwrap();
                assert_eq!(sqlite.as_deref(), Some(expected), "sqlite parity ms={ms}");
            }
            // Year 10000 overflow returns None just like SQLite strftime.
            assert_eq!(format_unix_ms_utc(253_402_300_800_000), None);
            // Sub-millisecond rounding matches SQLite's round-half-up into next second.
            let meta_round_up = encode_antigravity_metadata(1_791_763_200, 999_600_000);
            assert_eq!(
                timestamp_ms(&meta_round_up)
                    .unwrap()
                    .and_then(format_unix_ms_utc)
                    .as_deref(),
                Some("2026-10-12T00:00:01.000Z"),
            );
            db.close().await.unwrap();
        });
    }

    #[test]
    fn first_cursor_succeeds_when_initial_steps_are_non_user_and_skips_empty_user_rows() {
        tauri::async_runtime::block_on(async {
            let root = std::env::temp_dir().join(format!(
                "debrief-agy-first-cursor-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            let path = root.join("first-cursor.db");
            let mut db = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::raw_sql(
                "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)",
            )
            .execute(&mut db)
            .await
            .unwrap();
            let meta = encode_antigravity_metadata(1_791_763_200, 123_000_000);
            let noise = vec![0x0a, 0x02, b'o', b'k'];
            // idx 0 and 1 are non-user setup steps.
            for setup_idx in [0_i64, 1_i64] {
                sqlx::query("INSERT INTO steps VALUES (?, 10, 3, 0, ?, ?)")
                    .bind(setup_idx)
                    .bind(&meta)
                    .bind(&noise)
                    .execute(&mut db)
                    .await
                    .unwrap();
            }
            // Insert 26 user turns starting at idx = 2 (including one empty-text user row).
            let mut idx = 2_i64;
            for turn in 1..=26_u64 {
                let payload = if turn == 25 {
                    encode_antigravity_message("   ", true)
                } else {
                    encode_antigravity_message(&format!("Prompt #{turn}"), true)
                };
                sqlx::query("INSERT INTO steps VALUES (?, 14, 3, 0, ?, ?)")
                    .bind(idx)
                    .bind(&meta)
                    .bind(&payload)
                    .execute(&mut db)
                    .await
                    .unwrap();
                idx += 1;
                let reply = encode_antigravity_message(&format!("Answer #{turn}"), false);
                sqlx::query("INSERT INTO steps VALUES (?, 15, 3, 0, ?, ?)")
                    .bind(idx)
                    .bind(&meta)
                    .bind(&reply)
                    .execute(&mut db)
                    .await
                    .unwrap();
                idx += 1;
            }
            db.close().await.unwrap();

            // Latest page succeeds even with the empty-text user row on turn 25.
            let latest = load(&path, 910_010, 20, None).await.unwrap();
            assert_eq!(latest.total_turns, 26);
            assert!(latest.has_earlier);
            assert_eq!(latest.turns.len(), 19); // 20 user rows minus 1 empty-text row
            assert_eq!(latest.turns.last().unwrap().ordinal, 26);
            assert_eq!(latest.turns.last().unwrap().user_prompt, "Prompt #26");

            let first_cursor = latest.first_cursor.as_deref().expect("first_cursor");
            assert!(first_cursor.ends_with(":first"));
            let first = load(&path, 910_010, 20, Some(first_cursor)).await.unwrap();
            assert_eq!(first.turns.len(), 1);
            assert_eq!(first.turns[0].ordinal, 1);
            assert_eq!(first.turns[0].user_prompt, "Prompt #1");
            assert_eq!(
                first.turns[0].assistant_response.as_deref(),
                Some("Answer #1")
            );
            assert!(!first.has_earlier);
            assert!(first.next_cursor.is_none());
            assert!(first.first_cursor.is_none());

            fs::remove_dir_all(&root).unwrap();
        });
    }

    #[test]
    fn inputs_only_mode_tolerates_wal_append_and_rejects_replacement() {
        tauri::async_runtime::block_on(async {
            let root = std::env::temp_dir().join(format!(
                "debrief-agy-wal-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            let path = root.join("wal-session.db");
            let mut db = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::raw_sql(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)",
            )
            .execute(&mut db)
            .await
            .unwrap();
            let meta = encode_antigravity_metadata(1_791_763_200, 0);
            for turn in 1..=3_i64 {
                let payload = encode_antigravity_message(&format!("Input {turn}"), true);
                sqlx::query("INSERT INTO steps VALUES (?, 14, 3, 0, ?, ?)")
                    .bind(turn * 2)
                    .bind(&meta)
                    .bind(&payload)
                    .execute(&mut db)
                    .await
                    .unwrap();
            }

            let initial = load_mode(&path, 910_011, 2, None, true).await.unwrap();
            assert!(initial.inputs_only);
            assert_eq!(initial.total_turns, 3);
            assert_eq!(initial.turns.len(), 2);
            assert!(initial.turns.iter().all(|t| t.assistant_response.is_none()));

            // Append a new user turn while WAL is active (without checkpointing).
            let appended = encode_antigravity_message("Appended input 4", true);
            sqlx::query("INSERT INTO steps VALUES (8, 14, 3, 0, ?, ?)")
                .bind(&meta)
                .bind(&appended)
                .execute(&mut db)
                .await
                .unwrap();

            // Validation and pagination must still succeed on WAL append in inputs_only mode.
            validate(&initial, &path).unwrap();
            let earlier = load_mode(&path, 910_011, 2, initial.next_cursor.as_deref(), true)
                .await
                .unwrap();
            assert_eq!(earlier.turns.len(), 1);
            assert_eq!(earlier.turns[0].ordinal, 1);
            assert_eq!(earlier.turns[0].user_prompt, "Input 1");

            // File replacement (new inode) must be rejected with StaleCursor.
            db.close().await.unwrap();
            let replacement = root.join("replacement.db");
            fs::copy(&path, &replacement).unwrap();
            fs::rename(&replacement, &path).unwrap();
            assert_eq!(
                validate(&initial, &path).unwrap_err(),
                TurnLogError::StaleCursor
            );

            fs::remove_dir_all(&root).unwrap();
        });
    }

    fn encode_varint(mut value: u64, out: &mut Vec<u8>) {
        loop {
            let byte = (value & 0x7f) as u8;
            value >>= 7;
            if value == 0 {
                out.push(byte);
                break;
            } else {
                out.push(byte | 0x80);
            }
        }
    }

    fn encode_len_field(field_num: u32, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        encode_varint(((field_num as u64) << 3) | 2, &mut out);
        encode_varint(payload.len() as u64, &mut out);
        out.extend_from_slice(payload);
        out
    }

    fn encode_varint_field(field_num: u32, value: u64) -> Vec<u8> {
        let mut out = Vec::new();
        encode_varint((field_num as u64) << 3, &mut out);
        encode_varint(value, &mut out);
        out
    }

    fn encode_antigravity_message(text: &str, user: bool) -> Vec<u8> {
        let inner = encode_len_field(if user { 2 } else { 1 }, text.as_bytes());
        encode_len_field(if user { 19 } else { 20 }, &inner)
    }

    fn encode_antigravity_metadata(epoch_secs: u64, nanos: u64) -> Vec<u8> {
        let mut ts = encode_varint_field(1, epoch_secs);
        ts.extend_from_slice(&encode_varint_field(2, nanos));
        encode_len_field(1, &ts)
    }

    #[test]
    #[ignore = "Empirical benchmark: 3,000-step Antigravity SQLite pagination"]
    fn bench_antigravity_3000_steps() {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        tauri::async_runtime::block_on(async {
            let root = std::env::temp_dir().join(format!(
                "debrief-bench-agy-3000-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            let _guard = TempDirGuard(root.clone());
            let path = root.join("conversation-3000.db");

            let mut db = SqliteConnection::connect_with(
                &SqliteConnectOptions::new()
                    .filename(&path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            sqlx::raw_sql(
                "CREATE TABLE steps (
                   idx INTEGER PRIMARY KEY,
                   step_type INTEGER,
                   status INTEGER,
                   step_format INTEGER,
                   metadata BLOB,
                   step_payload BLOB
                 )",
            )
            .execute(&mut db)
            .await
            .unwrap();

            const TOTAL_STEPS: i64 = 3_000;
            const USER_TURNS: u64 = 500;
            let noise_payload = vec![0x0a, 0x02, b'o', b'k'];
            let mut tx = db.begin().await.unwrap();
            let mut idx: i64 = 1;
            for turn in 0..USER_TURNS {
                let user_meta = encode_antigravity_metadata(1_785_000_000 + turn * 60, 123_000_000);
                let user_payload = encode_antigravity_message(
                    &format!("User turn #{turn}: review Antigravity SQLite query latency."),
                    true,
                );
                sqlx::query("INSERT INTO steps VALUES (?, 14, 3, 0, ?, ?)")
                    .bind(idx)
                    .bind(&user_meta)
                    .bind(&user_payload)
                    .execute(&mut *tx)
                    .await
                    .unwrap();
                idx += 1;

                // 4 intermediate tool/thinking steps per turn (2,000 non-dialogue steps)
                for _ in 0..4 {
                    sqlx::query("INSERT INTO steps VALUES (?, 10, 3, 0, ?, ?)")
                        .bind(idx)
                        .bind(&user_meta)
                        .bind(&noise_payload)
                        .execute(&mut *tx)
                        .await
                        .unwrap();
                    idx += 1;
                }

                let assistant_payload = encode_antigravity_message(
                    &format!("Assistant response for turn #{turn} with benchmark summary output."),
                    false,
                );
                sqlx::query("INSERT INTO steps VALUES (?, 15, 3, 0, ?, ?)")
                    .bind(idx)
                    .bind(&user_meta)
                    .bind(&assistant_payload)
                    .execute(&mut *tx)
                    .await
                    .unwrap();
                idx += 1;
            }
            assert_eq!(idx - 1, TOTAL_STEPS);
            tx.commit().await.unwrap();
            db.close().await.unwrap();

            // Warmup
            for _ in 0..2 {
                let latest = load(&path, 920_001, 20, None).await.unwrap();
                assert_eq!(latest.total_turns, USER_TURNS);
                assert_eq!(latest.turns.len(), 20);
                let earlier = load(&path, 920_001, 20, latest.next_cursor.as_deref())
                    .await
                    .unwrap();
                assert_eq!(earlier.turns.len(), 20);
            }

            let iterations = 15;
            let mut latest_ms = Vec::with_capacity(iterations);
            let mut earlier_ms = Vec::with_capacity(iterations);
            let mut combined_ms = Vec::with_capacity(iterations);
            for _ in 0..iterations {
                let t0 = std::time::Instant::now();
                let latest = load(&path, 920_001, 20, None).await.unwrap();
                let m1 = (t0.elapsed().as_secs_f64() * 1_000.0 * 1_000.0).round() / 1_000.0;
                assert_eq!(latest.turns.len(), 20);

                let t1 = std::time::Instant::now();
                let earlier = load(&path, 920_001, 20, latest.next_cursor.as_deref())
                    .await
                    .unwrap();
                let m2 = (t1.elapsed().as_secs_f64() * 1_000.0 * 1_000.0).round() / 1_000.0;
                assert_eq!(earlier.turns.len(), 20);
                assert!(
                    earlier.turns.last().unwrap().ordinal < latest.turns.first().unwrap().ordinal
                );

                latest_ms.push(m1);
                earlier_ms.push(m2);
                combined_ms.push(((m1 + m2) * 1_000.0).round() / 1_000.0);
            }

            let stats = |samples: &[f64]| {
                let mut sorted = samples.to_vec();
                sorted.sort_by(|a, b| a.total_cmp(b));
                let p50 = sorted[((sorted.len() as f64 * 0.5).ceil() as usize).saturating_sub(1)];
                let p95 = sorted[((sorted.len() as f64 * 0.95).ceil() as usize).saturating_sub(1)];
                let mean = ((samples.iter().sum::<f64>() / samples.len() as f64) * 1_000.0).round()
                    / 1_000.0;
                serde_json::json!({
                    "iterations": samples.len(),
                    "p50Ms": p50,
                    "p95Ms": p95,
                    "meanMs": mean,
                    "minMs": sorted[0],
                    "maxMs": sorted[sorted.len() - 1],
                    "rawMs": samples,
                })
            };

            let report = serde_json::json!({
                "name": "bench_antigravity_3000_steps",
                "totalSteps": TOTAL_STEPS,
                "userTurns": USER_TURNS,
                "pageLimit": 20,
                "latestPage": stats(&latest_ms),
                "earlierPage": stats(&earlier_ms),
                "combinedTwoPages": stats(&combined_ms),
            });
            println!("BENCH_JSON:{report}");
        });
    }
}
