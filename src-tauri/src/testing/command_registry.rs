//! Every command is listed in three places: `generate_handler!` in lib.rs, the app manifest in
//! build.rs (from which the `allow-*` permissions are generated) and a capability that grants
//! it. A command missing from either of the last two is denied at run time, which is easy to
//! miss: `agent_goal` was registered for days without being callable. These tests keep the
//! lists together until they come from one source.

use std::collections::BTreeSet;

const LIB: &str = include_str!("../lib.rs");
const BUILD: &str = include_str!("../../build.rs");
const CAPABILITIES: [&str; 2] = [
    include_str!("../../capabilities/main.json"),
    include_str!("../../capabilities/workspace-window.json"),
];

/// The text between `start` and the first `end` after it.
fn between<'a>(text: &'a str, start: &str, end: &str) -> &'a str {
    let from = text.find(start).map(|at| at + start.len()).expect(start);
    let to = text[from..].find(end).map(|at| from + at).expect(end);
    &text[from..to]
}

/// The commands `generate_handler!` registers, by function name.
fn handled() -> BTreeSet<String> {
    between(LIB, "tauri::generate_handler![", "])")
        .split(',')
        .filter_map(|path| path.trim().rsplit("::").next())
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect()
}

/// The commands build.rs puts in the app manifest.
fn manifested() -> BTreeSet<String> {
    between(BUILD, ".commands(&[", "])")
        .split(',')
        .map(|name| name.trim().trim_matches('"'))
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect()
}

/// The app commands some capability grants (`allow-foo-bar` grants `foo_bar`).
fn granted() -> BTreeSet<String> {
    CAPABILITIES
        .iter()
        .flat_map(|capability| capability.split('"'))
        .filter_map(|word| word.strip_prefix("allow-"))
        .map(|name| name.replace('-', "_"))
        .collect()
}

#[test]
fn every_registered_command_is_in_the_manifest_and_granted() {
    let handled = handled();
    assert!(handled.len() > 100, "the handler list was not read");
    let manifested = manifested();
    let granted = granted();
    let unlisted: Vec<_> = handled.difference(&manifested).collect();
    assert!(
        unlisted.is_empty(),
        "registered but not in build.rs: {unlisted:?}"
    );
    let stale: Vec<_> = manifested.difference(&handled).collect();
    assert!(
        stale.is_empty(),
        "in build.rs but not registered: {stale:?}"
    );
    let ungranted: Vec<_> = handled.difference(&granted).collect();
    assert!(
        ungranted.is_empty(),
        "registered but no capability grants: {ungranted:?}"
    );
}
