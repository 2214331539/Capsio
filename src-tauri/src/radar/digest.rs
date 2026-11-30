//! A recommendation read closely: why it is for this researcher, what it says point by point,
//! and a fuller summary than the brief's one line. Written for the first entries of the day's
//! brief once it is made, and for any other recommendation the first time it is opened.

use super::judge::{json_in, Budget, SPENT};
use super::store::{Pick, Store};
use super::{Clock, Outside};
use crate::literature::scholar::Kind;
use serde::{Deserialize, Serialize};
use serde_json::json;

const DIGEST: &str = include_str!("prompts/digest.md");
/// Room for the answer and for the thoughts of models that think before answering.
const TOKENS: u32 = 6144;
/// How many of the day's entries are written ahead; the rest are written when opened.
const AHEAD: usize = 6;
const ABSTRACT_CHARS: usize = 3000;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Digest {
    pub reason: String,
    pub summary: String,
    pub points: Vec<Point>,
    /// The project's topics it belongs to.
    #[serde(default)]
    pub topics: Vec<String>,
    /// The library papers it is closest to, by title.
    #[serde(default)]
    pub related: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub label: String,
    pub text: String,
}

fn clipped(text: &str, most: usize) -> String {
    text.trim().chars().take(most).collect()
}

impl Digest {
    /// What can be shown: text of sane length, three points at most, and only topics and
    /// papers the project has.
    fn checked(self, topics: &[String], library: &[String]) -> Option<Self> {
        let reason = clipped(&self.reason, 400);
        let summary = clipped(&self.summary, 700);
        if reason.is_empty() || summary.is_empty() {
            return None;
        }
        let known = |names: Vec<String>, from: &[String], most: usize| -> Vec<String> {
            let mut kept: Vec<String> = Vec::new();
            for name in names {
                let name = name.trim();
                if let Some(found) = from.iter().find(|item| item.trim() == name) {
                    if !kept.contains(found) {
                        kept.push(found.clone());
                    }
                }
            }
            kept.truncate(most);
            kept
        };
        Some(Self {
            reason,
            summary,
            points: self
                .points
                .into_iter()
                .map(|point| Point {
                    label: clipped(&point.label, 8),
                    text: clipped(&point.text, 200),
                })
                .filter(|point| !point.label.is_empty() && !point.text.is_empty())
                .take(3)
                .collect(),
            topics: known(self.topics, topics, 2),
            related: known(self.related, library, 3),
        })
    }
}

/// The work as the model is shown it, after `context` (the project, its papers, the user).
fn request(context: &str, pick: &Pick) -> String {
    let work = &pick.work;
    let mut item = json!({
        "type": match work.kind {
            Kind::Paper => "论文",
            Kind::News => "新闻",
            Kind::Blog => "博客",
        },
        "title": work.title,
        "authors": work.authors.iter().take(8).collect::<Vec<_>>(),
        "venue": work.venue,
        "published": work.published,
        "abstract": work.summary.chars().take(ABSTRACT_CHARS).collect::<String>(),
    });
    if let Some(reason) = &pick.reason {
        item["brief_reason"] = json!(reason);
    }
    if let Some(cites) = &pick.cites {
        item["cites"] = json!(format!("引用了文献库里的《{cites}》"));
    }
    format!(
        "{context}\n\n要解读的内容：\n{}",
        serde_json::to_string_pretty(&item).unwrap_or_default()
    )
}

/// Writes one work's digest. `ask` is the model call: through the day's budget in a pass,
/// directly when the user opens it.
pub(crate) fn write(
    ask: &mut dyn FnMut(&str, &str, u32) -> Result<String, String>,
    context: &str,
    topics: &[String],
    library: &[String],
    pick: &Pick,
) -> Result<Digest, String> {
    let answer = ask(DIGEST, &request(context, pick), TOKENS)?;
    json_in::<Digest>(&answer)
        .and_then(|digest| digest.checked(topics, library))
        .ok_or_else(|| "模型没有写出可用的解读，请稍后重试。".into())
}

/// Writes ahead for the first entries of today's brief. Stops quietly at the day's budget;
/// one that fails is written when opened.
#[allow(clippy::too_many_arguments)]
pub(crate) fn ahead(
    store: &Store,
    outside: &dyn Outside,
    budget: &mut Budget,
    project: &str,
    context: &str,
    topics: &[String],
    library: &[String],
    clock: &Clock,
) -> Result<(), String> {
    let Some(entries) = store.brief(project, &clock.day)? else {
        return Ok(());
    };
    for entry in entries.iter().take(AHEAD) {
        if store.digest(project, &entry.id)?.is_some() {
            continue;
        }
        let Some(pick) = store.pick(project, &entry.id)? else {
            continue;
        };
        let mut ask =
            |system: &str, user: &str, tokens: u32| budget.ask(outside, system, user, tokens);
        match write(&mut ask, context, topics, library, &pick) {
            Ok(digest) => store.set_digest(project, &entry.id, &digest, clock.now)?,
            Err(error) if error == SPENT => return Ok(()),
            Err(_) => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_digest_keeps_only_what_the_project_has() {
        let digest = Digest {
            reason: "  和 A-MEM 一样做记忆组织。 ".into(),
            summary: "提出分层记忆。".into(),
            points: vec![
                Point {
                    label: "问题".into(),
                    text: "长对话里记忆检索变慢".into(),
                },
                Point {
                    label: "".into(),
                    text: "空标签的不要".into(),
                },
                Point {
                    label: "方法".into(),
                    text: "按主题分层".into(),
                },
                Point {
                    label: "结果".into(),
                    text: "检索快一倍".into(),
                },
                Point {
                    label: "多余".into(),
                    text: "第四条不要".into(),
                },
            ],
            topics: vec!["长期记忆".into(), "不存在的主题".into()],
            related: vec!["A-MEM".into(), "A-MEM".into(), "编造的论文".into()],
        };
        let checked = digest
            .checked(&["长期记忆".into()], &["A-MEM".into(), "MemGPT".into()])
            .unwrap();
        assert_eq!(checked.reason, "和 A-MEM 一样做记忆组织。");
        assert_eq!(
            checked
                .points
                .iter()
                .map(|p| p.label.as_str())
                .collect::<Vec<_>>(),
            ["问题", "方法", "结果"]
        );
        assert_eq!(checked.topics, ["长期记忆"]);
        assert_eq!(checked.related, ["A-MEM"]);
        let empty = Digest {
            reason: " ".into(),
            ..checked
        };
        assert!(empty.checked(&[], &[]).is_none());
    }
}
