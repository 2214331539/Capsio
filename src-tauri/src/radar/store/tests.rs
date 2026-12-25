use super::*;

fn work(id: &str) -> Work {
    Work {
        id: id.into(),
        title: format!("Title {id}"),
        ..Work::default()
    }
}

#[test]
fn works_flow_from_recalled_to_scored_and_briefs_remember_them() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("radar.sqlite")).unwrap();
    assert_eq!(store.add_works(&[work("a"), work("b")], 100).unwrap(), 2);
    assert_eq!(store.add_works(&[work("a")], 200).unwrap(), 0, "seen once");
    assert_eq!(store.unconsidered("p", 0).unwrap().len(), 2);
    store.add_pick("p", "a", 0.4, Stage::Recalled, 100).unwrap();
    store.add_pick("p", "b", 0.7, Stage::Recalled, 100).unwrap();
    assert!(store.unconsidered("p", 0).unwrap().is_empty());
    assert_eq!(store.unconsidered("q", 0).unwrap().len(), 2, "per project");
    let recalled = store.picks("p", Stage::Recalled).unwrap();
    assert_eq!(recalled[0].work.id, "b", "closest first");
    store
        .set_scored("p", "a", 72, "标题", "一句话", "理由")
        .unwrap();
    store.set_stage("p", "b", Stage::Blocked).unwrap();
    let pick = store.pick("p", "a").unwrap().unwrap();
    assert_eq!(
        (pick.score, pick.title.as_deref()),
        (Some(72), Some("标题"))
    );
    store
        .put_brief("p", "2026-11-25", &["a".into()], 300)
        .unwrap();
    assert_eq!(
        store.latest_brief("p").unwrap().unwrap().1,
        [Entry::from("a")]
    );
    assert_eq!(store.briefed_since("p", "2026-11-20").unwrap(), ["a"]);
    assert!(store.briefed_since("p", "2026-11-26").unwrap().is_empty());
}

#[test]
fn briefs_saved_as_lists_of_ids_still_read() {
    assert_eq!(
        entries(r#"["a","b"]"#).unwrap(),
        [Entry::from("a"), Entry::from("b")]
    );
    let event = Entry {
        id: "a".into(),
        also: vec!["b".into()],
    };
    let json = serde_json::to_string(&[event.clone(), Entry::from("c")]).unwrap();
    assert_eq!(json, r#"[{"id":"a","also":["b"]},{"id":"c"}]"#);
    assert_eq!(entries(&json).unwrap(), [event, Entry::from("c")]);
}

#[test]
fn feedback_usage_and_visits_are_kept_per_project() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("radar.sqlite")).unwrap();
    store
        .record("p", "a", Action::Dismissed, Some("unrelated"), 1)
        .unwrap();
    store.record("p", "b", Action::Later, None, 2).unwrap();
    assert_eq!(store.with_action("p", Action::Dismissed).unwrap(), ["a"]);
    store.forget("p", "a", Action::Dismissed).unwrap();
    assert!(store
        .with_action("p", Action::Dismissed)
        .unwrap()
        .is_empty());
    store.spend("2026-11-25", "p", 100).unwrap();
    store.spend("2026-11-25", "p", 50).unwrap();
    assert_eq!(store.tokens("2026-11-25", "p").unwrap(), 150);
    assert_eq!(store.tokens("2026-11-25", "q").unwrap(), 0);
    store.visit("old", 10).unwrap();
    store.visit("new", 20).unwrap();
    assert_eq!(store.visited_since(15).unwrap(), ["new"]);
    assert_eq!(store.visited_since(0).unwrap(), ["new", "old"]);
}
