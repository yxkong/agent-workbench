pub mod speech;
use super::{endpoint, execute, Effort, Entry, Executor, Pending, Protocol, Query};
use serde::Deserialize;
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Mutex};
use tauri::Manager;
use uuid::Uuid;

/// Installed by the trusted product host only. The renderer may select, never mint a binding.
pub type Admission =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>>;
pub struct ManagedSource {
    pub authorize_evidence: fn(&tauri::AppHandle, Uuid) -> Result<(), String>,
    pub admit: fn(tauri::AppHandle, Uuid, String) -> Admission,
    pub resolve: fn(&tauri::AppHandle, &str, Uuid, &str, &str, &str) -> Result<String, String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    #[serde(default)]
    effort: Effort,
    id: String,
    base_url: String,
    protocol: Protocol,
    model: String,
    needs_key: bool,
    api_key: String,
    vault: Option<super::vault::Saved>,
    managed: Option<Uuid>,
}
impl Target {
    fn validate(&self) -> Result<(), String> {
        endpoint(&self.base_url, self.protocol)?;
        let valid = self
            .id
            .strip_prefix("model-")
            .is_some_and(|s| Uuid::parse_str(s).is_ok());
        if !valid
            || (self.managed.is_some()
                && (!self.needs_key || self.vault.is_some() || !self.api_key.is_empty()))
            || self.model.is_empty()
            || self.model.starts_with('-')
            || self.model.len() > 512
            || self
                .model
                .chars()
                .any(|c| c.is_whitespace() || c.is_control())
            || self.api_key.len() > 8192
            || !self.api_key.bytes().all(|c| c.is_ascii_graphic())
            || (!self.api_key.is_empty() && !self.needs_key)
            || (self.vault.is_some() && (!self.needs_key || !self.api_key.is_empty()))
        {
            return Err("模型目录项无效，请重新保存".into());
        }
        Ok(())
    }
    fn managed_key(&self, window: &tauri::Webview) -> Result<String, String> {
        let source = window
            .try_state::<ManagedSource>()
            .ok_or("此产品未提供受管连接")?;
        let protocol = match self.protocol {
            Protocol::Responses => "responses",
            Protocol::Messages => "messages",
            Protocol::Chat => "chat",
        };
        (source.resolve)(
            window.app_handle(),
            &self.id,
            self.managed.ok_or("缺少授权")?,
            &self.base_url,
            &self.model,
            protocol,
        )
    }
    async fn unlock(&mut self, window: &tauri::Webview) -> Result<(), String> {
        if let Some(vault) = self.vault.take() {
            self.api_key = super::vault::read(window, &self.base_url, vault).await?;
        }
        Ok(())
    }
    fn bind(
        self,
        executor: Executor,
        prompt: String,
        instructions: String,
        history: Vec<Entry>,
    ) -> Result<Query, String> {
        if self.needs_key && self.api_key.is_empty() {
            return Err("请在模型服务中补填本次密钥".into());
        }
        Ok(Query {
            project_mode: None,
            native: None,
            attachments: vec![],
            sink: None,
            skill: None,
            tools: None,
            delivery: Default::default(),
            effort: self.effort,
            executor,
            prompt,
            instructions,
            history,
            model: self.model,
            base_url: self.base_url,
            api_key: self.api_key,
            protocol: self.protocol,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeFork {
    conversation_id: Uuid,
    turn_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeConversation {
    thread_id: Uuid,
    turn_id: Uuid,
    #[serde(default)]
    ephemeral: bool,
    #[serde(default)]
    fork_from: Option<NativeFork>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Task {
    #[serde(default)]
    evidence: bool,
    #[serde(default)]
    attachments: Vec<super::attachments::Attachment>,
    #[serde(default)]
    delivery: super::stream::Delivery,
    project: Option<crate::workspace::ProjectBinding>,
    trace: Option<Vec<super::tools::Exchange>>,
    #[cfg(unix)]
    excel_review: Option<crate::task_host::ExcelReviewRequest>,
    #[serde(default)]
    native_conversation: Option<NativeConversation>,
    #[serde(default)]
    effort: Option<Effort>,
    revision: Uuid,
    model_ref: String,
    executor: Executor,
    prompt: String,
    instructions: String,
    history: Vec<Entry>,
}
#[derive(Default)]
struct Snapshot {
    revision: Uuid,
    items: HashMap<String, Target>,
}
#[derive(Default)]
pub struct Catalog(Mutex<Snapshot>);
impl Catalog {
    pub fn clear(&self) {
        if let Ok(mut current) = self.0.lock() {
            *current = Snapshot::default()
        }
    }
    fn replace(&self, targets: Vec<Target>) -> Result<Uuid, String> {
        let revision = Uuid::new_v4();
        let mut items = HashMap::new();
        for target in targets {
            target.validate()?;
            if items.insert(target.id.clone(), target).is_some() {
                return Err("模型标识重复".into());
            }
        }
        *self.0.lock().map_err(|_| "模型目录不可用")? = Snapshot { revision, items };
        Ok(revision)
    }
    #[cfg(test)]
    fn resolve(&self, task: Task) -> Result<Query, String> {
        self.lookup(&task)?.build(task)
    }
    fn lookup(&self, task: &Task) -> Result<Target, String> {
        self.by_id(task.revision, &task.model_ref)
    }
    fn by_id(&self, revision: Uuid, model_ref: &str) -> Result<Target, String> {
        let state = self.0.lock().map_err(|_| "模型目录不可用")?;
        if state.revision != revision {
            return Err("模型目录已变更，请核对后重新发送".into());
        }
        state
            .items
            .get(model_ref)
            .cloned()
            .ok_or_else(|| "模型已移除，请重新选择".into())
    }
}
impl Target {
    fn build(self, task: Task) -> Result<Query, String> {
        self.bind(task.executor, task.prompt, task.instructions, task.history)
            .map(|mut q| {
                q.delivery = task.delivery;
                q.attachments = task.attachments;
                q.project_mode = task.project.map(|binding| binding.mode);
                if let Some(level) = task.effort {
                    q.effort = level
                }
                q
            })
    }
}
pub(super) fn validate(window: &tauri::Webview, id: &str) -> Result<(), String> {
    if window.label() != "workbench" || Uuid::parse_str(id).is_err() {
        return Err("无效的任务来源".into());
    }
    Ok(())
}
#[tauri::command]
pub fn register_models(
    window: tauri::Webview,
    catalog: tauri::State<'_, Catalog>,
    targets: Vec<Target>,
) -> Result<Uuid, String> {
    if window.label() != "workbench" {
        return Err("无效窗口".into());
    }
    catalog.replace(targets)
}
#[tauri::command]
pub async fn model_text(
    window: tauri::Webview,
    pending: tauri::State<'_, Pending>,
    catalog: tauri::State<'_, Catalog>,
    workspaces: tauri::State<'_, crate::workspace::Workspaces>,
    id: String,
    progress: tauri::ipc::Channel<super::stream::Delta>,
    mut query: Task,
) -> Result<super::tools::Reply, String> {
    validate(&window, &id)?;
    let native_conversation = query.native_conversation.take();
    #[cfg(target_os = "macos")]
    let native_chat = if let Some(conversation) = native_conversation {
        if query.executor != Executor::Codex
            || query.project.is_some()
            || query.evidence
            || query.trace.is_some()
        {
            return Err("原生持久会话仅用于 Codex 普通文本聊天".into());
        }
        if conversation
            .fork_from
            .as_ref()
            .is_some_and(|fork| fork.conversation_id == conversation.thread_id)
        {
            return Err("原生分支必须建立新的任务会话".into());
        }
        let target = catalog.lookup(&query)?;
        let digest: [u8; 32] = Sha256::digest(
            serde_json::to_vec(&serde_json::json!([
                &target.id,
                &target.base_url,
                &target.model,
                target.protocol
            ]))
            .map_err(|_| "模型目标无效")?,
        )
        .into();
        let host = window
            .try_state::<std::sync::Arc<crate::task_host::WB66>>()
            .ok_or("本机任务宿主不可用")?
            .inner()
            .clone();
        Some((host, conversation, digest))
    } else {
        None
    };
    #[cfg(not(target_os = "macos"))]
    if native_conversation.is_some() {
        return Err("当前平台没有获得 Codex 原生会话准入".into());
    }
    if query.executor == Executor::Workbench {
        #[cfg(unix)]
        {
            if query.project.is_some()
                || query.evidence
                || query.trace.is_some()
                || !query.history.is_empty()
                || !query.attachments.is_empty()
            {
                return Err("本机原件核验不与项目、附件或取证混用".into());
            }
            let review = query
                .excel_review
                .take()
                .ok_or("自研执行器尚未获得本轮宿主绑定")?;
            let mut target = catalog.lookup(&query)?;
            if target.managed.is_some() {
                return Err("受管连接暂未开放本机原件核验".into());
            }
            let model = crate::task_store::FrozenModel {
                protocol: target.protocol,
                target_digest: Sha256::digest(
                    serde_json::to_vec(&serde_json::json!([
                        &target.id,
                        &target.base_url,
                        &target.model,
                        target.protocol
                    ]))
                    .map_err(|_| "模型目标无效")?,
                )
                .into(),
            };
            return pending
                .run_bound(id, false, async {
                    crate::task_host::select_excel_review(&window, review, model, async {
                        if target.vault.is_some() {
                            target.unlock(&window).await?;
                        }
                        catalog.lookup(&query)?;
                        target.bind(Executor::Workbench, String::new(), String::new(), vec![])
                    })
                    .await
                })
                .await;
        }
        #[cfg(not(unix))]
        return Err("自研执行器尚未获得本轮宿主绑定".into());
    }
    #[cfg(unix)]
    if query.excel_review.is_some() {
        return Err("本机原件核验须使用独立的 Workbench 技能绑定".into());
    }
    if let Some(binding) = &query.project {
        if binding.mode == crate::workspace::Mode::Full
            && (query.trace.is_none()
                || !matches!(
                    query.executor,
                    Executor::Pi | Executor::Codex | Executor::Claude | Executor::Dsh
                ))
        {
            return Err("当前执行器不支持完全访问".into());
        }
        workspaces.check_binding(binding)?;
    }
    let mut target = catalog.lookup(&query)?;
    let evidence = query.evidence;
    if evidence {
        if query.project.is_some()
            || query.trace.is_none()
            || !query.attachments.is_empty()
            || !query.history.is_empty()
            || !matches!(query.executor, Executor::Pi | Executor::Codex)
        {
            return Err(super::tools::BAD.into());
        }
        let source = window
            .try_state::<ManagedSource>()
            .ok_or("缺少受管取证权限")?;
        (source.authorize_evidence)(window.app_handle(), target.managed.ok_or("需要受管模型")?)?;
    }
    pending
        .run_bound(id, target.managed.is_some(), async move {
            let managed = target.managed.map(|_| target.clone());
            if let Some(entry) = managed.as_ref() {
                let source = window.try_state::<ManagedSource>().ok_or("缺少账号来源")?;
                (source.admit)(
                    window.app_handle().clone(),
                    entry.managed.ok_or("缺少授权")?,
                    entry.model.clone(),
                )
                .await?;
                target.api_key = entry.managed_key(&window)?;
                if let Some(binding) = &query.project {
                    workspaces.check_binding(binding)?;
                }
                catalog.lookup(&query)?;
            }
            if target.vault.is_some() {
                target.unlock(&window).await?;
                catalog.lookup(&query)?;
                if let Some(binding) = &query.project {
                    workspaces.check_binding(binding)?;
                }
            }
            let trace = query.trace.take();
            let binding = query.project;
            let revision = query.revision;
            let mut request = target.build(query)?;
            if let Some(trace) = trace {
                use tauri::Manager;
                let guard = window.clone();
                if binding.is_none() && !evidence {
                    return Err(super::tools::BAD.into());
                }
                if trace.len() > super::tools::MAX_CALLS
                    || (request.executor != Executor::Pi && !trace.is_empty())
                    || matches!(request.executor, Executor::Direct | Executor::Freehand)
                {
                    return Err(super::tools::BAD.into());
                }
                request.tools = Some(super::tools::Tools {
                    evidence,
                    trace,
                    check: Box::new(move || {
                        if let Some(entry) = &managed {
                            if evidence {
                                let source = guard
                                    .try_state::<ManagedSource>()
                                    .ok_or("缺少受管取证权限")?;
                                (source.authorize_evidence)(
                                    guard.app_handle(),
                                    entry.managed.ok_or("需要受管模型")?,
                                )?;
                            }
                            entry.managed_key(&guard)?;
                        }
                        if guard
                            .state::<Catalog>()
                            .0
                            .lock()
                            .map_err(|_| "目录不可用")?
                            .revision
                            != revision
                        {
                            return Err("模型目录已经更新".into());
                        }
                        if let Some(project) = &binding {
                            guard
                                .state::<crate::workspace::Workspaces>()
                                .check_binding(project)?;
                        }
                        Ok(())
                    }),
                });
            }
            request.sink = Some(Box::new(move |d| {
                progress.send(d).map_err(|_| "接收窗口已关闭".to_string())
            }));
            if request.executor == Executor::Pi && request.tools.is_some() {
                return super::infer(&super::apply_mode(request)).await;
            }
            #[cfg(target_os = "macos")]
            if let Some((host, conversation, digest)) = native_chat {
                let fork_conversation = conversation
                    .fork_from
                    .as_ref()
                    .map(|fork| fork.conversation_id.to_string());
                let fork_turn = conversation
                    .fork_from
                    .as_ref()
                    .map(|fork| fork.turn_id.to_string());
                let lease = host.claim_codex_chat(
                    &conversation.thread_id.to_string(),
                    &conversation.turn_id.to_string(),
                    conversation.ephemeral,
                    fork_conversation.as_deref(),
                    fork_turn.as_deref(),
                    digest,
                )?;
                request.native = Some(lease.clone());
                match super::execute_with_native(request).await {
                    Ok((_text, Some(checked))) => {
                        host.complete_codex_chat(&lease, &checked)?;
                        return Ok(super::tools::Reply::Text(checked.body().to_string()));
                    }
                    Ok((_text, None)) => {
                        let error = "Codex 原生准入结果缺失；本轮不报完成，也不会切换兼容执行器"
                            .to_string();
                        return match host.fail_codex_chat(&lease) {
                            Ok(()) => Err(error),
                            Err(mark) => Err(format!("{error}；{mark}")),
                        };
                    }
                    Err(error) => {
                        return match host.fail_codex_chat(&lease) {
                            Ok(()) => Err(error),
                            Err(mark) => Err(format!("{error}；{mark}")),
                        };
                    }
                }
            }
            execute(request).await.map(super::tools::Reply::Text)
        })
        .await
}
#[tauri::command]
pub async fn test_model(
    window: tauri::Webview,
    pending: tauri::State<'_, Pending>,
    id: String,
    target: Target,
    delivery: Option<super::stream::Delivery>,
) -> Result<String, String> {
    validate(&window, &id)?;
    target.validate()?;
    if target.managed.is_some() {
        return Err("受管连接请刷新授权目录".into());
    }
    pending
        .run(id, async move {
            let mut target = target;
            target.unlock(&window).await?;
            let mut q = target.bind(
                Executor::Direct,
                "请只回复 OK。".into(),
                "简短回答。".into(),
                vec![],
            )?;
            q.delivery = delivery.unwrap_or_default();
            q.sink = Some(Box::new(|_| Ok(())));
            execute(q).await
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn reference_only_and_snapshot_isolation() {
        let id = format!("model-{}", Uuid::new_v4());
        let item = Target {
            effort: Effort::High,
            id: id.clone(),
            base_url: "https://example.invalid/v1".into(),
            model: "managed-model".into(),
            protocol: Protocol::Chat,
            api_key: "key".into(),
            vault: None,
            managed: None,
            needs_key: true,
        };
        let catalog = Catalog::default();
        let version = catalog.replace(vec![item.clone()]).unwrap();
        let mut input = json!({"revision":version,"modelRef":id,"executor":"codex","instructions":"test","prompt":"test","history":[]});
        let task = || serde_json::from_value::<Task>(input.clone()).unwrap();
        let q = catalog.resolve(task()).unwrap();
        assert_eq!(q.model, item.model);
        assert_eq!(q.effort, Effort::High);
        let mut custom = task();
        custom.effort = Some(Effort::Low);
        assert_eq!(catalog.resolve(custom).unwrap().effort, Effort::Low);
        assert_eq!(q.api_key, item.api_key);
        assert!(catalog.replace(vec![item.clone(), item]).is_err());
        assert!(catalog.resolve(task()).is_ok());
        let next = catalog.replace(vec![]).unwrap();
        assert!(catalog.resolve(task()).is_err());
        input["revision"] = json!(next);
        assert!(catalog
            .resolve(serde_json::from_value(input.clone()).unwrap())
            .is_err());
        for field in ["baseUrl", "apiKey", "model", "protocol", "service"] {
            let mut dirty = input.clone();
            dirty[field] = json!("forged");
            assert!(serde_json::from_value::<Task>(dirty).is_err());
        }
    }
}
