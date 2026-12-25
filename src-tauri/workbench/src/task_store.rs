//! Host-owned WB-66 submission journal. Not an IPC endpoint or a dispatcher.
//! A transport must bind the subject/source and authorize the frozen submission
//! before accessing this store. No legacy history or experience-center DB is written.
use crate::models::Protocol;
pub(crate) mod memory;
mod native_binding;
mod skill_candidate;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{path::Path, time::Duration};

const SCHEMA_VERSION: i64 = 15;
const MAX_FROZEN_REQUEST_BYTES: usize = 128 * 1024;
const APPLICATION_ID: i64 = 0x5742_3636;

#[derive(Debug)]
pub(crate) enum JournalError {
    Storage(rusqlite::Error),
    Incompatible,
    Inconsistent,
    Invalid,
    KeyConflict,
    ThreadBusy,
    Stale,
    NotFound,
    Expired,
    Unsupported,
    #[cfg(unix)]
    Artifact(crate::task_artifacts::ArtifactError),
}
impl From<rusqlite::Error> for JournalError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Storage(value)
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Scope<'a> {
    pub subject: &'a str,
    pub source: &'a str,
}

// Host-produced values only, never deserialize a renderer or CLI request into this type.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FrozenBinding {
    pub(crate) engine: String,
    pub(crate) engine_version: String,
    pub(crate) adapter_version: String,
    pub(crate) build_digest: [u8; 32],
    pub(crate) capability_digest: [u8; 32],
    pub(crate) policy_digest: [u8; 32],
    /// None only on an eligible local path that does not invoke a model.
    pub(crate) model: Option<FrozenModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) skill: Option<FrozenSkill>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FrozenSkill {
    pub(crate) action: String,
    pub(crate) version: String,
    pub(crate) inputs_digest: [u8; 32],
    pub(crate) parameters_digest: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FrozenModel {
    pub(crate) protocol: Protocol,
    /// Digest of the full model target identity; not an address or a credential.
    pub(crate) target_digest: [u8; 32],
}

impl FrozenBinding {
    fn valid(&self) -> bool {
        let tag = |s: &str| {
            !s.is_empty()
                && s.len() <= 96
                && s.bytes().next().is_some_and(|c| c.is_ascii_alphanumeric())
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-+_".contains(&c))
        };
        tag(&self.engine)
            && tag(&self.engine_version)
            && tag(&self.adapter_version)
            && self.skill.as_ref().is_none_or(|skill| {
                self.engine == "workbench"
                    && self.model.is_some()
                    && tag(&skill.action)
                    && tag(&skill.version)
            })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LocalOrigin {
    Desktop,
    Cli,
}

impl LocalOrigin {
    fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Cli => "cli",
        }
    }
    fn parse(value: &str) -> Result<Self, JournalError> {
        match value {
            "desktop" => Ok(Self::Desktop),
            "cli" => Ok(Self::Cli),
            _ => Err(JournalError::Inconsistent),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ControlRecord {
    Applied {
        attempt: String,
        revision: i64,
        seq: i64,
    },
    Rejected(&'static str),
    Accepted {
        expected_revision: i64,
    },
    Unknown,
}

/// Internal handoff only; the application must first verify the caller's
/// authority and that the proposed goal actually narrows the original scope.
#[derive(Clone, Copy)]
pub(crate) struct CheckedNarrowing<'a> {
    key: &'a str,
    attempt: &'a str,
    expected_revision: i64,
    auth_generation: i64,
    narrowed_goal: &'a str,
}

/// Allow-listed deltas parsed with an exact field schema by the host.
pub(crate) enum ExcelDelta<'a> {
    Title(&'a str),
    MaxRows(u64),
}
impl ExcelDelta<'_> {
    fn apply(
        delta: &serde_json::Value,
        request: &mut serde_json::Value,
    ) -> Result<(), JournalError> {
        let object = delta
            .as_object()
            .filter(|value| value.len() == 1)
            .ok_or(JournalError::Invalid)?;
        if let Some(title) = object
            .get("outputTitle")
            .and_then(|value| value.as_str())
            .filter(|title| {
                title.trim() == *title
                    && !title.is_empty()
                    && title.chars().count() <= 80
                    && !title.chars().any(char::is_control)
            })
        {
            request["parameters"]["title"] = serde_json::json!(title);
        } else if let Some(limit) = object
            .get("maxRows")
            .and_then(|value| value.as_u64())
            .filter(|v| (1..=5000).contains(v))
        {
            if request["parameters"]["maxRows"]
                .as_u64()
                .is_some_and(|old| limit >= old)
            {
                return Err(JournalError::Stale);
            }
            request["parameters"]["maxRows"] = serde_json::json!(limit);
        } else {
            return Err(JournalError::Invalid);
        }
        Ok(())
    }
}

pub(crate) struct Admission<'a> {
    pub key: &'a str,
    pub origin: LocalOrigin,
    /// Host-validated, local input only. Excludes credentials, caller identity, and generated IDs.
    pub request: serde_json::Value,
    pub thread: &'a str,
    pub after_task: Option<&'a str>,
    /// Digests and versions to pin engine + adapter + policy; never raw secrets.
    pub binding: &'a FrozenBinding,
    pub auth_generation: i64,
    pub created_at_ms: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Submitted {
    pub task: String,
    pub thread: String,
    pub key: String,
    pub origin: LocalOrigin,
    pub created_at_ms: i64,
    pub local_stop: bool,
    pub attempt: String,
    pub last_seq: i64,
    pub goal_revision: i64,
    pub auth_generation: i64,
    pub state: String,
    pub binding: FrozenBinding,
    pub request: serde_json::Value,
}

/// Scoped references locate records, but never authorize the caller to access them.
#[derive(Clone, Copy)]
pub(crate) struct Locator<'a> {
    pub(crate) thread: &'a str,
    pub(crate) task: &'a str,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct StateEvent {
    pub(crate) seq: i64,
    pub(crate) attempt: String,
    pub(crate) at_ms: i64,
    pub(crate) state: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct StatePage {
    pub(crate) items: Vec<StateEvent>,
    pub(crate) has_more: bool,
}

#[derive(Clone, Copy)]
pub(crate) struct Fence<'a> {
    pub(crate) attempt: &'a str,
    pub(crate) goal_revision: i64,
    pub(crate) auth_generation: i64,
    pub(crate) last_seq: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct LocalDispatch {
    pub(crate) operation: String,
    pub(crate) last_seq: i64,
}

// The operation name is reserved to the host. A model/tool call identifier
// cannot spend, replace, or imitate this task's sole repair.
const REPAIR_CALL: &str = "$wb75-repair-once";

pub(crate) struct CheckedRepair<'a> {
    pub(crate) contract: &'a str,
    pub(crate) allowed_field: &'a str,
    pub(crate) affected_field: &'a str,
    pub(crate) local_only: bool,
    pub(crate) reversible: bool,
    pub(crate) paid: bool,
    pub(crate) original: &'a str,
    pub(crate) defect_digest: [u8; 32],
}

/// A status observation is never a token that authorizes starting execution.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DispatchObserved {
    NotPrepared,
    NotClaimed { operation: String },
    Withdrawn { operation: String },
    NeedsReconciliation { operation: String },
    CandidateBound { operation: String },
}

fn canonical_request(value: &serde_json::Value) -> Result<Vec<u8>, JournalError> {
    fn sorted(value: &serde_json::Value, depth: u8) -> Result<serde_json::Value, JournalError> {
        if depth > 32 {
            return Err(JournalError::Invalid);
        }
        match value {
            serde_json::Value::Object(map) => {
                let mut fields = map.iter().collect::<Vec<_>>();
                fields.sort_unstable_by(|a, b| a.0.cmp(b.0));
                let data = fields
                    .into_iter()
                    .map(|(key, child)| Ok((key.clone(), sorted(child, depth + 1)?)))
                    .collect::<Result<_, JournalError>>()?;
                Ok(serde_json::Value::Object(data))
            }
            serde_json::Value::Array(items) => items
                .iter()
                .map(|child| sorted(child, depth + 1))
                .collect::<Result<Vec<_>, _>>()
                .map(serde_json::Value::Array),
            value => Ok(value.clone()),
        }
    }
    if !value.is_object() {
        return Err(JournalError::Invalid);
    }
    let bytes = serde_json::to_vec(&sorted(value, 0)?).map_err(|_| JournalError::Invalid)?;
    if bytes.len() > MAX_FROZEN_REQUEST_BYTES {
        return Err(JournalError::Invalid);
    }
    Ok(bytes)
}

enum Lookup<'a> {
    Key(&'a str),
    Reference(Locator<'a>),
}

pub(crate) struct TaskJournal(Connection);

impl TaskJournal {
    /// The caller supplies a host-owned, product-scoped private path, not a client path.
    pub fn open(path: &Path) -> Result<Self, JournalError> {
        let mut db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(3))?;
        db.pragma_update(None, "foreign_keys", true)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        let app_id: i64 = tx.pragma_query_value(None, "application_id", |r| r.get(0))?;
        match (app_id, version) {
            (APPLICATION_ID, SCHEMA_VERSION) => {}
            (APPLICATION_ID, 14) => {
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 13) => {
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 12) => {
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 11) => {
                tx.execute_batch(include_str!("task_store_v12.sql"))?;
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 10) => {
                tx.execute_batch(include_str!("task_store_v11.sql"))?;
                tx.execute_batch(include_str!("task_store_v12.sql"))?;
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 9) => {
                tx.execute_batch(include_str!("task_store_v10.sql"))?;
                tx.execute_batch(include_str!("task_store_v11.sql"))?;
                tx.execute_batch(include_str!("task_store_v12.sql"))?;
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 8) => {
                tx.execute_batch(include_str!("task_store_v9.sql"))?;
                tx.execute_batch(include_str!("task_store_v10.sql"))?;
                tx.execute_batch(include_str!("task_store_v11.sql"))?;
                tx.execute_batch(include_str!("task_store_v12.sql"))?;
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 7) => {
                tx.execute_batch(include_str!("task_store_v8.sql"))?;
                tx.execute_batch(include_str!("task_store_v9.sql"))?;
                tx.execute_batch(include_str!("task_store_v10.sql"))?;
                tx.execute_batch(include_str!("task_store_v11.sql"))?;
                tx.execute_batch(include_str!("task_store_v12.sql"))?;
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (APPLICATION_ID, 6) => {
                tx.execute_batch(include_str!("task_store_v7.sql"))?;
                tx.execute_batch(include_str!("task_store_v8.sql"))?;
                tx.execute_batch(include_str!("task_store_v9.sql"))?;
                tx.execute_batch(include_str!("task_store_v10.sql"))?;
                tx.execute_batch(include_str!("task_store_v11.sql"))?;
                tx.execute_batch(include_str!("task_store_v12.sql"))?;
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            (0, 0) => {
                let count: i64 = tx.query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
                    [],
                    |r| r.get(0),
                )?;
                if count != 0 {
                    return Err(JournalError::Incompatible);
                }
                tx.execute_batch(include_str!("task_store.sql"))?;
                tx.execute_batch(include_str!("task_store_v7.sql"))?;
                tx.execute_batch(include_str!("task_store_v8.sql"))?;
                tx.execute_batch(include_str!("task_store_v9.sql"))?;
                tx.execute_batch(include_str!("task_store_v10.sql"))?;
                tx.execute_batch(include_str!("task_store_v11.sql"))?;
                tx.execute_batch(include_str!("task_store_v12.sql"))?;
                tx.execute_batch(include_str!("task_store_v13.sql"))?;
                tx.execute_batch(include_str!("task_store_v14.sql"))?;
                tx.execute_batch(include_str!("task_store_v15.sql"))?;
                tx.pragma_update(None, "application_id", APPLICATION_ID)?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            }
            _ => return Err(JournalError::Incompatible),
        }
        tx.commit()?;
        let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(JournalError::Incompatible);
        }
        db.pragma_update(None, "synchronous", "FULL")?;
        Ok(Self(db))
    }

    pub fn submit(
        &mut self,
        scope: Scope<'_>,
        admission: Admission<'_>,
    ) -> Result<Submitted, JournalError> {
        self.submit_inner(scope, admission, false)
    }

    // Only the local host's validated Excel path may opt in. Replays keep the
    // original feature binding, including pre-migration submissions.
    #[cfg(unix)]
    pub fn submit_with_local_stop(
        &mut self,
        scope: Scope<'_>,
        admission: Admission<'_>,
    ) -> Result<Submitted, JournalError> {
        if admission.binding.model.is_some() {
            return Err(JournalError::Invalid);
        }
        self.submit_inner(scope, admission, true)
    }

    fn submit_inner(
        &mut self,
        scope: Scope<'_>,
        admission: Admission<'_>,
        local_stop: bool,
    ) -> Result<Submitted, JournalError> {
        let valid = |s: &str, n: usize| !s.trim().is_empty() && s.len() <= n && !s.contains('\0');
        if !valid(scope.subject, 256)
            || !valid(scope.source, 256)
            || !valid(admission.key, 256)
            || !valid(admission.thread, 256)
            || admission.auth_generation <= 0
            || admission.created_at_ms < 0
            || admission.created_at_ms > 8_640_000_000_000_000
        {
            return Err(JournalError::Invalid);
        }
        let canonical = canonical_request(&admission.request)?;
        let request_digest: [u8; 32] = Sha256::digest(&canonical).into();
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some((existing, fingerprint)) = Self::load(&tx, scope, Lookup::Key(admission.key))? {
            if fingerprint.as_slice() != request_digest {
                return Err(JournalError::KeyConflict);
            }
            tx.commit()?;
            return Ok(existing);
        }
        if let Some(expected) = admission.after_task {
            let latest: Option<String> = tx.query_row(
                "SELECT id FROM tasks WHERE subject=?1 AND source=?2 AND thread=?3 ORDER BY rowid DESC LIMIT 1",
                params![scope.subject, scope.source, admission.thread], |r| r.get(0),
            ).optional()?;
            if latest.as_deref() != Some(expected) {
                return Err(JournalError::ThreadBusy);
            }
        }
        if !admission.binding.valid() {
            return Err(JournalError::Invalid);
        }
        let binding =
            serde_json::to_string(admission.binding).map_err(|_| JournalError::Invalid)?;
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks WHERE subject=?1 AND source=?2 AND thread=?3
                    AND state NOT IN ('completed','failed','stopped'))",
            params![scope.subject, scope.source, admission.thread],
            |r| r.get(0),
        )?;
        if active {
            return Err(JournalError::ThreadBusy);
        }
        let task = uuid::Uuid::new_v4().to_string();
        let attempt = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO tasks(id, subject, source, thread, req_key, fingerprint, engine_binding,
               attempt, last_seq, created_at_ms, state, auth_gen, request, origin, local_stop)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,1,?9,'queued',?10,?11,?12,?13)",
            params![
                task,
                scope.subject,
                scope.source,
                admission.thread,
                admission.key,
                request_digest.as_slice(),
                binding,
                attempt,
                admission.created_at_ms,
                admission.auth_generation,
                canonical,
                admission.origin.as_str(),
                local_stop
            ],
        )?;
        tx.execute(
            "INSERT INTO task_events(task, seq, attempt, at_ms, kind, state)
             VALUES(?1,1,?2,?3,'state','queued')",
            params![task, attempt, admission.created_at_ms],
        )?;
        tx.commit()?;
        Ok(Submitted {
            task,
            thread: admission.thread.to_owned(),
            key: admission.key.to_owned(),
            origin: admission.origin,
            created_at_ms: admission.created_at_ms,
            local_stop,
            attempt,
            last_seq: 1,
            goal_revision: 1,
            auth_generation: admission.auth_generation,
            state: "queued".into(),
            binding: admission.binding.clone(),
            request: admission.request,
        })
    }

    pub fn get_by_key(
        &self,
        scope: Scope<'_>,
        key: &str,
    ) -> Result<Option<Submitted>, JournalError> {
        Ok(Self::load(&self.0, scope, Lookup::Key(key))?.map(|(item, _)| item))
    }

    pub fn get(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
    ) -> Result<Option<Submitted>, JournalError> {
        Ok(Self::load(&self.0, scope, Lookup::Reference(reference))?.map(|(item, _)| item))
    }

    /// Read the original authorized attempt; this is not an execution claim.
    /// Dispatch must repeat the fence at the transaction which claims an operation.
    pub fn checked_skill_binding(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        expected: &FrozenBinding,
    ) -> Result<FrozenSkill, JournalError> {
        let item = Self::locked_skill(&self.0, scope, reference, fence, expected)?;
        item.binding.skill.ok_or(JournalError::Unsupported)
    }

    fn locked_skill(
        db: &Connection,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        expected: &FrozenBinding,
    ) -> Result<Submitted, JournalError> {
        let (item, _) =
            Self::load(db, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if item.attempt != fence.attempt
            || item.goal_revision != fence.goal_revision
            || item.auth_generation != fence.auth_generation
            || item.last_seq != fence.last_seq
            || &item.binding != expected
            || !matches!(item.state.as_str(), "queued" | "running" | "waiting_tool")
        {
            return Err(JournalError::Stale);
        }
        if item.binding.skill.is_none() {
            return Err(JournalError::Unsupported);
        }
        Ok(item)
    }

    /// Only a fresh successful transaction owns one execution, never a replay.
    pub fn claim_skill_operation(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        expected: &FrozenBinding,
        call_id: &str,
        now: i64,
    ) -> Result<LocalDispatch, JournalError> {
        if call_id == REPAIR_CALL
            || call_id.trim().is_empty()
            || call_id.len() > 180
            || call_id.chars().any(char::is_control)
        {
            return Err(JournalError::Invalid);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_skill(&tx, scope, reference, fence, expected)?;
        Self::require_dispatch_unheld(&tx, &item.task)?;
        let occupied: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM skill_dispatch WHERE task=?1 AND (call_id=?2 OR result_digest IS NULL OR attempt=?3))",
            params![item.task, call_id, item.attempt], |row| row.get(0),
        )?;
        if occupied {
            return Err(JournalError::Stale);
        }
        let operation = uuid::Uuid::new_v4().to_string();
        let last_seq = Self::advance(&tx, &item, "running", now)?;
        tx.execute(
            "INSERT INTO skill_dispatch(task,call_id,operation,attempt,goal_rev,auth_gen,claimed_seq)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![item.task, call_id, operation, item.attempt, item.goal_revision, item.auth_generation, last_seq],
        )?;
        tx.commit()?;
        Ok(LocalDispatch {
            operation,
            last_seq,
        })
    }

    /// Only an owning host worker with a declared reversible local contract
    /// and an already verified defect can reserve the single repair slot.
    /// This is not an IPC action and does not validate a renderer's claims.
    pub(crate) fn claim_one_local_repair(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        binding: &FrozenBinding,
        repair: CheckedRepair<'_>,
        now: i64,
    ) -> Result<LocalDispatch, JournalError> {
        let safe_field = |s: &str| {
            !s.is_empty()
                && s.len() <= 96
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
        };
        if !repair.local_only
            || !repair.reversible
            || repair.paid
            || !safe_field(repair.allowed_field)
            || repair.affected_field != repair.allowed_field
            || binding.skill.as_ref().map(|skill| skill.action.as_str()) != Some(repair.contract)
        {
            return Err(JournalError::Unsupported);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_skill(&tx, scope, reference, fence, binding)?;
        Self::require_dispatch_unheld(&tx, &item.task)?;
        if item.state != "running" {
            return Err(JournalError::Stale);
        }
        let (original, unavailable): (bool, bool) = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM skill_dispatch WHERE task=?1 AND operation=?2
                AND attempt=?3 AND goal_rev=?4 AND auth_gen=?5 AND result_digest=?6 AND call_id<>?7),
              EXISTS(SELECT 1 FROM skill_dispatch WHERE task=?1 AND (call_id=?7 OR result_digest IS NULL))",
            params![item.task,repair.original,item.attempt,item.goal_revision,item.auth_generation,
                repair.defect_digest.as_slice(),REPAIR_CALL], |r| Ok((r.get(0)?,r.get(1)?)),
        )?;
        if !original || unavailable {
            return Err(JournalError::Stale);
        }
        let operation = uuid::Uuid::new_v4().to_string();
        let last_seq = Self::advance(&tx, &item, "running", now)?;
        tx.execute(
            "INSERT INTO skill_dispatch(task,call_id,operation,attempt,goal_rev,auth_gen,claimed_seq)
                VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![item.task,REPAIR_CALL,operation,item.attempt,item.goal_revision,item.auth_generation,last_seq],
        )?;
        tx.commit()?;
        Ok(LocalDispatch {
            operation,
            last_seq,
        })
    }

    /// Register a receipt without assuming task completion.
    pub fn confirm_skill_operation(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        expected: &FrozenBinding,
        operation: &str,
        result_digest: [u8; 32],
        now: i64,
    ) -> Result<i64, JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_skill(&tx, scope, reference, fence, expected)?;
        Self::require_dispatch_unheld(&tx, &item.task)?;
        if tx.execute(
            "UPDATE skill_dispatch SET result_digest=?1
             WHERE task=?2 AND operation=?3 AND attempt=?4 AND goal_rev=?5 AND auth_gen=?6
               AND result_digest IS NULL AND claimed_seq=?7",
            params![
                result_digest.as_slice(),
                item.task,
                operation,
                item.attempt,
                item.goal_revision,
                item.auth_generation,
                item.last_seq
            ],
        )? != 1
        {
            return Err(JournalError::Stale);
        }
        let seq = Self::advance(&tx, &item, "running", now)?;
        tx.commit()?;
        Ok(seq)
    }

    pub fn finish_skill_receipt(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        expected: &FrozenBinding,
        operation: &str,
        digest: [u8; 32],
        accepted: bool,
        now: i64,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_skill(&tx, scope, reference, fence, expected)?;
        Self::require_dispatch_unheld(&tx, &item.task)?;
        let verified: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM skill_dispatch WHERE
              task=?1 AND operation=?2 AND attempt=?3 AND goal_rev=?4 AND auth_gen=?5 AND result_digest=?6
              AND (call_id=?7 OR NOT EXISTS(SELECT 1 FROM skill_dispatch re WHERE re.task=?1 AND re.call_id=?7)))",
            params![item.task, operation, item.attempt, item.goal_revision, item.auth_generation, digest.as_slice(), REPAIR_CALL],
            |row| row.get(0),
        )?;
        if !verified {
            return Err(JournalError::Stale);
        }
        Self::advance(
            &tx,
            &item,
            if accepted { "completed" } else { "failed" },
            now,
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Read-only projection for settled skill tasks; late digests are a
    /// separate fact and cannot masquerade as a confirmed task receipt.
    pub fn confirmed_skill_operation(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
    ) -> Result<Option<String>, JournalError> {
        let Some(item) = self.get(scope, reference)? else {
            return Ok(None);
        };
        if item.binding.skill.is_none() || item.state != "completed" {
            return Ok(None);
        }
        self.0
            .query_row(
                "SELECT operation FROM skill_dispatch WHERE task=?1 AND attempt=?2
               AND goal_rev=?3 AND auth_gen=?4 AND result_digest IS NOT NULL
               ORDER BY claimed_seq DESC LIMIT 1",
                params![
                    item.task,
                    item.attempt,
                    item.goal_revision,
                    item.auth_generation
                ],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// A verified host worker can attach evidence to the original operation
    /// after authorization changed. This never advances the current task or
    /// makes a candidate visible. A renderer may not provide this digest.
    pub fn record_late_skill_result(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        original: Fence<'_>,
        operation: &str,
        verified_digest: [u8; 32],
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if item.binding.skill.is_none()
            || (item.attempt == original.attempt
                && item.goal_revision == original.goal_revision
                && item.auth_generation == original.auth_generation
                && item.last_seq == original.last_seq
                && item.state == "running")
        {
            return Err(JournalError::Stale);
        }
        if tx.execute(
            "UPDATE skill_dispatch SET late_result_digest=?1
             WHERE task=?2 AND operation=?3 AND attempt=?4 AND goal_rev=?5 AND auth_gen=?6 AND claimed_seq=?7
               AND result_digest IS NULL AND (late_result_digest IS NULL OR late_result_digest=?1)",
            params![verified_digest.as_slice(), item.task, operation, original.attempt, original.goal_revision,
                original.auth_generation, original.last_seq],
        )? != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(())
    }

    /// Stable descending keyset. The cursor is only a locator and must still
    /// be visible within the current subject/source/thread selection.
    pub fn list(
        &self,
        scope: Scope<'_>,
        thread: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<(Vec<Submitted>, Option<String>), JournalError> {
        const LIMIT: usize = 30;
        let tx = self.0.unchecked_transaction()?;
        let anchor = match cursor {
            Some(id) => Some(
                tx.query_row(
                    "SELECT created_at_ms,thread FROM tasks
                     WHERE subject=?1 AND source=?2 AND (?3 IS NULL OR thread=?3) AND id=?4",
                    params![scope.subject, scope.source, thread, id],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?
                .ok_or(JournalError::Expired)?,
            ),
            None => None,
        };
        let refs = {
            let mut query = tx.prepare(
                "SELECT id,thread FROM tasks
                 WHERE subject=?1 AND source=?2 AND (?3 IS NULL OR thread=?3)
                   AND (?4 IS NULL OR created_at_ms < ?4
                     OR (created_at_ms = ?4 AND (thread,id) > (?5,?6)))
                 ORDER BY created_at_ms DESC, thread ASC, id ASC LIMIT ?7",
            )?;
            let rows = query.query_map(
                params![
                    scope.subject,
                    scope.source,
                    thread,
                    anchor.as_ref().map(|(at, _)| at),
                    anchor.as_ref().map(|(_, thread)| thread),
                    cursor,
                    LIMIT + 1
                ],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let next = (refs.len() > LIMIT).then(|| refs[LIMIT - 1].0.clone());
        let mut items = Vec::new();
        for (task, thread) in refs.into_iter().take(LIMIT) {
            let source = Lookup::Reference(Locator {
                task: &task,
                thread: &thread,
            });
            let (item, _) = Self::load(&tx, scope, source)?.ok_or(JournalError::Inconsistent)?;
            items.push(item);
        }
        tx.commit()?;
        Ok((items, next))
    }

    pub fn events(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        after_seq: i64,
    ) -> Result<Option<StatePage>, JournalError> {
        const LIMIT: usize = 64;
        if after_seq < 0 {
            return Err(JournalError::Invalid);
        }
        // One SQLite read snapshot for authorization scope, cursor and returned event rows.
        let tx = self.0.unchecked_transaction()?;
        let Some((item, _)) = Self::load(&tx, scope, Lookup::Reference(reference))? else {
            return Ok(None);
        };
        if after_seq > item.last_seq {
            return Err(JournalError::Invalid);
        }
        let mut events = {
            let mut query = tx.prepare(
                "SELECT seq,attempt,at_ms,state FROM task_events
                 WHERE task=?1 AND seq>?2 AND seq<=?3 AND kind='state' ORDER BY seq LIMIT ?4",
            )?;
            let rows = query.query_map(
                params![reference.task, after_seq, item.last_seq, LIMIT + 1],
                |r| {
                    Ok(StateEvent {
                        seq: r.get(0)?,
                        attempt: r.get(1)?,
                        at_ms: r.get(2)?,
                        state: r.get(3)?,
                    })
                },
            )?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let expected = usize::try_from((item.last_seq - after_seq).min((LIMIT + 1) as i64))
            .map_err(|_| JournalError::Inconsistent)?;
        if events.len() != expected
            || events
                .iter()
                .enumerate()
                .any(|(i, event)| event.seq != after_seq + i as i64 + 1)
        {
            return Err(JournalError::Inconsistent);
        }
        let has_more = events.len() > LIMIT;
        events.truncate(LIMIT);
        tx.commit()?;
        Ok(Some(StatePage {
            items: events,
            has_more,
        }))
    }

    /// Runs once while holding the product's exclusive writer lease, before
    /// accepting new work. An undispatched old goal waits, and a dispatched
    /// attempt cannot be called safely stopped or issued again.
    pub fn recover_local(&mut self, scope: Scope<'_>, now: i64) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        // A restarted worker cannot complete an old unobserved skill test.
        tx.execute(
            "UPDATE skill_candidate SET state='failed', epoch=epoch+1,facts=NULL
             WHERE subject=?1 AND source=?2 AND state='testing'",
            params![scope.subject, scope.source],
        )?;
        let refs = {
            let mut query = tx.prepare(
                "SELECT thread,id FROM tasks WHERE subject=?1 AND source=?2
                 AND state IN ('queued','waiting_tool','running') ORDER BY rowid",
            )?;
            let rows = query.query_map(params![scope.subject, scope.source], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for (thread, task) in refs {
            let address = Locator {
                thread: &thread,
                task: &task,
            };
            let item = Self::load(&tx, scope, Lookup::Reference(address))?
                .map(|row| row.0)
                .ok_or(JournalError::Inconsistent)?;
            if item.binding.model.is_some() {
                if item.binding.engine == "codex" && item.binding.adapter_version == "app-server-v1"
                {
                    let claimed: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM codex_native_binding WHERE task=?1 AND attempt=?2)",
                        params![item.task, item.attempt], |r| r.get(0),
                    )?;
                    Self::advance(
                        &tx,
                        &item,
                        if claimed {
                            "outcome_unknown"
                        } else {
                            "interrupted"
                        },
                        now,
                    )?;
                } else if item.binding.skill.is_some() {
                    let unresolved: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM skill_dispatch WHERE task=?1
                           AND attempt=?2 AND result_digest IS NULL)",
                        params![item.task, item.attempt],
                        |row| row.get(0),
                    )?;
                    Self::advance(
                        &tx,
                        &item,
                        if unresolved {
                            "outcome_unknown"
                        } else {
                            "interrupted"
                        },
                        now,
                    )?;
                }
                continue;
            }
            // An admitted control already fences dispatch. Keep the proved
            // pre-claim snapshot intact so the original control can resolve
            // against the same revision and event after a real host restart.
            // A hold can never erase an already-claimed outcome.
            if item.state != "running" {
                let hold = tx
                    .query_row(
                        "SELECT status,attempt,expected_revision FROM task_controls
                     WHERE task=?1 AND holds_dispatch=1",
                        [&item.task],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, i64>(2)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((status, attempt, revision)) = hold {
                    if status != "accepted"
                        || attempt != item.attempt
                        || revision != item.goal_revision
                    {
                        return Err(JournalError::Inconsistent);
                    }
                    Self::require_unclaimed_scope(&tx, &item)?;
                    continue;
                }
            }
            let next = if item.state == "running" {
                "outcome_unknown"
            } else {
                "interrupted"
            };
            Self::advance(&tx, &item, next, now)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn next_local(&self, scope: Scope<'_>) -> Result<Option<Submitted>, JournalError> {
        let tx = self.0.unchecked_transaction()?;
        let reference = tx
            .query_row(
                "SELECT id,thread FROM tasks WHERE subject=?1 AND source=?2
             AND state IN ('queued','waiting_tool')
             AND json_extract(engine_binding,'$.model') IS NULL
             AND NOT EXISTS(SELECT 1 FROM task_controls c WHERE c.task=tasks.id AND c.holds_dispatch=1)
             ORDER BY created_at_ms,id LIMIT 1",
                params![scope.subject, scope.source],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let Some((task, thread)) = reference else {
            return Ok(None);
        };
        let item = Self::load(
            &tx,
            scope,
            Lookup::Reference(Locator {
                task: &task,
                thread: &thread,
            }),
        )?
        .map(|row| row.0)
        .ok_or(JournalError::Inconsistent)?;
        tx.commit()?;
        Ok(Some(item))
    }

    // The transport must already have resolved scope and independently validated
    // the current authorization generation; request JSON may not supply it.
    pub fn prepare_local(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        now: i64,
    ) -> Result<LocalDispatch, JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_local(&tx, scope, reference, fence, "queued")?;
        Self::require_dispatch_unheld(&tx, &item.task)?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_dispatch WHERE task=?1)",
            [&item.task],
            |r| r.get(0),
        )?;
        if exists {
            return Err(JournalError::Stale);
        }
        let operation = uuid::Uuid::new_v4().to_string();
        let last_seq = Self::advance(&tx, &item, "waiting_tool", now)?;
        tx.execute(
            "INSERT INTO local_dispatch(task,operation,attempt,goal_rev,auth_gen,phase,prepared_seq)
             VALUES(?1,?2,?3,?4,?5,'prepared',?6)",
            params![item.task, operation, item.attempt, item.goal_revision, item.auth_generation, last_seq],
        )?;
        tx.commit()?;
        Ok(LocalDispatch {
            operation,
            last_seq,
        })
    }

    /// The caller with a fresh successful return owns the one execution attempt.
    /// A timeout, drop or crash before it can persist the result is unknown, never a retry.
    pub fn claim_local(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        operation: &str,
        now: i64,
    ) -> Result<LocalDispatch, JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_local(&tx, scope, reference, fence, "waiting_tool")?;
        Self::require_dispatch_unheld(&tx, &item.task)?;
        let last_seq = Self::advance(&tx, &item, "running", now)?;
        let changed = tx.execute(
            "UPDATE local_dispatch SET phase='claimed',claimed_seq=?1 WHERE
             task=?2 AND operation=?3 AND attempt=?4 AND goal_rev=?5 AND auth_gen=?6
             AND prepared_seq=?7 AND phase='prepared'",
            params![
                last_seq,
                item.task,
                operation,
                item.attempt,
                item.goal_revision,
                item.auth_generation,
                item.last_seq
            ],
        )?;
        if changed != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(LocalDispatch {
            operation: operation.to_owned(),
            last_seq,
        })
    }

    /// Stop only at the proved-before-claim boundary. A claimed operation must
    /// never be relabeled as safely stopped by this method.
    pub fn withdraw_unclaimed(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        operation: &str,
        now: i64,
    ) -> Result<LocalDispatch, JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_local(&tx, scope, reference, fence, "waiting_tool")?;
        Self::require_dispatch_unheld(&tx, &item.task)?;
        let last_seq = Self::withdraw_prepared(&tx, &item, operation, now)?;
        tx.commit()?;
        Ok(LocalDispatch {
            operation: operation.to_owned(),
            last_seq,
        })
    }

    fn withdraw_prepared(
        tx: &Connection,
        item: &Submitted,
        operation: &str,
        now: i64,
    ) -> Result<i64, JournalError> {
        let changed = tx.execute(
            "UPDATE local_dispatch SET phase='withdrawn' WHERE task=?1 AND operation=?2 AND
             attempt=?3 AND goal_rev=?4 AND auth_gen=?5 AND prepared_seq=?6 AND phase='prepared'",
            params![
                item.task,
                operation,
                item.attempt,
                item.goal_revision,
                item.auth_generation,
                item.last_seq
            ],
        )?;
        if changed != 1 {
            return Err(JournalError::Stale);
        }
        Self::advance(tx, item, "stopped", now)
    }

    fn require_dispatch_unheld(tx: &Connection, task: &str) -> Result<(), JournalError> {
        let held: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM task_controls WHERE task=?1 AND holds_dispatch=1)",
            [task],
            |r| r.get(0),
        )?;
        if held {
            Err(JournalError::Stale)
        } else {
            Ok(())
        }
    }

    /// Apply one audited Excel delta before dispatch. The original input,
    /// references, authority and task request fingerprint are immutable.
    pub(crate) fn revise_queued_excel(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        attempt: &str,
        key: &str,
        expected: i64,
        change: ExcelDelta<'_>,
        now: i64,
    ) -> Result<(ControlRecord, Submitted), JournalError> {
        if expected < 1 || key.is_empty() || key.len() > 256 {
            return Err(JournalError::Invalid);
        }
        let delta = match change {
            ExcelDelta::Title(title) => serde_json::json!({"outputTitle":title}),
            ExcelDelta::MaxRows(limit) => serde_json::json!({"maxRows":limit}),
        };
        let intent = canonical_request(&serde_json::json!({"op":"steer","attempt":attempt,
            "expectedRevision":expected,"delta":delta}))?;
        let fingerprint: [u8; 32] = Sha256::digest(&intent).into();
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut current, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if !current.local_stop
            || current.binding.model.is_some()
            || current.binding.skill.is_some()
            || current.request["capabilityId"] != "office.excel.table"
            || current.request["version"] != "1"
        {
            return Err(JournalError::Unsupported);
        }
        if let Some((original, receipt)) = Self::stored_control(&tx, &current.task, key)? {
            if original != fingerprint {
                return Err(JournalError::KeyConflict);
            }
            tx.commit()?;
            return Ok((receipt, current));
        }
        let widening = delta["maxRows"]
            .as_u64()
            .zip(current.request["parameters"]["maxRows"].as_u64())
            .is_some_and(|(requested, current)| requested >= current);
        if current.attempt != attempt
            || current.goal_revision != expected
            || current.state != "queued"
            || widening
        {
            tx.execute("INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,reason,expected_revision)
                VALUES(?1,?2,?3,?4,'rejected','revision_conflict',?5)",
                params![current.task,key,fingerprint.as_slice(),attempt,expected])?;
            tx.commit()?;
            return Ok((ControlRecord::Rejected("revision_conflict"), current));
        }
        Self::require_dispatch_unheld(&tx, &current.task)?;
        Self::require_unclaimed_scope(&tx, &current)?;
        let revision = expected.checked_add(1).ok_or(JournalError::Inconsistent)?;
        ExcelDelta::apply(&delta, &mut current.request)?;
        let seq = Self::advance(&tx, &current, "queued", now)?;
        // Keep the admitted bytes and their idempotency fingerprint immutable;
        // the verified originating control supplies the effective title.
        if tx.execute(
            "UPDATE tasks SET goal_rev=?1 WHERE id=?2 AND last_seq=?3 AND goal_rev=?4",
            params![revision, current.task, seq, expected],
        )? != 1
        {
            return Err(JournalError::Stale);
        }
        tx.execute(
            "INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,applied_revision,
                applied_seq,expected_revision,intent,holds_dispatch)
            VALUES(?1,?2,?3,?4,'applied',?5,?6,?7,?8,0)",
            params![
                current.task,
                key,
                fingerprint.as_slice(),
                attempt,
                revision,
                seq,
                expected,
                intent
            ],
        )?;
        tx.commit()?;
        current.goal_revision = revision;
        current.last_seq = seq;
        let record = ControlRecord::Applied {
            attempt: current.attempt.clone(),
            revision,
            seq,
        };
        Ok((record, current))
    }

    /// Restarts only a definite pre-claim interruption on the same attempt.
    /// An operation that may already have started is never eligible.
    pub(crate) fn resume_unclaimed_excel(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        attempt: &str,
        key: &str,
        expected: i64,
        now: i64,
    ) -> Result<(ControlRecord, Submitted), JournalError> {
        let intent = canonical_request(
            &serde_json::json!({"op":"resume","attempt":attempt,"expectedRevision":expected}),
        )?;
        let fp: [u8; 32] = Sha256::digest(&intent).into();
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if !item.local_stop
            || item.request["capabilityId"] != "office.excel.table"
            || item.request["version"] != "1"
            || item.binding.model.is_some()
            || item.binding.skill.is_some()
            || item.auth_generation != 1
        {
            return Err(JournalError::Unsupported);
        }
        if let Some((prior, record)) = Self::stored_control(&tx, &item.task, key)? {
            if prior != fp {
                return Err(JournalError::KeyConflict);
            }
            tx.commit()?;
            return Ok((record, item));
        }
        if item.state != "interrupted" || item.attempt != attempt || expected != item.goal_revision
        {
            tx.execute("INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,reason,expected_revision)
              VALUES(?1,?2,?3,?4,'rejected','revision_conflict',?5)",
              params![item.task,key,fp.as_slice(),attempt,expected])?;
            tx.commit()?;
            return Ok((ControlRecord::Rejected("revision_conflict"), item));
        }
        Self::require_dispatch_unheld(&tx, &item.task)?;
        let checkpoint=tx.query_row(
            "SELECT operation,phase,attempt,goal_rev,auth_gen,prepared_seq,claimed_seq FROM local_dispatch WHERE task=?1",
            [&item.task], |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                r.get::<_,i64>(3)?,r.get::<_,i64>(4)?,r.get::<_,i64>(5)?,r.get::<_,Option<i64>>(6)?))
        ).optional()?;
        let last_state: String = tx.query_row(
            "SELECT state FROM task_events WHERE task=?1 AND attempt=?2 AND seq=?3",
            params![item.task, item.attempt, item.last_seq - 1],
            |row| row.get(0),
        )?;
        let next = match &checkpoint {
            None if last_state == "queued" => "queued",
            Some((_, phase, owner, revision, auth, prepared, None))
                if phase == "prepared"
                    && owner == &item.attempt
                    && *revision == expected
                    && *auth == item.auth_generation
                    && prepared.checked_add(1) == Some(item.last_seq)
                    && last_state == "waiting_tool" =>
            {
                "waiting_tool"
            }
            _ => return Err(JournalError::Stale),
        };
        let seq = Self::advance(&tx, &item, next, now)?;
        if let Some((operation, ..)) = &checkpoint {
            if tx.execute(
                "UPDATE local_dispatch SET prepared_seq=?1 WHERE task=?2 AND operation=?3
                            AND phase='prepared' AND claimed_seq IS NULL",
                params![seq, item.task, operation],
            )? != 1
            {
                return Err(JournalError::Stale);
            }
        }
        tx.execute("INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,applied_revision,
            applied_seq,expected_revision,intent,holds_dispatch) VALUES(?1,?2,?3,?4,'applied',?5,?6,?5,?7,0)",
            params![item.task,key,fp.as_slice(),attempt,expected,seq,intent])?;
        tx.commit()?;
        item.last_seq = seq;
        item.state = next.into();
        let record = ControlRecord::Applied {
            attempt: item.attempt.clone(),
            revision: expected,
            seq,
        };
        Ok((record, item))
    }

    /// Stage a scope-checked request and freeze new dispatch in one commit.
    /// No adapter exposes this method until it can authorize the goal and
    /// resolve the hold across a restart without silently resuming.
    pub(crate) fn accept_checked_narrowing(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        input: CheckedNarrowing<'_>,
    ) -> Result<ControlRecord, JournalError> {
        let valid =
            |text: &str, max| !text.trim().is_empty() && text.len() <= max && !text.contains('\0');
        if !valid(input.key, 256)
            || !valid(input.attempt, 256)
            || !valid(input.narrowed_goal, 8 * 1024)
            || input.expected_revision <= 0
        {
            return Err(JournalError::Invalid);
        }
        let canonical = canonical_request(&serde_json::json!({
            "op": "steer",
            "attempt": input.attempt,
            "expectedRevision": input.expected_revision,
            "authorizationGeneration": input.auth_generation,
            "narrowedGoal": input.narrowed_goal,
        }))?;
        let fingerprint: [u8; 32] = Sha256::digest(&canonical).into();
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        // Recheck current authority even when returning an original receipt.
        if item.auth_generation != input.auth_generation {
            return Err(JournalError::Stale);
        }
        if let Some((saved, receipt)) = Self::stored_control(&tx, &item.task, input.key)? {
            if saved != fingerprint {
                return Err(JournalError::KeyConflict);
            }
            tx.commit()?;
            return Ok(receipt);
        }
        let result = if item.attempt != input.attempt
            || item.goal_revision != input.expected_revision
        {
            tx.execute(
                "INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,reason,expected_revision)
                 VALUES (?1,?2,?3,?4,'rejected','revision_conflict',?5)",
                params![item.task,input.key,fingerprint.as_slice(),input.attempt,input.expected_revision],
            )?;
            ControlRecord::Rejected("revision_conflict")
        } else {
            if !matches!(item.state.as_str(), "queued" | "waiting_tool") {
                return Err(JournalError::Unsupported);
            }
            Self::require_dispatch_unheld(&tx, &item.task)?;
            tx.execute(
                "INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,expected_revision,intent,holds_dispatch)
                 VALUES (?1,?2,?3,?4,'accepted',?5,?6,1)",
                params![item.task,input.key,fingerprint.as_slice(),input.attempt,input.expected_revision,canonical],
            )?;
            ControlRecord::Accepted {
                expected_revision: input.expected_revision,
            }
        };
        tx.commit()?;
        Ok(result)
    }

    fn require_unclaimed_scope(tx: &Connection, item: &Submitted) -> Result<(), JournalError> {
        let dispatch = tx.query_row(
            "SELECT phase, attempt, goal_rev, auth_gen, prepared_seq FROM local_dispatch WHERE task=?1",
            [&item.task],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?, r.get::<_, i64>(4)?)),
        ).optional()?;
        match (item.state.as_str(), dispatch) {
            ("queued", None) => (),
            ("waiting_tool", Some((phase, attempt, revision, auth, seq)))
                if phase == "prepared"
                    && attempt == item.attempt
                    && revision == item.goal_revision
                    && auth == item.auth_generation
                    && seq == item.last_seq =>
            {
                ()
            }
            _ => return Err(JournalError::Stale),
        }

        Ok(())
    }

    /// Commit the host's definitive rejection of a previously accepted narrowing.
    /// This is not an approval, a new intent, or permission to resume. A claimed
    /// or unknown operation never takes this proved-before-dispatch path.
    pub(crate) fn reject_narrowing_scope(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        original_key: &str,
        observed: Fence<'_>,
        now: i64,
    ) -> Result<ControlRecord, JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if item.attempt != observed.attempt
            || item.goal_revision != observed.goal_revision
            || item.auth_generation != observed.auth_generation
            || item.binding.model.is_some()
        {
            return Err(JournalError::Stale);
        }
        let (_, record) =
            Self::stored_control(&tx, &item.task, original_key)?.ok_or(JournalError::NotFound)?;
        if record == ControlRecord::Rejected("scope_rejected") {
            tx.commit()?;
            return Ok(record);
        }
        if (record
            != (ControlRecord::Accepted {
                expected_revision: observed.goal_revision,
            }))
            || item.last_seq != observed.last_seq
        {
            return Err(JournalError::Stale);
        }

        Self::require_unclaimed_scope(&tx, &item)?;

        Self::advance(&tx, &item, "waiting_input", now)?;
        let changed = tx.execute(
            "UPDATE task_controls SET status='rejected',reason='scope_rejected'
             WHERE task=?1 AND req_key=?2 AND status='accepted' AND holds_dispatch=1
                AND expected_revision=?3 AND attempt=?4",
            params![item.task, original_key, item.goal_revision, item.attempt],
        )?;
        if changed != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(ControlRecord::Rejected("scope_rejected"))
    }

    /// Read-only recovery by the original scoped control key. Never registers a
    /// command, changes a task, or infers a stop from the latest task state.
    pub fn control_status(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        key: &str,
    ) -> Result<ControlRecord, JournalError> {
        let tx = self.0.unchecked_transaction()?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if !item.local_stop {
            return Err(JournalError::Unsupported);
        }
        let record = Self::stored_control(&tx, &item.task, key)?
            .map_or(ControlRecord::Unknown, |(_, record)| record);
        if matches!(
            record,
            ControlRecord::Accepted { .. } | ControlRecord::Rejected("scope_rejected")
        ) {
            return Err(JournalError::Unsupported);
        }
        tx.commit()?;
        Ok(record)
    }

    pub fn stop_local(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        attempt: &str,
        key: &str,
        now: i64,
    ) -> Result<(ControlRecord, Submitted), JournalError> {
        let valid_id = |id: &str| !id.trim().is_empty() && id.len() <= 256 && !id.contains('\0');
        if !valid_id(key) || !valid_id(attempt) {
            return Err(JournalError::Invalid);
        }
        let value = serde_json::json!({"op":"cancel","thread":reference.thread,"task":reference.task,"attempt":attempt});
        let fingerprint: [u8; 32] = Sha256::digest(canonical_request(&value)?).into();
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if !item.local_stop || item.binding.model.is_some() {
            return Err(JournalError::Unsupported);
        }
        if let Some((original, record)) = Self::stored_control(&tx, &item.task, key)? {
            if original != fingerprint {
                return Err(JournalError::KeyConflict);
            }
            tx.commit()?;
            return Ok((record, item));
        }
        Self::require_dispatch_unheld(&tx, &item.task)?;
        let record = if item.attempt != attempt {
            ControlRecord::Rejected("attempt_changed")
        } else {
            match item.state.as_str() {
                "queued" => {
                    let exists: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM local_dispatch WHERE task=?1)",
                        [&item.task],
                        |row| row.get(0),
                    )?;
                    if exists {
                        return Err(JournalError::Inconsistent);
                    }
                    let seq = Self::advance(&tx, &item, "stopped", now)?;
                    ControlRecord::Applied {
                        attempt: item.attempt.clone(),
                        revision: item.goal_revision,
                        seq,
                    }
                }
                "waiting_tool" => {
                    let operation: String = tx.query_row(
                        "SELECT operation FROM local_dispatch WHERE task=?1 AND phase='prepared'",
                        [&item.task], |row| row.get(0)
                    ).optional()?.ok_or(JournalError::Inconsistent)?;
                    let seq = Self::withdraw_prepared(&tx, &item, &operation, now)?;
                    ControlRecord::Applied {
                        attempt: item.attempt.clone(),
                        revision: item.goal_revision,
                        seq,
                    }
                }
                "running" | "outcome_unknown" | "stopping" => {
                    ControlRecord::Rejected("dispatch_claimed")
                }
                _ => ControlRecord::Rejected("not_stoppable"),
            }
        };
        let (status, reason, revision, seq) = match &record {
            ControlRecord::Applied { revision, seq, .. } => {
                ("applied", None, Some(*revision), Some(*seq))
            }
            ControlRecord::Rejected(reason) => ("rejected", Some(*reason), None, None),
            ControlRecord::Accepted { .. } | ControlRecord::Unknown => {
                return Err(JournalError::Inconsistent);
            }
        };
        tx.execute(
            "INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,reason,applied_revision,applied_seq)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![item.task, key, fingerprint.as_slice(), attempt, status, reason, revision, seq],
        )?;
        // Control receipt and stopped event become visible together.
        tx.commit()?;
        if let Some(seq) = seq {
            item.last_seq = seq;
            item.state = "stopped".into();
        }
        Ok((record, item))
    }

    fn stored_control(
        db: &Connection,
        task: &str,
        key: &str,
    ) -> Result<Option<([u8; 32], ControlRecord)>, JournalError> {
        let row = db
            .query_row(
                "SELECT c.fingerprint,c.attempt,c.status,c.reason,c.applied_revision,c.applied_seq,
             EXISTS(SELECT 1 FROM task_events e WHERE e.task=c.task AND e.seq=c.applied_seq
              AND e.attempt=c.attempt AND ((c.expected_revision IS NULL AND e.state='stopped') OR
                (c.expected_revision IS NOT NULL AND e.state IN ('queued','waiting_tool')))),
                c.expected_revision, c.holds_dispatch, json_extract(CAST(c.intent AS TEXT),'$.op')
             FROM task_controls c WHERE c.task=?1 AND c.req_key=?2",
                params![task, key],
                |r| {
                    Ok((
                        r.get::<_, Vec<u8>>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<i64>>(4)?,
                        r.get::<_, Option<i64>>(5)?,
                        r.get::<_, bool>(6)?,
                        r.get::<_, Option<i64>>(7)?,
                        r.get::<_, bool>(8)?,
                        r.get::<_, Option<String>>(9)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            fingerprint,
            attempt,
            status,
            reason,
            revision,
            seq,
            event_matches,
            expected,
            held,
            operation,
        )) = row
        else {
            return Ok(None);
        };
        let record = match (status.as_str(), reason.as_deref(), expected, held) {
            ("accepted", None, Some(expected_revision), true) => {
                ControlRecord::Accepted { expected_revision }
            }
            ("rejected", Some("scope_rejected"), Some(_), _) => {
                ControlRecord::Rejected("scope_rejected")
            }
            ("rejected", Some("revision_conflict"), Some(_), false) => {
                ControlRecord::Rejected("revision_conflict")
            }
            ("applied", None, Some(expected), false)
                if event_matches
                    && ((operation.as_deref() == Some("steer")
                        && expected.checked_add(1) == revision)
                        || (operation.as_deref() == Some("resume")
                            && Some(expected) == revision))
                    && seq.is_some() =>
            {
                ControlRecord::Applied {
                    attempt,
                    revision: revision.unwrap(),
                    seq: seq.unwrap(),
                }
            }
            (_, _, None, false) => Self::decode_stop_receipt(
                attempt,
                &status,
                reason.as_deref(),
                revision,
                seq,
                event_matches,
            )?,
            _ => return Err(JournalError::Inconsistent),
        };
        Ok(Some((
            fingerprint
                .try_into()
                .map_err(|_| JournalError::Inconsistent)?,
            record,
        )))
    }

    fn decode_stop_receipt(
        attempt: String,
        status: &str,
        reason: Option<&str>,
        revision: Option<i64>,
        seq: Option<i64>,
        event_matches: bool,
    ) -> Result<ControlRecord, JournalError> {
        Ok(match (status, reason, revision, seq, event_matches) {
            ("applied", None, Some(revision), Some(seq), true) => ControlRecord::Applied {
                attempt,
                revision,
                seq,
            },
            ("rejected", Some("attempt_changed"), None, None, false) => {
                ControlRecord::Rejected("attempt_changed")
            }
            ("rejected", Some("dispatch_claimed"), None, None, false) => {
                ControlRecord::Rejected("dispatch_claimed")
            }
            ("rejected", Some("not_stoppable"), None, None, false) => {
                ControlRecord::Rejected("not_stoppable")
            }
            _ => return Err(JournalError::Inconsistent),
        })
    }

    /// Records the old worker's report against its actual claim only. True
    /// means retained privately, never a new goal result. False means the
    /// operation is current and the normal atomic completion path must run.
    #[cfg(unix)]
    pub(crate) fn preserve_late_local(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        operation: &str,
        reported: Option<([u8; 32], i64)>,
        now: i64,
    ) -> Result<bool, JournalError> {
        if !(0..=8_640_000_000_000_000).contains(&now)
            || reported.is_some_and(|(_, size)| !(1..=24 * 1024 * 1024).contains(&size))
        {
            return Err(JournalError::Invalid);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        let (owner_attempt, owner_revision, owner_auth, previous_time, previous_sha, previous_size) =
            tx.query_row(
                "SELECT attempt,goal_rev,auth_gen,late_at_ms,late_sha,late_bytes
                 FROM local_dispatch WHERE task=?1 AND operation=?2
                   AND phase='claimed' AND claimed_seq IS NOT NULL
                   AND NOT EXISTS(SELECT 1 FROM local_excel_candidate c
                       WHERE c.task=local_dispatch.task AND c.operation=local_dispatch.operation)",
                params![item.task, operation],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, Option<i64>>(3)?,
                        r.get::<_, Option<Vec<u8>>>(4)?,
                        r.get::<_, Option<i64>>(5)?,
                    ))
                },
            )
            .optional()?
            .ok_or(JournalError::Stale)?;
        if item.auth_generation != owner_auth || item.binding.model.is_some() {
            return Err(JournalError::Stale);
        }
        if owner_attempt == item.attempt
            && owner_revision == item.goal_revision
            && !matches!(item.state.as_str(), "stopped" | "outcome_unknown")
        {
            return if item.state == "running" && previous_time.is_none() {
                Ok(false)
            } else {
                Err(JournalError::Stale)
            };
        }

        let sha = reported.as_ref().map(|(sha, _)| sha.as_slice());
        let size = reported.map(|(_, size)| size);
        if previous_time.is_some() {
            return if previous_sha.as_deref() == sha && previous_size == size {
                Ok(true)
            } else {
                Err(JournalError::KeyConflict)
            };
        }
        let changed = tx.execute(
            "UPDATE local_dispatch SET late_at_ms=?1,late_sha=?2,late_bytes=?3
             WHERE task=?4 AND operation=?5 AND late_at_ms IS NULL",
            params![now, sha, size, item.task, operation],
        )?;
        if changed != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(true)
    }

    #[cfg(unix)]
    pub fn fail_local(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        operation: &str,
        now: i64,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_local(&tx, scope, reference, fence, "running")?;
        let owns: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_dispatch WHERE task=?1 AND operation=?2 AND attempt=?3
                AND goal_rev=?4 AND auth_gen=?5 AND claimed_seq=?6 AND phase='claimed')",
            params![item.task, operation, item.attempt, item.goal_revision, item.auth_generation, item.last_seq],
            |r| r.get(0),
        )?;
        if !owns {
            return Err(JournalError::Stale);
        }
        Self::advance(&tx, &item, "failed", now)?;
        tx.commit()?;
        Ok(())
    }

    /// Bind only a checked, immutable candidate for the already-claimed local operation.
    /// This advances the cursor, not the task outcome. No unbound object is returned by get.
    #[cfg(unix)]
    fn bind_excel(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        operation: &str,
        store: &crate::task_artifacts::PrivateArtifacts,
        artifact: crate::task_artifacts::ArtifactRef,
        now: i64,
        terminal: bool,
    ) -> Result<i64, JournalError> {
        // Do not hold the writer lock while reading the object. An immutable, private
        // object is rechecked against the bound digest again on each future read.
        store.read_excel(artifact).map_err(JournalError::Artifact)?;
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_local(&tx, scope, reference, fence, "running")?;
        let owns: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_dispatch WHERE task=?1 AND operation=?2 AND
             attempt=?3 AND goal_rev=?4 AND auth_gen=?5 AND claimed_seq=?6 AND phase='claimed')",
            params![
                item.task,
                operation,
                item.attempt,
                item.goal_revision,
                item.auth_generation,
                item.last_seq
            ],
            |r| r.get(0),
        )?;
        if !owns {
            return Err(JournalError::Stale);
        }
        let state = if terminal { "completed" } else { "running" };
        let seq = Self::advance(&tx, &item, state, now)?;
        tx.execute(
            "INSERT INTO local_excel_candidate(task,operation,artifact_id,sha256,size,bound_seq)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                item.task,
                operation,
                artifact.id.to_string(),
                artifact.sha256.as_slice(),
                artifact.size,
                seq
            ],
        )?;
        tx.commit()?;
        Ok(seq)
    }

    #[cfg(all(test, unix))]
    pub fn bind_local_excel(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        operation: &str,
        store: &crate::task_artifacts::PrivateArtifacts,
        artifact: crate::task_artifacts::ArtifactRef,
        now: i64,
    ) -> Result<i64, JournalError> {
        self.bind_excel(
            scope, reference, fence, operation, store, artifact, now, false,
        )
    }

    #[cfg(unix)]
    pub fn complete_excel(
        &mut self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        operation: &str,
        store: &crate::task_artifacts::PrivateArtifacts,
        artifact: crate::task_artifacts::ArtifactRef,
        now: i64,
    ) -> Result<i64, JournalError> {
        self.bind_excel(
            scope, reference, fence, operation, store, artifact, now, true,
        )
    }

    #[cfg(unix)]
    /// Show the exact local operation when delivery is still unknown.
    /// The read grants no action and a late digest cannot produce a delivery.
    pub fn unsettled_local_operation(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
    ) -> Result<Option<String>, JournalError> {
        let tx = self.0.unchecked_transaction()?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if item.state != "outcome_unknown"
            || item.binding.model.is_some()
            || item.binding.skill.is_some()
        {
            return Ok(None);
        }
        let id = tx
            .query_row(
                "SELECT operation FROM local_dispatch WHERE task=?1 AND attempt=?2
            AND goal_rev=?3 AND auth_gen=?4 AND phase='claimed' AND claimed_seq IS NOT NULL",
                params![
                    item.task,
                    item.attempt,
                    item.goal_revision,
                    item.auth_generation
                ],
                |r| r.get(0),
            )
            .optional()?;
        tx.commit()?;
        Ok(id)
    }

    #[cfg(unix)]
    pub fn delivered_excel(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
    ) -> Result<Option<(String, crate::task_artifacts::ArtifactRef)>, JournalError> {
        let tx = self.0.unchecked_transaction()?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if item.state != "completed" {
            return Ok(None);
        }
        let (operation, id, sha, size) = tx
            .query_row(
                "SELECT d.operation,x.artifact_id,x.sha256,x.size FROM local_excel_candidate x
             JOIN local_dispatch d ON d.task=x.task AND d.operation=x.operation
             WHERE x.task=?1 AND x.bound_seq=?2 AND d.attempt=?3 AND d.goal_rev=?4 AND d.auth_gen=?5
             AND d.phase='claimed' AND d.claimed_seq=x.bound_seq-1",
                params![
                    item.task,
                    item.last_seq,
                    item.attempt,
                    item.goal_revision,
                    item.auth_generation
                ],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Vec<u8>>(2)?,
                        r.get::<_, usize>(3)?,
                    ))
                },
            )
            .optional()?
            .ok_or(JournalError::Inconsistent)?;
        tx.commit()?;
        Ok(Some((
            operation,
            crate::task_artifacts::ArtifactRef {
                id: uuid::Uuid::parse_str(&id).map_err(|_| JournalError::Inconsistent)?,
                sha256: sha.try_into().map_err(|_| JournalError::Inconsistent)?,
                size,
            },
        )))
    }

    /// Full task reference plus original operation, not a caller-supplied file path.
    /// Revalidate the bytes on every read. This is private reconciliation, not delivery.
    #[cfg(unix)]
    pub fn read_local_excel(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
        operation: &str,
        store: &crate::task_artifacts::PrivateArtifacts,
    ) -> Result<Option<Vec<u8>>, JournalError> {
        let tx = self.0.unchecked_transaction()?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        let candidate = tx
            .query_row(
                "SELECT x.artifact_id,x.sha256,x.size FROM local_excel_candidate x
             JOIN local_dispatch d ON d.task=x.task AND d.operation=x.operation
             WHERE x.task=?1 AND x.operation=?2 AND x.bound_seq=?3
             AND d.attempt=?4 AND d.goal_rev=?5 AND d.auth_gen=?6
             AND d.phase='claimed' AND d.claimed_seq=x.bound_seq-1",
                params![
                    item.task,
                    operation,
                    item.last_seq,
                    item.attempt,
                    item.goal_revision,
                    item.auth_generation
                ],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Vec<u8>>(1)?,
                        r.get::<_, usize>(2)?,
                    ))
                },
            )
            .optional()?;
        tx.commit()?;
        let Some((id, sha, size)) = candidate else {
            return Ok(None);
        };
        let id = uuid::Uuid::parse_str(&id).map_err(|_| JournalError::Inconsistent)?;
        let sha256 = sha.try_into().map_err(|_| JournalError::Inconsistent)?;
        store
            .read_excel(crate::task_artifacts::ArtifactRef { id, sha256, size })
            .map(Some)
            .map_err(JournalError::Artifact)
    }

    pub fn observe_dispatch(
        &self,
        scope: Scope<'_>,
        reference: Locator<'_>,
    ) -> Result<DispatchObserved, JournalError> {
        let tx = self.0.unchecked_transaction()?;
        let (item, _) =
            Self::load(&tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        let record = tx
            .query_row(
                "SELECT d.operation,d.phase,d.attempt,d.goal_rev,d.auth_gen,d.prepared_seq,d.claimed_seq,
                 (SELECT x.bound_seq FROM local_excel_candidate x WHERE x.task=d.task AND x.operation=d.operation)
                 FROM local_dispatch d WHERE d.task=?1",
                [&item.task],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, Option<i64>>(6)?,
                        r.get::<_, Option<i64>>(7)?,
                    ))
                },
            )
            .optional()?;
        let scope_wait = if item.state == "waiting_input" {
            tx.query_row(
                "SELECT e.state FROM task_events e WHERE e.task=?1 AND e.seq=?2-1
                 AND e.attempt=?3 AND EXISTS(SELECT 1 FROM task_controls c
                   WHERE c.task=e.task AND c.attempt=e.attempt AND c.holds_dispatch=1
                     AND c.status='rejected' AND c.reason='scope_rejected' AND c.expected_revision=?4)",
                params![item.task, item.last_seq, item.attempt, item.goal_revision],
                |r| r.get::<_, String>(0),
            ).optional()?
        } else {
            None
        };
        tx.commit()?;
        match record {
            None if item.state == "queued" || scope_wait.as_deref() == Some("queued") => {
                Ok(DispatchObserved::NotPrepared)
            }
            Some((operation, phase, attempt, rev, auth, prepared, claimed, bound))
                if attempt == item.attempt
                    && rev == item.goal_revision
                    && auth == item.auth_generation =>
            {
                match (phase.as_str(), claimed) {
                    ("prepared", None)
                        if bound.is_none()
                            && ((prepared == item.last_seq && item.state == "waiting_tool")
                                || (prepared.checked_add(1) == Some(item.last_seq)
                                    && scope_wait.as_deref() == Some("waiting_tool"))) =>
                    {
                        Ok(DispatchObserved::NotClaimed { operation })
                    }
                    ("withdrawn", None)
                        if prepared.checked_add(1) == Some(item.last_seq)
                            && item.state == "stopped" =>
                    {
                        Ok(DispatchObserved::Withdrawn { operation })
                    }
                    ("claimed", Some(seq))
                        if bound.is_none() && seq == item.last_seq && item.state == "running" =>
                    {
                        Ok(DispatchObserved::NeedsReconciliation { operation })
                    }
                    ("claimed", Some(seq))
                        if bound == Some(item.last_seq)
                            && seq.checked_add(1) == bound
                            && item.state == "running" =>
                    {
                        Ok(DispatchObserved::CandidateBound { operation })
                    }
                    _ => Err(JournalError::Inconsistent),
                }
            }
            _ => Err(JournalError::Inconsistent),
        }
    }

    fn locked_local(
        tx: &Connection,
        scope: Scope<'_>,
        reference: Locator<'_>,
        fence: Fence<'_>,
        state: &str,
    ) -> Result<Submitted, JournalError> {
        let (item, _) =
            Self::load(tx, scope, Lookup::Reference(reference))?.ok_or(JournalError::NotFound)?;
        if item.attempt != fence.attempt
            || item.goal_revision != fence.goal_revision
            || item.auth_generation != fence.auth_generation
            || item.last_seq != fence.last_seq
            || item.state != state
            || item.binding.model.is_some()
        {
            return Err(JournalError::Stale);
        }
        Ok(item)
    }

    fn advance(
        tx: &Connection,
        item: &Submitted,
        next: &str,
        now: i64,
    ) -> Result<i64, JournalError> {
        let last_seq = item
            .last_seq
            .checked_add(1)
            .ok_or(JournalError::Inconsistent)?;
        let last_time: i64 = tx.query_row(
            "SELECT at_ms FROM task_events WHERE task=?1 AND seq=?2",
            params![item.task, item.last_seq],
            |r| r.get(0),
        )?;
        if !(0..=8_640_000_000_000_000).contains(&now) {
            return Err(JournalError::Invalid);
        }
        let changed = tx.execute(
            "UPDATE tasks SET last_seq=?1,state=?2 WHERE id=?3 AND attempt=?4 AND
             last_seq=?5 AND goal_rev=?6 AND auth_gen=?7 AND state=?8",
            params![
                last_seq,
                next,
                item.task,
                item.attempt,
                item.last_seq,
                item.goal_revision,
                item.auth_generation,
                item.state
            ],
        )?;
        if changed != 1 {
            return Err(JournalError::Stale);
        }
        tx.execute(
            "INSERT INTO task_events(task,seq,attempt,at_ms,kind,state) VALUES (?1,?2,?3,?4,'state',?5)",
            params![item.task,last_seq,item.attempt,now.max(last_time),next],
        )?;
        Ok(last_seq)
    }

    fn load(
        db: &Connection,
        scope: Scope<'_>,
        lookup: Lookup<'_>,
    ) -> Result<Option<(Submitted, Vec<u8>)>, JournalError> {
        let (key, thread, task) = match lookup {
            Lookup::Key(key) => (Some(key), None, None),
            Lookup::Reference(reference) => (None, Some(reference.thread), Some(reference.task)),
        };
        let row = db
            .query_row(
                "SELECT t.id,t.thread,t.attempt,t.last_seq,t.fingerprint,
                (SELECT count(*) FROM task_events e WHERE e.task=t.id
                    AND e.seq BETWEEN 1 AND t.last_seq)=t.last_seq
                AND NOT EXISTS(SELECT 1 FROM task_events e WHERE e.task=t.id AND e.seq>t.last_seq)
                AND EXISTS(SELECT 1 FROM task_events e WHERE e.task=t.id AND e.seq=t.last_seq
                    AND e.attempt=t.attempt AND e.state=t.state), t.engine_binding, t.goal_rev,t.auth_gen,t.state,t.request,t.req_key,t.origin,t.created_at_ms,t.local_stop
             FROM tasks t WHERE t.subject=?1 AND t.source=?2 AND
                 (t.req_key=?3 OR (t.thread=?4 AND t.id=?5))",
                params![scope.subject, scope.source, key, thread, task],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, Vec<u8>>(4)?,
                        r.get::<_, bool>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_,i64>(7)?,r.get::<_,i64>(8)?,r.get::<_,String>(9)?,r.get::<_,Vec<u8>>(10)?,
                        r.get::<_,String>(11)?,r.get::<_,String>(12)?,r.get::<_,i64>(13)?,r.get::<_,bool>(14)?,
                    ))
                },
            )
            .optional()?;
        match row {
            Some((
                task,
                thread,
                attempt,
                last_seq,
                fingerprint,
                true,
                binding,
                goal_revision,
                auth_generation,
                state,
                canonical,
                key,
                origin,
                created_at_ms,
                local_stop,
            )) => {
                if canonical.len() > MAX_FROZEN_REQUEST_BYTES {
                    return Err(JournalError::Inconsistent);
                }
                let mut request: serde_json::Value =
                    serde_json::from_slice(&canonical).map_err(|_| JournalError::Inconsistent)?;
                let digest: [u8; 32] = Sha256::digest(&canonical).into();
                if canonical_request(&request).map_err(|_| JournalError::Inconsistent)? != canonical
                    || fingerprint.as_slice() != digest
                {
                    return Err(JournalError::Inconsistent);
                }
                let binding: FrozenBinding =
                    serde_json::from_str(&binding).map_err(|_| JournalError::Inconsistent)?;
                if !binding.valid() || fingerprint.len() != 32 {
                    return Err(JournalError::Inconsistent);
                }
                if local_stop && goal_revision > 1 {
                    let mut query=db.prepare(
                        "SELECT req_key,fingerprint,intent,applied_revision FROM task_controls
                          WHERE task=?1 AND attempt=?2 AND status='applied' AND expected_revision IS NOT NULL
                            AND applied_revision<=?3 AND applied_revision=expected_revision+1 ORDER BY applied_revision")?;
                    let controls = query.query_map(params![task, attempt, goal_revision], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Vec<u8>>(1)?,
                            r.get::<_, Vec<u8>>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })?;
                    for control in controls {
                        let (key, digest, payload, revision) = control?;
                        let parsed: serde_json::Value = serde_json::from_slice(&payload)
                            .map_err(|_| JournalError::Inconsistent)?;
                        let approved = TaskJournal::stored_control(db, &task, &key)?;
                        if Sha256::digest(&payload).as_slice() != digest
                            || !matches!(approved,Some((_,ControlRecord::Applied{revision:actual,..})) if actual==revision)
                            || parsed["op"] != "steer"
                            || parsed["attempt"] != attempt
                            || parsed["expectedRevision"] != revision - 1
                            || request["capabilityId"] != "office.excel.table"
                        {
                            return Err(JournalError::Inconsistent);
                        }
                        ExcelDelta::apply(&parsed["delta"], &mut request)
                            .map_err(|_| JournalError::Inconsistent)?;
                    }
                }
                Ok(Some((
                    Submitted {
                        task,
                        thread,
                        key,
                        origin: LocalOrigin::parse(&origin)?,
                        created_at_ms,
                        local_stop,
                        attempt,
                        last_seq,
                        goal_revision,
                        auth_generation,
                        state,
                        binding,
                        request,
                    },
                    fingerprint,
                )))
            }
            Some(_) => Err(JournalError::Inconsistent),
            None => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    const OWNER: Scope<'static> = Scope {
        subject: "local-a",
        source: "local:workbench",
    };
    fn binding() -> &'static FrozenBinding {
        static VALUE: std::sync::OnceLock<FrozenBinding> = std::sync::OnceLock::new();
        VALUE.get_or_init(|| FrozenBinding {
            engine: "workbench".into(),
            engine_version: "0.7.1".into(),
            adapter_version: "1".into(),
            build_digest: [1; 32],
            capability_digest: [2; 32],
            policy_digest: [3; 32],
            model: None,
            skill: None,
        })
    }
    fn call<'a>(key: &'a str, fp: &[u8; 32]) -> Admission<'a> {
        Admission {
            key,
            origin: LocalOrigin::Desktop,
            request: serde_json::json!({ "case": fp }),
            thread: "thread-a",
            after_task: None,
            binding: binding(),
            auth_generation: 1,
            created_at_ms: 400,
        }
    }

    #[test]
    fn scoped_skill_roundtrip_rejects_stale_binding_and_preserves_legacy_encoding() {
        let files = tempfile::tempdir().unwrap();
        let path = files.path().join("tasks.sqlite3");
        let skill = FrozenSkill {
            action: "audio.review".into(),
            version: "1".into(),
            inputs_digest: [11; 32],
            parameters_digest: [12; 32],
        };
        let requested = FrozenBinding {
            model: Some(FrozenModel {
                protocol: Protocol::Responses,
                target_digest: [13; 32],
            }),
            skill: Some(skill.clone()),
            ..binding().clone()
        };
        let old_format = serde_json::to_value(binding()).unwrap();
        assert!(old_format.get("skill").is_none());
        assert_eq!(
            serde_json::from_value::<FrozenBinding>(old_format).unwrap(),
            *binding()
        );
        let mut journal = TaskJournal::open(&path).unwrap();
        let item = journal
            .submit(
                OWNER,
                Admission {
                    binding: &requested,
                    ..call("bound", &[14; 32])
                },
            )
            .unwrap();
        drop(journal);
        let mut reopened = TaskJournal::open(&path).unwrap();
        let reference = Locator {
            thread: &item.thread,
            task: &item.task,
        };
        let fence = Fence {
            attempt: &item.attempt,
            goal_revision: 1,
            auth_generation: 1,
            last_seq: 1,
        };
        assert_eq!(
            reopened
                .checked_skill_binding(OWNER, reference, fence, &requested)
                .unwrap(),
            skill
        );
        assert!(matches!(
            reopened.checked_skill_binding(
                Scope {
                    subject: "other",
                    ..OWNER
                },
                reference,
                fence,
                &requested
            ),
            Err(JournalError::NotFound)
        ));
        assert!(matches!(
            reopened.checked_skill_binding(
                OWNER,
                reference,
                Fence {
                    goal_revision: 2,
                    ..fence
                },
                &requested
            ),
            Err(JournalError::Stale)
        ));
        let altered = FrozenBinding {
            skill: Some(FrozenSkill {
                parameters_digest: [99; 32],
                ..skill
            }),
            ..requested.clone()
        };
        assert!(matches!(
            reopened.checked_skill_binding(OWNER, reference, fence, &altered),
            Err(JournalError::Stale)
        ));
        assert!(reopened.next_local(OWNER).unwrap().is_none());
        let claimed = reopened
            .claim_skill_operation(OWNER, reference, fence, &requested, "one", 410)
            .unwrap();
        let active = Fence {
            last_seq: claimed.last_seq,
            ..fence
        };
        assert!(matches!(
            reopened.claim_skill_operation(OWNER, reference, active, &requested, "two", 411),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            reopened.confirm_skill_operation(
                OWNER, reference, active, &requested, "wrong", [21; 32], 412
            ),
            Err(JournalError::Stale)
        ));
        let seq = reopened
            .confirm_skill_operation(
                OWNER,
                reference,
                active,
                &requested,
                &claimed.operation,
                [21; 32],
                413,
            )
            .unwrap();
        let current = Fence {
            last_seq: seq,
            ..fence
        };
        assert!(matches!(
            reopened.claim_skill_operation(OWNER, reference, current, &requested, "one", 414),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            reopened.claim_skill_operation(OWNER, reference, current, &requested, "two", 415),
            Err(JournalError::Stale)
        ));
        let pending = reopened
            .submit(
                OWNER,
                Admission {
                    thread: "second-thread",
                    binding: &requested,
                    ..call("other-task", &[15; 32])
                },
            )
            .unwrap();
        let other = Locator {
            thread: &pending.thread,
            task: &pending.task,
        };
        let second_fence = Fence {
            attempt: &pending.attempt,
            goal_revision: 1,
            auth_generation: 1,
            last_seq: 1,
        };
        let uncertain = reopened
            .claim_skill_operation(OWNER, other, second_fence, &requested, "two", 416)
            .unwrap();
        let late = Fence {
            last_seq: uncertain.last_seq,
            ..second_fence
        };
        assert!(matches!(
            reopened.record_late_skill_result(OWNER, other, late, &uncertain.operation, [22; 32]),
            Err(JournalError::Stale)
        ));
        drop(reopened);
        let mut restored = TaskJournal::open(&path).unwrap();
        restored.recover_local(OWNER, 420).unwrap();
        let found = restored.get(OWNER, other).unwrap().unwrap();
        assert_eq!(found.state, "outcome_unknown");
        assert!(matches!(
            restored.checked_skill_binding(
                OWNER,
                other,
                Fence {
                    last_seq: found.last_seq,
                    ..second_fence
                },
                &requested
            ),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            restored.record_late_skill_result(
                Scope {
                    subject: "other",
                    ..OWNER
                },
                other,
                late,
                &uncertain.operation,
                [22; 32]
            ),
            Err(JournalError::NotFound)
        ));
        restored
            .record_late_skill_result(OWNER, other, late, &uncertain.operation, [22; 32])
            .unwrap();
        assert!(matches!(
            restored.record_late_skill_result(OWNER, other, late, &uncertain.operation, [23; 32]),
            Err(JournalError::Stale)
        ));
        assert_eq!(restored.get(OWNER, other).unwrap().unwrap(), found);
    }

    #[test]
    fn a10_local_repair_claim_spends_once_and_keeps_original_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite3");
        let scope = OWNER;
        let frozen = FrozenBinding {
            model: Some(FrozenModel {
                protocol: Protocol::Responses,
                target_digest: [4; 32],
            }),
            skill: Some(FrozenSkill {
                action: "test.layout".into(),
                version: "1".into(),
                inputs_digest: [5; 32],
                parameters_digest: [6; 32],
            }),
            ..binding().clone()
        };
        let mut db = TaskJournal::open(&path).unwrap();
        let task = db
            .submit(
                scope,
                Admission {
                    binding: &frozen,
                    ..call("a10", &[7; 32])
                },
            )
            .unwrap();
        let address = Locator {
            task: &task.task,
            thread: &task.thread,
        };
        let first = Fence {
            attempt: &task.attempt,
            goal_revision: 1,
            auth_generation: 1,
            last_seq: 1,
        };
        assert!(matches!(
            db.claim_skill_operation(scope, address, first, &frozen, REPAIR_CALL, 401),
            Err(JournalError::Invalid)
        ));
        let original = db
            .claim_skill_operation(scope, address, first, &frozen, "real-original", 402)
            .unwrap();
        let defect = [8; 32];
        let proof = |paid| CheckedRepair {
            contract: "test.layout",
            allowed_field: "layout.width",
            affected_field: "layout.width",
            local_only: true,
            reversible: true,
            paid,
            original: &original.operation,
            defect_digest: defect,
        };
        let claimed = Fence {
            last_seq: original.last_seq,
            ..first
        };
        assert!(matches!(
            db.claim_one_local_repair(scope, address, claimed, &frozen, proof(false), 403),
            Err(JournalError::Stale)
        ));
        let verified = db
            .confirm_skill_operation(
                scope,
                address,
                claimed,
                &frozen,
                &original.operation,
                defect,
                404,
            )
            .unwrap();
        let ready = Fence {
            last_seq: verified,
            ..first
        };
        for input in [
            proof(true),
            CheckedRepair {
                reversible: false,
                ..proof(false)
            },
            CheckedRepair {
                local_only: false,
                ..proof(false)
            },
            CheckedRepair {
                affected_field: "document.text",
                ..proof(false)
            },
        ] {
            assert!(matches!(
                db.claim_one_local_repair(scope, address, ready, &frozen, input, 405),
                Err(JournalError::Unsupported)
            ));
        }
        assert!(matches!(
            db.claim_one_local_repair(
                scope,
                address,
                Fence {
                    auth_generation: 2,
                    ..ready
                },
                &frozen,
                proof(false),
                405
            ),
            Err(JournalError::Stale)
        ));
        let repair = db
            .claim_one_local_repair(scope, address, ready, &frozen, proof(false), 406)
            .unwrap();
        let working = Fence {
            last_seq: repair.last_seq,
            ..first
        };
        assert_ne!(repair.operation, original.operation);
        assert!(matches!(
            db.finish_skill_receipt(
                scope,
                address,
                working,
                &frozen,
                &original.operation,
                defect,
                true,
                407
            ),
            Err(JournalError::Stale)
        ));
        drop(db);
        let mut db = TaskJournal::open(&path).unwrap();
        assert!(matches!(
            db.claim_one_local_repair(scope, address, working, &frozen, proof(false), 408),
            Err(JournalError::Stale)
        ));
        // The same verifier rejected the repair. Keep both receipts and finish as failed.
        let still_failed = [9; 32];
        let after = db
            .confirm_skill_operation(
                scope,
                address,
                working,
                &frozen,
                &repair.operation,
                still_failed,
                409,
            )
            .unwrap();
        db.finish_skill_receipt(
            scope,
            address,
            Fence {
                last_seq: after,
                ..working
            },
            &frozen,
            &repair.operation,
            still_failed,
            false,
            410,
        )
        .unwrap();
        assert_eq!(db.get(scope, address).unwrap().unwrap().state, "failed");
        assert_eq!(
            db.0.query_row(
                "SELECT result_digest FROM skill_dispatch WHERE task=?1 AND operation=?2",
                params![task.task, original.operation],
                |row| row.get::<_, Vec<u8>>(0)
            )
            .unwrap(),
            defect
        );
    }

    #[test]
    fn v9_open_preserves_legacy_tasks_when_skill_claims_are_added() {
        let files = tempfile::tempdir().unwrap();
        let path = files.path().join("tasks.sqlite3");
        let mut prior = TaskJournal::open(&path).unwrap();
        let item = prior.submit(OWNER, call("original", &[3; 32])).unwrap();
        prior.0.execute_batch("DROP TABLE skill_candidate; DROP TABLE codex_chat_turn; DROP TABLE codex_chat_binding; DROP TABLE codex_native_binding; DROP TABLE memory_preferences; DROP TABLE skill_dispatch; PRAGMA user_version=9;").unwrap();
        drop(prior);
        let after = TaskJournal::open(&path).unwrap();
        assert_eq!(after.get_by_key(OWNER, "original").unwrap(), Some(item));
        let version: i64 = after
            .0
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn history_cursor_uses_full_reference_for_equal_creation_times() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = TaskJournal::open(&dir.path().join("history.sqlite3")).unwrap();
        let mut expected = vec![];
        for n in (0..35).rev() {
            let key = format!("request-{n:02}");
            let thread = format!("thread-{n:02}");
            expected.push(
                db.submit(
                    OWNER,
                    Admission {
                        thread: &thread,
                        ..call(&key, &[9; 32])
                    },
                )
                .unwrap(),
            );
        }
        expected.reverse();
        let (first, cursor) = db.list(OWNER, None, None).unwrap();
        assert_eq!(first, expected[..30]);
        let (last, end) = db.list(OWNER, None, cursor.as_deref()).unwrap();
        assert_eq!(last, expected[30..]);
        assert!(end.is_none());
        let other = Scope {
            subject: "other",
            ..OWNER
        };
        assert!(matches!(
            db.list(other, None, cursor.as_deref()),
            Err(JournalError::Expired)
        ));
    }

    #[test]
    fn replay_is_scoped_and_survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite3");
        let mut first = TaskJournal::open(&path).unwrap();
        let item = first.submit(OWNER, call("key", &[9; 32])).unwrap();
        drop(first);
        let mut second = TaskJournal::open(&path).unwrap();
        assert_eq!(
            second.get_by_key(OWNER, "key").unwrap(),
            Some(Submitted {
                task: item.task.clone(),
                thread: "thread-a".into(),
                key: "key".into(),
                origin: LocalOrigin::Desktop,
                created_at_ms: 400,
                local_stop: false,
                attempt: item.attempt.clone(),
                last_seq: 1,
                goal_revision: 1,
                auth_generation: 1,
                state: "queued".into(),
                binding: binding().clone(),
                request: call("key", &[9; 32]).request,
            })
        );
        assert_eq!(second.submit(OWNER, call("key", &[9; 32])).unwrap(), item);
        assert!(matches!(
            second.submit(OWNER, call("key", &[8; 32])),
            Err(JournalError::KeyConflict)
        ));
        assert!(matches!(
            second.submit(OWNER, call("other", &[9; 32])),
            Err(JournalError::ThreadBusy)
        ));
        for scope in [
            Scope {
                subject: "local-b",
                ..OWNER
            },
            Scope {
                source: "other-product",
                ..OWNER
            },
        ] {
            assert!(second.get_by_key(scope, "key").unwrap().is_none());
        }
        let (attempt, state): (String, String) = second
            .0
            .query_row(
                "SELECT attempt,state FROM task_events WHERE task=?1 AND seq=1",
                [&item.task],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((attempt, state), (item.attempt, "queued".into()));
    }

    #[test]
    fn replay_returns_original_model_binding_and_rejects_corrupt_binding() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite3");
        let mut db = TaskJournal::open(&path).unwrap();
        let online = FrozenBinding {
            model: Some(FrozenModel {
                protocol: Protocol::Messages,
                target_digest: [7; 32],
            }),
            ..binding().clone()
        };
        let item = db
            .submit(
                OWNER,
                Admission {
                    binding: &online,
                    ..call("key", &[9; 32])
                },
            )
            .unwrap();
        drop(db);
        let mut db = TaskJournal::open(&path).unwrap();
        let other = FrozenBinding {
            engine: "pi".into(),
            policy_digest: [5; 32],
            ..binding().clone()
        };
        assert_ne!(online, other);
        assert_eq!(
            db.submit(
                OWNER,
                Admission {
                    origin: LocalOrigin::Cli,
                    binding: &other,
                    ..call("key", &[9; 32])
                }
            )
            .unwrap(),
            item
        );
        assert_eq!(
            db.get_by_key(OWNER, "key").unwrap().unwrap().binding,
            online
        );
        db.0.execute(
            "UPDATE tasks SET engine_binding='{}' WHERE id=?1",
            [&item.task],
        )
        .unwrap();
        assert!(matches!(
            db.get_by_key(OWNER, "key"),
            Err(JournalError::Inconsistent)
        ));
    }

    #[test]
    fn validated_input_is_frozen_in_same_transaction_and_tamper_stops_replay() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("input.db");
        let submit = |request| Admission {
            request,
            ..call("excel-input", &[0; 32])
        };
        let mut db = TaskJournal::open(&path).unwrap();
        let input = serde_json::json!({
            "text": "仓库库存",
            "parameters": {"rows": [["0052", 4], ["0067", 2]], "sheet": "数据"}
        });
        let item = db.submit(OWNER, submit(input.clone())).unwrap();
        drop(db);
        let mut db = TaskJournal::open(&path).unwrap();
        assert_eq!(
            db.get_by_key(OWNER, "excel-input")
                .unwrap()
                .unwrap()
                .request,
            input
        );
        let reversed_keys = serde_json::from_str(
            r#"{"parameters":{"sheet":"数据","rows":[["0052",4],["0067",2]]},"text":"仓库库存"}"#,
        )
        .unwrap();
        assert_eq!(db.submit(OWNER, submit(reversed_keys)).unwrap(), item);
        let mut revised = input.clone();
        revised["parameters"]["rows"][0][1] = serde_json::json!(9);
        assert!(matches!(
            db.submit(OWNER, submit(revised)),
            Err(JournalError::KeyConflict)
        ));
        assert!(matches!(
            db.submit(
                OWNER,
                Admission {
                    request: serde_json::json!({"text": "界".repeat(MAX_FROZEN_REQUEST_BYTES)}),
                    ..call("too-big", &[0; 32])
                }
            ),
            Err(JournalError::Invalid)
        ));
        assert!(db.get_by_key(OWNER, "too-big").unwrap().is_none());
        db.0.execute(
            "UPDATE tasks SET request=?1 WHERE id=?2",
            params![br#"{"text":"changed"}"#.as_slice(), item.task],
        )
        .unwrap();
        assert!(matches!(
            db.get_by_key(OWNER, "excel-input"),
            Err(JournalError::Inconsistent)
        ));
        assert!(matches!(
            db.prepare_local(OWNER, reference(&item), fence(&item, 1), 410),
            Err(JournalError::Inconsistent)
        ));
    }

    #[test]
    fn recovery_never_reclaims_old_local_dispatch_and_stale_follow_conflicts() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("resume.db");
        let mut journal = TaskJournal::open(&path).unwrap();
        let first = journal.submit(OWNER, call("first", &[1; 32])).unwrap();
        let dispatched = journal
            .prepare_local(OWNER, reference(&first), fence(&first, 1), 405)
            .unwrap();
        journal
            .claim_local(
                OWNER,
                reference(&first),
                fence(&first, dispatched.last_seq),
                &dispatched.operation,
                407,
            )
            .unwrap();
        let queued = journal
            .submit(
                OWNER,
                Admission {
                    thread: "thread-b",
                    ..call("second", &[2; 32])
                },
            )
            .unwrap();
        drop(journal);
        let mut journal = TaskJournal::open(&path).unwrap();
        journal.recover_local(OWNER, 500).unwrap();
        assert!(journal.next_local(OWNER).unwrap().is_none());
        assert_eq!(
            journal
                .get(OWNER, reference(&queued))
                .unwrap()
                .unwrap()
                .state,
            "interrupted"
        );
        let recovered = journal.submit(OWNER, call("first", &[1; 32])).unwrap();
        assert_eq!(
            (recovered.task, recovered.state),
            (first.task, "outcome_unknown".into())
        );
        assert!(matches!(
            journal.submit(
                OWNER,
                Admission {
                    thread: "separate",
                    after_task: Some("not-my-tail"),
                    ..call("follow", &[3; 32])
                }
            ),
            Err(JournalError::ThreadBusy)
        ));
    }

    #[test]
    fn scoped_list_keyset_does_not_cross_identity_or_repeat_rows_with_equal_time() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = TaskJournal::open(&dir.path().join("list.db")).unwrap();
        let alien = Scope {
            subject: "other",
            ..OWNER
        };
        let hidden = db.submit(alien, call("alien", &[7; 32])).unwrap();
        for n in 0..32 {
            let key = format!("row-{n}");
            db.submit(
                OWNER,
                Admission {
                    thread: &key,
                    ..call(&key, &[3; 32])
                },
            )
            .unwrap();
        }
        let (first, next) = db.list(OWNER, None, None).unwrap();
        let (second, done) = db.list(OWNER, None, next.as_deref()).unwrap();
        let ids: std::collections::BTreeSet<_> =
            first.iter().chain(&second).map(|row| &row.task).collect();
        assert_eq!(
            (first.len(), second.len(), ids.len(), done),
            (30, 2, 32, None)
        );
        assert!(matches!(
            db.list(OWNER, None, Some(&hidden.task)),
            Err(JournalError::Expired)
        ));
        assert!(matches!(
            db.list(alien, None, next.as_deref()),
            Err(JournalError::Expired)
        ));
        assert!(matches!(
            db.list(OWNER, Some(&second[0].thread), next.as_deref()),
            Err(JournalError::Expired)
        ));
        assert_eq!(db.list(OWNER, Some("row-3"), None).unwrap().0.len(), 1);
    }

    #[test]
    fn scoped_get_and_events_do_not_expose_other_tasks_or_repair_gaps() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = TaskJournal::open(&dir.path().join("task.db")).unwrap();
        let item = db.submit(OWNER, call("key", &[1; 32])).unwrap();
        let reference = Locator {
            thread: &item.thread,
            task: &item.task,
        };
        assert_eq!(db.get(OWNER, reference).unwrap().as_ref(), Some(&item));
        let page = db.events(OWNER, reference, 0).unwrap().unwrap();
        assert!(!page.has_more);
        assert_eq!(
            page.items,
            vec![StateEvent {
                seq: 1,
                attempt: item.attempt.clone(),
                at_ms: 400,
                state: "queued".into()
            }]
        );
        assert!(db
            .events(OWNER, reference, 1)
            .unwrap()
            .unwrap()
            .items
            .is_empty());
        for cursor in [-1, 2] {
            assert!(matches!(
                db.events(OWNER, reference, cursor),
                Err(JournalError::Invalid)
            ));
        }
        for scope in [
            Scope {
                subject: "other",
                ..OWNER
            },
            Scope {
                source: "other",
                ..OWNER
            },
        ] {
            assert!(db.get(scope, reference).unwrap().is_none());
            assert!(db.events(scope, reference, 0).unwrap().is_none());
        }
        let wrong_thread = Locator {
            thread: "wrong",
            ..reference
        };
        assert!(db.events(OWNER, wrong_thread, 0).unwrap().is_none());
        db.0.execute("DELETE FROM task_events WHERE task=?1", [&item.task])
            .unwrap();
        assert!(matches!(
            db.events(OWNER, reference, 0),
            Err(JournalError::Inconsistent)
        ));
    }

    fn reference(item: &Submitted) -> Locator<'_> {
        Locator {
            thread: &item.thread,
            task: &item.task,
        }
    }

    fn fence(item: &Submitted, last_seq: i64) -> Fence<'_> {
        Fence {
            attempt: &item.attempt,
            goal_revision: item.goal_revision,
            auth_generation: item.auth_generation,
            last_seq,
        }
    }

    #[cfg(unix)]
    #[test]
    fn accepted_exact_control_survives_reopen_and_blocks_even_an_already_prepared_dispatch() {
        let files = tempfile::tempdir().unwrap();
        let path = files.path().join("controls.db");
        let mut first = TaskJournal::open(&path).unwrap();
        let item = first
            .submit_with_local_stop(OWNER, call("start", &[3; 32]))
            .unwrap();
        let address = reference(&item);
        let prepared = first
            .prepare_local(OWNER, address, fence(&item, 1), 405)
            .unwrap();
        let narrowing = CheckedNarrowing {
            key: "narrow-1",
            attempt: &item.attempt,
            expected_revision: 1,
            auth_generation: 1,
            narrowed_goal: "only inspect the original sample",
        };
        assert_eq!(
            first
                .accept_checked_narrowing(OWNER, address, narrowing)
                .unwrap(),
            ControlRecord::Accepted {
                expected_revision: 1
            },
        );
        drop(first);
        let mut second = TaskJournal::open(&path).unwrap();
        second.recover_local(OWNER, 406).unwrap();
        let receipt = |db: &TaskJournal, key| {
            TaskJournal::stored_control(&db.0, &item.task, key)
                .unwrap()
                .map(|(_, r)| r)
        };
        assert_eq!(
            receipt(&second, "narrow-1"),
            Some(ControlRecord::Accepted {
                expected_revision: 1
            })
        );
        assert_eq!(receipt(&second, "another-window"), None);
        assert_eq!(
            second
                .accept_checked_narrowing(OWNER, address, narrowing)
                .unwrap(),
            ControlRecord::Accepted {
                expected_revision: 1
            }
        );
        assert!(matches!(
            second.accept_checked_narrowing(
                OWNER,
                address,
                CheckedNarrowing {
                    narrowed_goal: "different request",
                    ..narrowing
                }
            ),
            Err(JournalError::KeyConflict)
        ));
        assert!(matches!(
            second.accept_checked_narrowing(
                Scope {
                    subject: "another",
                    ..OWNER
                },
                address,
                narrowing
            ),
            Err(JournalError::NotFound)
        ));
        assert!(matches!(
            second.accept_checked_narrowing(
                OWNER,
                address,
                CheckedNarrowing {
                    auth_generation: 2,
                    ..narrowing
                }
            ),
            Err(JournalError::Stale)
        ));
        let intent: Vec<u8> = second
            .0
            .query_row(
                "SELECT intent FROM task_controls WHERE task=?1 AND req_key='narrow-1'",
                [&item.task],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&intent).unwrap()["narrowedGoal"],
            narrowing.narrowed_goal
        );

        assert!(matches!(
            second.control_status(OWNER, address, "narrow-1"),
            Err(JournalError::Unsupported)
        ));
        assert!(second.next_local(OWNER).unwrap().is_none());
        assert!(matches!(
            second.claim_local(
                OWNER,
                address,
                fence(&item, prepared.last_seq),
                &prepared.operation,
                406
            ),
            Err(JournalError::Stale)
        ));
        assert_eq!(
            second
                .events(OWNER, address, 0)
                .unwrap()
                .unwrap()
                .items
                .len(),
            2
        );
        assert_eq!(
            second.observe_dispatch(OWNER, address).unwrap(),
            DispatchObserved::NotClaimed {
                operation: prepared.operation.clone()
            }
        );
        assert!(matches!(
            second.withdraw_unclaimed(
                OWNER,
                address,
                fence(&item, prepared.last_seq),
                &prepared.operation,
                406
            ),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            second.reject_narrowing_scope(
                OWNER,
                address,
                "narrow-1",
                fence(&item, prepared.last_seq),
                -1
            ),
            Err(JournalError::Invalid)
        ));
        assert!(matches!(
            receipt(&second, "narrow-1"),
            Some(ControlRecord::Accepted { .. })
        ));
        assert_eq!(
            second
                .reject_narrowing_scope(
                    OWNER,
                    address,
                    "narrow-1",
                    fence(&item, prepared.last_seq),
                    407
                )
                .unwrap(),
            ControlRecord::Rejected("scope_rejected")
        );
        drop(second);
        let mut after_reject = TaskJournal::open(&path).unwrap();
        assert_eq!(
            after_reject.observe_dispatch(OWNER, address).unwrap(),
            DispatchObserved::NotClaimed {
                operation: prepared.operation.clone()
            }
        );
        assert_eq!(
            receipt(&after_reject, "narrow-1"),
            Some(ControlRecord::Rejected("scope_rejected"))
        );
        let waiting = after_reject.get(OWNER, address).unwrap().unwrap();
        assert_eq!(waiting.state, "waiting_input");
        assert_eq!(waiting.goal_revision, 1);
        assert_eq!(waiting.last_seq, prepared.last_seq + 1);
        assert_eq!(
            after_reject
                .reject_narrowing_scope(
                    OWNER,
                    address,
                    "narrow-1",
                    fence(&item, prepared.last_seq),
                    407
                )
                .unwrap(),
            ControlRecord::Rejected("scope_rejected")
        );
        assert_eq!(after_reject.get(OWNER, address).unwrap().unwrap(), waiting);
        assert!(after_reject.next_local(OWNER).unwrap().is_none());
        assert!(matches!(
            after_reject.stop_local(OWNER, address, &item.attempt, "another-window", 407),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            after_reject.claim_local(
                OWNER,
                address,
                fence(&item, prepared.last_seq),
                &prepared.operation,
                408
            ),
            Err(JournalError::Stale)
        ));
        let unrelated = after_reject
            .submit(
                OWNER,
                Admission {
                    thread: "unrelated",
                    ..call("unrelated", &[8; 32])
                },
            )
            .unwrap();
        assert_eq!(
            after_reject.next_local(OWNER).unwrap().unwrap().task,
            unrelated.task
        );
        assert!(after_reject
            .prepare_local(OWNER, reference(&unrelated), fence(&unrelated, 1), 410)
            .is_ok());
    }

    #[test]
    fn rejected_unprepared_task_has_no_dispatch_and_late_control_cannot_change_it() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("waiting.db");
        let mut journal = TaskJournal::open(&path).unwrap();
        let item = journal
            .submit_with_local_stop(OWNER, call("new", &[3; 32]))
            .unwrap();
        let expected = fence(&item, item.last_seq);
        let address = reference(&item);
        journal
            .accept_checked_narrowing(
                OWNER,
                address,
                CheckedNarrowing {
                    key: "control",
                    attempt: &item.attempt,
                    expected_revision: 1,
                    auth_generation: 1,
                    narrowed_goal: "inspect only",
                },
            )
            .unwrap();
        drop(journal);
        let mut journal = TaskJournal::open(&path).unwrap();
        journal.recover_local(OWNER, 404).unwrap();
        assert_eq!(journal.get(OWNER, address).unwrap().unwrap(), item);
        assert!(journal.next_local(OWNER).unwrap().is_none());
        assert!(matches!(
            journal.reject_narrowing_scope(
                Scope {
                    source: "another-source",
                    ..OWNER
                },
                address,
                "control",
                expected,
                405
            ),
            Err(JournalError::NotFound)
        ));
        assert!(matches!(
            journal.reject_narrowing_scope(
                OWNER,
                address,
                "control",
                Fence {
                    auth_generation: 2,
                    ..expected
                },
                405
            ),
            Err(JournalError::Stale)
        ));
        journal
            .reject_narrowing_scope(OWNER, address, "control", expected, 405)
            .unwrap();
        drop(journal);

        let mut restored = TaskJournal::open(&path).unwrap();
        assert_eq!(
            restored.observe_dispatch(OWNER, address).unwrap(),
            DispatchObserved::NotPrepared
        );
        let snapshot = restored.get(OWNER, address).unwrap().unwrap();
        assert_eq!(snapshot.state, "waiting_input");
        assert_eq!(snapshot.request, item.request);
        assert_eq!(snapshot.last_seq, 2);
        assert!(restored.next_local(OWNER).unwrap().is_none());
        for cursor in [item.last_seq, snapshot.last_seq] {
            assert!(matches!(
                restored.prepare_local(OWNER, address, fence(&item, cursor), 406),
                Err(JournalError::Stale)
            ));
        }
        assert_eq!(restored.get(OWNER, address).unwrap().unwrap(), snapshot);
    }

    #[test]
    fn concurrent_narrowing_and_worker_claim_cannot_both_win() {
        for index in 0..6 {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("dispatch-control.sqlite");
            let mut first = TaskJournal::open(&path).unwrap();
            let item = first.submit(OWNER, call("race-start", &[3; 32])).unwrap();
            let prepared = first
                .prepare_local(OWNER, reference(&item), fence(&item, 1), 405)
                .unwrap();
            let mut second = TaskJournal::open(&path).unwrap();
            let barrier = Barrier::new(2);
            let (control, claim) = std::thread::scope(|s| {
                let worker = s.spawn(|| {
                    barrier.wait();
                    if index % 2 == 0 {
                        std::thread::yield_now();
                    }
                    second.claim_local(
                        OWNER,
                        reference(&item),
                        fence(&item, prepared.last_seq),
                        &prepared.operation,
                        406,
                    )
                });
                barrier.wait();
                if index % 2 != 0 {
                    std::thread::yield_now();
                }
                let control = first.accept_checked_narrowing(
                    OWNER,
                    reference(&item),
                    CheckedNarrowing {
                        key: "race-narrow",
                        attempt: &item.attempt,
                        expected_revision: 1,
                        auth_generation: 1,
                        narrowed_goal: "keep existing local scope",
                    },
                );
                (control, worker.join().unwrap())
            });
            let status = first.observe_dispatch(OWNER, reference(&item)).unwrap();
            match (control, claim) {
                (Ok(ControlRecord::Accepted { .. }), Err(JournalError::Stale)) => {
                    assert!(matches!(status, DispatchObserved::NotClaimed { .. }));
                    assert!(first.next_local(OWNER).unwrap().is_none());
                }
                (Err(JournalError::Unsupported), Ok(_)) => {
                    assert!(matches!(
                        status,
                        DispatchObserved::NeedsReconciliation { .. }
                    ));
                    assert!(
                        TaskJournal::stored_control(&first.0, &item.task, "race-narrow")
                            .unwrap()
                            .is_none()
                    );
                }
                other => panic!("dispatch and control must have exactly one owner: {other:?}"),
            }
        }
    }

    fn remove_v9_columns_for_old_fixture(db: &Connection) {
        db.execute_batch(
            "DROP TABLE skill_candidate; DROP TABLE codex_chat_turn; DROP TABLE codex_chat_binding; DROP TABLE codex_native_binding; DROP TABLE memory_preferences;
             DROP TABLE skill_dispatch;
             ALTER TABLE local_dispatch DROP COLUMN late_at_ms;
             ALTER TABLE local_dispatch DROP COLUMN late_bytes;
             ALTER TABLE local_dispatch DROP COLUMN late_sha;",
        )
        .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn v8_migration_preserves_the_existing_claim_without_new_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("migration-v8.db");
        let mut original = TaskJournal::open(&path).unwrap();
        let item = original
            .submit_with_local_stop(OWNER, call("original", &[5; 32]))
            .unwrap();
        let address = reference(&item);
        let prepared = original
            .prepare_local(OWNER, address, fence(&item, 1), 404)
            .unwrap();
        original
            .claim_local(
                OWNER,
                address,
                fence(&item, prepared.last_seq),
                &prepared.operation,
                405,
            )
            .unwrap();
        remove_v9_columns_for_old_fixture(&original.0);
        original.0.pragma_update(None, "user_version", 8).unwrap();
        drop(original);
        let restored = TaskJournal::open(&path).unwrap();
        assert_eq!(
            restored.observe_dispatch(OWNER, address).unwrap(),
            DispatchObserved::NeedsReconciliation {
                operation: prepared.operation
            }
        );
        assert!(restored.next_local(OWNER).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn v7_migration_preserves_a_real_stop_receipt_and_rejects_a_stale_window() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("migration-v7.db");
        let mut journal = TaskJournal::open(&path).unwrap();
        let stopped = journal
            .submit_with_local_stop(OWNER, call("original", &[1; 32]))
            .unwrap();
        let (result, _) = journal
            .stop_local(OWNER, reference(&stopped), &stopped.attempt, "stop", 405)
            .unwrap();
        let (fingerprint, _) = TaskJournal::stored_control(&journal.0, &stopped.task, "stop")
            .unwrap()
            .unwrap();
        journal
            .0
            .execute_batch("ALTER TABLE task_controls RENAME TO new_controls;")
            .unwrap();
        remove_v9_columns_for_old_fixture(&journal.0);
        let old_schema = include_str!("task_store_v7.sql");
        journal
            .0
            .execute_batch(&old_schema[old_schema.find("CREATE TABLE").unwrap()..])
            .unwrap();
        journal.0.execute_batch(
            "INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,reason,applied_revision,applied_seq)
             SELECT task,req_key,fingerprint,attempt,status,reason,applied_revision,applied_seq FROM new_controls;
             DROP TABLE new_controls; PRAGMA user_version=7;"
        ).unwrap();
        drop(journal);
        let mut first = TaskJournal::open(&path).unwrap();
        assert_eq!(
            TaskJournal::stored_control(&first.0, &stopped.task, "stop").unwrap(),
            Some((fingerprint, result))
        );
        let current = first
            .submit_with_local_stop(OWNER, call("active", &[2; 32]))
            .unwrap();
        let mut second = TaskJournal::open(&path).unwrap();
        let old_window = second.get(OWNER, reference(&current)).unwrap().unwrap();
        // Fixture representing a finalized newer revision. The public revision
        // endpoint does not exist yet and is not asserted by this storage test.
        first
            .0
            .execute("UPDATE tasks SET goal_rev=2 WHERE id=?1", [&current.task])
            .unwrap();
        let stale = second.0.execute(
            "INSERT INTO task_controls(task,req_key,fingerprint,attempt,status,expected_revision,intent,holds_dispatch)
             VALUES (?1,'late',?2,?3,'accepted',?4,X'7B7D',1)",
            params![old_window.task, &[7_u8; 32][..], old_window.attempt, old_window.goal_revision],
        ).unwrap_err();
        assert!(stale.to_string().contains("stale control revision"));
        assert!(
            TaskJournal::stored_control(&second.0, &current.task, "late")
                .unwrap()
                .is_none()
        );
        let late = CheckedNarrowing {
            key: "late",
            attempt: &old_window.attempt,
            expected_revision: old_window.goal_revision,
            auth_generation: old_window.auth_generation,
            narrowed_goal: "stale window text",
        };
        assert_eq!(
            second
                .accept_checked_narrowing(OWNER, reference(&current), late)
                .unwrap(),
            ControlRecord::Rejected("revision_conflict")
        );
        drop(second);
        let check = TaskJournal::open(&path).unwrap();
        assert_eq!(
            TaskJournal::stored_control(&check.0, &current.task, "late")
                .unwrap()
                .unwrap()
                .1,
            ControlRecord::Rejected("revision_conflict")
        );
        assert_eq!(check.next_local(OWNER).unwrap().unwrap().goal_revision, 2);
        assert!(matches!(
            first.prepare_local(OWNER, reference(&current), fence(&old_window, 1), 410),
            Err(JournalError::Stale)
        ));
    }

    #[test]
    fn local_registration_is_atomic_and_unclaimed_is_distinct_after_reopen() {
        let files = tempfile::tempdir().unwrap();
        let path = files.path().join("local.db");
        let mut db = TaskJournal::open(&path).unwrap();
        let item = db.submit(OWNER, call("local", &[3; 32])).unwrap();
        let reference = reference(&item);
        db.0.execute_batch(
            "CREATE TEMP TRIGGER reject_prepare BEFORE INSERT ON local_dispatch
            BEGIN SELECT RAISE(ABORT, 'registration rejected'); END;",
        )
        .unwrap();
        assert!(matches!(
            db.prepare_local(OWNER, reference, fence(&item, 1), 405),
            Err(JournalError::Storage(_))
        ));
        assert_eq!(
            db.observe_dispatch(OWNER, reference).unwrap(),
            DispatchObserved::NotPrepared
        );
        assert_eq!(
            db.events(OWNER, reference, 0).unwrap().unwrap().items.len(),
            1
        );
        db.0.execute_batch("DROP TRIGGER reject_prepare").unwrap();
        let pending = db
            .prepare_local(OWNER, reference, fence(&item, 1), 410)
            .unwrap();
        assert!(matches!(
            db.prepare_local(OWNER, reference, fence(&item, 1), 412),
            Err(JournalError::Stale)
        ));
        drop(db);
        let mut db = TaskJournal::open(&path).unwrap();
        assert_eq!(
            db.observe_dispatch(OWNER, reference).unwrap(),
            DispatchObserved::NotClaimed {
                operation: pending.operation.clone()
            }
        );
        assert!(matches!(
            db.claim_local(
                OWNER,
                reference,
                Fence {
                    auth_generation: 2,
                    ..fence(&item, pending.last_seq)
                },
                &pending.operation,
                413
            ),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            db.claim_local(
                OWNER,
                reference,
                Fence {
                    goal_revision: 2,
                    ..fence(&item, pending.last_seq)
                },
                &pending.operation,
                413
            ),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            db.claim_local(
                Scope {
                    subject: "other",
                    ..OWNER
                },
                reference,
                fence(&item, pending.last_seq),
                &pending.operation,
                414
            ),
            Err(JournalError::NotFound)
        ));
        assert!(matches!(
            db.claim_local(
                OWNER,
                reference,
                fence(&item, pending.last_seq),
                "wrong",
                415
            ),
            Err(JournalError::Stale)
        ));
        assert_eq!(
            db.get_by_key(OWNER, "local").unwrap().unwrap().last_seq,
            pending.last_seq
        );
        let permit = db
            .claim_local(
                OWNER,
                reference,
                fence(&item, pending.last_seq),
                &pending.operation,
                420,
            )
            .unwrap();
        drop(db);
        let mut db = TaskJournal::open(&path).unwrap();
        assert_eq!(
            db.observe_dispatch(OWNER, reference).unwrap(),
            DispatchObserved::NeedsReconciliation {
                operation: permit.operation.clone()
            }
        );
        assert!(matches!(
            db.claim_local(
                OWNER,
                reference,
                fence(&item, permit.last_seq),
                &permit.operation,
                425
            ),
            Err(JournalError::Stale)
        ));
        assert!(matches!(
            db.withdraw_unclaimed(
                OWNER,
                reference,
                fence(&item, permit.last_seq),
                &permit.operation,
                425
            ),
            Err(JournalError::Stale)
        ));
    }

    #[test]
    fn claim_and_withdraw_race_has_one_winner() {
        for _ in 0..6 {
            let files = tempfile::tempdir().unwrap();
            let path = files.path().join("local.db");
            let mut db = TaskJournal::open(&path).unwrap();
            let item = db.submit(OWNER, call("local", &[1; 32])).unwrap();
            let pending = db
                .prepare_local(OWNER, reference(&item), fence(&item, 1), 410)
                .unwrap();
            let mut claimer = TaskJournal::open(&path).unwrap();
            let mut stopper = TaskJournal::open(&path).unwrap();
            let barrier = Barrier::new(2);
            let (claim, stop) = std::thread::scope(|s| {
                let first = s.spawn(|| {
                    barrier.wait();
                    claimer.claim_local(
                        OWNER,
                        reference(&item),
                        fence(&item, pending.last_seq),
                        &pending.operation,
                        420,
                    )
                });
                let second = s.spawn(|| {
                    barrier.wait();
                    stopper.withdraw_unclaimed(
                        OWNER,
                        reference(&item),
                        fence(&item, pending.last_seq),
                        &pending.operation,
                        420,
                    )
                });
                (first.join().unwrap(), second.join().unwrap())
            });
            assert_eq!(usize::from(claim.is_ok()) + usize::from(stop.is_ok()), 1);
            let observed = db.observe_dispatch(OWNER, reference(&item)).unwrap();
            if claim.is_ok() {
                assert!(matches!(stop, Err(JournalError::Stale)));
                assert_eq!(
                    observed,
                    DispatchObserved::NeedsReconciliation {
                        operation: pending.operation
                    }
                );
            } else {
                assert!(matches!(claim, Err(JournalError::Stale)));
                assert_eq!(
                    observed,
                    DispatchObserved::Withdrawn {
                        operation: pending.operation
                    }
                );
            }
            assert_eq!(
                db.events(OWNER, reference(&item), 0)
                    .unwrap()
                    .unwrap()
                    .items
                    .len(),
                3
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn durable_stop_is_scoped_atomic_and_survives_two_connections_and_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stop.sqlite");
        let mut first = TaskJournal::open(&path).unwrap();
        let mut second = TaskJournal::open(&path).unwrap();
        let item = first
            .submit_with_local_stop(OWNER, call("submit", &[7; 32]))
            .unwrap();
        let other = Scope {
            subject: "other",
            source: OWNER.source,
        };
        assert_eq!(
            second
                .control_status(OWNER, reference(&item), "stop")
                .unwrap(),
            ControlRecord::Unknown
        );
        assert!(matches!(
            second.control_status(other, reference(&item), "stop"),
            Err(JournalError::NotFound)
        ));
        // An old window can have its own distinct key. Its rejection must stay
        // bound to that command, even after a later valid stop and a restart.
        let (stale, unchanged) = second
            .stop_local(
                OWNER,
                reference(&item),
                "previous-attempt",
                "old-window",
                405,
            )
            .unwrap();
        assert_eq!(stale, ControlRecord::Rejected("attempt_changed"));
        assert_eq!(unchanged.state, "queued");
        assert_eq!(unchanged.last_seq, 1);
        assert_eq!(
            first
                .control_status(OWNER, reference(&item), "stop")
                .unwrap(),
            ControlRecord::Unknown
        );
        let (record, stopped) = first
            .stop_local(OWNER, reference(&item), &item.attempt, "stop", 410)
            .unwrap();
        assert_eq!(
            record,
            ControlRecord::Applied {
                attempt: item.attempt.clone(),
                revision: 1,
                seq: 2
            }
        );
        assert_eq!(stopped.state, "stopped");
        assert!(second.next_local(OWNER).unwrap().is_none());
        assert_eq!(
            second
                .control_status(OWNER, reference(&item), "stop")
                .unwrap(),
            record
        );
        assert_eq!(
            second
                .stop_local(OWNER, reference(&item), &item.attempt, "stop", 412)
                .unwrap()
                .0,
            record
        );
        assert!(matches!(
            second.stop_local(OWNER, reference(&item), "older-attempt", "stop", 413),
            Err(JournalError::KeyConflict)
        ));
        assert_eq!(
            second
                .control_status(OWNER, reference(&item), "another-key")
                .unwrap(),
            ControlRecord::Unknown
        );
        drop(first);
        drop(second);
        let mut reopened = TaskJournal::open(&path).unwrap();
        reopened.recover_local(OWNER, 420).unwrap();
        assert_eq!(
            reopened
                .events(OWNER, reference(&item), 0)
                .unwrap()
                .unwrap()
                .items
                .len(),
            2
        );
        assert_eq!(
            reopened
                .control_status(OWNER, reference(&item), "stop")
                .unwrap(),
            record
        );
        assert_eq!(
            reopened
                .control_status(OWNER, reference(&item), "old-window")
                .unwrap(),
            stale
        );
        assert!(reopened.next_local(OWNER).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn durable_stop_reuses_dispatch_claim_fence_and_does_not_mask_claimed_work() {
        for stop_first in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("stop.sqlite");
            let mut first = TaskJournal::open(&path).unwrap();
            let mut second = TaskJournal::open(&path).unwrap();
            let item = first
                .submit_with_local_stop(OWNER, call("submit", &[7; 32]))
                .unwrap();
            let prep = first
                .prepare_local(OWNER, reference(&item), fence(&item, 1), 410)
                .unwrap();
            let claim = |db: &mut TaskJournal| {
                db.claim_local(
                    OWNER,
                    reference(&item),
                    fence(&item, prep.last_seq),
                    &prep.operation,
                    420,
                )
            };
            if !stop_first {
                claim(&mut first).unwrap();
            }
            let (record, state) = second
                .stop_local(OWNER, reference(&item), &item.attempt, "stop", 421)
                .unwrap();
            if stop_first {
                assert!(matches!(record, ControlRecord::Applied { seq: 3, .. }));
                assert_eq!(state.state, "stopped");
                assert!(claim(&mut first).is_err());
            } else {
                assert_eq!(record, ControlRecord::Rejected("dispatch_claimed"));
                assert_eq!(state.state, "running");
                first.recover_local(OWNER, 422).unwrap();
                assert_eq!(
                    first.get(OWNER, reference(&item)).unwrap().unwrap().state,
                    "outcome_unknown"
                );
            }
            assert_eq!(
                first
                    .control_status(OWNER, reference(&item), "stop")
                    .unwrap(),
                record
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn old_schema_migrates_without_granting_controls_to_old_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("migration.sqlite");
        let mut first = TaskJournal::open(&path).unwrap();
        let old = first.submit(OWNER, call("old", &[7; 32])).unwrap();
        remove_v9_columns_for_old_fixture(&first.0);
        first.0.execute_batch("DROP TABLE task_controls; ALTER TABLE tasks DROP COLUMN local_stop; PRAGMA user_version=6;").unwrap();
        drop(first);
        let mut second = TaskJournal::open(&path).unwrap();
        assert_eq!(
            second
                .submit_with_local_stop(OWNER, call("old", &[7; 32]))
                .unwrap(),
            old
        );
        assert!(matches!(
            second.control_status(OWNER, reference(&old), "stop"),
            Err(JournalError::Unsupported)
        ));
        assert!(matches!(
            second.stop_local(OWNER, reference(&old), &old.attempt, "stop", 411),
            Err(JournalError::Unsupported)
        ));
        assert_eq!(
            second
                .events(OWNER, reference(&old), 0)
                .unwrap()
                .unwrap()
                .items
                .len(),
            1
        );
    }

    #[test]
    fn local_dispatch_refuses_a_model_bound_task() {
        let files = tempfile::tempdir().unwrap();
        let mut db = TaskJournal::open(&files.path().join("local.db")).unwrap();
        let binding = FrozenBinding {
            model: Some(FrozenModel {
                protocol: Protocol::Responses,
                target_digest: [8; 32],
            }),
            ..binding().clone()
        };
        let item = db
            .submit(
                OWNER,
                Admission {
                    binding: &binding,
                    ..call("online", &[2; 32])
                },
            )
            .unwrap();
        assert!(matches!(
            db.prepare_local(OWNER, reference(&item), fence(&item, 1), 410),
            Err(JournalError::Stale)
        ));
        assert_eq!(
            db.events(OWNER, reference(&item), 0)
                .unwrap()
                .unwrap()
                .items
                .len(),
            1
        );
    }

    #[cfg(unix)]
    #[test]
    fn candidate_binds_once_to_claimed_task_and_readback_never_publishes_it() {
        use std::{
            io::{Cursor, Write},
            os::unix::fs::PermissionsExt,
        };
        let data = tempfile::tempdir().unwrap();
        std::fs::set_permissions(data.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let store = crate::task_artifacts::PrivateArtifacts::open(data.path()).unwrap();
        let path = data.path().join("tasks.db");
        let mut db = TaskJournal::open(&path).unwrap();
        let bytes = if let Some(fixture) = std::env::var_os("WB75_GENERATED_EXCEL_FIXTURE") {
            println!("workbook input: ExcelJS product author fixture");
            std::fs::read(fixture).unwrap()
        } else {
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            for (name, xml) in [
                ("[Content_Types].xml", "<Types/>"),
                ("xl/workbook.xml", "<workbook/>"),
            ] {
                writer
                    .start_file(name, zip::write::SimpleFileOptions::default())
                    .unwrap();
                writer.write_all(xml.as_bytes()).unwrap();
            }
            writer.finish().unwrap().into_inner()
        };
        let artifact = store.stage_excel(&bytes).unwrap();
        let item = db.submit(OWNER, call("candidate", &[6; 32])).unwrap();
        let key = reference(&item);
        let prepared = db
            .prepare_local(OWNER, key, fence(&item, item.last_seq), 405)
            .unwrap();
        assert!(matches!(
            db.bind_local_excel(
                OWNER,
                key,
                fence(&item, prepared.last_seq),
                &prepared.operation,
                &store,
                artifact,
                407
            ),
            Err(JournalError::Stale)
        ));
        let claimed = db
            .claim_local(
                OWNER,
                key,
                fence(&item, prepared.last_seq),
                &prepared.operation,
                410,
            )
            .unwrap();
        assert!(db
            .read_local_excel(OWNER, key, &claimed.operation, &store)
            .unwrap()
            .is_none());
        let seq = db
            .bind_local_excel(
                OWNER,
                key,
                fence(&item, claimed.last_seq),
                &claimed.operation,
                &store,
                artifact,
                415,
            )
            .unwrap();
        let other = store.stage_excel(&bytes).unwrap();
        assert!(matches!(
            db.bind_local_excel(
                OWNER,
                key,
                fence(&item, seq),
                &claimed.operation,
                &store,
                other,
                417
            ),
            Err(JournalError::Stale)
        ));
        drop(db);
        let db = TaskJournal::open(&path).unwrap();
        assert_eq!(
            db.observe_dispatch(OWNER, key).unwrap(),
            DispatchObserved::CandidateBound {
                operation: claimed.operation.clone()
            }
        );
        assert_eq!(
            db.read_local_excel(OWNER, key, &claimed.operation, &store)
                .unwrap(),
            Some(bytes)
        );
        assert!(db
            .read_local_excel(OWNER, key, "other", &store)
            .unwrap()
            .is_none());
        assert!(matches!(
            db.read_local_excel(
                Scope {
                    source: "wrong",
                    ..OWNER
                },
                key,
                &claimed.operation,
                &store
            ),
            Err(JournalError::NotFound)
        ));
        assert_eq!(db.get(OWNER, key).unwrap().unwrap().state, "running");
    }

    #[test]
    fn simultaneous_connections_converge_to_one_submission_and_event() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite3");
        let reader = TaskJournal::open(&path).unwrap();
        let gate = Arc::new(Barrier::new(2));
        let jobs: Vec<_> = (0..2)
            .map(|_| {
                let (gate, path) = (gate.clone(), path.clone());
                std::thread::spawn(move || {
                    let mut db = TaskJournal::open(&path).unwrap();
                    gate.wait();
                    db.submit(OWNER, call("repeat", &[6; 32])).unwrap()
                })
            })
            .collect();
        let rows = jobs
            .into_iter()
            .map(|job| job.join().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(rows[0], rows[1]);
        assert_eq!(
            reader
                .0
                .query_row("SELECT count(*) FROM tasks", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            reader
                .0
                .query_row("SELECT count(*) FROM task_events", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn failed_event_insertion_does_not_leave_a_submission() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite3");
        let mut db = TaskJournal::open(&path).unwrap();
        db.0.execute_batch(
            "CREATE TEMP TRIGGER fail_event BEFORE INSERT ON task_events
             BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
        )
        .unwrap();
        assert!(matches!(
            db.submit(OWNER, call("key", &[4; 32])),
            Err(JournalError::Storage(_))
        ));
        assert!(db.get_by_key(OWNER, "key").unwrap().is_none());
        db.0.execute_batch("DROP TRIGGER fail_event").unwrap();
        assert!(db.submit(OWNER, call("key", &[4; 32])).is_ok());
    }

    #[test]
    fn rejects_unrelated_and_future_schema_without_mutating_them() {
        let dir = tempfile::tempdir().unwrap();
        let unrelated = dir.path().join("other.db");
        let other = Connection::open(&unrelated).unwrap();
        other
            .execute_batch("CREATE TABLE other(id INTEGER); INSERT INTO other VALUES (42);")
            .unwrap();
        assert!(matches!(
            TaskJournal::open(&unrelated),
            Err(JournalError::Incompatible)
        ));
        assert_eq!(
            other
                .query_row("SELECT id FROM other", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            42
        );
        let future = dir.path().join("future.db");
        let unknown = Connection::open(&future).unwrap();
        unknown
            .pragma_update(None, "application_id", APPLICATION_ID)
            .unwrap();
        unknown
            .pragma_update(None, "user_version", SCHEMA_VERSION + 1)
            .unwrap();
        assert!(matches!(
            TaskJournal::open(&future),
            Err(JournalError::Incompatible)
        ));
        assert_eq!(
            unknown
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            SCHEMA_VERSION + 1
        );
    }

    #[test]
    fn missing_event_marks_replay_inconsistent_without_requeue_or_self_repair() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite3");
        let mut db = TaskJournal::open(&path).unwrap();
        db.submit(OWNER, call("key", &[4; 32])).unwrap();
        db.0.execute("DELETE FROM task_events", []).unwrap();
        drop(db);
        let mut reopened = TaskJournal::open(&path).unwrap();
        assert!(matches!(
            reopened.get_by_key(OWNER, "key"),
            Err(JournalError::Inconsistent)
        ));
        assert!(matches!(
            reopened.submit(OWNER, call("key", &[4; 32])),
            Err(JournalError::Inconsistent)
        ));
        assert!(matches!(
            reopened.submit(OWNER, call("new", &[4; 32])),
            Err(JournalError::ThreadBusy)
        ));
        assert_eq!(
            reopened
                .0
                .query_row("SELECT count(*) FROM task_events", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn bundled_sqlite_supports_fts5_trigram_without_an_external_service() {
        let sqlite = Connection::open_in_memory().unwrap();
        sqlite
            .execute_batch(
                "CREATE VIRTUAL TABLE probe USING fts5(evidence, tokenize='trigram');
            INSERT INTO probe VALUES ('配乐收尾检查');",
            )
            .unwrap();
        assert_eq!(
            sqlite
                .query_row(
                    "SELECT count(*) FROM probe WHERE probe MATCH ?1",
                    ["收尾检查"],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
    }
}
