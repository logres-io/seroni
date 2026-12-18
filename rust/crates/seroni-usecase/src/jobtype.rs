//! Declared job types (write-path contract section 7b): a dispatch job's code bound to the type of
//! its payload, declared once as a constant next to the payload type.
//!
//! ```
//! # use seroni_usecase::JobType;
//! # use serde::Serialize;
//! #[derive(Serialize)]
//! #[serde(rename_all = "camelCase")]
//! struct InvoiceExport {
//!     invoice_id: String,
//! }
//!
//! const BILLING_EXPORT: JobType<InvoiceExport> = JobType::of("orders:billing:export");
//!
//! let job = BILLING_EXPORT
//!     .job("https://orders.example.com/fc/dispatch", &InvoiceExport { invoice_id: "inv_9".into() })
//!     .build()
//!     .unwrap();
//! # let _ = job;
//! ```
//!
//! The code is checked while the constant is evaluated, so a code the rule refuses does not compile:
//!
//! ```compile_fail
//! # use seroni_usecase::JobType;
//! const BAD: JobType<()> = JobType::of("Orders:billing:export");
//! ```
//!
//! The sender makes the job with [`JobType::job`] and the receiver registers its handler with the same
//! value (`seroni_logres::Receivers::on_job`), so a misspelt code or a payload of another type is a
//! compile error and not a delivery that fails. A job whose code is built at run time, or whose
//! payload is not JSON, is made with [`DispatchJob::builder`].

use std::any::type_name;
use std::fmt;
use std::marker::PhantomData;

use serde::Serialize;

use crate::dispatch::{DispatchJob, DispatchJobBuilder};

/// The longest job type code, as the builder's text fields.
const CODE_MAX: usize = 255;

/// A refused job type code ([`JobType::try_of`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error(
    "invalid job type: {code:?} must be {{application}}:{{name}}, the application [a-z][a-z0-9-]* and then one or more segments of [A-Za-z0-9._-] separated by ':', at most {CODE_MAX} characters"
)]
pub struct JobTypeError {
    code: &'static str,
}

impl JobTypeError {
    /// The refused code.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        self.code
    }
}

/// `{application}:{name}`: the application `[a-z][a-z0-9-]*`, then one or more segments of
/// `[A-Za-z0-9._-]` separated by `:`, at most 255 characters. That is a code the dispatch job
/// builder accepts and an exact code a receiver can register (never a pattern).
const fn code_ok(code: &str) -> bool {
    let b = code.as_bytes();
    if b.len() > CODE_MAX {
        return false;
    }
    let mut i = 0;
    // the application segment
    while i < b.len() && b[i] != b':' {
        let c = b[i];
        let ok = if i == 0 {
            c.is_ascii_lowercase()
        } else {
            c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'
        };
        if !ok {
            return false;
        }
        i += 1;
    }
    if i == 0 || i == b.len() {
        return false;
    }
    // one or more non-empty segments after it
    let mut segment_len = 0;
    i += 1;
    while i < b.len() {
        let c = b[i];
        if c == b':' {
            if segment_len == 0 {
                return false;
            }
            segment_len = 0;
        } else if c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-' {
            segment_len += 1;
        } else {
            return false;
        }
        i += 1;
    }
    segment_len > 0
}

/// A dispatch job's code bound to the type of its payload. Declare it once, as a constant next to
/// the payload type (see the [module](self) documentation); it is `Copy` whatever `T` is.
pub struct JobType<T> {
    code: &'static str,
    payload: PhantomData<fn() -> T>,
}

impl<T> JobType<T> {
    /// Declares a job type. Use it in a `const` or `static`: a refused code is then a compile error.
    ///
    /// # Panics
    ///
    /// When `code` breaks the rule of [`JobType::try_of`]; in a `const` that is a compile error.
    #[must_use]
    pub const fn of(code: &'static str) -> Self {
        assert!(
            code_ok(code),
            "job type code must be {{application}}:{{name}}, the application [a-z][a-z0-9-]* and then one or more segments of [A-Za-z0-9._-] separated by ':', at most 255 characters"
        );
        Self {
            code,
            payload: PhantomData,
        }
    }

    /// Declares a job type, returning the refusal as a value instead of panicking.
    ///
    /// # Errors
    ///
    /// A [`JobTypeError`] naming the code when it is not `{application}:{name}`: the application
    /// `[a-z][a-z0-9-]*` and then one or more segments of `[A-Za-z0-9._-]` separated by `:`, at most
    /// 255 characters.
    pub const fn try_of(code: &'static str) -> Result<Self, JobTypeError> {
        if code_ok(code) {
            Ok(Self {
                code,
                payload: PhantomData,
            })
        } else {
            Err(JobTypeError { code })
        }
    }

    /// The job type's code.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        self.code
    }

    /// The Rust type of the payload, as [`std::any::type_name`] prints it (for a list of job types
    /// and the start-up problems that name one).
    #[must_use]
    pub fn payload_type(&self) -> &'static str {
        type_name::<T>()
    }
}

impl<T: Serialize> JobType<T> {
    /// Starts a dispatch job of this type: its code, `payload` as JSON (as
    /// [`DispatchJobBuilder::json_payload`] writes it), and the builder's other options, which are
    /// checked by [`DispatchJobBuilder::build`] as the builder checks them. The job, and so the
    /// outbox row, is the one `DispatchJob::builder(code, target_url).json_payload(payload)` makes.
    ///
    /// The payload is the argument: [`DispatchJobBuilder::payload`] and
    /// [`DispatchJobBuilder::json_payload`] on the result make `build` fail.
    #[must_use]
    pub fn job(&self, target_url: &str, payload: &T) -> DispatchJobBuilder {
        DispatchJob::builder(self.code, target_url)
            .json_payload(payload)
            .typed_by(self.code)
    }
}

impl<T> Clone for JobType<T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T> Copy for JobType<T> {}

impl<T> PartialEq for JobType<T> {
    fn eq(&self, other: &Self) -> bool {
        self.code == other.code
    }
}

impl<T> Eq for JobType<T> {}

impl<T> fmt::Debug for JobType<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "JobType<{}>({})", type_name::<T>(), self.code)
    }
}

mod sealed {
    pub trait Sealed {}
}

/// A [`JobType`] of any payload type: what a list of job types holds (a module's definitions).
/// Only a `JobType` implements it.
pub trait AnyJobType: sealed::Sealed {
    /// The job type's code.
    fn code(&self) -> &'static str;
    /// The Rust type of the payload, as [`std::any::type_name`] prints it.
    fn payload_type(&self) -> &'static str;
}

impl<T> sealed::Sealed for JobType<T> {}

impl<T> AnyJobType for JobType<T> {
    fn code(&self) -> &'static str {
        self.code
    }

    fn payload_type(&self) -> &'static str {
        type_name::<T>()
    }
}

#[cfg(test)]
mod tests {
    use std::hint::black_box;

    use serde::Serialize;
    use serde::ser::Error as _;

    use super::*;

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Export {
        invoice_id: String,
        copies: u32,
    }

    const EXPORT: JobType<Export> = JobType::of("orders:billing:export");
    const URL: &str = "https://orders.example.com/fc/dispatch";

    fn export() -> Export {
        Export {
            invoice_id: "inv_9".to_owned(),
            copies: 2,
        }
    }

    #[test]
    fn a_job_type_code_is_checked_where_it_is_declared() {
        let ok = [
            "orders:billing",
            "orders:billing:export",
            "a:b",
            "a-b1:X.y_z-9:2",
            "billing:invoices:sync",
        ];
        for code in ok {
            assert!(JobType::<()>::try_of(code).is_ok(), "{code}");
        }
        let long_ok = format!("orders:{}", "x".repeat(255 - "orders:".len()));
        let too_long = format!("orders:{}", "x".repeat(256 - "orders:".len()));
        assert_eq!(long_ok.len(), 255);
        assert!(code_ok(&long_ok));
        assert!(!code_ok(&too_long));
        let bad = [
            "",
            "orders",
            "orders:",
            ":billing",
            "orders::billing",
            "orders:billing:",
            "Orders:billing",
            "1orders:billing",
            "orders_x:billing",
            "orders:billing:*",
            "orders:*",
            "*",
            "orders:bill ing",
            "orders:billing\n",
            "orders:billing:é",
            "orders:billing/export",
        ];
        for code in bad {
            let err = JobType::<()>::try_of(code).unwrap_err();
            assert_eq!(err.code(), code);
            assert!(err.to_string().starts_with("invalid job type: "), "{code}");
            assert!(err.to_string().contains(&format!("{code:?}")), "{code}");
        }
    }

    #[test]
    #[should_panic(expected = "job type code must be")]
    fn of_panics_on_a_refused_code_outside_a_constant() {
        // (in a `const` the same assertion is a compile error; see the module's compile_fail example)
        let code = black_box("Orders:billing");
        let job_type = JobType::<()>::of(code);
        assert_eq!(job_type.code(), code);
    }

    #[test]
    fn a_job_types_job_is_the_string_builders_job() {
        let typed = EXPORT
            .job(URL, &export())
            .message_group("invoice:inv_9")
            .idempotency_key("exp-inv_9")
            .build()
            .unwrap();
        let plain = DispatchJob::builder("orders:billing:export", URL)
            .json_payload(&export())
            .message_group("invoice:inv_9")
            .idempotency_key("exp-inv_9")
            .build()
            .unwrap();
        assert_eq!(typed, plain);
        let a = typed.payload_json("dj_1", "corr-1", "acme").unwrap();
        let b = plain.payload_json("dj_1", "corr-1", "acme").unwrap();
        assert_eq!(a, b);
        assert!(
            a.contains(r#""payload":"{\"invoiceId\":\"inv_9\",\"copies\":2}""#),
            "{a}"
        );
        assert!(
            a.contains(r#""payloadContentType":"application/json""#),
            "{a}"
        );
    }

    #[test]
    fn a_job_type_refuses_a_payload_option() {
        for builder in [
            EXPORT.job(URL, &export()).payload("text", "text/plain"),
            EXPORT.job(URL, &export()).json_payload(&export()),
        ] {
            let err = builder.build().unwrap_err().to_string();
            assert_eq!(
                err,
                "job type orders:billing:export: payload and json_payload cannot be given to a job type's builder, whose payload is the argument of JobType::job"
            );
        }
    }

    #[test]
    fn a_job_types_options_are_checked_as_the_string_builders_are() {
        type Make = fn(DispatchJobBuilder) -> DispatchJobBuilder;
        let cases: [(&str, Make); 5] = [
            ("sequence", |b| b.sequence(0)),
            ("timeoutSeconds", |b| b.timeout_seconds(0)),
            ("maxRetries", |b| b.max_retries(0)),
            ("id", |b| b.id("not valid id with spaces")),
            ("messageGroup", |b| b.message_group("")),
        ];
        for (name, make) in cases {
            let typed = make(EXPORT.job(URL, &export())).build().unwrap_err();
            let plain =
                make(DispatchJob::builder("orders:billing:export", URL).json_payload(&export()))
                    .build()
                    .unwrap_err();
            assert_eq!(typed, plain, "{name}");
        }
        let typed = EXPORT.job("ftp://nope", &export()).build().unwrap_err();
        let plain = DispatchJob::builder("orders:billing:export", "ftp://nope")
            .build()
            .unwrap_err();
        assert_eq!(typed, plain);
    }

    #[test]
    fn a_payload_that_does_not_serialise_is_a_build_error() {
        struct Refuses;
        impl Serialize for Refuses {
            fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
                Err(S::Error::custom("no"))
            }
        }
        const T: JobType<Refuses> = JobType::of("orders:billing:refuses");
        let err = T.job(URL, &Refuses).build().unwrap_err().to_string();
        assert!(
            err.starts_with("the JSON payload does not serialise"),
            "{err}"
        );
    }

    #[test]
    fn a_job_type_names_its_payload_type_and_is_copy() {
        let a = EXPORT;
        let b = EXPORT;
        assert_eq!(a, b);
        assert_eq!(EXPORT.code(), "orders:billing:export");
        assert!(
            EXPORT.payload_type().ends_with("Export"),
            "{}",
            EXPORT.payload_type()
        );
        assert_eq!(AnyJobType::code(&EXPORT), "orders:billing:export");
        assert_eq!(
            format!("{EXPORT:?}"),
            format!("JobType<{}>(orders:billing:export)", EXPORT.payload_type())
        );
    }
}
