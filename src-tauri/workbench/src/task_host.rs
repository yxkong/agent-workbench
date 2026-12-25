//! Shared WB-66 assembly for the local desktop and its CLI. No site identity is accepted.
use crate::task_artifacts::PrivateArtifacts;
use crate::task_ipc::{self, LocalListener, LocalSubject};
use crate::task_store::{
    Admission, ControlRecord, DispatchObserved, ExcelDelta, Fence, FrozenBinding, JournalError,
    LocalDispatch, LocalOrigin, Locator, Scope, Submitted, TaskJournal,
};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, Webview};

pub mod control_window;

const MAX_CLI_REQUEST: u64 = 128 * 1024;
const SOURCE: &str = "local:workbench";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    version: u8,
    operation: String,
    input: Value,
}

pub(crate) struct WB66 {
    subject: LocalSubject,
    journal: Mutex<TaskJournal>,
    artifacts: PrivateArtifacts,
    heartbeat: Mutex<Option<Instant>>,
    views: Mutex<control_window::Grants>,
    issued_reviews: Mutex<HashMap<uuid::Uuid, IssuedReview>>,
}
struct IssuedReview {
    issued: Instant,
    task: Submitted,
    original: ExcelReference,
    call: crate::models::tools::Call,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Address {
    source_id: String,
    #[serde(default)]
    thread_id: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    client_request_id: Option<String>,
}

impl Address {
    fn reference(&self) -> Option<Locator<'_>> {
        match (&self.thread_id, &self.task_id, &self.client_request_id) {
            (Some(thread), Some(task), None) if valid_id(thread) && valid_id(task) => {
                Some(Locator { thread, task })
            }
            _ => None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    source_id: Option<String>,
    thread_id: Option<String>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reconcile {
    source_id: String,
    thread_id: String,
    task_id: String,
    operation_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Events {
    source_id: String,
    thread_id: String,
    task_id: String,
    after_seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopControl {
    source_id: String,
    thread_id: String,
    task_id: String,
    attempt_id: String,
    client_request_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExcelRevision {
    source_id: String,
    thread_id: String,
    task_id: String,
    attempt_id: String,
    client_request_id: String,
    expected_revision: i64,
    delta: ExcelRevisionDelta,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum ExcelRevisionDelta {
    Title(ExcelTitleDelta),
    Scope(ExcelRowsDelta),
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExcelTitleDelta {
    output_title: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExcelRowsDelta {
    max_rows: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExcelResume {
    source_id: String,
    thread_id: String,
    task_id: String,
    attempt_id: String,
    client_request_id: String,
    expected_revision: i64,
}

fn control_value(record: ControlRecord) -> Value {
    match record {
        ControlRecord::Applied {
            attempt,
            revision,
            seq,
        } => json!({"status":"applied","attemptId":attempt,"goalRevision":revision,"lastSeq":seq}),
        ControlRecord::Rejected(reason) => json!({"status":"rejected","reason":reason}),
        // The legacy endpoint cannot negotiate or expose journal-only revision states.
        ControlRecord::Accepted { .. } | ControlRecord::Unknown => json!({"status":"unknown"}),
    }
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 256 && !id.contains('\0')
}

fn invalid() -> Value {
    error("invalid", "任务查询参数无效")
}

fn success(value: Value) -> Value {
    json!({ "ok": true, "value": value })
}

fn query_error(error_kind: JournalError) -> Value {
    match error_kind {
        JournalError::Invalid => invalid(),
        JournalError::Expired => error("expired", "记录范围已变化，请重新查询"),
        JournalError::NotFound => missing(),
        JournalError::Unsupported => error("unsupported", "该任务未开放本机停止控制"),
        JournalError::KeyConflict | JournalError::ThreadBusy => {
            error("conflict", "请求键或会话与已登记的任务冲突")
        }
        JournalError::Stale => error("outcome_unknown", "任务执行检查点已变化，不能重做"),
        _ => unavailable(),
    }
}

fn missing() -> Value {
    error("not_found", "任务不存在或不可见")
}

fn summary(item: &Submitted) -> Value {
    let mut data = json!({
        "sourceId": SOURCE,
        "threadId": item.thread,
        "taskId": item.task,
        "clientRequestId": item.key,
        "createdAtMs": item.created_at_ms,
        "origin": item.origin,
        "state": item.state,
    });
    let title = item.request["parameters"]["title"].as_str();
    let parent = item.request["target"]["afterTaskId"].as_str();
    let max_rows = item.request["parameters"]["maxRows"].as_u64();
    if title.is_some() || parent.is_some() || max_rows.is_some() {
        let mut presentation = json!({});
        if let Some(title) = title {
            presentation["title"] = json!(title);
        }
        if let Some(max_rows) = max_rows {
            presentation["maxRows"] = json!(max_rows);
        }
        if let Some(parent) = parent {
            presentation["revisionOf"] =
                json!({"sourceId":SOURCE,"threadId":item.thread,"taskId":parent});
        }
        data["presentation"] = presentation;
    }
    data
}

fn detail(item: &Submitted) -> Value {
    // Read projections are subordinate to the supported, validated submission shape.
    // No private binding, app data path or frozen policy details leave the host.
    let Some((capability, version, text)) = item.request["capabilityId"]
        .as_str()
        .zip(item.request["version"].as_str())
        .zip(item.request["text"].as_str())
        .map(|((capability, version), text)| (capability, version, text))
    else {
        return unavailable();
    };
    let mut detail = summary(item);
    let Some(fields) = detail.as_object_mut() else {
        return unavailable();
    };
    fields.extend([
        ("attemptId".into(), json!(item.attempt)),
        ("lastSeq".into(), json!(item.last_seq)),
        ("goalRevision".into(), json!(item.goal_revision)),
        (
            "selection".into(),
            json!({"capabilityId":capability,"version":version}),
        ),
        ("input".into(), json!({"text":text})),
        ("steps".into(), json!([])),
        ("artifacts".into(), json!([])),
        ("receipts".into(), json!([])),
        ("actions".into(), json!([])),
    ]);
    success(detail)
}

fn unavailable() -> Value {
    error("unavailable", "本机工作台任务宿主不可用")
}

fn error(code: &str, message: &str) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

impl WB66 {
    pub(crate) fn claim_codex_chat(
        &self,
        conversation: &str,
        request: &str,
        ephemeral: bool,
        fork_conversation: Option<&str>,
        fork_turn: Option<&str>,
        model_digest: [u8; 32],
    ) -> Result<crate::models::executors::codex_native::ChatLease, String> {
        let mut lease = crate::models::executors::codex_native::ChatLease {
            conversation: conversation.into(),
            request: request.into(),
            ephemeral,
            home: None,
            previous: None,
            fork_from: None,
        };
        if uuid::Uuid::parse_str(conversation).is_err() || uuid::Uuid::parse_str(request).is_err() {
            return Err("无效的 Codex 原生会话".into());
        }
        if ephemeral {
            if fork_conversation.is_some() || fork_turn.is_some() {
                return Err("临时聊天不能分叉持久原生会话".into());
            }
            return Ok(lease);
        }
        if fork_conversation.is_some() != fork_turn.is_some() {
            return Err("原生分叉来源不完整".into());
        }
        if let (Some(source_conversation), Some(source_turn)) = (fork_conversation, fork_turn) {
            lease.fork_from = Some(
                self.journal
                    .lock()
                    .map_err(|_| "任务存储不可用")?
                    .confirmed_codex_chat_turn(
                        &self.subject.id(),
                        source_conversation,
                        source_turn,
                        model_digest,
                    )
                    .map_err(|_| "分叉来源不是本账号已确认的原生轮次")?,
            );
        }
        use std::os::unix::fs::DirBuilderExt;
        let root = self.artifacts.root().join("codex-native-v1");
        match std::fs::DirBuilder::new().mode(0o700).create(&root) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err("无法建立 Codex 原生私有目录".into()),
        }
        let home = root.join(conversation);
        match std::fs::DirBuilder::new().mode(0o700).create(&home) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err("无法建立 Codex 原生会话目录".into()),
        }
        if std::fs::symlink_metadata(&home)
            .map(|entry| {
                use std::os::unix::fs::PermissionsExt;
                !entry.is_dir() || entry.permissions().mode() & 0o077 != 0
            })
            .unwrap_or(true)
        {
            return Err("Codex 原生会话目录权限不安全".into());
        }
        lease.home = Some(home);
        let subject = self.subject.id();
        let previous = self
            .journal
            .lock()
            .map_err(|_| "任务存储不可用")?
            .claim_codex_chat(&subject, &lease, model_digest)
            .map_err(|_| "该轮已派发或原状态未知；只允许回查原任务")?;
        lease.previous = previous;
        Ok(lease)
    }

    pub(crate) fn complete_codex_chat(
        &self,
        lease: &crate::models::executors::codex_native::ChatLease,
        checked: &crate::models::executors::codex_native::CheckedCompletion,
    ) -> Result<(), String> {
        if lease.ephemeral {
            return Ok(());
        }
        let subject = self.subject.id();
        self.journal
            .lock()
            .map_err(|_| "任务存储不可用")?
            .complete_codex_chat(&subject, lease, checked)
            .map_err(|_| "Codex 正文已核对，但宿主未能保存回执；只允许回查原任务".to_string())
    }

    pub(crate) fn fail_codex_chat(
        &self,
        lease: &crate::models::executors::codex_native::ChatLease,
    ) -> Result<(), String> {
        if lease.ephemeral {
            return Ok(());
        }
        let subject = self.subject.id();
        self.journal
            .lock()
            .map_err(|_| "任务存储不可用")?
            .fail_codex_chat(&subject, lease)
            .map_err(|_| "Codex 原生结果未知；未能关闭原轮次记录".to_string())
    }

    // Explicit history search only. Context is pinned to an owned selected task.
    // Build an ephemeral candidate index from visible titles; re-read exact
    // source and capability revision before returning any task reference.
    fn memory_task_recall(&self, input: Value) -> Value {
        use crate::task_store::memory::{fact_terms, FactIndex, FactRef, FactScope};
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Recall {
            source_id: String,
            thread_id: String,
            task_id: String,
            words: String,
        }
        let Ok(input) = serde_json::from_value::<Recall>(input) else {
            return invalid();
        };
        if input.source_id != SOURCE
            || !valid_id(&input.thread_id)
            || !valid_id(&input.task_id)
            || input.words.trim().is_empty()
            || input.words.len() > 256
        {
            return invalid();
        }
        let principal = self.subject.id();
        let owner = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let Ok(journal) = self.journal.lock() else {
            return unavailable();
        };
        let original = match journal.get(
            owner,
            Locator {
                thread: &input.thread_id,
                task: &input.task_id,
            },
        ) {
            Ok(Some(item)) => item,
            Ok(None) => return missing(),
            Err(error) => return query_error(error),
        };
        let scope = FactScope {
            subject: principal.clone(),
            source: SOURCE.into(),
            project: original.thread.clone(),
            generation: original.auth_generation,
        };
        let same_skill = |item: &Submitted| {
            item.request["capabilityId"] == original.request["capabilityId"]
                && item.request["version"] == original.request["version"]
                && item.auth_generation == original.auth_generation
        };
        let Ok(mut index) = FactIndex::new(scope.clone()) else {
            return error("unavailable", "任务经历索引不可用，仍可按原编号查询。");
        };
        let (candidates, more) = match journal.list(owner, Some(&original.thread), None) {
            Ok(page) => page,
            Err(error) => return query_error(error),
        };
        for item in candidates.into_iter().filter(same_skill) {
            let Some(title) = item.request["parameters"]["title"].as_str() else {
                continue;
            };
            let terms = fact_terms(title);
            if !terms.is_empty()
                && index
                    .put(
                        &scope,
                        &FactRef {
                            id: item.task,
                            terms,
                        },
                    )
                    .is_err()
            {
                return unavailable();
            }
        }
        let results = index.recall(&scope, &fact_terms(&input.words), |id| {
            let item = journal
                .get(
                    owner,
                    Locator {
                        thread: &original.thread,
                        task: id,
                    },
                )
                .ok()
                .flatten()?;
            if same_skill(&item) {
                Some(summary(&item).to_string())
            } else {
                None
            }
        });
        match results {
            Ok(hits) => success(json!({"items":hits.into_iter()
                .filter_map(|(_,value)|serde_json::from_str::<Value>(&value).ok()).collect::<Vec<_>>(),
                "limited":more.is_some()})),
            Err(error) => query_error(error),
        }
    }

    fn personal_office_memory(&self, operation: &str, mut input: Value, project_id: &str) -> Value {
        use crate::task_store::memory::{OfficeMemory, PreferenceScope, SavePreference};
        let Some(format) = input.as_object_mut().and_then(|item| item.remove("format")) else {
            return invalid();
        };
        let Ok(kind) = serde_json::from_value::<OfficeMemory>(format.clone()) else {
            return invalid();
        };
        let Ok(workflow) = serde_json::from_str::<Value>(kind.manifest()) else {
            return unavailable();
        };
        let (Some(skill), Some(version)) = (workflow["id"].as_str(), workflow["version"].as_str())
        else {
            return unavailable();
        };
        let principal = self.subject.id();
        let scope = PreferenceScope {
            owner: Scope {
                subject: &principal,
                source: SOURCE,
            },
            project: project_id,
            skill_version: version,
            skill,
            kind,
        };
        let Ok(mut journal) = self.journal.lock() else {
            return unavailable();
        };
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Save {
            intent: String,
            reuse_layout: bool,
            approved: bool,
            id: Option<String>,
            revision: Option<i64>,
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Remove {
            id: String,
            revision: i64,
        }
        let scope_name = if project_id.is_empty() {
            "personal"
        } else {
            "project"
        };
        let format_result = |id: String, revision: i64, reuse_layout: bool| {
            json!({
                "id": id, "revision":revision, "reuseLayout":reuse_layout, "scope":scope_name,
                "format":format,"provenance":"本人在本机确认"
            })
        };
        match operation {
            "memoryTemplateRead" => {
                if !input.as_object().is_some_and(|value| value.is_empty()) {
                    return invalid();
                }
                match journal.read_office_preference(scope, now()) {
                    Ok(preference) => success(
                        preference
                            .map(|p| format_result(p.id, p.revision, p.reuse_layout))
                            .unwrap_or(Value::Null),
                    ),
                    Err(err) => query_error(err),
                }
            }
            "memoryTemplateSave" => {
                let Ok(request) = serde_json::from_value::<Save>(input) else {
                    return invalid();
                };
                let checked = now();
                let result = match (&request.id, request.revision) {
                    (None, None) => journal.save_office_preference(
                        scope,
                        request.approved,
                        &request.intent,
                        request.reuse_layout,
                        checked,
                        checked.saturating_add(365 * 86_400_000),
                    ),
                    (Some(id), Some(revision)) if valid_id(id) => journal
                        .amend_office_preference(
                            scope,
                            id,
                            revision,
                            request.approved,
                            request.reuse_layout,
                            checked,
                        )
                        .map(|revision| SavePreference::Current {
                            id: id.clone(),
                            revision,
                        }),
                    _ => return invalid(),
                };
                match result {
                    Ok(SavePreference::Current { id, revision }) => {
                        success(format_result(id, revision, request.reuse_layout))
                    }
                    Ok(SavePreference::Deleted) => {
                        error("expired", "偏好已撤回，旧保存请求不恢复记录")
                    }
                    Err(err) => query_error(err),
                }
            }
            "memoryTemplateDelete" => {
                let Ok(request) = serde_json::from_value::<Remove>(input) else {
                    return invalid();
                };
                if !valid_id(&request.id) {
                    return invalid();
                }
                match journal.delete_office_preference(scope, &request.id, request.revision) {
                    Ok(()) => success(Value::Null),
                    Err(err) => query_error(err),
                }
            }
            _ => invalid(),
        }
    }

    /// Begin only a dedicated, expressly authorized readback from an existing
    /// native task. The submitted key cannot be used to repeat a model call.
    fn admit_excel_review(
        &self,
        user_confirmed: bool,
        request_key: &str,
        original: &ExcelReference,
        model: crate::task_store::FrozenModel,
    ) -> Result<Submitted, String> {
        if !user_confirmed
            || !valid_id(request_key)
            || original.source_id != SOURCE
            || !valid_id(&original.thread_id)
            || !valid_id(&original.task_id)
        {
            return Err("请确认由所选模型选择本机核验动作；不会发送工作簿内容".into());
        }
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let mut journal = self.journal.lock().map_err(|_| "任务暂不可用")?;
        let already = journal
            .get_by_key(scope, request_key)
            .map_err(|_| "无法确认原请求")?;
        if already.is_some() {
            return Err("原请求已登记；请从任务记录查原单，不会重复发模型请求".into());
        }
        let artifact = journal
            .delivered_excel(
                scope,
                Locator {
                    thread: &original.thread_id,
                    task: &original.task_id,
                },
            )
            .map_err(|_| "无法核对原任务")?
            .filter(|(_, artifact)| {
                artifact.id.to_string() == original.artifact_id
                    && hex(&artifact.sha256) == original.sha256
            })
            .ok_or("原任务没有可核验的同版工作簿")?
            .1;
        self.artifacts
            .read_excel(artifact)
            .map_err(|_| "原件无法读取，未开始核验")?;
        let binding = FrozenBinding {
            engine: "workbench".into(),
            capability_digest: Sha256::digest(REVIEW_EXCEL.as_bytes()).into(),
            policy_digest: Sha256::digest(b"wb75:v1:verify-excel:opaque-ref-only:no-file-contents")
                .into(),
            model: Some(model),
            skill: Some(crate::task_store::FrozenSkill {
                action: REVIEW_EXCEL.into(),
                version: VERSION.into(),
                inputs_digest: excel_reference_digest(original)?,
                parameters_digest: Sha256::digest(b"{}").into(),
            }),
            ..excel_binding().clone()
        };
        journal
            .submit(
                scope,
                Admission {
                    key: request_key,
                    origin: LocalOrigin::Desktop,
                    request: json!({"capabilityId":REVIEW_EXCEL,"version":VERSION,
                "text":"核验原版 Excel 完整性","parameters":{"title":"核验原版 Excel"},
                "target":{"newThread":true},"artifactRefs":[original]}),
                    thread: &uuid::Uuid::new_v4().to_string(),
                    after_task: None,
                    binding: &binding,
                    auth_generation: 1,
                    created_at_ms: now(),
                },
            )
            .map_err(|_| "无法登记新的原件核验任务".to_string())
    }

    fn excel_review_dispatch_check(
        self: &Arc<Self>,
        task: &Submitted,
        pinned: &FrozenBinding,
        original: &ExcelReference,
    ) -> Box<dyn Fn() -> Result<(), String> + Send + Sync> {
        let host = Arc::clone(self);
        let principal = self.subject.id();
        let thread = task.thread.clone();
        let task_id = task.task.clone();
        let attempt = task.attempt.clone();
        let pinned = pinned.clone();
        let original = original.clone();
        let (goal_revision, auth_generation, last_seq) =
            (task.goal_revision, task.auth_generation, task.last_seq);
        Box::new(move || {
            if LocalSubject::current() != host.subject {
                return Err("本机身份变化，未请求模型".into());
            }
            let journal = host.journal.lock().map_err(|_| "任务暂不可用")?;
            let scope = Scope {
                subject: &principal,
                source: SOURCE,
            };
            let original = journal
                .delivered_excel(
                    scope,
                    Locator {
                        thread: &original.thread_id,
                        task: &original.task_id,
                    },
                )
                .map_err(|_| "无法重新读取原件授权")?
                .filter(|(_, artifact)| {
                    artifact.id.to_string() == original.artifact_id
                        && hex(&artifact.sha256) == original.sha256
                })
                .ok_or("原始工作簿已不可用或摘要不符")?
                .1;
            host.artifacts
                .read_excel(original)
                .map_err(|_| "原始工作簿未通过读取")?;
            journal
                .checked_skill_binding(
                    scope,
                    Locator {
                        thread: &thread,
                        task: &task_id,
                    },
                    Fence {
                        attempt: &attempt,
                        goal_revision,
                        auth_generation,
                        last_seq,
                    },
                    &pinned,
                )
                .map(|_| ())
                .map_err(|_| "许可已变化，未请求模型".into())
        })
    }

    /// Verify the user's selected original before producing any model
    /// declaration. Only fixed guidance and one opaque artifact ID need leave
    /// this boundary; neither workbook bytes nor its title enter the request.
    fn eligible_excel_review(
        &self,
        task: &Submitted,
        pinned: &FrozenBinding,
        original: &ExcelReference,
    ) -> Result<crate::models::tools::SkillWire, String> {
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let journal = self.journal.lock().map_err(|_| "任务暂不可用")?;
        let skill = journal
            .checked_skill_binding(
                scope,
                reference(task),
                Fence {
                    attempt: &task.attempt,
                    goal_revision: task.goal_revision,
                    auth_generation: task.auth_generation,
                    last_seq: task.last_seq,
                },
                pinned,
            )
            .map_err(|_| "许可已变化，未发送模型请求")?;
        if original.source_id != SOURCE
            || skill.action != REVIEW_EXCEL
            || skill.version != VERSION
            || skill.inputs_digest != excel_reference_digest(original)?
            || skill.parameters_digest != Sha256::digest(b"{}").as_slice()
        {
            return Err("技能、原件或参数不在本轮许可范围内".into());
        }
        let artifact = journal
            .delivered_excel(
                scope,
                Locator {
                    thread: &original.thread_id,
                    task: &original.task_id,
                },
            )
            .map_err(|_| "无法读取原件记录")?
            .filter(|(_, artifact)| {
                artifact.id.to_string() == original.artifact_id
                    && hex(&artifact.sha256) == original.sha256
            })
            .ok_or("原始工作簿已不可用或摘要不符")?
            .1;
        self.artifacts
            .read_excel(artifact)
            .map_err(|_| "原始工作簿未通过读取，未发送模型请求")?;
        crate::models::tools::SkillWire::new(
            REVIEW_EXCEL.into(),
            vec![original.artifact_id.clone()],
            json!({}),
        )
        .map_err(str::to_string)
    }

    fn call(&self, subject: LocalSubject, origin: LocalOrigin, request: Value) -> Value {
        if subject != self.subject {
            return error("denied", "任务入口无权访问本机主体");
        }
        let Ok(query) = serde_json::from_value::<Query>(request) else {
            return error("invalid", "任务请求参数无效");
        };
        if query.version != 1 {
            return error("unsupported", "任务宿主不支持该协议版本");
        }
        match query.operation.as_str() {
            "memoryTaskRecall" if origin == LocalOrigin::Desktop => {
                self.memory_task_recall(query.input)
            }
            "memoryTemplateRead" | "memoryTemplateSave" | "memoryTemplateDelete"
                if origin == LocalOrigin::Desktop =>
            {
                self.personal_office_memory(&query.operation, query.input, "")
            }
            "applyExcelReview" if origin == LocalOrigin::Desktop => {
                let Some(ticket) = query
                    .input
                    .as_str()
                    .and_then(|id| uuid::Uuid::parse_str(id).ok())
                else {
                    return invalid();
                };
                let issued = self
                    .issued_reviews
                    .lock()
                    .ok()
                    .and_then(|mut entries| entries.remove(&ticket));
                let Some(issued) =
                    issued.filter(|item| item.issued.elapsed() < Duration::from_secs(90))
                else {
                    return error("denied", "原件核验许可已用或失效，请回查原任务");
                };
                match self.execute_excel_review(
                    &issued.task,
                    &issued.task.binding,
                    &issued.original,
                    &issued.call,
                ) {
                    Ok(report) => success(json!({"report":report,"taskId":issued.task.task})),
                    Err(message) => error("denied", &message),
                }
            }
            "capabilities" if query.input.as_object().is_some_and(|v| v.is_empty()) => {
                let items = if self.excel_ready() {
                    let mut capability = json!({
                        "sourceId":SOURCE,"capabilityId":EXCEL,"version":VERSION,"label":"从表格创建 Excel",
                        "inputSchema":"workbench/excel-table/1","outputSchema":"workbench/xlsx/1","effects":["write"]
                    });
                    if origin == LocalOrigin::Desktop {
                        capability["revisionControl"] = json!(1);
                    }
                    vec![capability]
                } else {
                    vec![]
                };
                success(json!({"items":items}))
            }
            "capabilities" => error("invalid", "能力查询参数无效"),
            "submit" => self.submit_excel(query.input, origin),
            "cancel" => self.cancel_local(query.input),
            "steer" if origin == LocalOrigin::Desktop => self.revise_excel(query.input),
            "resume" if origin == LocalOrigin::Desktop => self.resume_excel(query.input),
            "get" | "list" | "events" | "reconcile" | "controlStatus" => {
                self.read(&query.operation, query.input)
            }
            _ => error("unsupported", "本机工作台尚未开放该任务操作"),
        }
    }
    fn revise_excel(&self, input: Value) -> Value {
        let Ok(input) = serde_json::from_value::<ExcelRevision>(input) else {
            return invalid();
        };
        if input.source_id != SOURCE {
            return missing();
        }
        if ![
            &input.thread_id,
            &input.task_id,
            &input.attempt_id,
            &input.client_request_id,
        ]
        .into_iter()
        .all(|id| valid_id(id))
        {
            return invalid();
        }
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let Ok(mut journal) = self.journal.lock() else {
            return unavailable();
        };
        let delta = match &input.delta {
            ExcelRevisionDelta::Title(change) => ExcelDelta::Title(&change.output_title),
            ExcelRevisionDelta::Scope(change) => ExcelDelta::MaxRows(change.max_rows),
        };
        match journal.revise_queued_excel(
            scope,
            Locator {
                thread: &input.thread_id,
                task: &input.task_id,
            },
            &input.attempt_id,
            &input.client_request_id,
            input.expected_revision,
            delta,
            now(),
        ) {
            Ok((ControlRecord::Applied { .. }, task)) => self.detail(&journal, scope, &task),
            Ok(_) => error(
                "conflict",
                "任务已变更或开始处理。这次没有更正，不能自动套用。",
            ),
            Err(e) => query_error(e),
        }
    }
    fn resume_excel(&self, input: Value) -> Value {
        let Ok(input) = serde_json::from_value::<ExcelResume>(input) else {
            return invalid();
        };
        if input.source_id != SOURCE {
            return missing();
        }
        if input.expected_revision < 1
            || ![
                &input.thread_id,
                &input.task_id,
                &input.attempt_id,
                &input.client_request_id,
            ]
            .into_iter()
            .all(|id| valid_id(id))
        {
            return invalid();
        }
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let Ok(mut journal) = self.journal.lock() else {
            return unavailable();
        };
        match journal.resume_unclaimed_excel(
            scope,
            Locator {
                thread: &input.thread_id,
                task: &input.task_id,
            },
            &input.attempt_id,
            &input.client_request_id,
            input.expected_revision,
            now(),
        ) {
            Ok((ControlRecord::Applied { .. }, task)) => self.detail(&journal, scope, &task),
            Ok(_) => error("conflict", "不能继续：原任务或范围已改变，请先核对原任务。"),
            Err(e) => query_error(e),
        }
    }
    fn cancel_local(&self, input: Value) -> Value {
        let Ok(input) = serde_json::from_value::<StopControl>(input) else {
            return invalid();
        };
        if input.source_id != SOURCE {
            return missing();
        }
        if !valid_id(&input.thread_id)
            || !valid_id(&input.task_id)
            || !valid_id(&input.attempt_id)
            || !valid_id(&input.client_request_id)
        {
            return invalid();
        }
        let Ok(mut journal) = self.journal.lock() else {
            return unavailable();
        };
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let reference = Locator {
            thread: &input.thread_id,
            task: &input.task_id,
        };
        match journal.stop_local(
            scope,
            reference,
            &input.attempt_id,
            &input.client_request_id,
            now(),
        ) {
            Ok((ControlRecord::Applied { .. }, item)) => self.detail(&journal, scope, &item),
            Ok((ControlRecord::Rejected(reason), _)) => error(
                "conflict",
                match reason {
                    "attempt_changed" => "尝试已变化，请重新读取任务",
                    "dispatch_claimed" => "任务已领取，不能确认停止；可继续查看原任务",
                    _ => "该任务已结束或当前不能停止",
                },
            ),
            Ok(_) => unavailable(),
            Err(e) => query_error(e),
        }
    }
    fn read(&self, operation: &str, input: Value) -> Value {
        let Ok(db) = self.journal.lock() else {
            return unavailable();
        };
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        match operation {
            "get" => {
                let Ok(address) = serde_json::from_value::<Address>(input) else {
                    return invalid();
                };
                if address.source_id != SOURCE {
                    return missing();
                }
                let found = match (
                    &address.thread_id,
                    &address.task_id,
                    &address.client_request_id,
                ) {
                    (None, None, Some(key)) if valid_id(key) => db.get_by_key(scope, key),
                    _ => match address.reference() {
                        Some(reference) => db.get(scope, reference),
                        None => return invalid(),
                    },
                };
                match found {
                    Ok(Some(item)) => self.detail(&db, scope, &item),
                    Ok(None) => missing(),
                    Err(e) => query_error(e),
                }
            }
            "controlStatus" => {
                let Ok(address) = serde_json::from_value::<Address>(input) else {
                    return invalid();
                };
                if address.source_id != SOURCE {
                    return missing();
                }
                let (Some(thread), Some(task), Some(key)) = (
                    &address.thread_id,
                    &address.task_id,
                    &address.client_request_id,
                ) else {
                    return invalid();
                };
                if !valid_id(thread) || !valid_id(task) || !valid_id(key) {
                    return invalid();
                }
                match db.control_status(scope, Locator { thread, task }, key) {
                    Ok(record) => success(control_value(record)),
                    Err(e) => query_error(e),
                }
            }
            "reconcile" => {
                let Ok(input) = serde_json::from_value::<Reconcile>(input) else {
                    return invalid();
                };
                if input.source_id != SOURCE {
                    return missing();
                }
                if !valid_id(&input.thread_id)
                    || !valid_id(&input.task_id)
                    || !valid_id(&input.operation_id)
                {
                    return invalid();
                }
                let reference = Locator {
                    thread: &input.thread_id,
                    task: &input.task_id,
                };
                let item = match db.get(scope, reference) {
                    Ok(Some(item)) => item,
                    Ok(None) => return missing(),
                    Err(e) => return query_error(e),
                };
                if item.state == "outcome_unknown" {
                    return match db.unsettled_local_operation(scope, reference) {
                        Ok(Some(operation)) if operation == input.operation_id => {
                            self.detail(&db, scope, &item)
                        }
                        Ok(_) => missing(),
                        Err(e) => query_error(e),
                    };
                }
                match db.delivered_excel(scope, reference) {
                    Ok(Some((operation, original))) if operation == input.operation_id => {
                        // Verify the immutable original, never start another attempt or
                        // convert an unconfirmed operation into a finished delivery.
                        if self.artifacts.read_excel(original).is_err() {
                            return error("unavailable", "交付记录仍在，但未能重新核对原件");
                        }
                        self.detail(&db, scope, &item)
                    }
                    Ok(_) => missing(),
                    Err(e) => query_error(e),
                }
            }
            "list" => {
                let Ok(list) = serde_json::from_value::<List>(input) else {
                    return invalid();
                };
                if list
                    .source_id
                    .as_deref()
                    .is_some_and(|source| source != SOURCE)
                {
                    return missing();
                }
                if list
                    .thread_id
                    .as_deref()
                    .is_some_and(|thread| list.source_id.is_none() || !valid_id(thread))
                    || list
                        .cursor
                        .as_deref()
                        .is_some_and(|cursor| !valid_id(cursor))
                {
                    return invalid();
                }
                match db.list(scope, list.thread_id.as_deref(), list.cursor.as_deref()) {
                    Ok((items, cursor)) => {
                        let mut page =
                            json!({"items":items.iter().map(summary).collect::<Vec<_>>()});
                        if let Some(cursor) = cursor {
                            page["nextCursor"] = json!(cursor);
                        }
                        success(page)
                    }
                    Err(e) => query_error(e),
                }
            }
            "events" => {
                let Ok(events) = serde_json::from_value::<Events>(input) else {
                    return invalid();
                };
                if events.source_id != SOURCE {
                    return missing();
                }
                if !valid_id(&events.thread_id)
                    || !valid_id(&events.task_id)
                    || events.after_seq < 0
                {
                    return invalid();
                }
                let reference = Locator {
                    thread: &events.thread_id,
                    task: &events.task_id,
                };
                match db.events(scope, reference, events.after_seq) {
                    Ok(Some(page)) => success(json!({
                        "items": page.items.iter().map(|event| json!({
                            "sourceId": SOURCE, "threadId": events.thread_id, "taskId": events.task_id,
                            "attemptId": event.attempt, "seq": event.seq, "atMs": event.at_ms,
                            "kind": "state", "state": event.state,
                        })).collect::<Vec<_>>(),
                        "hasMore": page.has_more
                    })),
                    Ok(None) => missing(),
                    Err(e) => query_error(e),
                }
            }
            _ => invalid(),
        }
    }
}

const EXCEL: &str = "office.excel.table";
const REVIEW_EXCEL: &str = "office.excel.verify-original";
const VERSION: &str = "1";
const MAX_TEXT: usize = 24 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExcelSubmit {
    source_id: String,
    client_request_id: String,
    capability_id: String,
    version: String,
    text: String,
    target: ExcelTarget,
    #[serde(default)]
    artifact_refs: Vec<ExcelReference>,
    #[serde(default)]
    parameters: Option<ExcelParameters>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExcelParameters {
    title: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ExcelTarget {
    New(NewThread),
    Follow(FollowThread),
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewThread {
    new_thread: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FollowThread {
    thread: ThreadAddress,
    after_task_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadAddress {
    source_id: String,
    thread_id: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExcelReference {
    source_id: String,
    thread_id: String,
    task_id: String,
    artifact_id: String,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExcelReviewRequest {
    original: ExcelReference,
    client_request_id: String,
    allow_model: bool,
}

pub(crate) async fn select_excel_review(
    window: &Webview,
    request: ExcelReviewRequest,
    model: crate::task_store::FrozenModel,
    prepare: impl std::future::Future<Output = Result<crate::models::Query, String>>,
) -> Result<crate::models::tools::Reply, String> {
    if !allowed_window(window) {
        return Err("此窗口不能核验本机原件".into());
    }
    let state = window
        .try_state::<Arc<WB66>>()
        .ok_or("本机任务宿主不可用")?;
    let host = Arc::clone(state.inner());
    let task = host.admit_excel_review(
        request.allow_model,
        &request.client_request_id,
        &request.original,
        model,
    )?;
    let wire = host.eligible_excel_review(&task, &task.binding, &request.original)?;
    let check = host.excel_review_dispatch_check(&task, &task.binding, &request.original);
    let reply = crate::models::infer_workbench_step(prepare.await?, wire, check).await?;
    let crate::models::tools::Reply::Tool(call) = reply else {
        return Err("模型未返回受控的单一技能调用，未执行原件核验".into());
    };
    let ticket = uuid::Uuid::new_v4();
    let args = call.args.clone();
    let mut entries = host.issued_reviews.lock().map_err(|_| "核验许可不可用")?;
    entries.retain(|_, value| value.issued.elapsed() < Duration::from_secs(90));
    if entries.len() >= 4 {
        return Err("已有其它核验在等待处理，未执行本轮动作".into());
    }
    entries.insert(
        ticket,
        IssuedReview {
            issued: Instant::now(),
            task,
            original: request.original,
            call,
        },
    );
    Ok(crate::models::tools::Reply::Tool(
        crate::models::tools::Call {
            id: ticket.to_string(),
            args,
        },
    ))
}

fn excel_reference_digest(reference: &ExcelReference) -> Result<[u8; 32], String> {
    let value = serde_json::to_vec(reference).map_err(|_| "原件引用无效")?;
    Ok(Sha256::digest(value).into())
}

impl WB66 {
    /// Only the verified model transport may hand a settled, immutable frame
    /// to this owner. The renderer cannot nominate a digest or mark a result.
    fn execute_excel_review(
        &self,
        task: &Submitted,
        pinned: &FrozenBinding,
        original: &ExcelReference,
        call: &crate::models::tools::Call,
    ) -> Result<String, String> {
        let skill = pinned.skill.as_ref().ok_or("缺少已冻结的技能")?;
        if original.source_id != SOURCE
            || skill.action != REVIEW_EXCEL
            || skill.version != VERSION
            || skill.inputs_digest != excel_reference_digest(original)?
            || skill.parameters_digest != Sha256::digest(b"{}").as_slice()
            || call.args
                != json!({"actionId":REVIEW_EXCEL,"inputRefs":[original.artifact_id],"parameters":{}})
        {
            return Err("技能、原件或参数不在本轮许可范围内".into());
        }
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let address = reference(task);
        let original_fence = Fence {
            attempt: &task.attempt,
            goal_revision: task.goal_revision,
            auth_generation: task.auth_generation,
            last_seq: task.last_seq,
        };
        let mut journal = self.journal.lock().map_err(|_| "任务暂不可用")?;
        let Some((_, artifact)) = journal
            .delivered_excel(
                scope,
                Locator {
                    thread: &original.thread_id,
                    task: &original.task_id,
                },
            )
            .map_err(|_| "无法读取原件记录")?
        else {
            return Err("原始工作簿已不可用".into());
        };
        if artifact.id.to_string() != original.artifact_id
            || hex(&artifact.sha256) != original.sha256
        {
            return Err("原始工作簿摘要不匹配".into());
        }
        let claim = journal
            .claim_skill_operation(scope, address, original_fence, pinned, &call.id, now())
            .map_err(|_| "权限或任务阶段已变化，未运行技能")?;
        drop(journal);
        let bytes = self.artifacts.read_excel(artifact);
        let verified = bytes.is_ok();
        let report = match bytes {
            Ok(bytes) => format!("原版 XLSX 已在本机读取，并与交付版本摘要匹配（{} 字节）。未检查业务内容或修改工作簿。", bytes.len()),
            Err(_) => "原版 XLSX 无法通过本机读取及摘要检查。该版本没有可安全补做的本机修复，未重做、未覆盖原件；请核对原文件后再决定是否另建任务。".into(),
        };
        let digest = Sha256::digest(report.as_bytes()).into();
        let receipt_fence = Fence {
            last_seq: claim.last_seq,
            ..original_fence
        };
        let mut journal = self
            .journal
            .lock()
            .map_err(|_| "任务暂不可用，请回查原操作")?;
        let seq = match journal.confirm_skill_operation(
            scope,
            address,
            receipt_fence,
            pinned,
            &claim.operation,
            digest,
            now(),
        ) {
            Ok(seq) => seq,
            Err(_) => {
                let _ = journal.record_late_skill_result(
                    scope,
                    address,
                    receipt_fence,
                    &claim.operation,
                    digest,
                );
                return Err("技能结果已晚到或当前任务已变化，请回查原操作".into());
            }
        };
        journal
            .finish_skill_receipt(
                scope,
                address,
                Fence {
                    last_seq: seq,
                    ..receipt_fence
                },
                pinned,
                &claim.operation,
                digest,
                verified,
                now(),
            )
            .map_err(|_| "核验已记录，但当前任务不能推进，请回查原操作")?;
        if !verified {
            return Err(report);
        }
        Ok(report)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkerReceipt {
    thread_id: String,
    task_id: String,
    operation_id: String,
    bytes: Option<String>,
}

fn excel_binding() -> &'static FrozenBinding {
    static BINDING: std::sync::OnceLock<FrozenBinding> = std::sync::OnceLock::new();
    BINDING.get_or_init(|| {
        let mut build = Sha256::new();
        build.update(include_bytes!(
            "../../../src/creation/skills/excel/scripts/author.ts"
        ));
        build.update(include_bytes!(
            "../../../src/creation/skills/excel/scripts/generate.mjs"
        ));
        build.update(include_bytes!(
            "../../../src/creation/skills/shared/theme.mjs"
        ));
        build.update(include_bytes!("../../../package-lock.json"));
        FrozenBinding {
            engine: "workbench-local".into(),
            engine_version: env!("CARGO_PKG_VERSION").into(),
            adapter_version: VERSION.into(),
            build_digest: build.finalize().into(),
            capability_digest: Sha256::digest(EXCEL.as_bytes()).into(),
            policy_digest: Sha256::digest(b"v1:local-literal-table:no-egress:qualified-webview")
                .into(),
            model: None,
            skill: None,
        }
    })
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or_default()
}

fn reference(item: &Submitted) -> Locator<'_> {
    Locator {
        thread: &item.thread,
        task: &item.task,
    }
}

fn fence(item: &Submitted, seq: i64) -> Fence<'_> {
    Fence {
        attempt: &item.attempt,
        auth_generation: item.auth_generation,
        goal_revision: item.goal_revision,
        last_seq: seq,
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|v| format!("{v:02x}")).collect()
}

impl WB66 {
    fn excel_ready(&self) -> bool {
        self.heartbeat
            .lock()
            .ok()
            .and_then(|value| *value)
            .is_some_and(|last| last.elapsed() < Duration::from_secs(9))
    }

    fn submit_excel(&self, input: Value, origin: LocalOrigin) -> Value {
        let Ok(input) = serde_json::from_value::<ExcelSubmit>(input) else {
            return invalid();
        };
        if input.source_id != SOURCE {
            return missing();
        }
        if input.capability_id != EXCEL || input.version != VERSION {
            return error("unsupported", "不支持此 Excel 能力版本");
        }
        if !valid_id(&input.client_request_id)
            || input.text.trim().is_empty()
            || input.text.len() > MAX_TEXT
            || input.text.contains('\0')
        {
            return invalid();
        }
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let Ok(mut journal) = self.journal.lock() else {
            return unavailable();
        };
        let existing = match journal.get_by_key(scope, &input.client_request_id) {
            Ok(item) => item,
            Err(failure) => return query_error(failure),
        };
        let (thread, target) = match input.target {
            ExcelTarget::New(new) if new.new_thread && input.artifact_refs.is_empty() => (
                existing
                    .as_ref()
                    .map(|item| item.thread.clone())
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                json!({"newThread": true}),
            ),
            ExcelTarget::Follow(follow) => {
                let Some(base) = input
                    .artifact_refs
                    .first()
                    .filter(|_| input.artifact_refs.len() == 1)
                else {
                    return invalid();
                };
                if follow.thread.source_id != SOURCE
                    || base.source_id != SOURCE
                    || follow.thread.thread_id != base.thread_id
                    || follow.after_task_id != base.task_id
                    || !valid_id(&base.thread_id)
                    || !valid_id(&base.task_id)
                {
                    return invalid();
                }
                if existing.is_none() {
                    let parent = Locator {
                        thread: &base.thread_id,
                        task: &base.task_id,
                    };
                    match journal.delivered_excel(scope, parent) {
                        Ok(Some((_, artifact)))
                            if artifact.id.to_string() == base.artifact_id
                                && hex(&artifact.sha256) == base.sha256 =>
                        {
                            if self.artifacts.read_excel(artifact).is_err() {
                                return unavailable();
                            }
                        }
                        Ok(_) => return missing(),
                        Err(failure) => return query_error(failure),
                    }
                }
                (
                    base.thread_id.clone(),
                    json!({"thread":{"sourceId": SOURCE,"threadId":base.thread_id},"afterTaskId":base.task_id}),
                )
            }
            _ => return invalid(),
        };
        if existing.is_none() && !self.excel_ready() {
            return unavailable();
        }
        let mut frozen = json!({
            "capabilityId": EXCEL, "version": VERSION, "text": input.text,
            "target": target, "artifactRefs": input.artifact_refs
        });
        if let Some(parameters) = input.parameters {
            let title = parameters.title.trim();
            if title.is_empty() || title.chars().count() > 80 || title.chars().any(char::is_control)
            {
                return error("invalid", "任务名称须为 1 至 80 个字符，不能换行");
            }
            frozen["parameters"] = json!({"title":title});
        }
        match journal.submit_with_local_stop(
            scope,
            Admission {
                key: &input.client_request_id,
                origin,
                after_task: frozen["target"]["afterTaskId"].as_str(),
                request: frozen.clone(),
                thread: &thread,
                binding: excel_binding(),
                auth_generation: 1,
                created_at_ms: now(),
            },
        ) {
            Ok(item) => self.detail(&journal, scope, &item),
            Err(failure) => query_error(failure),
        }
    }

    fn take_excel(&self) -> Value {
        // Trusted local window heartbeat; the CLI can neither register nor take a grant.
        if let Ok(mut heartbeat) = self.heartbeat.lock() {
            *heartbeat = Some(Instant::now());
        }
        let Ok(mut journal) = self.journal.lock() else {
            return unavailable();
        };
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let job = (|| {
            let Some(item) = journal.next_local(scope)? else {
                return Ok(None);
            };
            if &item.binding != excel_binding() || item.auth_generation != 1 {
                return Err(JournalError::Stale);
            }
            let text = item.request["text"]
                .as_str()
                .ok_or(JournalError::Inconsistent)?;
            let prepared = match journal.observe_dispatch(scope, reference(&item))? {
                DispatchObserved::NotPrepared => journal.prepare_local(
                    scope,
                    reference(&item),
                    fence(&item, item.last_seq),
                    now(),
                )?,
                DispatchObserved::NotClaimed { operation } => LocalDispatch {
                    operation,
                    last_seq: item.last_seq,
                },
                _ => return Err(JournalError::Inconsistent),
            };
            let claimed = journal.claim_local(
                scope,
                reference(&item),
                fence(&item, prepared.last_seq),
                &prepared.operation,
                now(),
            )?;
            Ok(Some(
                json!({"taskId":item.task,"threadId":item.thread,"operationId":claimed.operation,"text":text,
                    "maxRows":item.request["parameters"]["maxRows"].as_u64()}),
            ))
        })();
        match job {
            Ok(grant) => success(json!(grant)),
            Err(failure) => query_error(failure),
        }
    }

    fn close_excel(&self, receipt: WorkerReceipt) -> Value {
        if !valid_id(&receipt.task_id)
            || !valid_id(&receipt.thread_id)
            || !valid_id(&receipt.operation_id)
        {
            return invalid();
        }
        let Ok(mut journal) = self.journal.lock() else {
            return unavailable();
        };
        let principal = self.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let address = Locator {
            thread: &receipt.thread_id,
            task: &receipt.task_id,
        };
        let completed = (|| {
            let item = journal.get(scope, address)?.ok_or(JournalError::NotFound)?;
            if &item.binding != excel_binding() || item.auth_generation != 1 {
                return Err(JournalError::Stale);
            }
            let bytes = receipt
                .bytes
                .map(|body| {
                    if body.len() > 8 * 1024 * 1024 {
                        return Err(JournalError::Invalid);
                    }
                    base64::engine::general_purpose::STANDARD
                        .decode(body)
                        .map_err(|_| JournalError::Invalid)
                })
                .transpose()?;
            let reported = bytes
                .as_ref()
                .map(|data| {
                    if crate::export::document_extension(data).ok() != Some("xlsx") {
                        return Err(JournalError::Invalid);
                    }
                    Ok((Sha256::digest(data).into(), data.len() as i64))
                })
                .transpose()?;
            if journal.preserve_late_local(
                scope,
                address,
                &receipt.operation_id,
                reported,
                now(),
            )? {
                return Ok(());
            }
            if journal.observe_dispatch(scope, address)?
                != (DispatchObserved::NeedsReconciliation {
                    operation: receipt.operation_id.clone(),
                })
            {
                return Err(JournalError::Stale);
            }
            if let Some(bytes) = bytes {
                let artifact = self
                    .artifacts
                    .stage_excel(&bytes)
                    .map_err(JournalError::Artifact)?;
                journal.complete_excel(
                    scope,
                    address,
                    fence(&item, item.last_seq),
                    &receipt.operation_id,
                    &self.artifacts,
                    artifact,
                    now(),
                )?;
            } else {
                journal.fail_local(
                    scope,
                    address,
                    fence(&item, item.last_seq),
                    &receipt.operation_id,
                    now(),
                )?;
            }
            Ok(())
        })();
        match completed {
            Ok(()) => success(Value::Null),
            Err(failure) => query_error(failure),
        }
    }

    fn detail(&self, journal: &TaskJournal, scope: Scope<'_>, item: &Submitted) -> Value {
        let mut data = detail(item);
        if data["ok"] != true {
            return data;
        }
        if let Some(refs) = item.request["artifactRefs"]
            .as_array()
            .filter(|refs| !refs.is_empty())
        {
            data["value"]["input"]["artifactRefs"] = json!(refs);
        }
        if item
            .binding
            .skill
            .as_ref()
            .is_some_and(|skill| skill.action == REVIEW_EXCEL)
        {
            if item.state == "completed" {
                let Ok(Some(operation)) = journal.confirmed_skill_operation(scope, reference(item))
                else {
                    return unavailable();
                };
                data["value"]["receipts"] = json!([{
                    "attemptId":item.attempt,"operationId":operation,"outcome":"confirmed"
                }]);
            } else if item.state == "failed" {
                data["value"]["error"] = json!({"code":"excel_review_failed","message":"未通过原件读回核验，没有修改或重新生成。"});
            }
            return data;
        }
        if item.local_stop && matches!(item.state.as_str(), "queued" | "waiting_tool") {
            data["value"]["actions"] = json!(if item.state == "queued" {
                vec!["cancel", "steer"]
            } else {
                vec!["cancel"]
            });
        }
        if item.local_stop
            && item.state == "interrupted"
            && item.request["capabilityId"] == "office.excel.table"
        {
            data["value"]["actions"] = json!(["resume"]);
        }
        if item.state == "completed" {
            match journal.delivered_excel(scope, reference(item)) {
                Ok(Some((operation, artifact))) => {
                    data["value"]["receipts"] = json!([{
                        "attemptId": item.attempt,
                        "operationId": operation,
                        "outcome": "confirmed",
                    }]);
                    data["value"]["actions"] = json!(["reconcile"]);
                    data["value"]["artifacts"] = json!([{
                        "artifactId": artifact.id, "sha256":hex(&artifact.sha256), "bytes":artifact.size,
                        "name":"数据.xlsx", "format":"xlsx", "purpose":"delivery",
                        "checks":[{"name":"原件回读","status":"passed"}]
                    }])
                }
                _ => return unavailable(),
            };
        } else if item.state == "outcome_unknown" {
            match journal.unsettled_local_operation(scope, reference(item)) {
                Ok(Some(operation)) => {
                    data["value"]["actions"] = json!(["reconcile"]);
                    data["value"]["receipts"] = json!([{"attemptId":item.attempt,"operationId":operation,"outcome":"unknown"}]);
                }
                Ok(None) => {}
                Err(_) => return unavailable(),
            }
        } else if item.state == "failed" {
            data["value"]["error"] = json!({"code":"excel_failed","message":"工作簿未通过生成或回读，请检查表头与数据后重新提交"});
        }
        data
    }
}

fn local_app_path(window: &Webview) -> Option<String> {
    let url = window.url().ok()?;
    let path = url.path();
    (matches!(path, "" | "/" | "/index.html" | "/workbench.html")
        && url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| path.to_owned())
}

fn allowed_window(window: &Webview) -> bool {
    window.label() == "workbench" && local_app_path(window).is_some()
}

#[tauri::command]
pub fn task_preview(window: Webview, app: AppHandle, artifact: Value) -> Value {
    if !allowed_window(&window) {
        return error("denied", "此窗口不能打开本机原件");
    }
    let Some(host) = app.try_state::<Arc<WB66>>() else {
        return unavailable();
    };
    let Ok(artifact) = serde_json::from_value::<ExcelReference>(artifact) else {
        return invalid();
    };
    if artifact.source_id != SOURCE
        || !valid_id(&artifact.thread_id)
        || !valid_id(&artifact.task_id)
    {
        return invalid();
    }
    let principal = host.subject.id();
    let scope = Scope {
        subject: &principal,
        source: SOURCE,
    };
    let address = Locator {
        thread: &artifact.thread_id,
        task: &artifact.task_id,
    };
    let Ok(journal) = host.journal.lock() else {
        return unavailable();
    };
    match journal.delivered_excel(scope, address) {
        Ok(Some((_, original)))
            if original.id.to_string() == artifact.artifact_id
                && hex(&original.sha256) == artifact.sha256 =>
        {
            match host.artifacts.read_excel(original) {
                Ok(bytes) => success(json!(
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                )),
                Err(_) => unavailable(),
            }
        }
        Ok(_) => missing(),
        Err(failure) => query_error(failure),
    }
}

#[tauri::command]
pub fn task_worker(window: Webview, app: AppHandle, receipt: Option<Value>) -> Value {
    if !allowed_window(&window) {
        return error("denied", "此窗口不能执行本机任务");
    }
    let Some(host) = app.try_state::<Arc<WB66>>() else {
        return unavailable();
    };
    match receipt {
        None => host.take_excel(),
        Some(receipt) => match serde_json::from_value(receipt) {
            Ok(receipt) => host.close_excel(receipt),
            Err(_) => invalid(),
        },
    }
}

#[tauri::command]
pub fn task_request(window: Webview, app: AppHandle, request: Value) -> Value {
    let Some(host) = app.try_state::<Arc<WB66>>() else {
        return unavailable();
    };
    if allowed_window(&window) {
        if request["input"].get("projectPath").is_some() {
            let Ok(query) = serde_json::from_value::<Query>(request) else {
                return invalid();
            };
            if query.version != 1
                || host.subject != LocalSubject::current()
                || !matches!(
                    query.operation.as_str(),
                    "memoryTemplateRead" | "memoryTemplateSave" | "memoryTemplateDelete"
                )
            {
                return error("denied", "此入口不能访问项目偏好");
            }
            let mut args = query.input;
            let Some(project) = args
                .as_object_mut()
                .and_then(|value| value.remove("projectPath"))
            else {
                return invalid();
            };
            let Some(path) = project
                .as_str()
                .filter(|path| !path.is_empty() && path.len() < 4096)
            else {
                return invalid();
            };
            let Some(scopes) = app.try_state::<crate::workspace::Workspaces>() else {
                return unavailable();
            };
            return scopes
                .with_memory_project(&window, std::path::Path::new(path), |id| {
                    host.personal_office_memory(&query.operation, args, id)
                })
                .unwrap_or_else(|_| {
                    error("denied", "项目目录已变更或授权已撤回，没有读取或写入偏好。")
                });
        }
        return host.call(LocalSubject::current(), LocalOrigin::Desktop, request);
    }
    control_window::scoped_request(&window, &host, request)
}

pub fn mount(app: &AppHandle) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    let app_data = app.path().app_data_dir().map_err(io::Error::other)?;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&app_data)?;
    let listener = LocalListener::open(&app_data)?;
    let path = task_ipc::private_journal(&listener)?;
    let mut journal = TaskJournal::open(&path)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "task journal unavailable"))?;
    let artifacts = PrivateArtifacts::open(&app_data)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "artifact store unavailable"))?;
    let subject = LocalSubject::current();
    journal
        .recover_local(
            Scope {
                subject: &subject.id(),
                source: SOURCE,
            },
            now(),
        )
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "task recovery requires inspection",
            )
        })?;
    let host = Arc::new(WB66 {
        subject,
        journal: Mutex::new(journal),
        artifacts,
        heartbeat: Mutex::new(None),
        views: Mutex::new(Default::default()),
        issued_reviews: Mutex::new(HashMap::new()),
    });
    let authority = host.clone();
    std::thread::Builder::new()
        .name("workbench-wb66-ipc".into())
        .spawn(move || loop {
            if listener
                .serve_one(|subject, request| {
                    let result = match serde_json::from_slice(request) {
                        Ok(input) => authority.call(subject, LocalOrigin::Cli, input),
                        Err(_) => error("invalid", "任务请求不是有效的 JSON"),
                    };
                    result.to_string().into_bytes()
                })
                .is_err()
            {
                std::thread::sleep(Duration::from_millis(50));
            }
        })?;
    app.manage(host);
    Ok(())
}

/// Exact CLI subcommand. Directly calls the already-running app with stdin JSON;
/// an unavailable server cannot create state, open an app, or execute a fallback.
pub fn cli(config: &tauri::utils::config::Config) -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--task-request")) {
        return None;
    }
    let resolved = (|| {
        if args.next().is_some() || config.app.app_directories_override.is_some() {
            return error("invalid", "请通过标准输入传入一个任务请求");
        }
        let mut request = Vec::new();
        if io::stdin()
            .take(MAX_CLI_REQUEST + 1)
            .read_to_end(&mut request)
            .is_err()
            || request.len() as u64 > MAX_CLI_REQUEST
            || serde_json::from_slice::<Query>(&request).is_err()
        {
            return error("invalid", "任务请求格式或长度无效");
        }
        if let Ok(query) = serde_json::from_slice::<Query>(&request) {
            if query.operation == "submit" {
                let Some(key) = query.input["clientRequestId"]
                    .as_str()
                    .filter(|key| valid_id(key))
                else {
                    return invalid();
                };
                eprintln!("clientRequestId: {}", json!(key));
            }
        }
        dirs::data_dir()
            .and_then(|root| task_ipc::call(&root.join(&config.identifier), &request).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .unwrap_or_else(unavailable)
    })();
    let stdout = io::stdout();
    let mut output = stdout.lock();
    let ok = writeln!(output, "{resolved}").is_ok() && resolved["ok"] == true;
    Some(i32::from(!ok))
}

#[cfg(test)]
mod delayed_excel_tests {
    use super::*;
    use rusqlite::{params, Connection};
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn native_branch_uses_new_conversation_and_only_a_confirmed_host_turn() {
        let files = tempfile::tempdir().unwrap();
        std::fs::set_permissions(files.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let host = WB66 {
            subject: LocalSubject::current(),
            journal: Mutex::new(TaskJournal::open(&files.path().join("journal")).unwrap()),
            artifacts: PrivateArtifacts::open(files.path()).unwrap(),
            heartbeat: Mutex::new(None),
            views: Mutex::new(Default::default()),
            issued_reviews: Mutex::new(HashMap::new()),
        };
        let conversation = uuid::Uuid::new_v4().to_string();
        let request = uuid::Uuid::new_v4().to_string();
        let digest = [9; 32];
        let first = host
            .claim_codex_chat(&conversation, &request, false, None, None, digest)
            .unwrap();
        assert!(first.home.as_ref().is_some_and(|home| home.is_dir()));
        let ids = crate::models::executors::codex_native::NativeIds {
            thread: uuid::Uuid::new_v4().to_string(),
            turn: uuid::Uuid::new_v4().to_string(),
        };
        host.complete_codex_chat(
            &first,
            &crate::models::executors::codex_native::CheckedCompletion::checked(
                ids.clone(),
                "confirmed",
            ),
        )
        .unwrap();
        let branch_conversation = uuid::Uuid::new_v4().to_string();
        let branch_request = uuid::Uuid::new_v4().to_string();
        let branch = host
            .claim_codex_chat(
                &branch_conversation,
                &branch_request,
                false,
                Some(&conversation),
                Some(&request),
                digest,
            )
            .unwrap();
        assert_eq!(branch.fork_from, Some(ids));
        assert_ne!(branch.conversation, conversation);
        assert!(host
            .claim_codex_chat(
                &uuid::Uuid::new_v4().to_string(),
                &uuid::Uuid::new_v4().to_string(),
                false,
                Some(&conversation),
                Some(&uuid::Uuid::new_v4().to_string()),
                digest,
            )
            .is_err());
    }

    #[test]
    fn explicit_memory_reads_own_host_scope_and_rebuilds_task_context_without_submission() {
        let files = tempfile::tempdir().unwrap();
        std::fs::set_permissions(files.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let host = WB66 {
            subject: LocalSubject::current(),
            journal: Mutex::new(TaskJournal::open(&files.path().join("journal")).unwrap()),
            artifacts: PrivateArtifacts::open(files.path()).unwrap(),
            heartbeat: Mutex::new(None),
            views: Mutex::new(Default::default()),
            issued_reviews: Mutex::new(HashMap::new()),
        };
        assert!(host.take_excel()["value"].is_null());
        let named = |key: &str, title: &str| {
            host.submit_excel(json!({
            "sourceId":SOURCE,"capabilityId":EXCEL,"version":VERSION,"clientRequestId":key,
            "text":"|城市|人数|\n|---|---|\n|独立内容|3|","target":{"newThread":true},"parameters":{"title":title}
        }),LocalOrigin::Desktop)
        };
        let original = named("memory-anchor", "市场分析周报");
        let outside = named("memory-other", "市场分析来自别的会话");
        assert_eq!(original["ok"], true, "{original}");
        assert_eq!(outside["ok"], true, "{outside}");
        let call = |origin, op: &str, input: Value| {
            host.call(
                host.subject,
                origin,
                json!({"version":1,"operation":op,"input":input}),
            )
        };
        let handle = |task: &Value| json!({"sourceId":SOURCE,"threadId":task["value"]["threadId"],"taskId":task["value"]["taskId"]});
        let address = handle(&original);
        let mut query = address.clone();
        query["words"] = json!("市场分析");
        let hits = call(LocalOrigin::Desktop, "memoryTaskRecall", query.clone());
        assert_eq!(
            hits["value"]["items"].as_array().unwrap().len(),
            1,
            "{hits}"
        );
        assert_eq!(hits["value"]["items"][0]["taskId"], address["taskId"]);
        assert!(
            !hits.to_string().contains("独立内容") && !hits.to_string().contains("来自别的会话")
        );
        assert_eq!(
            call(LocalOrigin::Cli, "memoryTaskRecall", query.clone())["ok"],
            false
        );
        query["threadId"] = outside["value"]["threadId"].clone();
        assert_eq!(
            call(LocalOrigin::Desktop, "memoryTaskRecall", query)["code"],
            "not_found"
        );
        let task = call(LocalOrigin::Desktop, "get", address);
        assert_eq!(task["value"]["goalRevision"], 1);
        assert_eq!(task["value"]["lastSeq"], 1);
        assert_eq!(task["value"]["state"], "queued");
        let ppt = call(
            LocalOrigin::Desktop,
            "memoryTemplateSave",
            json!({"format":"ppt","approved":true,
            "intent":"confirmed-template-mode","reuseLayout":true}),
        );
        assert_eq!(ppt["value"]["reuseLayout"], true, "{ppt}");
        let assigned = &ppt["value"];
        assert_eq!(
            call(
                LocalOrigin::Desktop,
                "memoryTemplateRead",
                json!({"format":"word"})
            )["value"],
            Value::Null
        );
        assert_eq!(
            call(
                LocalOrigin::Desktop,
                "memoryTemplateRead",
                json!({"format":"ppt","project":"other"})
            )["code"],
            "invalid"
        );
        let remove = |format: &str| {
            call(
                LocalOrigin::Desktop,
                "memoryTemplateDelete",
                json!({
                    "format":format,"id":assigned["id"],"revision":assigned["revision"]
                }),
            )
        };
        assert_eq!(remove("word")["ok"], false);
        assert_eq!(remove("ppt")["ok"], true);
        assert_eq!(
            call(
                LocalOrigin::Desktop,
                "memoryTemplateRead",
                json!({"format":"ppt"})
            )["value"],
            Value::Null
        );
    }

    #[test]
    fn a11_negotiated_title_revision_keeps_original_task() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let open = || WB66 {
            subject: LocalSubject::current(),
            journal: Mutex::new(TaskJournal::open(&dir.path().join("journal")).unwrap()),
            artifacts: PrivateArtifacts::open(dir.path()).unwrap(),
            heartbeat: Mutex::new(None),
            views: Mutex::new(Default::default()),
            issued_reviews: Mutex::new(HashMap::new()),
        };
        let host = open();
        assert!(host.take_excel()["value"].is_null());
        let call = |host: &WB66, op: &str, input: Value| {
            host.call(
                LocalSubject::current(),
                LocalOrigin::Desktop,
                json!({"version":1,"operation":op,"input":input}),
            )
        };
        let old = call(
            &host,
            "submit",
            json!({
                "sourceId":SOURCE,"capabilityId":EXCEL,"version":VERSION,"clientRequestId":"original",
                "text":"| 项目 | 人数 |\n|---|---|\n|青禾|120|\n|竹林|30|","target":{"newThread":true},"parameters":{"title":"原始名称"}
            }),
        );
        let item = &old["value"];
        assert_eq!(item["goalRevision"], 1, "{old}");
        assert_eq!(
            call(&host, "capabilities", json!({}))["value"]["items"][0]["revisionControl"],
            1
        );
        let revise = |key: &str, title: &str, version: i64| {
            json!({
                "sourceId":SOURCE,"threadId":item["threadId"],"taskId":item["taskId"],
                "attemptId":item["attemptId"],"clientRequestId":key,"expectedRevision":version,
                "delta":{"outputTitle":title}
            })
        };
        let amended = call(&host, "steer", revise("exact", "更正名称", 1));
        assert_eq!(amended["value"]["goalRevision"], 2, "{amended}");
        assert_eq!(
            call(&host, "steer", revise("stale", "不能采用旧版", 1))["code"],
            "conflict"
        );
        drop(host);
        let host = open();
        let status = |key: &str| json!({"sourceId":SOURCE,"threadId":item["threadId"],"taskId":item["taskId"],"clientRequestId":key});
        assert_eq!(
            call(&host, "controlStatus", status("exact"))["value"]["status"],
            "applied"
        );
        assert_eq!(
            call(&host, "controlStatus", status("stale"))["value"]["reason"],
            "revision_conflict"
        );
        let replay = call(&host, "steer", revise("exact", "更正名称", 1));
        assert_eq!(replay["value"]["goalRevision"], 2);
        assert_eq!(replay["value"]["input"], item["input"]);
        assert_eq!(replay["value"]["presentation"]["title"], "更正名称");
        let limit = |key: &str, max: u64, version: i64| {
            let mut request = revise(key, "unused", version);
            request["delta"] = json!({"maxRows":max});
            request
        };
        let narrow = call(&host, "steer", limit("range-narrow", 1, 2));
        assert_eq!(narrow["value"]["goalRevision"], 3, "{narrow}");
        assert_eq!(narrow["value"]["presentation"]["maxRows"], 1);
        assert_eq!(narrow["value"]["presentation"]["title"], "更正名称");
        assert_eq!(
            call(&host, "steer", limit("wider", 2, 3))["code"],
            "conflict"
        );
        assert_eq!(
            call(&host, "steer", limit("older-window", 1, 2))["code"],
            "conflict"
        );
        assert_eq!(
            call(&host, "controlStatus", status("range-narrow"))["value"]["goalRevision"],
            3
        );
        assert_eq!(
            call(&host, "controlStatus", status("exact"))["value"]["goalRevision"],
            2
        );
        let worker = host.take_excel();
        assert_eq!(worker["value"]["taskId"], item["taskId"]);
        assert_eq!(worker["value"]["text"], item["input"]["text"]);
        assert_eq!(worker["value"]["maxRows"], 1);
        assert_eq!(
            call(&host, "steer", revise("after", "已开始不能更正", 3))["code"],
            "conflict"
        );
        assert!(host.take_excel()["value"].is_null());
        let current = LocalSubject::current();
        let id = current.id();
        drop(host);
        let host = open();
        host.journal
            .lock()
            .unwrap()
            .recover_local(
                Scope {
                    subject: &id,
                    source: SOURCE,
                },
                now(),
            )
            .unwrap();
        let original =
            || json!({"sourceId":SOURCE,"threadId":item["threadId"],"taskId":item["taskId"]});
        let before_late = call(&host, "get", original());
        assert_eq!(before_late["value"]["state"], "outcome_unknown");
        let reconcile = |id: Value| {
            json!({"sourceId":SOURCE,"threadId":item["threadId"],
            "taskId":item["taskId"],"operationId":id})
        };
        let original_op = worker["value"]["operationId"].clone();
        assert_eq!(
            before_late["value"]["receipts"][0]["operationId"],
            original_op
        );
        assert_eq!(before_late["value"]["receipts"][0]["outcome"], "unknown");
        assert_eq!(
            call(&host, "reconcile", reconcile(json!("wrong-original")))["code"],
            "not_found"
        );
        assert_eq!(
            call(&host, "reconcile", reconcile(original_op.clone())),
            before_late
        );
        assert!(host.take_excel()["value"].is_null());
        let late = host.close_excel(WorkerReceipt {
            thread_id: item["threadId"].as_str().unwrap().into(),
            task_id: item["taskId"].as_str().unwrap().into(),
            operation_id: worker["value"]["operationId"].as_str().unwrap().into(),
            bytes: None,
        });
        assert_eq!(late["ok"], true, "{late}");
        assert_eq!(call(&host, "get", original()), before_late);
        assert_eq!(
            call(&host, "reconcile", reconcile(original_op)),
            before_late
        );
        assert_eq!(
            call(&host, "controlStatus", status("exact"))["value"]["status"],
            "applied"
        );
    }

    #[test]
    fn resumes_the_same_prepared_but_unclaimed_local_operation_only_after_explicit_confirmation() {
        let files = tempfile::tempdir().unwrap();
        std::fs::set_permissions(files.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let open = || WB66 {
            subject: LocalSubject::current(),
            journal: Mutex::new(TaskJournal::open(&files.path().join("journal")).unwrap()),
            artifacts: PrivateArtifacts::open(files.path()).unwrap(),
            heartbeat: Mutex::new(None),
            views: Mutex::new(Default::default()),
            issued_reviews: Mutex::new(HashMap::new()),
        };
        let host = open();
        assert!(host.take_excel()["value"].is_null());
        let call = |host: &WB66, op: &str, input: Value| {
            host.call(
                LocalSubject::current(),
                LocalOrigin::Desktop,
                json!({"version":1,"operation":op,"input":input}),
            )
        };
        let created = call(
            &host,
            "submit",
            json!({
                "sourceId":SOURCE,"capabilityId":EXCEL,"version":VERSION,"clientRequestId":"original-resume",
                "text":"项目 | 人数\n青禾 | 120","target":{"newThread":true}
            }),
        );
        let item = &created["value"];
        let id = host.subject.id();
        let scope = Scope {
            subject: &id,
            source: SOURCE,
        };
        let reference = Locator {
            task: item["taskId"].as_str().unwrap(),
            thread: item["threadId"].as_str().unwrap(),
        };
        let prepared = {
            let mut journal = host.journal.lock().unwrap();
            let task = journal.get(scope, reference).unwrap().unwrap();
            journal
                .prepare_local(scope, reference, fence(&task, task.last_seq), now())
                .unwrap()
        };
        drop(host);
        let host = open();
        host.journal
            .lock()
            .unwrap()
            .recover_local(scope, now())
            .unwrap();
        let lookup =
            || json!({"sourceId":SOURCE,"threadId":item["threadId"],"taskId":item["taskId"]});
        let confirmation = |key: &str, version: i64| {
            json!({"sourceId":SOURCE,"threadId":item["threadId"],"taskId":item["taskId"],
            "attemptId":item["attemptId"],"clientRequestId":key,"expectedRevision":version})
        };
        let interrupted = call(&host, "get", lookup());
        assert_eq!(interrupted["value"]["state"], "interrupted");
        assert_eq!(interrupted["value"]["actions"], json!(["resume"]));
        assert!(host.take_excel()["value"].is_null());
        assert_eq!(
            call(&host, "resume", confirmation("old", 2))["code"],
            "conflict"
        );
        let resumed = call(&host, "resume", confirmation("confirmed", 1));
        assert_eq!(resumed["value"]["state"], "waiting_tool", "{resumed}");
        assert_eq!(resumed["value"]["attemptId"], item["attemptId"]);
        assert_eq!(resumed["value"]["goalRevision"], 1);
        assert_eq!(resumed["value"]["input"], item["input"]);
        assert_eq!(call(&host, "resume", confirmation("confirmed", 1)), resumed);
        let claimed = host.take_excel();
        assert_eq!(claimed["value"]["operationId"], prepared.operation);
        assert!(host.take_excel()["value"].is_null());
        drop(host);
        let final_host = open();
        final_host
            .journal
            .lock()
            .unwrap()
            .recover_local(scope, now())
            .unwrap();
        assert_eq!(
            call(&final_host, "get", lookup())["value"]["state"],
            "outcome_unknown"
        );
        assert_eq!(
            call(&final_host, "resume", confirmation("could-have-run", 1))["code"],
            "conflict"
        );
        assert!(final_host.take_excel()["value"].is_null());
    }

    #[tokio::test]
    async fn qualified_workbench_skill_rechecks_original_native_artifact_and_claims_once() {
        use axum::{routing::post, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let files = tempfile::tempdir().unwrap();
        std::fs::set_permissions(files.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let host = Arc::new(WB66 {
            subject: LocalSubject::current(),
            journal: Mutex::new(TaskJournal::open(&files.path().join("journal")).unwrap()),
            artifacts: PrivateArtifacts::open(files.path()).unwrap(),
            heartbeat: Mutex::new(None),
            views: Mutex::new(Default::default()),
            issued_reviews: Mutex::new(HashMap::new()),
        });
        assert!(host.take_excel()["value"].is_null());
        let initial = host.submit_excel(json!({"sourceId":SOURCE,"capabilityId":EXCEL,"version":VERSION,
            "clientRequestId":"review-source","text":"|项目|人数|\n|---|---|\n|青禾|120|","target":{"newThread":true}}), LocalOrigin::Desktop);
        assert_eq!(initial["ok"], true, "{initial}");
        let worker = host.take_excel()["value"].clone();
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, xml) in [
            ("[Content_Types].xml", "<Types/>"),
            ("xl/workbook.xml", "<workbook/>"),
        ] {
            writer
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(xml.as_bytes()).unwrap();
        }
        let workbook = writer.finish().unwrap().into_inner();
        let source_task = worker["taskId"].as_str().unwrap();
        let source_thread = worker["threadId"].as_str().unwrap();
        let completed = host.close_excel(WorkerReceipt {
            task_id: source_task.into(),
            thread_id: source_thread.into(),
            operation_id: worker["operationId"].as_str().unwrap().into(),
            bytes: Some(base64::engine::general_purpose::STANDARD.encode(&workbook)),
        });
        assert_eq!(completed["ok"], true, "{completed}");
        let principal = host.subject.id();
        let scope = Scope {
            subject: &principal,
            source: SOURCE,
        };
        let journal = host.journal.lock().unwrap();
        let (_, artifact) = journal
            .delivered_excel(
                scope,
                Locator {
                    task: source_task,
                    thread: source_thread,
                },
            )
            .unwrap()
            .unwrap();
        let original = ExcelReference {
            source_id: SOURCE.into(),
            thread_id: source_thread.into(),
            task_id: source_task.into(),
            artifact_id: artifact.id.to_string(),
            sha256: hex(&artifact.sha256),
        };
        drop(journal);
        let model = crate::task_store::FrozenModel {
            protocol: crate::models::Protocol::Chat,
            target_digest: [7; 32],
        };
        assert!(host
            .admit_excel_review(false, "verify-only", &original, model.clone())
            .is_err());
        let task = host
            .admit_excel_review(true, "verify-only", &original, model.clone())
            .unwrap();
        assert!(host
            .admit_excel_review(true, "verify-only", &original, model)
            .is_err());
        let binding = task.binding.clone();
        let wire = host
            .eligible_excel_review(&task, &binding, &original)
            .unwrap();
        let bad = ExcelReference {
            sha256: "signed-elsewhere".into(),
            ..original.clone()
        };
        assert!(host.eligible_excel_review(&task, &binding, &bad).is_err());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let request = crate::models::tests::workbook_test_query(format!(
            "http://{}/v1",
            listener.local_addr().unwrap()
        ));
        let hits = Arc::new(AtomicUsize::new(0));
        let counted = hits.clone();
        let router = Router::new().route("/v1/chat/completions", post(move |Json(req):Json<Value>|{
            let counted = counted.clone();
            async move {
                counted.fetch_add(1, Ordering::SeqCst);
                assert!(!req.to_string().contains("青禾"));
                assert_eq!(req["tools"][0]["function"]["name"], "workbench_skill");
                let arguments = json!({"actionId":REVIEW_EXCEL,"inputRefs":[artifact.id],"parameters":{}}).to_string();
                Json(json!({"choices":[{"message":{"tool_calls":[{"id":"provider-call","type":"function",
                    "function":{"name":"workbench_skill","arguments":arguments}}]},"finish_reason":"tool_calls"}]}))
            }
        }));
        let check = host.excel_review_dispatch_check(&task, &binding, &original);
        let answer = tokio::select! {
            _ = axum::serve(listener, router) => panic!("local fixture closed"),
            result = crate::models::infer_workbench_step(request, wire, check) => result.unwrap(),
        };
        let crate::models::tools::Reply::Tool(frame) = answer else {
            panic!("missing skill call")
        };
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert!(host
            .execute_excel_review(&task, &binding, &original, &frame)
            .unwrap()
            .contains("摘要匹配"));
        assert!(host
            .execute_excel_review(&task, &binding, &original, &frame)
            .is_err());
        assert_eq!(host.artifacts.read_excel(artifact).unwrap(), workbook);
    }

    #[test]
    fn old_claim_receipt_does_not_publish_into_new_goal() {
        old_claim_receipt_does_not_advance("waiting_input", 2);
    }

    #[test]
    fn old_claim_receipt_does_not_revive_stopped_task() {
        old_claim_receipt_does_not_advance("stopped", 1);
    }

    fn old_claim_receipt_does_not_advance(state: &str, revision: i64) {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = tmp.path().join("journal.db");
        let open = || WB66 {
            subject: LocalSubject::current(),
            journal: Mutex::new(TaskJournal::open(&path).unwrap()),
            artifacts: PrivateArtifacts::open(tmp.path()).unwrap(),
            heartbeat: Mutex::new(None),
            views: Mutex::new(Default::default()),
            issued_reviews: Mutex::new(HashMap::new()),
        };
        let host = open();
        assert!(host.take_excel()["value"].is_null());
        let task = host.submit_excel(
            json!({
                "sourceId": SOURCE, "capabilityId": EXCEL, "version": VERSION,
                "clientRequestId": "old-claim", "text":"|产品|数量|\n|---|---|\n|甲|8|",
                "target":{"newThread":true}
            }),
            LocalOrigin::Desktop,
        );
        assert_eq!(task["ok"], true, "{task}");
        let grant = host.take_excel()["value"].clone();
        assert!(grant["operationId"].is_string(), "{grant}");
        assert!(
            host.take_excel()["value"].is_null(),
            "original work dispatched twice"
        );
        let task_id = grant["taskId"].as_str().unwrap();
        let thread_id = grant["threadId"].as_str().unwrap();
        let operation = grant["operationId"].as_str().unwrap();

        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, data) in [
            ("[Content_Types].xml", "<Types/>"),
            ("xl/workbook.xml", "<workbook/>"),
        ] {
            writer
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(data.as_bytes()).unwrap();
        }
        let workbook = writer.finish().unwrap().into_inner();
        let original = || WorkerReceipt {
            task_id: task_id.into(),
            thread_id: thread_id.into(),
            operation_id: operation.into(),
            bytes: Some(base64::engine::general_purpose::STANDARD.encode(&workbook)),
        };

        // Fault injection only: no public goal revision endpoint exists yet.
        let mut independent = Connection::open(&path).unwrap();
        let tx = independent.transaction().unwrap();
        assert_eq!(tx.execute("UPDATE tasks SET goal_rev=?2,last_seq=4,state=?3 WHERE id=?1 AND goal_rev=1 AND last_seq=3 AND state='running'", params![task_id, revision, state]).unwrap(), 1);
        tx.execute(
            "INSERT INTO task_events(task,seq,attempt,at_ms,kind,state)
                    SELECT id,4,attempt,created_at_ms,'state',?2 FROM tasks WHERE id=?1",
            params![task_id, state],
        )
        .unwrap();
        tx.commit().unwrap();
        drop(host);
        let host = open();
        let wrong = host.close_excel(WorkerReceipt {
            operation_id: "does-not-match".into(),
            ..original()
        });
        assert_eq!(wrong["code"], "outcome_unknown", "{wrong}");
        let first = host.close_excel(original());
        assert_eq!(first["ok"], true, "old receipt was not retained: {first}");
        drop(host);
        let host = open();
        assert_eq!(
            host.close_excel(original())["ok"],
            true,
            "identical receipt did not converge"
        );
        let conflicting = host.close_excel(WorkerReceipt {
            bytes: None,
            ..original()
        });
        assert_eq!(conflicting["code"], "conflict", "{conflicting}");
        let request = json!({"version":1,"operation":"get","input":{"sourceId":SOURCE,"threadId":thread_id,"taskId":task_id}});
        let snapshot =
            host.call(host.subject, LocalOrigin::Desktop, request.clone())["value"].clone();
        assert_eq!(snapshot["state"], state);
        assert_eq!(snapshot["lastSeq"], 4);
        assert_eq!(snapshot["artifacts"], json!([]));
        assert_eq!(snapshot["receipts"], json!([]));
        assert!(host.take_excel()["value"].is_null());
        let original_bytes: i64 = independent.query_row(
            "SELECT late_bytes FROM local_dispatch WHERE task=?1 AND operation=?2 AND goal_rev=1",
            params![task_id, operation], |r| r.get(0)).unwrap();
        assert_eq!(original_bytes, workbook.len() as i64);
        let workspace = tmp.path().join("task-artifacts-v1");
        assert_eq!(std::fs::read_dir(workspace).unwrap().count(), 0);
    }
}
