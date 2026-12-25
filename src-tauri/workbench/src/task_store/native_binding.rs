use super::*;

const ADAPTER: &str = "app-server-v1";

impl TaskJournal {
    pub(crate) fn confirmed_codex_chat_turn(
        &self,
        subject: &str,
        conversation: &str,
        request: &str,
        model_digest: [u8; 32],
    ) -> Result<crate::models::executors::codex_native::NativeIds, JournalError> {
        if uuid::Uuid::parse_str(conversation).is_err() || uuid::Uuid::parse_str(request).is_err() {
            return Err(JournalError::Invalid);
        }
        self.0
            .query_row(
                "SELECT t.native_thread,t.native_turn
                 FROM codex_chat_binding b
                 JOIN codex_chat_turn t
                   ON t.subject=b.subject AND t.chat_thread=b.chat_thread
                 WHERE b.subject=?1 AND b.chat_thread=?2 AND b.model_digest=?3
                   AND b.state='confirmed' AND t.client_request=?4 AND t.state='confirmed'",
                params![subject, conversation, model_digest.as_slice(), request],
                |row| {
                    Ok(crate::models::executors::codex_native::NativeIds {
                        thread: row.get(0)?,
                        turn: row.get(1)?,
                    })
                },
            )
            .optional()?
            .ok_or(JournalError::Stale)
    }

    /// Claim one user turn before any native process is started. A running row
    /// remains unknown after a crash and is never silently replayed.
    pub(crate) fn claim_codex_chat(
        &mut self,
        subject: &str,
        lease: &crate::models::executors::codex_native::ChatLease,
        model_digest: [u8; 32],
    ) -> Result<Option<crate::models::executors::codex_native::NativeIds>, JournalError> {
        if uuid::Uuid::parse_str(&lease.conversation).is_err()
            || uuid::Uuid::parse_str(&lease.request).is_err()
        {
            return Err(JournalError::Invalid);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                "SELECT model_digest,state,native_thread,native_turn
                 FROM codex_chat_binding WHERE subject=?1 AND chat_thread=?2",
                params![subject, lease.conversation],
                |row| {
                    Ok((
                        row.get::<_, Vec<u8>>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                },
            )
            .optional()?;
        if let Some((digest, state, _, _)) = &existing {
            if digest.as_slice() != model_digest || state == "running" || lease.fork_from.is_some()
            {
                return Err(JournalError::Stale);
            }
        }
        let duplicate: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM codex_chat_turn
             WHERE subject=?1 AND chat_thread=?2 AND client_request=?3)",
            params![subject, lease.conversation, lease.request],
            |row| row.get(0),
        )?;
        if duplicate {
            return Err(JournalError::Stale);
        }
        let previous = existing.and_then(|(_, state, thread, turn)| {
            (state == "confirmed")
                .then_some(thread.zip(turn))
                .flatten()
                .map(
                    |(thread, turn)| crate::models::executors::codex_native::NativeIds {
                        thread,
                        turn,
                    },
                )
        });
        tx.execute(
            "INSERT INTO codex_chat_binding(subject,chat_thread,model_digest,state)
             VALUES(?1,?2,?3,'running')
             ON CONFLICT(subject,chat_thread) DO UPDATE SET state='running'",
            params![subject, lease.conversation, model_digest.as_slice()],
        )?;
        tx.execute(
            "INSERT INTO codex_chat_turn(subject,chat_thread,client_request,state)
             VALUES(?1,?2,?3,'running')",
            params![subject, lease.conversation, lease.request],
        )?;
        tx.commit()?;
        Ok(previous)
    }

    pub(crate) fn complete_codex_chat(
        &mut self,
        subject: &str,
        lease: &crate::models::executors::codex_native::ChatLease,
        checked: &crate::models::executors::codex_native::CheckedCompletion,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let binding = tx
            .query_row(
                "SELECT state,native_thread FROM codex_chat_binding
                 WHERE subject=?1 AND chat_thread=?2",
                params![subject, lease.conversation],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?
            .ok_or(JournalError::Stale)?;
        let ids = checked.ids();
        if binding.0 != "running"
            || binding
                .1
                .as_deref()
                .is_some_and(|thread| thread != ids.thread)
        {
            return Err(JournalError::Stale);
        }
        let proof = Sha256::digest(checked.body().as_bytes());
        let turn = tx.execute(
            "UPDATE codex_chat_turn
             SET state='confirmed',native_thread=?1,native_turn=?2,proof=?3
             WHERE subject=?4 AND chat_thread=?5 AND client_request=?6 AND state='running'",
            params![
                ids.thread,
                ids.turn,
                proof.as_slice(),
                subject,
                lease.conversation,
                lease.request
            ],
        )?;
        if turn != 1 {
            return Err(JournalError::Stale);
        }
        let binding = tx.execute(
            "UPDATE codex_chat_binding
             SET state='confirmed',native_thread=?1,native_turn=?2,proof=?3
             WHERE subject=?4 AND chat_thread=?5 AND state='running'
               AND (native_thread IS NULL OR native_thread=?1)",
            params![
                ids.thread,
                ids.turn,
                proof.as_slice(),
                subject,
                lease.conversation
            ],
        )?;
        if binding != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn fail_codex_chat(
        &mut self,
        subject: &str,
        lease: &crate::models::executors::codex_native::ChatLease,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE codex_chat_turn SET state='failed'
             WHERE subject=?1 AND chat_thread=?2 AND client_request=?3 AND state='running'",
            params![subject, lease.conversation, lease.request],
        )?;
        if changed != 1 {
            return Err(JournalError::Stale);
        }
        tx.execute(
            "UPDATE codex_chat_binding
             SET state=CASE WHEN native_thread IS NULL THEN 'failed' ELSE 'confirmed' END
             WHERE subject=?1 AND chat_thread=?2 AND state='running'",
            params![subject, lease.conversation],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn locked_codex(
        tx: &Connection,
        scope: Scope<'_>,
        task: Locator<'_>,
        fence: Fence<'_>,
        target: &FrozenBinding,
    ) -> Result<Submitted, JournalError> {
        let item = Self::load(tx, scope, Lookup::Reference(task))?
            .ok_or(JournalError::NotFound)?
            .0;
        if item.binding.engine != "codex"
            || item.binding.adapter_version != ADAPTER
            || item.binding.model.is_none()
            || item.binding.skill.is_some()
        {
            return Err(JournalError::Unsupported);
        }
        if item.binding != *target
            || item.attempt != fence.attempt
            || item.goal_revision != fence.goal_revision
            || item.auth_generation != fence.auth_generation
            || item.last_seq != fence.last_seq
        {
            return Err(JournalError::Stale);
        }
        Ok(item)
    }

    /// Called only by the internal host owner immediately before starting a child.
    /// Initial claim is durable even if the process fails before emitting its IDs.
    pub(crate) fn claim_codex_native(
        &mut self,
        scope: Scope<'_>,
        task: Locator<'_>,
        fence: Fence<'_>,
        target: &FrozenBinding,
        now: i64,
    ) -> Result<i64, JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_codex(&tx, scope, task, fence, target)?;
        if item.state != "queued" {
            return Err(JournalError::Stale);
        }
        Self::require_unclaimed_scope(&tx, &item)?;
        let seq = Self::advance(&tx, &item, "running", now)?;
        tx.execute("INSERT INTO codex_native_binding(task,attempt,goal_rev,auth_gen,claimed_seq) VALUES(?1,?2,?3,?4,?5)",
            params![item.task,item.attempt,item.goal_revision,item.auth_generation,seq])?;
        tx.commit()?;
        Ok(seq)
    }

    /// Source must be the managed process, never IPC or user/model supplied IDs.
    pub(crate) fn set_codex_native_ids(
        &mut self,
        scope: Scope<'_>,
        task: Locator<'_>,
        fence: Fence<'_>,
        target: &FrozenBinding,
        native_thread: &str,
        native_turn: Option<&str>,
    ) -> Result<(), JournalError> {
        if uuid::Uuid::parse_str(native_thread).is_err()
            || native_turn.is_some_and(|id| uuid::Uuid::parse_str(id).is_err())
        {
            return Err(JournalError::Invalid);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_codex(&tx, scope, task, fence, target)?;
        if item.state != "running" {
            return Err(JournalError::Stale);
        }
        let written = tx.execute(
            "UPDATE codex_native_binding SET native_thread=?1,native_turn=?2
              WHERE task=?3 AND attempt=?4 AND goal_rev=?5 AND auth_gen=?6 AND claimed_seq=?7
                AND native_turn IS NULL AND (
                    (?2 IS NULL AND native_thread IS NULL) OR
                    (?2 IS NOT NULL AND native_thread=?1)
                )",
            params![
                native_thread,
                native_turn,
                item.task,
                item.attempt,
                item.goal_revision,
                item.auth_generation,
                item.last_seq
            ],
        )?;
        if written != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(())
    }
    /// Accept the result only from the managed host after verifying the bridge
    /// receipt, the matching native terminal/body and a normal process exit.
    pub(crate) fn complete_codex_native(
        &mut self,
        scope: Scope<'_>,
        task: Locator<'_>,
        fence: Fence<'_>,
        target: &FrozenBinding,
        checked: &crate::models::executors::codex_native::CheckedCompletion,
        now: i64,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let item = Self::locked_codex(&tx, scope, task, fence, target)?;
        if item.state != "running" {
            return Err(JournalError::Stale);
        }
        let ids = checked.ids();
        let digest = Sha256::digest(checked.body().as_bytes());
        let updated = tx.execute(
            "UPDATE codex_native_binding SET proof=?1
            WHERE task=?2 AND attempt=?3 AND goal_rev=?4 AND auth_gen=?5 AND claimed_seq=?6
            AND native_thread=?7 AND native_turn=?8 AND proof IS NULL",
            params![
                digest.as_slice(),
                item.task,
                item.attempt,
                item.goal_revision,
                item.auth_generation,
                item.last_seq,
                ids.thread,
                ids.turn
            ],
        )?;
        if updated != 1 {
            return Err(JournalError::Stale);
        }
        Self::advance(&tx, &item, "completed", now)?;
        tx.commit()?;
        Ok(())
    }
    /// Lookup uses fresh host authorization and an unchanged frozen target.
    /// The returned reference never grants a new turn or a fork.
    pub(crate) fn confirmed_codex_native(
        &self,
        scope: Scope<'_>,
        task: Locator<'_>,
        fence: Fence<'_>,
        target: &FrozenBinding,
    ) -> Result<crate::models::executors::codex_native::NativeIds, JournalError> {
        let item = Self::locked_codex(&self.0, scope, task, fence, target)?;
        if item.state != "completed" {
            return Err(JournalError::Stale);
        }
        self.0
            .query_row(
                "SELECT native_thread,native_turn FROM codex_native_binding
            WHERE task=?1 AND attempt=?2 AND goal_rev=?3 AND auth_gen=?4 AND proof IS NOT NULL",
                params![
                    item.task,
                    item.attempt,
                    item.goal_revision,
                    item.auth_generation
                ],
                |row| {
                    Ok(crate::models::executors::codex_native::NativeIds {
                        thread: row.get(0)?,
                        turn: row.get(1)?,
                    })
                },
            )
            .optional()?
            .ok_or(JournalError::Stale)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_binding_is_idempotent_and_reopens_only_after_confirmation() {
        use crate::models::executors::codex_native::{ChatLease, CheckedCompletion, NativeIds};

        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("tasks");
        let conversation = uuid::Uuid::new_v4().to_string();
        let lease = |request: &str| ChatLease {
            conversation: conversation.clone(),
            request: request.into(),
            ephemeral: false,
            home: None,
            previous: None,
            fork_from: None,
        };
        let subject = "user";
        let digest = [7; 32];
        let first = lease(&uuid::Uuid::new_v4().to_string());
        let mut journal = TaskJournal::open(&path).unwrap();
        assert_eq!(
            journal.claim_codex_chat(subject, &first, digest).unwrap(),
            None
        );
        assert!(journal.claim_codex_chat(subject, &first, digest).is_err());
        let one = NativeIds {
            thread: uuid::Uuid::new_v4().to_string(),
            turn: uuid::Uuid::new_v4().to_string(),
        };
        journal
            .complete_codex_chat(
                subject,
                &first,
                &CheckedCompletion::checked(one.clone(), "first"),
            )
            .unwrap();
        assert_eq!(
            journal
                .confirmed_codex_chat_turn(subject, &conversation, &first.request, digest)
                .unwrap(),
            one
        );
        assert!(journal
            .confirmed_codex_chat_turn("other", &conversation, &first.request, digest)
            .is_err());
        assert!(journal
            .confirmed_codex_chat_turn(subject, &conversation, &first.request, [8; 32])
            .is_err());
        let running_conversation = uuid::Uuid::new_v4().to_string();
        let running_lease = ChatLease {
            conversation: running_conversation.clone(),
            request: uuid::Uuid::new_v4().to_string(),
            ephemeral: false,
            home: None,
            previous: None,
            fork_from: None,
        };
        assert_eq!(
            journal
                .claim_codex_chat(subject, &running_lease, digest)
                .unwrap(),
            None
        );
        drop(journal);

        let mut reopened = TaskJournal::open(&path).unwrap();
        assert!(reopened
            .claim_codex_chat(subject, &running_lease, digest)
            .is_err());
        assert!(reopened
            .claim_codex_chat(
                subject,
                &ChatLease {
                    conversation: running_conversation,
                    request: uuid::Uuid::new_v4().to_string(),
                    ephemeral: false,
                    home: None,
                    previous: None,
                    fork_from: None,
                },
                digest
            )
            .is_err());
        let second = lease(&uuid::Uuid::new_v4().to_string());
        assert_eq!(
            reopened.claim_codex_chat(subject, &second, digest).unwrap(),
            Some(one.clone())
        );
        let two = NativeIds {
            thread: one.thread.clone(),
            turn: uuid::Uuid::new_v4().to_string(),
        };
        reopened
            .complete_codex_chat(
                subject,
                &second,
                &CheckedCompletion::checked(two.clone(), "second"),
            )
            .unwrap();
        let other = reopened.claim_codex_chat("other", &second, digest).unwrap();
        assert_eq!(other, None);
        assert_eq!(
            reopened
                .confirmed_codex_chat_turn(subject, &conversation, &first.request, digest)
                .unwrap(),
            one
        );
        let failed = lease(&uuid::Uuid::new_v4().to_string());
        assert_eq!(
            reopened.claim_codex_chat(subject, &failed, digest).unwrap(),
            Some(two.clone())
        );
        reopened.fail_codex_chat(subject, &failed).unwrap();
        let third = lease(&uuid::Uuid::new_v4().to_string());
        assert_eq!(
            reopened.claim_codex_chat(subject, &third, digest).unwrap(),
            Some(two)
        );
        assert!(reopened
            .claim_codex_chat(subject, &lease(&uuid::Uuid::new_v4().to_string()), [8; 32])
            .is_err());
    }

    #[test]
    fn claims_only_the_scoped_original_then_reopens_as_unknown_without_replay() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("tasks");
        let mut journal = TaskJournal::open(&path).unwrap();
        let scope = Scope {
            subject: "user",
            source: "chat",
        };
        let target = FrozenBinding {
            engine: "codex".into(),
            engine_version: "0.157.1".into(),
            adapter_version: ADAPTER.into(),
            build_digest: [1; 32],
            capability_digest: [2; 32],
            policy_digest: [3; 32],
            model: Some(FrozenModel {
                protocol: Protocol::Responses,
                target_digest: [4; 32],
            }),
            skill: None,
        };
        let item = journal
            .submit(
                scope,
                Admission {
                    key: "key",
                    origin: LocalOrigin::Desktop,
                    request: serde_json::json!({}),
                    thread: "thread",
                    after_task: None,
                    binding: &target,
                    auth_generation: 1,
                    created_at_ms: 100,
                },
            )
            .unwrap();
        let task = Locator {
            thread: &item.thread,
            task: &item.task,
        };
        let before = Fence {
            attempt: &item.attempt,
            goal_revision: item.goal_revision,
            auth_generation: item.auth_generation,
            last_seq: item.last_seq,
        };
        assert!(matches!(
            journal.claim_codex_native(
                Scope {
                    subject: "other",
                    ..scope
                },
                task,
                before,
                &target,
                110
            ),
            Err(JournalError::NotFound)
        ));
        assert!(matches!(
            journal.claim_codex_native(
                scope,
                task,
                Fence {
                    auth_generation: 2,
                    ..before
                },
                &target,
                110
            ),
            Err(JournalError::Stale)
        ));
        let seq = journal
            .claim_codex_native(scope, task, before, &target, 110)
            .unwrap();
        let fence = Fence {
            last_seq: seq,
            ..before
        };
        let a = uuid::Uuid::new_v4().to_string();
        let b = uuid::Uuid::new_v4().to_string();
        assert!(journal
            .claim_codex_native(scope, task, fence, &target, 111)
            .is_err());
        assert!(journal
            .set_codex_native_ids(scope, task, fence, &target, &a, Some(&b))
            .is_err());
        journal
            .set_codex_native_ids(scope, task, fence, &target, &a, None)
            .unwrap();
        assert!(journal
            .set_codex_native_ids(scope, task, fence, &target, &b, Some(&b))
            .is_err());
        journal
            .set_codex_native_ids(scope, task, fence, &target, &a, Some(&b))
            .unwrap();
        assert!(journal
            .set_codex_native_ids(scope, task, fence, &target, &a, Some(&b))
            .is_err());
        drop(journal);
        let mut reopened = TaskJournal::open(&path).unwrap();
        reopened.recover_local(scope, 120).unwrap();
        assert_eq!(
            reopened.get(scope, task).unwrap().unwrap().state,
            "outcome_unknown"
        );
        assert!(reopened
            .claim_codex_native(scope, task, fence, &target, 121)
            .is_err());
        assert!(reopened
            .set_codex_native_ids(scope, task, fence, &target, &a, Some(&b))
            .is_err());
    }
}
