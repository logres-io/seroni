//! Guardrail test: `#[track_caller]` on `FakeHttp` assertion helpers must report
//! the call site inside the user's test file, never an internal line in `testing.rs`.

use std::panic::{self, AssertUnwindSafe};
use std::sync::{Arc, Mutex};

use seroni_httpclient::testing::FakeHttp;

fn capture_panic_location(f: impl FnOnce()) -> (String, u32) {
    let loc: Arc<Mutex<Option<(String, u32)>>> = Arc::new(Mutex::new(None));
    let captured = Arc::clone(&loc);
    let prev = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        if let Some(l) = info.location()
            && let Ok(mut guard) = captured.lock()
        {
            *guard = Some((l.file().to_owned(), l.line()));
        }
    }));

    let result = panic::catch_unwind(AssertUnwindSafe(f));
    panic::set_hook(prev);

    assert!(result.is_err(), "expected assertion to panic");
    let guard = loc.lock().ok().and_then(|g| g.clone());
    guard.unwrap_or_default()
}

#[test]
fn assert_helpers_report_caller_file_and_line() {
    let fake = FakeHttp::new();

    let expected_line = line!() + 1;
    let (file, line) = capture_panic_location(|| fake.assert_sent_count(1));
    assert!(
        file.ends_with("panic_locations.rs"),
        "expected panic file to end with panic_locations.rs, got {file}"
    );
    assert_eq!(line, expected_line, "expected exact caller line number");

    let expected_line = line!() + 1;
    let (file, line) = capture_panic_location(|| fake.assert_sent(|_| true));
    assert!(
        file.ends_with("panic_locations.rs"),
        "expected panic file to end with panic_locations.rs, got {file}"
    );
    assert_eq!(line, expected_line, "expected exact caller line number");
}
