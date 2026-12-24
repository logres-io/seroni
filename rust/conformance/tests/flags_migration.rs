//! The flag tables are the ones that Java, Go and TypeScript use.
#![allow(clippy::unwrap_used)] // helpers of a test crate, as tests (clippy.toml)

use std::fs;

use seroni_conformance::root;
use seroni_flags::migration_set;

#[test]
fn the_migration_is_the_java_file() {
    let java = fs::read(root().join(
        "../java/seroni-data/src/main/resources/db/migration/flags/V0001__create_feature_flags.sql",
    ))
    .unwrap();
    let set = migration_set();
    assert_eq!(set.module().as_str(), "flags");
    assert_eq!(set.files()[0].bytes(), java.as_slice());
}
