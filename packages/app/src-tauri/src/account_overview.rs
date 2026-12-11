use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use serde::Serialize;
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{Connection, Row};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

use crate::local_tool_usage::{
    cutoff_epoch_seconds, finish_local_tool_usage, later, load_cc_switch_usage_from_connection,
    load_muse_index, non_negative_u64, presentation_value, LocalToolUsage,
};

const MAX_AUTH_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PROVIDER_ROWS: i64 = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccountSourceState {
    Available,
    Missing,
    Unreadable,
    Incompatible,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSourceStatus {
    native_codex: AccountSourceState,
    native_claude: AccountSourceState,
    cc_switch: AccountSourceState,
    cc_switch_schema_version: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountActivity {
    total_tokens: u64,
    request_count: u64,
    last_used_at_epoch_seconds: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccountProfileKind {
    Account,
    Profile,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccountEvidenceSource {
    Native,
    CcSwitch,
    NativeAndCcSwitch,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAccountProfile {
    id: String,
    tool: String,
    kind: AccountProfileKind,
    display_name: Option<String>,
    email: Option<String>,
    organization: Option<String>,
    plan: Option<String>,
    profile_names: Vec<String>,
    active_native: bool,
    active_in_cc_switch: bool,
    source: AccountEvidenceSource,
    activity_30d: Option<AccountActivity>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountOverviewSnapshot {
    profiles: Vec<LocalAccountProfile>,
    unattributed_activity_30d: Vec<UnattributedAccountActivity>,
    local_tool_usage_30d: Vec<LocalToolUsage>,
    source_status: AccountSourceStatus,
    loaded_at_epoch_seconds: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnattributedAccountActivity {
    tool: String,
    activity: AccountActivity,
}

#[derive(Clone, Debug, Default)]
struct IdentityHints {
    account_key: Option<String>,
    display_name: Option<String>,
    email: Option<String>,
    organization: Option<String>,
    plan: Option<String>,
}

#[derive(Clone, Debug)]
struct RawProfile {
    tool: &'static str,
    kind: AccountProfileKind,
    identity: IdentityHints,
    profile_names: Vec<String>,
    provider_ids: Vec<String>,
    native: bool,
    active_native: bool,
    active_in_cc_switch: bool,
}

#[derive(Clone, Debug)]
struct ProviderRow {
    id: String,
    app_type: String,
    name: String,
    is_current: bool,
    account_key: Option<String>,
    id_token: Option<String>,
}

#[derive(Clone, Debug)]
struct CcSwitchRead {
    state: AccountSourceState,
    schema_version: Option<i64>,
    providers: Vec<ProviderRow>,
    activity: HashMap<String, ProviderActivity>,
    proxy_tool_usage: HashMap<String, LocalToolUsage>,
}

#[derive(Clone, Debug)]
struct ProviderActivity {
    tool: &'static str,
    activity: AccountActivity,
}

#[tauri::command]
pub async fn get_account_overview(app: AppHandle) -> Result<AccountOverviewSnapshot, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| "Local account metadata is unavailable.".to_owned())?;
    Ok(load_account_overview(&home).await)
}

async fn load_account_overview(home: &Path) -> AccountOverviewSnapshot {
    let (native_codex, codex_state) = read_native_codex(&home.join(".codex/auth.json"));
    let (native_claude, claude_state) = read_native_claude(&home.join(".claude.json"));
    let mut profiles = Vec::new();
    if let Some(profile) = native_codex {
        profiles.push(profile);
    }
    if let Some(profile) = native_claude {
        profiles.push(profile);
    }

    let cutoff = cutoff_epoch_seconds();
    let muse_index_path = home.join(".local/share/muse/session-index.db");
    let muse_handle =
        tauri::async_runtime::spawn(async move { load_muse_index(&muse_index_path, cutoff).await });
    let cc_switch = read_cc_switch(&home.join(".cc-switch/cc-switch.db"), cutoff).await;
    let muse_index = muse_handle.await.unwrap_or_default();
    let local_tool_usage_30d =
        finish_local_tool_usage(home, cutoff, cc_switch.proxy_tool_usage, muse_index).await;
    merge_cc_switch_profiles(&mut profiles, &cc_switch.providers);
    let attributed_provider_ids = profiles
        .iter()
        .flat_map(|profile| profile.provider_ids.iter().cloned())
        .collect::<HashSet<_>>();
    let unattributed_activity_30d =
        summarize_unattributed_activity(&cc_switch.activity, &attributed_provider_ids);
    let mut profiles = finalize_profiles(profiles, &cc_switch.activity);
    profiles.sort_by(|left, right| {
        right
            .active_in_cc_switch
            .cmp(&left.active_in_cc_switch)
            .then_with(|| right.active_native.cmp(&left.active_native))
            .then_with(|| left.tool.cmp(&right.tool))
            .then_with(|| {
                presentation_name(left)
                    .to_lowercase()
                    .cmp(&presentation_name(right).to_lowercase())
            })
    });
    for (index, profile) in profiles.iter_mut().enumerate() {
        profile.id = format!("local-profile-{}", index + 1);
    }

    AccountOverviewSnapshot {
        profiles,
        unattributed_activity_30d,
        local_tool_usage_30d,
        source_status: AccountSourceStatus {
            native_codex: codex_state,
            native_claude: claude_state,
            cc_switch: cc_switch.state,
            cc_switch_schema_version: cc_switch.schema_version,
        },
        loaded_at_epoch_seconds: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    }
}

fn read_native_codex(path: &Path) -> (Option<RawProfile>, AccountSourceState) {
    let value = match read_bounded_json(path) {
        Ok(Some(value)) => value,
        Ok(None) => return (None, AccountSourceState::Missing),
        Err(()) => return (None, AccountSourceState::Unreadable),
    };
    let tokens = value.get("tokens");
    let account_key = tokens
        .and_then(|value| value.get("account_id"))
        .and_then(Value::as_str)
        .and_then(secret_key);
    let id_token = tokens
        .and_then(|value| value.get("id_token"))
        .and_then(Value::as_str);
    let mut identity = id_token.and_then(jwt_identity).unwrap_or_default();
    if account_key.is_some() {
        identity.account_key = account_key;
    }
    let has_auth_material = tokens
        .and_then(Value::as_object)
        .is_some_and(|object| !object.is_empty());
    if !has_auth_material && !has_presentable_identity(&identity) {
        return (None, AccountSourceState::Available);
    }
    (
        Some(RawProfile {
            tool: "codex",
            kind: AccountProfileKind::Account,
            identity,
            profile_names: Vec::new(),
            provider_ids: Vec::new(),
            native: true,
            active_native: true,
            active_in_cc_switch: false,
        }),
        AccountSourceState::Available,
    )
}

fn read_native_claude(path: &Path) -> (Option<RawProfile>, AccountSourceState) {
    let value = match read_bounded_json(path) {
        Ok(Some(value)) => value,
        Ok(None) => return (None, AccountSourceState::Missing),
        Err(()) => return (None, AccountSourceState::Unreadable),
    };
    let account = value.get("oauthAccount").and_then(Value::as_object);
    let Some(account) = account else {
        return (None, AccountSourceState::Available);
    };
    let identity = IdentityHints {
        account_key: account
            .get("accountUuid")
            .and_then(Value::as_str)
            .and_then(secret_key),
        display_name: account
            .get("displayName")
            .and_then(Value::as_str)
            .and_then(presentation_value),
        email: account
            .get("emailAddress")
            .and_then(Value::as_str)
            .and_then(presentation_value),
        organization: account
            .get("organizationName")
            .and_then(Value::as_str)
            .and_then(presentation_value),
        plan: account
            .get("billingType")
            .or_else(|| account.get("rateLimitTier"))
            .and_then(Value::as_str)
            .and_then(presentation_value),
    };
    (
        Some(RawProfile {
            tool: "claude-code",
            kind: AccountProfileKind::Account,
            identity,
            profile_names: Vec::new(),
            provider_ids: Vec::new(),
            native: true,
            active_native: true,
            active_in_cc_switch: false,
        }),
        AccountSourceState::Available,
    )
}

fn read_bounded_json(path: &Path) -> Result<Option<Value>, ()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if !metadata.file_type().is_file() || metadata.len() > MAX_AUTH_FILE_BYTES {
        return Err(());
    }
    let bytes = fs::read(path).map_err(|_| ())?;
    serde_json::from_slice(&bytes).map(Some).map_err(|_| ())
}

async fn read_cc_switch(path: &Path, cutoff: i64) -> CcSwitchRead {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return empty_cc_switch(AccountSourceState::Missing)
        }
        Err(_) => return empty_cc_switch(AccountSourceState::Unreadable),
    };
    if !metadata.file_type().is_file() {
        return empty_cc_switch(AccountSourceState::Unreadable);
    }

    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(2));
    let mut connection = match SqliteConnection::connect_with(&options).await {
        Ok(connection) => connection,
        Err(_) => return empty_cc_switch(AccountSourceState::Unreadable),
    };
    let schema_version = sqlx::query_scalar::<_, i64>("PRAGMA user_version")
        .fetch_one(&mut connection)
        .await
        .ok();
    let proxy_tool_usage = load_cc_switch_usage_from_connection(&mut connection, cutoff).await;
    let providers = match load_provider_rows(&mut connection).await {
        Ok(rows) => rows,
        Err(()) => {
            return CcSwitchRead {
                state: AccountSourceState::Incompatible,
                schema_version,
                providers: Vec::new(),
                activity: HashMap::new(),
                proxy_tool_usage,
            }
        }
    };
    let activity = load_activity_rows(&mut connection)
        .await
        .unwrap_or_default();
    CcSwitchRead {
        state: AccountSourceState::Available,
        schema_version,
        providers,
        activity,
        proxy_tool_usage,
    }
}

fn empty_cc_switch(state: AccountSourceState) -> CcSwitchRead {
    CcSwitchRead {
        state,
        schema_version: None,
        providers: Vec::new(),
        activity: HashMap::new(),
        proxy_tool_usage: HashMap::new(),
    }
}

async fn load_provider_rows(connection: &mut SqliteConnection) -> Result<Vec<ProviderRow>, ()> {
    let rows = sqlx::query(
        r#"
        SELECT
          substr(id, 1, 512) AS id,
          substr(app_type, 1, 32) AS app_type,
          substr(name, 1, 512) AS name,
          COALESCE(is_current, 0) AS is_current,
          substr(COALESCE(
            json_extract(settings_config, '$.auth.tokens.account_id'),
            json_extract(settings_config, '$.auth.account_id'),
            json_extract(settings_config, '$.account_id')
          ), 1, 512) AS account_key,
          substr(COALESCE(
            json_extract(settings_config, '$.auth.tokens.id_token'),
            json_extract(settings_config, '$.auth.id_token'),
            json_extract(settings_config, '$.id_token')
          ), 1, 32768) AS id_token
        FROM providers
        WHERE app_type IN ('codex', 'claude')
        ORDER BY app_type, is_current DESC, name
        LIMIT ?
        "#,
    )
    .bind(MAX_PROVIDER_ROWS)
    .fetch_all(connection)
    .await
    .map_err(|_| ())?;

    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let id_value = row.try_get::<String, _>("id").ok()?;
            let id = secret_key(&id_value)?;
            let app_type_value = row.try_get::<String, _>("app_type").ok()?;
            let app_type = presentation_value(&app_type_value)?;
            let name_value = row.try_get::<String, _>("name").ok()?;
            let name = presentation_value(&name_value)?;
            Some(ProviderRow {
                id,
                app_type,
                name,
                is_current: row.try_get::<i64, _>("is_current").unwrap_or(0) != 0,
                account_key: row
                    .try_get::<Option<String>, _>("account_key")
                    .ok()
                    .flatten()
                    .and_then(|value| secret_key(&value)),
                id_token: row.try_get::<Option<String>, _>("id_token").ok().flatten(),
            })
        })
        .collect())
}

async fn load_activity_rows(
    connection: &mut SqliteConnection,
) -> Result<HashMap<String, ProviderActivity>, ()> {
    let rows = sqlx::query(
        r#"
        SELECT
          provider_id,
          app_type,
          COUNT(*) AS request_count,
          SUM(
            CASE
              WHEN app_type = 'codex' THEN
                COALESCE(input_tokens, 0) +
                COALESCE(output_tokens, 0) +
                COALESCE(cache_creation_tokens, 0)
              ELSE
                COALESCE(input_tokens, 0) +
                COALESCE(output_tokens, 0) +
                COALESCE(cache_read_tokens, 0) +
                COALESCE(cache_creation_tokens, 0)
            END
          ) AS total_tokens,
          MAX(created_at) AS last_used_at
        FROM proxy_request_logs
        WHERE app_type IN ('codex', 'claude')
          AND provider_id IS NOT NULL
          AND created_at >= CAST(strftime('%s', 'now', '-29 days') AS INTEGER)
        GROUP BY provider_id
        LIMIT ?
        "#,
    )
    .bind(MAX_PROVIDER_ROWS)
    .fetch_all(connection)
    .await
    .map_err(|_| ())?;
    let mut activity = HashMap::new();
    for row in rows {
        let Some(provider_id) = row
            .try_get::<String, _>("provider_id")
            .ok()
            .and_then(|value| secret_key(&value))
        else {
            continue;
        };
        let tool = match row.try_get::<String, _>("app_type").as_deref() {
            Ok("codex") => "codex",
            Ok("claude") => "claude-code",
            _ => continue,
        };
        activity.insert(
            provider_id,
            ProviderActivity {
                tool,
                activity: AccountActivity {
                    total_tokens: non_negative_u64(
                        row.try_get::<Option<i64>, _>("total_tokens")
                            .ok()
                            .flatten()
                            .unwrap_or(0),
                    ),
                    request_count: non_negative_u64(
                        row.try_get::<i64, _>("request_count").unwrap_or(0),
                    ),
                    last_used_at_epoch_seconds: row
                        .try_get::<Option<i64>, _>("last_used_at")
                        .ok()
                        .flatten()
                        .filter(|value| *value > 0),
                },
            },
        );
    }
    Ok(activity)
}

fn merge_cc_switch_profiles(profiles: &mut Vec<RawProfile>, providers: &[ProviderRow]) {
    for provider in providers {
        let tool = match provider.app_type.as_str() {
            "codex" => "codex",
            "claude" => "claude-code",
            _ => continue,
        };
        let mut identity = provider
            .id_token
            .as_deref()
            .and_then(jwt_identity)
            .unwrap_or_default();
        if provider.account_key.is_some() {
            identity.account_key = provider.account_key.clone();
        }
        let matching = if tool == "codex" {
            identity.account_key.as_ref().and_then(|account_key| {
                profiles.iter().position(|candidate| {
                    candidate.tool == tool
                        && candidate.identity.account_key.as_ref() == Some(account_key)
                })
            })
        } else {
            None
        };
        if let Some(index) = matching {
            let target = &mut profiles[index];
            merge_identity(&mut target.identity, identity);
            push_unique(&mut target.profile_names, provider.name.clone());
            push_unique(&mut target.provider_ids, provider.id.clone());
            target.active_in_cc_switch |= provider.is_current;
            continue;
        }
        let kind = if has_presentable_identity(&identity) || identity.account_key.is_some() {
            AccountProfileKind::Account
        } else {
            AccountProfileKind::Profile
        };
        profiles.push(RawProfile {
            tool,
            kind,
            identity,
            profile_names: vec![provider.name.clone()],
            provider_ids: vec![provider.id.clone()],
            native: false,
            active_native: false,
            active_in_cc_switch: provider.is_current,
        });
    }
}

fn finalize_profiles(
    profiles: Vec<RawProfile>,
    activity_by_provider: &HashMap<String, ProviderActivity>,
) -> Vec<LocalAccountProfile> {
    profiles
        .into_iter()
        .map(|profile| {
            let mut activity = AccountActivity::default();
            let mut observed = false;
            for provider_id in &profile.provider_ids {
                let Some(next) = activity_by_provider.get(provider_id) else {
                    continue;
                };
                observed = true;
                activity.total_tokens = activity
                    .total_tokens
                    .saturating_add(next.activity.total_tokens);
                activity.request_count = activity
                    .request_count
                    .saturating_add(next.activity.request_count);
                activity.last_used_at_epoch_seconds = later(
                    activity.last_used_at_epoch_seconds,
                    next.activity.last_used_at_epoch_seconds,
                );
            }
            LocalAccountProfile {
                id: String::new(),
                tool: profile.tool.to_owned(),
                kind: profile.kind,
                display_name: profile.identity.display_name,
                email: profile.identity.email,
                organization: profile.identity.organization,
                plan: profile.identity.plan,
                profile_names: profile.profile_names,
                active_native: profile.active_native,
                active_in_cc_switch: profile.active_in_cc_switch,
                source: match (profile.native, profile.provider_ids.is_empty()) {
                    (true, false) => AccountEvidenceSource::NativeAndCcSwitch,
                    (true, true) => AccountEvidenceSource::Native,
                    (false, _) => AccountEvidenceSource::CcSwitch,
                },
                activity_30d: observed.then_some(activity),
            }
        })
        .collect()
}

fn summarize_unattributed_activity(
    activity_by_provider: &HashMap<String, ProviderActivity>,
    attributed_provider_ids: &HashSet<String>,
) -> Vec<UnattributedAccountActivity> {
    let mut by_tool = HashMap::<&'static str, AccountActivity>::new();
    for (provider_id, observation) in activity_by_provider {
        if attributed_provider_ids.contains(provider_id) {
            continue;
        }
        let total = by_tool.entry(observation.tool).or_default();
        total.total_tokens = total
            .total_tokens
            .saturating_add(observation.activity.total_tokens);
        total.request_count = total
            .request_count
            .saturating_add(observation.activity.request_count);
        total.last_used_at_epoch_seconds = later(
            total.last_used_at_epoch_seconds,
            observation.activity.last_used_at_epoch_seconds,
        );
    }
    let mut summaries = by_tool
        .into_iter()
        .map(|(tool, activity)| UnattributedAccountActivity {
            tool: tool.to_owned(),
            activity,
        })
        .collect::<Vec<_>>();
    summaries.sort_by(|left, right| left.tool.cmp(&right.tool));
    summaries
}

fn jwt_identity(token: &str) -> Option<IdentityHints> {
    let payload = token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| URL_SAFE.decode(payload))
        .ok()?;
    let claims: Value = serde_json::from_slice(&decoded).ok()?;
    let profile = claims.get("https://api.openai.com/profile");
    let auth = claims.get("https://api.openai.com/auth");
    let account_key = auth
        .and_then(|value| value.get("chatgpt_account_id"))
        .or_else(|| claims.get("account_id"))
        .and_then(Value::as_str)
        .and_then(secret_key);
    let display_name = claims
        .get("name")
        .or_else(|| profile.and_then(|value| value.get("name")))
        .and_then(Value::as_str)
        .and_then(presentation_value);
    let email = claims
        .get("email")
        .or_else(|| profile.and_then(|value| value.get("email")))
        .and_then(Value::as_str)
        .and_then(presentation_value);
    let organization = auth
        .and_then(|value| value.get("organizations"))
        .and_then(Value::as_array)
        .and_then(|organizations| {
            organizations
                .iter()
                .find(|organization| {
                    organization
                        .get("is_default")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                })
                .or_else(|| organizations.first())
        })
        .and_then(|organization| {
            organization
                .get("title")
                .or_else(|| organization.get("name"))
        })
        .and_then(Value::as_str)
        .and_then(presentation_value);
    let plan = auth
        .and_then(|value| value.get("chatgpt_plan_type"))
        .or_else(|| claims.get("plan"))
        .and_then(Value::as_str)
        .and_then(presentation_value);
    Some(IdentityHints {
        account_key,
        display_name,
        email,
        organization,
        plan,
    })
}

fn merge_identity(target: &mut IdentityHints, source: IdentityHints) {
    if target.account_key.is_none() {
        target.account_key = source.account_key;
    }
    if target.display_name.is_none() {
        target.display_name = source.display_name;
    }
    if target.email.is_none() {
        target.email = source.email;
    }
    if target.organization.is_none() {
        target.organization = source.organization;
    }
    if target.plan.is_none() {
        target.plan = source.plan;
    }
}

fn presentation_name(profile: &LocalAccountProfile) -> &str {
    profile
        .display_name
        .as_deref()
        .or(profile.email.as_deref())
        .or_else(|| profile.profile_names.first().map(String::as_str))
        .unwrap_or(profile.tool.as_str())
}

fn has_presentable_identity(identity: &IdentityHints) -> bool {
    identity.display_name.is_some()
        || identity.email.is_some()
        || identity.organization.is_some()
        || identity.plan.is_some()
}

fn secret_key(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && value.len() <= 512).then(|| value.to_owned())
}

fn push_unique(values: &mut Vec<String>, value: String) {
    if !values.iter().any(|candidate| candidate == &value) {
        values.push(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::Executor;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn native_identities_are_allowlisted_and_secrets_are_not_serialized() {
        tauri::async_runtime::block_on(async {
            let home = temp_home("native-only");
            write_json(
                &home.join(".codex/auth.json"),
                serde_json::json!({
                    "tokens": {
                        "account_id": "secret-account-id",
                        "id_token": jwt(serde_json::json!({
                            "email": "codex@example.invalid",
                            "name": "Codex Example",
                            "https://api.openai.com/auth": {
                                "chatgpt_plan_type": "team"
                            }
                        })),
                        "access_token": "secret-access-token",
                        "refresh_token": "secret-refresh-token"
                    }
                }),
            );
            write_json(
                &home.join(".claude.json"),
                serde_json::json!({
                    "oauthAccount": {
                        "accountUuid": "secret-claude-id",
                        "emailAddress": "claude@example.invalid",
                        "displayName": "Claude Example",
                        "organizationName": "Example Org",
                        "billingType": "pro"
                    }
                }),
            );
            let snapshot = load_account_overview(&home).await;
            assert_eq!(snapshot.profiles.len(), 2);
            assert!(snapshot.unattributed_activity_30d.is_empty());
            let serialized = serde_json::to_string(&snapshot).unwrap();
            assert!(serialized.contains("codex@example.invalid"));
            assert!(serialized.contains("claude@example.invalid"));
            assert!(!serialized.contains("secret-account-id"));
            assert!(!serialized.contains("secret-claude-id"));
            assert!(!serialized.contains("secret-access-token"));
            assert!(!serialized.contains("secret-refresh-token"));
            cleanup(&home);
        });
    }

    #[test]
    fn cc_switch_profiles_merge_codex_accounts_and_keep_claude_unattributed() {
        tauri::async_runtime::block_on(async {
            let home = temp_home("cc-switch");
            write_json(
                &home.join(".codex/auth.json"),
                serde_json::json!({
                    "tokens": {
                        "account_id": "codex-account-a",
                        "id_token": jwt(serde_json::json!({
                            "email": "one@example.invalid"
                        }))
                    }
                }),
            );
            let database = home.join(".cc-switch/cc-switch.db");
            create_cc_switch_database(&database).await;
            let snapshot = load_account_overview(&home).await;
            assert_eq!(
                snapshot.source_status.cc_switch,
                AccountSourceState::Available
            );
            assert_eq!(snapshot.profiles.len(), 2);
            let merged = snapshot
                .profiles
                .iter()
                .find(|profile| profile.email.as_deref() == Some("one@example.invalid"))
                .unwrap();
            assert_eq!(merged.profile_names.len(), 2);
            assert!(merged.active_native);
            assert!(merged.active_in_cc_switch);
            assert_eq!(merged.activity_30d.as_ref().unwrap().request_count, 2);
            let claude = snapshot
                .profiles
                .iter()
                .find(|profile| profile.tool == "claude-code")
                .unwrap();
            assert!(matches!(claude.kind, AccountProfileKind::Profile));
            assert_eq!(claude.activity_30d.as_ref().unwrap().request_count, 1);
            cleanup(&home);
        });
    }

    #[test]
    fn missing_and_incompatible_cc_switch_sources_degrade_without_failure() {
        tauri::async_runtime::block_on(async {
            let home = temp_home("degraded");
            let missing = load_account_overview(&home).await;
            assert_eq!(missing.source_status.cc_switch, AccountSourceState::Missing);

            let database = home.join(".cc-switch/cc-switch.db");
            fs::create_dir_all(database.parent().unwrap()).unwrap();
            let options = SqliteConnectOptions::new()
                .filename(&database)
                .create_if_missing(true);
            let mut connection = SqliteConnection::connect_with(&options).await.unwrap();
            connection
                .execute("CREATE TABLE unrelated (id INTEGER)")
                .await
                .unwrap();
            drop(connection);
            let incompatible = load_account_overview(&home).await;
            assert_eq!(
                incompatible.source_status.cc_switch,
                AccountSourceState::Incompatible
            );
            cleanup(&home);
        });
    }

    #[test]
    fn oversized_or_malformed_auth_files_are_contained() {
        tauri::async_runtime::block_on(async {
            let home = temp_home("invalid-auth");
            let codex = home.join(".codex/auth.json");
            fs::create_dir_all(codex.parent().unwrap()).unwrap();
            fs::write(&codex, b"not-json").unwrap();
            let claude = home.join(".claude.json");
            fs::write(&claude, vec![b'x'; (MAX_AUTH_FILE_BYTES + 1) as usize]).unwrap();
            let snapshot = load_account_overview(&home).await;
            assert_eq!(
                snapshot.source_status.native_codex,
                AccountSourceState::Unreadable
            );
            assert_eq!(
                snapshot.source_status.native_claude,
                AccountSourceState::Unreadable
            );
            assert!(snapshot.profiles.is_empty());
            cleanup(&home);
        });
    }

    #[test]
    fn imported_activity_without_a_current_provider_mapping_stays_unattributed() {
        tauri::async_runtime::block_on(async {
            let home = temp_home("unattributed");
            let database = home.join(".cc-switch/cc-switch.db");
            create_cc_switch_database(&database).await;
            let options = SqliteConnectOptions::new()
                .filename(&database)
                .create_if_missing(false);
            let mut connection = SqliteConnection::connect_with(&options).await.unwrap();
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            sqlx::query(
                "INSERT INTO proxy_request_logs (provider_id, app_type, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, created_at) VALUES ('imported-session', 'codex', 500, 20, 30, 0, ?)",
            )
            .bind(now)
            .execute(&mut connection)
            .await
            .unwrap();
            drop(connection);

            let snapshot = load_account_overview(&home).await;
            assert_eq!(snapshot.unattributed_activity_30d.len(), 1);
            assert_eq!(snapshot.unattributed_activity_30d[0].tool, "codex");
            assert_eq!(
                snapshot.unattributed_activity_30d[0].activity.request_count,
                1
            );
            // Codex input_tokens (500) already includes cache_read_tokens (30), so total = 500 + 20 = 520.
            assert_eq!(
                snapshot.unattributed_activity_30d[0].activity.total_tokens,
                520
            );
            cleanup(&home);
        });
    }

    async fn create_cc_switch_database(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true);
        let mut connection = SqliteConnection::connect_with(&options).await.unwrap();
        connection
            .execute(
                r#"
                CREATE TABLE providers (
                  id TEXT PRIMARY KEY,
                  app_type TEXT NOT NULL,
                  name TEXT NOT NULL,
                  settings_config TEXT,
                  is_current INTEGER DEFAULT 0
                )
                "#,
            )
            .await
            .unwrap();
        connection
            .execute(
                r#"
                CREATE TABLE proxy_request_logs (
                  provider_id TEXT,
                  app_type TEXT,
                  input_tokens INTEGER,
                  output_tokens INTEGER,
                  cache_read_tokens INTEGER,
                  cache_creation_tokens INTEGER,
                  created_at INTEGER
                )
                "#,
            )
            .await
            .unwrap();
        connection
            .execute(
                "CREATE INDEX idx_request_logs_app_created_at ON proxy_request_logs(app_type, created_at)",
            )
            .await
            .unwrap();
        let codex_token = jwt(serde_json::json!({"email": "one@example.invalid"}));
        for (id, name, current) in [
            ("codex-provider-a", "Work", 1_i64),
            ("codex-provider-b", "Review", 0_i64),
        ] {
            let settings = serde_json::json!({
                "auth": {
                    "tokens": {
                        "account_id": "codex-account-a",
                        "id_token": codex_token
                    }
                }
            })
            .to_string();
            sqlx::query(
                "INSERT INTO providers (id, app_type, name, settings_config, is_current) VALUES (?, 'codex', ?, ?, ?)",
            )
            .bind(id)
            .bind(name)
            .bind(settings)
            .bind(current)
            .execute(&mut connection)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO providers (id, app_type, name, settings_config, is_current) VALUES ('claude-provider', 'claude', 'Claude Team', '{}', 1)",
        )
        .execute(&mut connection)
        .await
        .unwrap();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        for (provider, app, input) in [
            ("codex-provider-a", "codex", 100_i64),
            ("codex-provider-b", "codex", 200_i64),
            ("claude-provider", "claude", 300_i64),
        ] {
            sqlx::query(
                "INSERT INTO proxy_request_logs (provider_id, app_type, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, created_at) VALUES (?, ?, ?, 10, 20, 0, ?)",
            )
            .bind(provider)
            .bind(app)
            .bind(input)
            .bind(now)
            .execute(&mut connection)
            .await
            .unwrap();
        }
        drop(connection);
    }

    fn jwt(payload: Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap());
        format!("{header}.{payload}.signature")
    }

    fn write_json(path: &Path, value: Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
    }

    fn temp_home(label: &str) -> PathBuf {
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "debrief-account-overview-{}-{}-{}",
            std::process::id(),
            counter,
            label
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn cleanup(path: &Path) {
        let _ = fs::remove_dir_all(path);
    }
}
