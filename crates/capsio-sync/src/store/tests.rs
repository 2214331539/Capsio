use super::*;
use serde_json::json;

#[test]
fn joins_papers_with_translations_records_notes_and_progress() {
    let dir = tempfile::tempdir().unwrap();
    let store = SyncStore::open(dir.path()).unwrap();
    store
        .upsert_projects(&[CloudProject {
            id: "p1".into(),
            name: "Diffusion".into(),
            role: "owner".into(),
            owner_id: Some("u1".into()),
            color: None,
            description: None,
            change_seq: 10,
            cursor: 0,
            updated_at: Some("2026-12-04T00:00:00Z".into()),
            synced_at: None,
        }])
        .unwrap();

    let pdf_fp = "a".repeat(64);
    let rec_fp = "b".repeat(64);
    let trans_fp = "c".repeat(64);
    let note_fp = "d".repeat(64);

    let record_bytes = serde_json::to_vec(&json!({
        "version": 1,
        "reference": {
            "title": "Attention Is All You Need",
            "authors": ["Vaswani, Ashish"],
            "year": "2017",
            "venue": "NeurIPS"
        },
        "annotations": [{ "id": "h1", "kind": "highlight", "page": 0 }]
    }))
    .unwrap();
    store
        .put_cached_blob(&rec_fp, &record_bytes, false)
        .unwrap();

    store
        .apply_entities(
            "p1",
            &[
                SyncEntity {
                    domain: "library".into(),
                    path: "Core/attention.pdf".into(),
                    revision: 1,
                    change_seq: 1,
                    deleted: false,
                    hash: Some(pdf_fp.clone()),
                    size: Some(1_200_000),
                    blob_id: Some("b-pdf".into()),
                    content: None,
                    updated_at: Some("2026-12-04T01:00:00Z".into()),
                },
                SyncEntity {
                    domain: "library".into(),
                    path: format!(".scientify/papers/{pdf_fp}.json"),
                    revision: 1,
                    change_seq: 2,
                    deleted: false,
                    hash: Some(rec_fp),
                    size: Some(record_bytes.len() as u64),
                    blob_id: Some("b-rec".into()),
                    content: None,
                    updated_at: Some("2026-12-04T01:01:00Z".into()),
                },
                SyncEntity {
                    domain: "library".into(),
                    path: format!(".scientify/translations/{pdf_fp}.pdf"),
                    revision: 1,
                    change_seq: 3,
                    deleted: false,
                    hash: Some(trans_fp),
                    size: Some(1_500_000),
                    blob_id: Some("b-tr".into()),
                    content: None,
                    updated_at: Some("2026-12-04T01:02:00Z".into()),
                },
                SyncEntity {
                    domain: "library".into(),
                    path: "Core/attention.notes.md".into(),
                    revision: 1,
                    change_seq: 4,
                    deleted: false,
                    hash: Some(note_fp),
                    size: Some(42),
                    blob_id: Some("b-note".into()),
                    content: None,
                    updated_at: Some("2026-12-04T01:03:00Z".into()),
                },
            ],
            4,
            "2026-12-04T02:00:00Z",
        )
        .unwrap();

    store
        .save_reading_progress("p1:Core/attention.pdf", 4, 0.35, "translation")
        .unwrap();

    let papers = store.list_papers("p1").unwrap();
    assert_eq!(papers.len(), 1);
    let p = &papers[0];
    assert_eq!(p.folder, "Core");
    assert_eq!(p.title, "Attention Is All You Need");
    assert_eq!(p.year.as_deref(), Some("2017"));
    assert!(p.has_translation);
    assert!(p.has_note);
    assert_eq!(p.highlight_count, 1);
    assert_eq!(p.progress.as_ref().unwrap().page, 4);
    assert_eq!(p.progress.as_ref().unwrap().mode, "translation");
}

#[test]
fn clear_cache_respects_pinned_items() {
    let dir = tempfile::tempdir().unwrap();
    let store = SyncStore::open(dir.path()).unwrap();
    let pinned = "1".repeat(64);
    let temp = "2".repeat(64);
    store
        .put_cached_blob(&pinned, b"pinned-data", true)
        .unwrap();
    store
        .put_cached_blob(&temp, b"temp-data-1234", false)
        .unwrap();

    let after = store.clear_cache(true).unwrap();
    assert_eq!(after.item_count, 1);
    assert_eq!(after.pinned_bytes, 11);
    assert!(store.read_cached_blob(&pinned).unwrap().is_some());
    assert!(store.read_cached_blob(&temp).unwrap().is_none());
}

#[test]
fn outbox_coalesces_repeated_offline_edits_and_preserves_base_revision() {
    let dir = tempfile::tempdir().unwrap();
    let store = SyncStore::open(dir.path()).unwrap();
    let id1 = store
        .enqueue_outbox(
            "p1",
            "library",
            "paper.notes.md",
            "text/markdown",
            3,
            b"draft v1",
            "pending",
            Some("offline"),
        )
        .unwrap();
    let id2 = store
        .enqueue_outbox(
            "p1",
            "library",
            "paper.notes.md",
            "text/markdown",
            3,
            b"draft v2",
            "conflict",
            Some("conflict rev 4"),
        )
        .unwrap();
    assert_eq!(id1, id2);
    let items = store.list_outbox().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].base_revision, 3);
    assert_eq!(items[0].payload, b"draft v2");
    assert_eq!(items[0].status, "conflict");
    store.delete_outbox(id1).unwrap();
    assert!(store.list_outbox().unwrap().is_empty());
}

#[test]
fn reads_synced_experiments_and_runs_with_array_and_map_metrics() {
    let dir = tempfile::tempdir().unwrap();
    let store = SyncStore::open(dir.path()).unwrap();
    store
        .apply_entities(
            "p1",
            &[
                SyncEntity {
                    domain: "experiment".into(),
                    path: "exp1".into(),
                    revision: 1,
                    change_seq: 1,
                    deleted: false,
                    hash: None,
                    size: None,
                    blob_id: None,
                    content: Some(json!({
                        "id": "exp1",
                        "name": "主干消融",
                        "purpose": "验证注意力稀疏化提速效果",
                        "updatedAt": "2026-12-06T08:00:00Z"
                    })),
                    updated_at: Some("2026-12-06T08:00:00Z".into()),
                },
                SyncEntity {
                    domain: "run".into(),
                    path: "run1".into(),
                    revision: 1,
                    change_seq: 2,
                    deleted: false,
                    hash: None,
                    size: None,
                    blob_id: None,
                    content: Some(json!({
                        "id": "run1",
                        "experimentId": "exp1",
                        "name": "epoch-30-baseline",
                        "status": "completed",
                        "model": "Qwen2.5-VL-7B",
                        "dataset": "MementoBench",
                        "branch": "main",
                        "gitCommit": "6cbe8e6123456789",
                        "exitCode": 0,
                        "metrics": [
                            { "name": "accuracy", "value": 0.874 },
                            { "name": "latency_ms", "value": 42.0 }
                        ],
                        "updatedAt": "2026-12-06T09:30:00Z"
                    })),
                    updated_at: Some("2026-12-06T09:30:00Z".into()),
                },
            ],
            2,
            "2026-12-06T10:00:00Z",
        )
        .unwrap();

    let board = store.list_experiments_and_runs("p1").unwrap();
    assert_eq!(board.experiments.len(), 1);
    assert_eq!(board.experiments[0].run_count, 1);
    assert_eq!(board.runs.len(), 1);
    assert_eq!(board.runs[0].metrics.len(), 2);
    assert_eq!(board.runs[0].metrics[0].name, "accuracy");
    assert_eq!(board.runs[0].metrics[0].value, "0.874");
    assert_eq!(board.runs[0].metrics[1].value, "42");
}
