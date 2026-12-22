//! The shared vectors (`conformance/modules/`), and the check over a small crate.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;
use tempfile::TempDir;

use super::check::{self, Finding};
use super::source::{self, Source};
use super::{BASELINE_FILE, compare, config, findings, run_baseline, run_check, sql};

fn vector(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/modules")
        .join(name);
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect()
}

fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[test]
fn table_uses_match_the_shared_vector() {
    let document = vector("sql.json");
    let known: BTreeMap<String, ()> = strings(&document["known"])
        .into_iter()
        .map(|t| (t, ()))
        .collect();
    let cases = document["uses"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let got = sql::table_uses(case["sql"].as_str().unwrap(), &known);
        let expected = case["expect"].as_array().unwrap();
        assert_eq!(got.len(), expected.len(), "{}: {got:?}", case["name"]);
        for (got, expected) in got.iter().zip(expected) {
            assert_eq!(got.table, expected["table"], "{}", case["name"]);
            assert_eq!(got.write, expected["write"], "{}", case["name"]);
            if let Some(line) = expected["line"].as_u64() {
                assert_eq!(got.line as u64, line, "{}", case["name"]);
            }
        }
    }
}

#[test]
fn owned_tables_match_the_shared_vector() {
    let document = vector("sql.json");
    let cases = document["owned"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let mut owned = BTreeMap::new();
        for migration in strings(&case["migrations"]) {
            sql::created_tables(&migration, "m", &mut owned);
        }
        let got: Vec<String> = owned.into_keys().collect();
        assert_eq!(got, strings(&case["expect"]), "{}", case["name"]);
    }
}

#[test]
fn rules_match_the_shared_vector() {
    let document = vector("rules.json");
    let cases = document["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let temp = TempDir::new().unwrap();
        let dir = temp.path();
        write(dir, "modules.yaml", &case["config"].to_string());
        for (file, text) in case["files"].as_object().unwrap() {
            write(dir, file, text.as_str().unwrap());
        }
        let mut given = Source::default();
        for unit in strings(&case["units"]) {
            fs::create_dir_all(dir.join(&unit)).unwrap();
            given.units.insert(unit, BTreeSet::new());
        }
        for pair in case["imports"].as_array().unwrap() {
            let [from, to] = <[String; 2]>::try_from(strings(pair)).unwrap();
            given.units.get_mut(&from).unwrap().insert(to);
        }
        let found = config::load(dir).and_then(|config| check::check(dir, &config, &given));
        let expect = &case["expect"];
        let refused = expect["error"].as_bool() == Some(true);
        assert_eq!(
            found.is_err(),
            refused,
            "{name}: {:?}",
            found.as_ref().err()
        );
        let Ok(found) = found else { continue };
        let (fresh, fixed) = compare(&found, &strings(&case["baseline"]));
        let fresh: Vec<&str> = fresh.iter().map(|f| f.key.as_str()).collect();
        assert_eq!(fresh, strings(&expect["new"]), "{name}: new");
        if expect.get("fixed").is_some() {
            assert_eq!(fixed, strings(&expect["fixed"]), "{name}: fixed");
        }
    }
}

const CONFIG: &str = "
version: 1
roots: [src/lib, src/main]
modules:
  orders:
    paths: [src/orders]
    tables: [orders]
  transport:
    paths: [src/transport]
    tables: [trips]
";

/// A crate of two modules that keep to themselves.
fn application() -> TempDir {
    let temp = TempDir::new().unwrap();
    let dir = temp.path();
    write(dir, "modules.yaml", CONFIG);
    write(dir, "Cargo.toml", "[package]\nname = \"shop-app\"\n");
    write(dir, "src/lib.rs", "pub mod orders;\npub mod transport;\n");
    write(
        dir,
        "src/main.rs",
        "use shop_app::orders;\nfn main() { orders::open(); }\n",
    );
    write(
        dir,
        "src/orders/mod.rs",
        "pub mod domain;\npub fn open() {}\n",
    );
    write(
        dir,
        "src/orders/domain.rs",
        "pub struct Order;\nuse super::open;\n",
    );
    write(dir, "src/transport.rs", "pub fn plan() {}\n");
    temp
}

fn keys(dir: &Path) -> Vec<String> {
    findings(dir)
        .unwrap()
        .into_iter()
        .map(|f: Finding| f.key)
        .collect()
}

#[test]
fn units_are_the_files_the_crate_roots_reach() {
    let app = application();
    write(app.path(), "src/forgotten.rs", "use crate::orders;\n");
    let read = source::read(app.path()).unwrap();
    let units: Vec<&str> = read.units.keys().map(String::as_str).collect();
    assert_eq!(
        units,
        [
            "src/lib",
            "src/main",
            "src/orders",
            "src/orders/domain",
            "src/transport"
        ]
    );
    assert_eq!(read.unreached, ["src/forgotten.rs"]);
    assert_eq!(
        read.units["src/main"],
        BTreeSet::from(["src/orders".to_owned()])
    );
    assert!(keys(app.path()).is_empty());
}

#[test]
fn every_way_of_naming_another_module_is_an_import() {
    for source in [
        "use crate::orders::domain::Order;",
        "use crate::{orders::{self, domain::*}};",
        "use super::orders::open as start;",
        "fn f() { crate::orders::open(); }",
        "fn f() { super::orders::open(); }",
        "fn f() -> Vec<crate::orders::domain::Order> { Vec::new() }",
        "fn f() { println!(\"{:?}\", crate::orders::open()); }",
        "mod inner { fn f() { super::super::orders::open(); } }",
    ] {
        let app = application();
        write(app.path(), "src/transport.rs", source);
        let found = keys(app.path());
        assert!(
            found
                .iter()
                .any(|k| k.starts_with("import src/transport -> src/orders")),
            "{source}: {found:?}"
        );
    }
}

#[test]
fn a_path_resolves_to_the_longest_module_it_names() {
    let app = application();
    write(
        app.path(),
        "src/transport.rs",
        "fn f() { let _o = crate::orders::domain::Order; }",
    );
    assert_eq!(
        keys(app.path()),
        ["import src/transport -> src/orders/domain"]
    );
}

#[test]
fn a_query_macro_that_writes_another_modules_table() {
    let app = application();
    write(
        app.path(),
        "src/transport.rs",
        "pub async fn close(db: &Db, id: &str) {\n    sqlx::query!(\n        r#\"UPDATE orders SET status = 'CLOSED' WHERE id = $1\"#,\n        id\n    );\n}\n\
         pub fn list() { sqlx::query_as!(Row, concat!(\"SELECT id FROM trips \", \"JOIN orders USING (id)\")); }\n",
    );
    let found = findings(app.path()).unwrap();
    let got: Vec<&str> = found.iter().map(|f| f.key.as_str()).collect();
    assert_eq!(
        got,
        [
            "read src/transport.rs -> orders",
            "write src/transport.rs -> orders"
        ]
    );
    assert!(
        found[1].detail.starts_with("src/transport.rs:3:"),
        "{found:?}"
    );
}

#[test]
fn a_migration_outside_every_module_needs_an_owner_for_its_tables() {
    let app = application();
    write(
        app.path(),
        "migrations/V0001__a.sql",
        "CREATE TABLE orders (id text); CREATE TABLE notes (id text);",
    );
    write(
        app.path(),
        "target/debug/migrations/V0001__built.sql",
        "CREATE TABLE built (id text);",
    );
    assert_eq!(keys(app.path()), ["unowned notes"]);
    assert!(!run_baseline(app.path(), true).unwrap().holds);
    assert!(!app.path().join(BASELINE_FILE).exists());
}

#[test]
fn the_dot_covers_the_files_directly_in_the_directory() {
    let app = application();
    write(app.path(), "build.rs", "fn main() {}");
    write(
        app.path(),
        "modules.yaml",
        &CONFIG.replace("[src/lib,", "[., src/lib,"),
    );
    let config = config::load(app.path()).unwrap();
    assert_eq!(config.owner_of("build"), config::Owner::Root);
    assert_eq!(config.owner_of("cmd"), config::Owner::Unowned);
    assert_eq!(config.owner_of("src/forgotten"), config::Owner::Unowned);
}

#[test]
fn what_only_tests_compile_is_not_checked() {
    let app = application();
    write(
        app.path(),
        "src/transport.rs",
        "//! Delete from orders is what this module never does.\n\
         pub(in crate::transport) fn plan() {}\n\
         #[cfg(test)]\nmod tests { use crate::orders; const S: &str = \"DELETE FROM orders\"; }\n\
         #[cfg(all(test, unix))]\nmod support;\n\
         #[tokio::test]\nasync fn t() { crate::orders::open(); }\n",
    );
    write(
        app.path(),
        "src/transport/support.rs",
        "use crate::orders;\n",
    );
    write(app.path(), "tests/service.rs", "use shop_app::orders;\n");
    assert!(keys(app.path()).is_empty());
    assert!(source::read(app.path()).unwrap().unreached.is_empty());
}

#[test]
fn a_baseline_only_shrinks() {
    let app = application();
    let dir = app.path();
    write(
        dir,
        "src/transport.rs",
        "use crate::orders;\nfn f() { let _s = \"DELETE FROM orders WHERE id = $1\"; }\n",
    );
    assert!(!run_check(dir).unwrap().holds);
    assert!(!run_baseline(dir, false).unwrap().holds);
    assert!(!dir.join(BASELINE_FILE).exists());
    assert!(run_baseline(dir, true).unwrap().holds);
    assert!(run_check(dir).unwrap().holds);
    let recorded = fs::read_to_string(dir.join(BASELINE_FILE)).unwrap();
    assert!(recorded.contains("\nimport src/transport -> src/orders\n"));
    assert!(recorded.contains("\nwrite src/transport.rs -> orders\n"));

    write(dir, "src/transport.rs", "use crate::orders;\n");
    let checked = run_check(dir).unwrap();
    assert!(!checked.holds);
    assert!(checked.text.contains("is fixed"), "{}", checked.text);
    assert!(run_baseline(dir, false).unwrap().holds);
    let recorded = fs::read_to_string(dir.join(BASELINE_FILE)).unwrap();
    assert!(!recorded.contains("write "));

    write(dir, "src/transport.rs", "pub fn plan() {}\n");
    assert!(run_baseline(dir, false).unwrap().holds);
    assert!(!dir.join(BASELINE_FILE).exists());
}
