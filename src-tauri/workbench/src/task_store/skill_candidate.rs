use super::*;

// The host supplies these only after resolving current workspace and its installed
// manifest; neither an inference reply nor an IPC payload is an approval receipt.
#[derive(Clone, Copy)]
pub(crate) struct CandidateScope<'a> {
    pub(crate) owner: Scope<'a>,
    pub(crate) project: &'a str,
    pub(crate) skill: &'a str,
}
#[derive(Clone, Copy)]
pub(crate) struct Snapshot<'a> {
    pub(crate) id: &'a str,
    pub(crate) baseline: [u8; 32],
    pub(crate) content: [u8; 32],
    pub(crate) epoch: i64,
}
#[derive(Clone, Copy)]
pub(crate) struct IsolatedTests {
    pub(crate) evidence: [u8; 32],
    pub(crate) old_failure_replayed: bool,
    pub(crate) corrected_result: bool,
    pub(crate) normal_control: bool,
    pub(crate) negative_control: bool,
    pub(crate) old_templates: bool,
    pub(crate) authorization_denied: bool,
}
impl IsolatedTests {
    fn passed(self) -> bool {
        self.old_failure_replayed
            && self.corrected_result
            && self.normal_control
            && self.negative_control
            && self.old_templates
            && self.authorization_denied
    }
}
impl TaskJournal {
    pub(crate) fn candidate_draft(
        &mut self,
        scope: CandidateScope<'_>,
        snapshot: Snapshot<'_>,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if snapshot.id.is_empty() || snapshot.epoch != 1 || snapshot.baseline == snapshot.content {
            return Err(JournalError::Invalid);
        }
        let count=tx.execute("INSERT INTO skill_candidate(subject,source,scope_key,skill,candidate,baseline,content,epoch,state)
            VALUES(?1,?2,?3,?4,?5,?6,?7,1,'draft') ON CONFLICT DO NOTHING",
            params![scope.owner.subject,scope.owner.source,scope.project,scope.skill,snapshot.id,snapshot.baseline.as_slice(),snapshot.content.as_slice()])?;
        if count != 1 {
            return Err(JournalError::KeyConflict);
        }
        tx.commit()?;
        Ok(())
    }
    // Clear prior evidence/approval and advance before any rerun or changed content.
    pub(crate) fn candidate_retest(
        &mut self,
        scope: CandidateScope<'_>,
        snapshot: Snapshot<'_>,
        current_baseline: [u8; 32],
        current_content: [u8; 32],
    ) -> Result<i64, JournalError> {
        if current_baseline == current_content {
            return Err(JournalError::Invalid);
        }
        let next = snapshot.epoch.checked_add(1).ok_or(JournalError::Invalid)?;
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let count = tx.execute(
            "UPDATE skill_candidate SET epoch=?1, baseline=?2,content=?3,state='testing',facts=NULL
            WHERE subject=?4 AND source=?5 AND scope_key=?6 AND skill=?7 AND candidate=?8
              AND baseline=?9 AND content=?10 AND epoch=?11 AND state NOT IN ('active','retired')",
            params![
                next,
                current_baseline.as_slice(),
                current_content.as_slice(),
                scope.owner.subject,
                scope.owner.source,
                scope.project,
                scope.skill,
                snapshot.id,
                snapshot.baseline.as_slice(),
                snapshot.content.as_slice(),
                snapshot.epoch
            ],
        )?;
        if count != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(next)
    }
    pub(crate) fn candidate_test_result(
        &mut self,
        scope: CandidateScope<'_>,
        snapshot: Snapshot<'_>,
        report: IsolatedTests,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let state = if report.passed() { "tested" } else { "failed" };
        let count = tx.execute(
            "UPDATE skill_candidate SET state=?1,facts=?2
          WHERE subject=?3 AND source=?4 AND scope_key=?5 AND skill=?6 AND candidate=?7
            AND baseline=?8 AND content=?9 AND epoch=?10 AND state='testing'",
            params![
                state,
                report.evidence.as_slice(),
                scope.owner.subject,
                scope.owner.source,
                scope.project,
                scope.skill,
                snapshot.id,
                snapshot.baseline.as_slice(),
                snapshot.content.as_slice(),
                snapshot.epoch
            ],
        )?;
        if count != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(())
    }
    pub(crate) fn candidate_approve(
        &mut self,
        scope: CandidateScope<'_>,
        snapshot: Snapshot<'_>,
        evidence: [u8; 32],
        confirmed: bool,
    ) -> Result<(), JournalError> {
        if !confirmed {
            return Err(JournalError::Invalid);
        }
        self.candidate_transition(scope, snapshot, evidence, "tested", "approved")
    }
    // Both digests have already been recomputed by the host from the installed
    // bundle. No dynamic upload, alternate hash, or caller-supplied scripts.
    pub(crate) fn candidate_activate(
        &mut self,
        scope: CandidateScope<'_>,
        snapshot: Snapshot<'_>,
        evidence: [u8; 32],
        installed: Option<([u8; 32], [u8; 32])>,
        fresh_authority: bool,
    ) -> Result<(), JournalError> {
        if !fresh_authority || installed != Some((snapshot.baseline, snapshot.content)) {
            return Err(JournalError::Unsupported);
        }
        self.candidate_transition(scope, snapshot, evidence, "approved", "active")
    }
    pub(crate) fn candidate_rollback(
        &mut self,
        scope: CandidateScope<'_>,
        snapshot: Snapshot<'_>,
        evidence: [u8; 32],
        still_installed_baseline: Option<[u8; 32]>,
        fresh_authority: bool,
    ) -> Result<(), JournalError> {
        if !fresh_authority || still_installed_baseline != Some(snapshot.baseline) {
            return Err(JournalError::Unsupported);
        }
        self.candidate_transition(scope, snapshot, evidence, "active", "retired")
    }
    fn candidate_transition(
        &mut self,
        scope: CandidateScope<'_>,
        snapshot: Snapshot<'_>,
        evidence: [u8; 32],
        old: &str,
        new: &str,
    ) -> Result<(), JournalError> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let count = tx.execute(
            "UPDATE skill_candidate SET state=?1
          WHERE subject=?2 AND source=?3 AND scope_key=?4 AND skill=?5 AND candidate=?6
            AND baseline=?7 AND content=?8 AND epoch=?9 AND facts=?10 AND state=?11",
            params![
                new,
                scope.owner.subject,
                scope.owner.source,
                scope.project,
                scope.skill,
                snapshot.id,
                snapshot.baseline.as_slice(),
                snapshot.content.as_slice(),
                snapshot.epoch,
                evidence.as_slice(),
                old
            ],
        )?;
        if count != 1 {
            return Err(JournalError::Stale);
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changed_content_retests_invalidate_approval_restart_and_rollback_keep_boundaries() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("journal");
        let mut j = TaskJournal::open(&path).unwrap();
        let scope = CandidateScope {
            owner: Scope {
                subject: "user",
                source: "desktop",
            },
            project: "one",
            skill: "create-audio",
        };
        let snap = Snapshot {
            id: "review",
            baseline: [1; 32],
            content: [2; 32],
            epoch: 1,
        };
        let report = IsolatedTests {
            evidence: [3; 32],
            old_failure_replayed: true,
            corrected_result: true,
            normal_control: true,
            negative_control: true,
            old_templates: true,
            authorization_denied: true,
        };
        j.candidate_draft(scope, snap).unwrap();
        let running = Snapshot {
            epoch: j
                .candidate_retest(scope, snap, snap.baseline, snap.content)
                .unwrap(),
            ..snap
        };
        assert!(j
            .candidate_approve(scope, running, report.evidence, true)
            .is_err());
        j.candidate_test_result(scope, running, report).unwrap();
        j.candidate_approve(scope, running, report.evidence, true)
            .unwrap();
        let changed = Snapshot {
            content: [4; 32],
            epoch: j
                .candidate_retest(scope, running, running.baseline, [4; 32])
                .unwrap(),
            ..running
        };
        assert!(j
            .candidate_activate(
                scope,
                running,
                report.evidence,
                Some((running.baseline, running.content)),
                true
            )
            .is_err());
        assert!(j.candidate_test_result(scope, running, report).is_err());
        j.candidate_test_result(
            scope,
            changed,
            IsolatedTests {
                negative_control: false,
                ..report
            },
        )
        .unwrap();
        assert!(j
            .candidate_approve(scope, changed, report.evidence, true)
            .is_err());
        let interrupted = Snapshot {
            epoch: j
                .candidate_retest(scope, changed, [5; 32], changed.content)
                .unwrap(),
            baseline: [5; 32],
            ..changed
        };
        drop(j);
        let mut j = TaskJournal::open(&path).unwrap();
        j.recover_local(scope.owner, 500).unwrap();
        assert!(j.candidate_test_result(scope, interrupted, report).is_err());
        let stopped = Snapshot {
            epoch: interrupted.epoch + 1,
            ..interrupted
        };
        let tested = Snapshot {
            epoch: j
                .candidate_retest(scope, stopped, stopped.baseline, stopped.content)
                .unwrap(),
            ..stopped
        };
        j.candidate_test_result(scope, tested, report).unwrap();
        assert!(j
            .candidate_approve(
                CandidateScope {
                    project: "other",
                    ..scope
                },
                tested,
                report.evidence,
                true
            )
            .is_err());
        j.candidate_approve(scope, tested, report.evidence, true)
            .unwrap();
        assert!(j
            .candidate_activate(scope, tested, report.evidence, None, true)
            .is_err());
        assert!(j
            .candidate_activate(
                scope,
                tested,
                report.evidence,
                Some((tested.baseline, tested.content)),
                false
            )
            .is_err());
        // Simulated manifests prove the state machine, NOT that an alternative binary is bundled.
        j.candidate_activate(
            scope,
            tested,
            report.evidence,
            Some((tested.baseline, tested.content)),
            true,
        )
        .unwrap();
        assert!(j
            .candidate_rollback(scope, tested, report.evidence, None, true)
            .is_err());
        j.candidate_rollback(scope, tested, report.evidence, Some(tested.baseline), true)
            .unwrap();
        assert!(j
            .candidate_activate(
                scope,
                tested,
                report.evidence,
                Some((tested.baseline, tested.content)),
                true
            )
            .is_err());
    }
}
