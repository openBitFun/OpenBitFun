use std::path::PathBuf;

pub(crate) fn load_fixture_bytes(relative_path: &str) -> Vec<u8> {
    let fixture_path = fixtures_root().join(relative_path);
    std::fs::read(&fixture_path)
        .unwrap_or_else(|err| panic!("failed to read fixture {}: {}", fixture_path.display(), err))
}

fn fixtures_root() -> PathBuf {
    // The SDK ships the wire captures with its standalone stream tests.
    // Replay those same bytes through the product adapters and event sink.
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../third_party/agent-sdk/src/crates/runtime/tests/fixtures")
}
