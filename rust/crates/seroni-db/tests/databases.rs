//! `DatabaseModule` and `Databases` through the application lifecycle.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::fs;

use seroni_core::config::Environment;
use seroni_core::health::CheckResult;
use seroni_core::{
    AppBuilder, AppName, Boot, MigrationFile, MigrationSet, Module, ModuleId, StartupError,
};
use seroni_db::{DatabaseModule, Databases};

struct Things;
impl Module for Things {
    type Declared = ();
    fn id(&self) -> ModuleId {
        ModuleId::of("things")
    }
    fn declare(self, d: &mut seroni_core::Declarations<'_>) {
        d.migrations(MigrationSet::new(
            ModuleId::of("things"),
            [MigrationFile::embedded(
                "V1__things.sql",
                b"CREATE TABLE things (id int);",
            )],
        ));
    }
}

fn config(dir: &tempfile::TempDir, dotenv: &str) -> AppBuilder {
    fs::write(dir.path().join(".env"), dotenv).unwrap();
    AppBuilder::new(AppName::of("db-test"))
        .config_dir(dir.path())
        .environment(Environment::from_pairs::<&str, &str>([]))
}

#[tokio::test]
async fn connects_migrates_reports_health_and_closes() {
    let db = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    // The Java form of the URL, credentials as separate keys: one file serves both implementations.
    // The password is a secret, so it is in .env.local; the rest is in .env.
    fs::write(
        dir.path().join(".env.local"),
        format!("DATABASE_INSTANCES_MAIN_PASSWORD=\"{}\"\n", db.password),
    )
    .unwrap();
    let dotenv = format!(
        "DATABASE_INSTANCES_MAIN_URL={}\nDATABASE_INSTANCES_MAIN_USERNAME={}\nDATABASE_INSTANCES_MAIN_POOL_MAX=4\nDATABASE_INSTANCES_MAIN_POOL_MIN_IDLE=0\nDATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT=2s\n",
        db.jdbc_url, db.username
    );
    let mut app = config(&dir, &dotenv);
    let database = app.module(DatabaseModule::default());
    app.module(Things);
    let built = app
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &database).await?;
            dbs.migrate(boot).await?;
            let main = dbs.require_default("test")?;
            assert!(main.table_exists("things").await.unwrap());
            Ok(())
        })
        .await
        .unwrap();
    let running = built.start().await.unwrap();
    let report = running.health().check().await;
    assert_eq!(report.result("database:main"), Some(&CheckResult::Up));
    running.shutdown().await;
}

#[tokio::test]
async fn an_instance_that_does_not_answer_fails_start_up_naming_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = config(
        &dir,
        "DATABASE_INSTANCES_MAIN_URL=postgres://nobody@127.0.0.1:1/x\nDATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT=250ms\n",
    );
    let database = app.module(DatabaseModule::default());
    let e = app
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| Databases::connect(boot, &database).await.map(|_| ()))
        .await
        .unwrap_err();
    let line = e.problems()[0].to_string();
    assert!(
        line.starts_with("module 'database': key 'database.instances.main': cannot connect to database instance 'main': "),
        "{line}"
    );
}

#[tokio::test]
async fn unknown_keys_and_a_missing_url_fail_configure() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = config(
        &dir,
        "DATABASE_INSTANCES_MAIN_USRNAME=app\nDATABASE_INSTANCES_MAIN_POOL_SIZE=3\n",
    );
    app.module(DatabaseModule::default());
    let e: StartupError = app.configure().await.unwrap_err();
    let prefix = format!("{}/", dir.path().display());
    let got: Vec<String> = e
        .problems()
        .iter()
        .map(|p| p.to_string().replace(&prefix, ""))
        .collect();
    assert_eq!(
        got,
        vec![
            "module 'database': .env: line 1: DATABASE_INSTANCES_MAIN_USRNAME: unknown setting; the closest declared names are DATABASE_INSTANCES_MAIN_USERNAME, DATABASE_INSTANCES_MAIN_MIGRATE, DATABASE_INSTANCES_MAIN_URL",
            "module 'database': .env: line 2: DATABASE_INSTANCES_MAIN_POOL_SIZE: unknown setting; the closest declared names are DATABASE_INSTANCES_MAIN_POOL_MAX, DATABASE_INSTANCES_MAIN_POOL_MIN_IDLE, DATABASE_INSTANCES_MAIN_MIGRATE",
            "module 'database': key 'database.instances.main.url': missing required setting; set it in .env (local and test only) or as environment variable DATABASE_INSTANCES_MAIN_URL",
        ]
    );
}

#[tokio::test]
async fn a_table_on_a_non_default_instance_is_checked() {
    let server = seroni_test::postgres().await.unwrap();
    let (a, b) = (
        server.fresh_database().await.unwrap(),
        server.fresh_database().await.unwrap(),
    );
    let dir = tempfile::tempdir().unwrap();
    let mut app = config(
        &dir,
        &format!(
            "DATABASE_INSTANCES_A_URL=\"{}\"\nDATABASE_INSTANCES_B_URL=\"{}\"\n",
            a.url, b.url
        ),
    );
    let database = app.module(DatabaseModule::with_instances(["a", "b"]));
    let e = app
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &database).await?;
            dbs.get("b")
                .unwrap()
                .require_table("fw_lock", "the database lock driver (instance 'x')")
                .await
        })
        .await
        .unwrap_err();
    assert!(
        e.problems()[0]
            .to_string()
            .contains("needs table 'fw_lock' in database instance 'b', but it does not exist")
    );
}

#[tokio::test]
async fn the_native_url_form_connects_with_credentials_in_the_url() {
    let db = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    // Rust's own form, no separate username/password keys.
    let dotenv = format!(
        "DATABASE_INSTANCES_MAIN_URL=\"{}\"\nDATABASE_INSTANCES_MAIN_POOL_MAX=2\nDATABASE_INSTANCES_MAIN_POOL_MIN_IDLE=0\nDATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT=2s\n",
        db.url
    );
    let mut app = config(&dir, &dotenv);
    let database = app.module(DatabaseModule::default());
    let built = app
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| {
            let dbs = Databases::connect(boot, &database).await?;
            dbs.require_default("test")?.ping().await.unwrap();
            Ok(())
        })
        .await
        .unwrap();
    let running = built.start().await.unwrap();
    let report = running.health().check().await;
    assert_eq!(report.result("database:main"), Some(&CheckResult::Up));
    running.shutdown().await;
}

#[tokio::test]
async fn a_url_in_no_accepted_form_fails_start_up_naming_the_forms() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = config(
        &dir,
        "DATABASE_INSTANCES_MAIN_URL=\"host=localhost dbname=app\"\n",
    );
    let database = app.module(DatabaseModule::default());
    let e = app
        .configure()
        .await
        .unwrap()
        .build(async |boot: &mut Boot| Databases::connect(boot, &database).await.map(|_| ()))
        .await
        .unwrap_err();
    let line = e.problems()[0].to_string();
    assert!(
        line.starts_with("module 'database': key 'database.instances.main': url must be a postgres:// or postgresql:// URL, or a jdbc:postgresql:// URL"),
        "{line}"
    );
}
