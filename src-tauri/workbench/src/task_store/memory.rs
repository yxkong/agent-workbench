//! Preference metadata stays in the existing per-product task journal.
//! No free-text model output, file bytes, or permissions are stored.
use super::{JournalError, Scope, TaskJournal};
use rusqlite::{params, OptionalExtension, TransactionBehavior};

const PURPOSE: &str = "template_revision";
const MAX_TIME: i64 = 8_640_000_000_000_000;

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OfficeMemory {
    Ppt,
    Word,
    Excel,
    Html,
}
impl OfficeMemory {
    pub(crate) fn manifest(self) -> &'static str {
        match self {
            Self::Ppt => include_str!("../../../../src/creation/skills/ppt/workflow.json"),
            Self::Word => include_str!("../../../../src/creation/skills/word/workflow.json"),
            Self::Excel => include_str!("../../../../src/creation/skills/excel/workflow.json"),
            Self::Html => include_str!("../../../../src/creation/skills/html/workflow.json"),
        }
    }
    fn key(self) -> &'static str {
        match self {
            Self::Ppt => "keep_master",
            Self::Word | Self::Excel | Self::Html => "reuse_layout",
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct PreferenceScope<'a> {
    pub(crate) owner: Scope<'a>,
    /// Empty means explicitly personal; no inferred project or cross-scope fallback.
    pub(crate) project: &'a str,
    pub(crate) skill_version: &'a str,
    pub(crate) skill: &'a str,
    pub(crate) kind: OfficeMemory,
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SavePreference {
    Current { id: String, revision: i64 },
    Deleted,
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Preference {
    pub(crate) id: String,
    pub(crate) revision: i64,
    pub(crate) reuse_layout: bool,
}
fn valid(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
}
impl PreferenceScope<'_> {
    fn validate(self) -> Result<(), JournalError> {
        if !valid(self.owner.subject)
            || !valid(self.owner.source)
            || (!self.project.is_empty() && !valid(self.project))
            || !valid(self.skill_version)
            || !valid(self.skill)
        {
            return Err(JournalError::Invalid);
        }
        Ok(())
    }
}
impl TaskJournal {
    /// Only the explicit user-facing save adapter can call this method. A new
    /// intent key is generated for each deliberate user action, never a model.
    pub(crate) fn save_office_preference(
        &mut self,
        scope: PreferenceScope<'_>,
        user_confirmed: bool,
        intent: &str,
        reuse_layout: bool,
        now: i64,
        expiry: i64,
    ) -> Result<SavePreference, JournalError> {
        scope.validate()?;
        if !user_confirmed || !valid(intent) || now < 0 || expiry <= now || expiry > MAX_TIME {
            return Err(JournalError::Invalid);
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let original = tx.query_row(
            "SELECT id,revision,deleted,bool_value,expires_ms FROM memory_preferences
             WHERE subject=?1 AND source=?2 AND project=?3 AND skill=?4 AND purpose=?5 AND version=?6 AND intent=?7",
            params![scope.owner.subject,scope.owner.source,scope.project,scope.skill,PURPOSE,scope.skill_version,intent],
            |row| Ok((row.get::<_,String>(0)?,row.get::<_,i64>(1)?,row.get::<_,bool>(2)?,
                row.get::<_,Option<bool>>(3)?,row.get::<_,i64>(4)?)),
        ).optional()?;
        if let Some((id, revision, deleted, value, expires)) = original {
            if deleted || expires <= now {
                return Ok(SavePreference::Deleted);
            }
            if value != Some(reuse_layout) {
                return Err(JournalError::KeyConflict);
            }
            return Ok(SavePreference::Current { id, revision });
        }
        tx.execute(
            "UPDATE memory_preferences SET bool_value=NULL,deleted=1,revision=revision+1 WHERE subject=?1 AND
             source=?2 AND project=?3 AND skill=?4 AND purpose=?5 AND version=?6 AND pref_key=?7 AND deleted=0 AND expires_ms<=?8",
            params![scope.owner.subject,scope.owner.source,scope.project,scope.skill,PURPOSE,scope.skill_version,scope.kind.key(),now],
        )?;
        let occupied: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM memory_preferences WHERE subject=?1 AND source=?2 AND project=?3 AND
             skill=?4 AND purpose=?5 AND version=?6 AND pref_key=?7 AND deleted=0)",
            params![scope.owner.subject,scope.owner.source,scope.project,scope.skill,PURPOSE,scope.skill_version,scope.kind.key()],
            |row| row.get(0))?;
        if occupied {
            return Err(JournalError::KeyConflict);
        }
        let id = uuid::Uuid::new_v4().to_string();
        tx.execute("INSERT INTO memory_preferences(id,subject,source,project,skill,purpose,version,pref_key,intent,revision,bool_value,expires_ms,deleted)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,1,?10,?11,0)",
            params![id,scope.owner.subject,scope.owner.source,scope.project,scope.skill,PURPOSE,scope.skill_version,scope.kind.key(),intent,reuse_layout,expiry])?;
        tx.commit()?;
        Ok(SavePreference::Current { id, revision: 1 })
    }
    pub(crate) fn read_office_preference(
        &self,
        scope: PreferenceScope<'_>,
        now: i64,
    ) -> Result<Option<Preference>, JournalError> {
        scope.validate()?;
        self.0.query_row(
            "SELECT id,revision,bool_value FROM memory_preferences WHERE subject=?1 AND source=?2 AND project=?3 AND skill=?4
             AND purpose=?5 AND version=?6 AND pref_key=?7 AND deleted=0 AND expires_ms>?8",
            params![scope.owner.subject,scope.owner.source,scope.project,scope.skill,PURPOSE,scope.skill_version,scope.kind.key(),now],
            |row| Ok(Preference {id:row.get(0)?,revision:row.get(1)?,reuse_layout:row.get(2)?}),
        ).optional().map_err(Into::into)
    }
    pub(crate) fn delete_office_preference(
        &mut self,
        scope: PreferenceScope<'_>,
        id: &str,
        revision: i64,
    ) -> Result<(), JournalError> {
        scope.validate()?;
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute(
            "UPDATE memory_preferences SET bool_value=NULL,deleted=1,revision=revision+1 WHERE
             id=?1 AND subject=?2 AND source=?3 AND project=?4 AND skill=?5 AND purpose=?6 AND version=?7
             AND pref_key=?8 AND deleted=0 AND revision=?9",
            params![id,scope.owner.subject,scope.owner.source,scope.project,scope.skill,PURPOSE,scope.skill_version,scope.kind.key(),revision])?
            != 1 { return Err(JournalError::Stale); }
        tx.commit()?;
        Ok(())
    }
    pub(crate) fn amend_office_preference(
        &mut self,
        scope: PreferenceScope<'_>,
        id: &str,
        revision: i64,
        user_confirmed: bool,
        reuse_layout: bool,
        now: i64,
    ) -> Result<i64, JournalError> {
        scope.validate()?;
        if !user_confirmed {
            return Err(JournalError::Invalid);
        }
        let next = revision.checked_add(1).ok_or(JournalError::Invalid)?;
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute(
            "UPDATE memory_preferences SET bool_value=?1,revision=?2 WHERE id=?3 AND subject=?4 AND source=?5
             AND project=?6 AND skill=?7 AND purpose=?8 AND version=?9 AND pref_key=?10 AND deleted=0 AND revision=?11 AND expires_ms>?12",
            params![reuse_layout,next,id,scope.owner.subject,scope.owner.source,scope.project,scope.skill,PURPOSE,scope.skill_version,scope.kind.key(),revision,now],
        )? != 1 { return Err(JournalError::Stale); }
        tx.commit()?;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wb75_preference_respects_explicit_intent_scope_and_tombstone_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("journal");
        let owner = Scope {
            subject: "local",
            source: "base",
        };
        let scope = PreferenceScope {
            owner,
            project: "a",
            skill: "create-ppt",
            skill_version: "1",
            kind: OfficeMemory::Ppt,
        };
        let mut db = TaskJournal::open(&path).unwrap();
        assert!(db
            .save_office_preference(scope, false, "explicit", true, 10, 100)
            .is_err());
        let SavePreference::Current { id, revision } = db
            .save_office_preference(scope, true, "explicit", true, 10, 100)
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(
            db.save_office_preference(scope, true, "explicit", true, 11, 101)
                .unwrap(),
            SavePreference::Current {
                id: id.clone(),
                revision
            }
        );
        assert!(db
            .read_office_preference(
                PreferenceScope {
                    project: "b",
                    ..scope
                },
                11
            )
            .unwrap()
            .is_none());
        let word = PreferenceScope {
            skill: "create-word",
            kind: OfficeMemory::Word,
            ..scope
        };
        assert!(db.read_office_preference(word, 11).unwrap().is_none());
        assert!(db.delete_office_preference(word, &id, revision).is_err());
        db.save_office_preference(word, true, "word-only", false, 11, 100)
            .unwrap();
        assert!(
            db.read_office_preference(scope, 11)
                .unwrap()
                .unwrap()
                .reuse_layout
        );
        assert!(
            !db.read_office_preference(word, 11)
                .unwrap()
                .unwrap()
                .reuse_layout
        );
        assert!(db
            .read_office_preference(
                PreferenceScope {
                    owner: Scope {
                        subject: "other",
                        ..owner
                    },
                    ..scope
                },
                11
            )
            .unwrap()
            .is_none());
        assert!(db
            .read_office_preference(
                PreferenceScope {
                    skill_version: "2",
                    ..scope
                },
                11
            )
            .unwrap()
            .is_none());
        assert!(db.read_office_preference(scope, 100).unwrap().is_none());
        assert!(db
            .delete_office_preference(scope, &id, revision + 1)
            .is_err());
        assert!(db
            .amend_office_preference(scope, &id, revision, false, false, 12)
            .is_err());
        let next = db
            .amend_office_preference(scope, &id, revision, true, false, 12)
            .unwrap();
        assert!(
            !db.read_office_preference(scope, 12)
                .unwrap()
                .unwrap()
                .reuse_layout
        );
        assert!(db
            .amend_office_preference(scope, &id, revision, true, true, 12)
            .is_err());
        db.delete_office_preference(scope, &id, next).unwrap();
        drop(db);
        let mut restarted = TaskJournal::open(&path).unwrap();
        assert_eq!(
            restarted
                .save_office_preference(scope, true, "explicit", true, 12, 100)
                .unwrap(),
            SavePreference::Deleted
        );
        assert!(restarted
            .read_office_preference(scope, 12)
            .unwrap()
            .is_none());
        assert_eq!(
            restarted
                .0
                .query_row(
                    "SELECT bool_value FROM memory_preferences WHERE id=?1",
                    [&id],
                    |r| r.get::<_, Option<bool>>(0)
                )
                .unwrap(),
            None
        );
        let SavePreference::Current { id: new, .. } = restarted
            .save_office_preference(scope, true, "new-intent", false, 12, 100)
            .unwrap()
        else {
            panic!()
        };
        assert_ne!(id, new);
    }
}

pub(crate) fn fact_terms(text: &str) -> Vec<String> {
    fn is_cjk(c: char) -> bool {
        matches!(c, '\u{3400}'..='\u{9fff}')
    }
    let mut terms = Vec::new();
    for token in text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|token| !token.is_empty())
        .take(16)
    {
        let chars: Vec<_> = token.chars().take(48).collect();
        if chars.iter().copied().all(is_cjk) && chars.len() > 1 {
            for pair in chars.windows(2) {
                let term = pair.iter().collect::<String>();
                if !terms.contains(&term) {
                    terms.push(term);
                }
                if terms.len() == 16 {
                    return terms;
                }
            }
        } else if token.len() < 64 && !terms.iter().any(|value| value == token) {
            terms.push(token.to_owned());
            if terms.len() == 16 {
                return terms;
            }
        }
    }
    terms
}

/// The auth scope is frozen before creating this transient derived index.
/// Only opaque task/evidence pointers and approved search terms are indexed.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct FactScope {
    pub(crate) subject: String,
    pub(crate) source: String,
    pub(crate) project: String,
    pub(crate) generation: i64,
}
pub(crate) struct FactRef {
    pub(crate) id: String,
    pub(crate) terms: Vec<String>,
}
pub(crate) struct FactIndex {
    db: rusqlite::Connection,
    scope: FactScope,
}
impl FactIndex {
    pub(crate) fn new(scope: FactScope) -> Result<Self, JournalError> {
        if !valid(&scope.subject)
            || !valid(&scope.source)
            || !valid(&scope.project)
            || scope.generation < 1
        {
            return Err(JournalError::Invalid);
        }
        let db = rusqlite::Connection::open_in_memory()?;
        db.execute_batch("CREATE VIRTUAL TABLE admitted_facts USING fts5(ref UNINDEXED, tokens, tokenize='unicode61')")?;
        Ok(Self { db, scope })
    }
    pub(crate) fn put(&mut self, scope: &FactScope, item: &FactRef) -> Result<(), JournalError> {
        if scope != &self.scope
            || !valid(&item.id)
            || item.terms.len() > 16
            || item
                .terms
                .iter()
                .any(|term| !valid(term) || !term.chars().all(char::is_alphanumeric))
        {
            return Err(JournalError::Invalid);
        }
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM admitted_facts WHERE ref=?1", [&item.id])?;
        tx.execute(
            "INSERT INTO admitted_facts(ref,tokens) VALUES(?1,?2)",
            params![item.id, item.terms.join(" ").to_lowercase()],
        )?;
        tx.commit()?;
        Ok(())
    }
    pub(crate) fn revoke(&mut self, scope: &FactScope, id: &str) -> Result<(), JournalError> {
        if scope != &self.scope {
            return Err(JournalError::Stale);
        }
        self.db
            .execute("DELETE FROM admitted_facts WHERE ref=?1", [id])?;
        Ok(())
    }
    pub(crate) fn recall(
        &self,
        scope: &FactScope,
        authorized_terms: &[String],
        reread: impl Fn(&str) -> Option<String>,
    ) -> Result<Vec<(String, String)>, JournalError> {
        if scope != &self.scope {
            return Err(JournalError::Stale);
        }
        let terms: Vec<String> = authorized_terms
            .iter()
            .take(16)
            .filter(|term| {
                !term.is_empty() && term.len() < 64 && term.chars().all(char::is_alphanumeric)
            })
            .map(|term| format!("\"{}\"", term.to_lowercase()))
            .collect();
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let mut query = self.db.prepare("SELECT ref FROM admitted_facts WHERE admitted_facts MATCH ?1 ORDER BY rank, ref LIMIT 16")?;
        let hits = query.query_map([terms.join(" OR ")], |row| row.get::<_, String>(0))?;
        let mut result = Vec::new();
        let mut used = 0;
        for id in hits {
            let id = id?;
            let Some(text) = reread(&id) else {
                continue;
            };
            if used + id.len() + text.len() > 2048 {
                continue;
            }
            used += id.len() + text.len();
            result.push((id, text));
            if result.len() == 4 {
                break;
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod index_tests {
    use super::*;

    #[test]
    fn bundled_fts5_finds_chinese_terms_but_candidates_must_be_reread_and_scope_match() {
        let scope = FactScope {
            subject: "local".into(),
            source: "base".into(),
            project: "only".into(),
            generation: 1,
        };
        let mut index = FactIndex::new(scope.clone()).unwrap();
        for (id, terms) in [
            ("first", vec!["配乐", "静音", "收尾"]),
            ("second", vec!["配乐", "收尾"]),
        ] {
            index
                .put(
                    &scope,
                    &FactRef {
                        id: id.into(),
                        terms: terms.iter().map(|v| (*v).into()).collect(),
                    },
                )
                .unwrap();
        }
        let terms = vec!["配乐".into(), "静音".into(), "injection OR *".into()];
        let read =
            |id: &str| (id == "first").then_some("宿主重新核准原件，近静音尾段 1.13 秒".into());
        assert_eq!(index.recall(&scope, &terms, read).unwrap().len(), 1);
        assert!(index
            .recall(
                &FactScope {
                    generation: 2,
                    ..scope.clone()
                },
                &terms,
                read
            )
            .is_err());
        index.revoke(&scope, "first").unwrap();
        assert!(index.recall(&scope, &terms, read).unwrap().is_empty());
    }
}
