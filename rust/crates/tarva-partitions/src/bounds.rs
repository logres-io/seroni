//! Pure partition interval, naming, bound, and advisory-lock functions (`docs/contracts/partitions.md`).

use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::OnceLock;
use std::time::Duration;

use jiff::civil::Date;
use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tarva_core::tsid;

const TSID_INSTANT_SHIFT: u32 = 22;
const ADVISORY_KEY_SALT: &str = "tarva-partitions:";
const NAME_SUFFIX_LEN: usize = 10; // len("_p20261101")

/// Width of one range partition (all intervals are in UTC).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Interval {
    /// One UTC calendar day (`00:00` to `00:00`).
    Day,
    /// One ISO week (Monday `00:00` UTC to next Monday).
    Week,
    /// One calendar month.
    Month,
    /// One calendar year (Jan 1 `00:00` UTC to next Jan 1).
    Year,
}

impl Interval {
    /// Lowercase contract label (`day`, `week`, `month`, `year`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
            Self::Year => "year",
        }
    }

    /// Start of the UTC interval containing `t`.
    pub fn start(self, t: Timestamp) -> Timestamp {
        let d = utc_date(t);
        let start_date = match self {
            Self::Day => d,
            // Saturating: only the first days of year -9999 have no Monday before them.
            Self::Week => d.saturating_sub(i32::from(d.weekday().to_monday_zero_offset()).days()),
            Self::Month => d.first_of_month(),
            Self::Year => d.first_of_year(),
        };
        utc_midnight(start_date)
    }

    /// Start of the UTC interval immediately following `start`.
    pub fn next(self, start: Timestamp) -> Timestamp {
        let d = utc_date(start);
        // Saturating: an interval never starts in the last days of year 9999.
        let next_date = match self {
            Self::Day => d.saturating_add(1.day()),
            Self::Week => d.saturating_add(7.days()),
            Self::Month => d.first_of_month().saturating_add(1.month()),
            Self::Year => d.first_of_year().saturating_add(1.year()),
        };
        utc_midnight(next_date)
    }

    /// Nominal interval span used for retention guards (24h, 7d, 31d, 366d).
    pub const fn span(self) -> Duration {
        match self {
            Self::Day => Duration::from_secs(24 * 3600),
            Self::Week => Duration::from_secs(7 * 24 * 3600),
            Self::Month => Duration::from_secs(31 * 24 * 3600),
            Self::Year => Duration::from_secs(366 * 24 * 3600),
        }
    }
}

/// The civil date of `t` in UTC.
fn utc_date(t: Timestamp) -> Date {
    t.to_zoned_datetime(TimeZone::UTC).date()
}

/// Midnight UTC at the start of `date`. UTC has no gaps, so only a date at the very edge of
/// jiff's range has no such instant; it is clamped to the range's end.
fn utc_midnight(date: Date) -> Timestamp {
    date.to_zoned_datetime(TimeZone::UTC).map_or(
        if date.year() < 0 {
            Timestamp::MIN
        } else {
            Timestamp::MAX
        },
        |z| z.timestamp(),
    )
}

impl Display for Interval {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.as_str())
    }
}

/// Partition key declaration (`ID`, `TIMESTAMPTZ` column, or `DATE` column).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PartitionKey {
    /// Partitioned on a prefixed TSID column (`<prefix>_<13-char TSID>`, `COLLATE "C"`).
    ById {
        /// Column name (usually `"id"`).
        column: String,
        /// Entity prefix (for example `"rdg"`).
        prefix: String,
    },
    /// Partitioned on a `timestamptz` column.
    ByColumn {
        /// Column name.
        column: String,
    },
    /// Partitioned on a `date` column.
    ByDateColumn {
        /// Column name.
        column: String,
    },
}

impl PartitionKey {
    /// Partitioned on `"id"` with entity `prefix`.
    pub fn by_id(prefix: impl Into<String>) -> Self {
        Self::ById {
            column: "id".to_owned(),
            prefix: prefix.into(),
        }
    }

    /// Partitioned on a custom TSID column with entity `prefix`.
    pub fn by_id_column(column: impl Into<String>, prefix: impl Into<String>) -> Self {
        Self::ById {
            column: column.into(),
            prefix: prefix.into(),
        }
    }

    /// Partitioned on a `timestamptz` column.
    pub fn by_column(column: impl Into<String>) -> Self {
        Self::ByColumn {
            column: column.into(),
        }
    }

    /// Partitioned on a `date` column.
    pub fn by_date_column(column: impl Into<String>) -> Self {
        Self::ByDateColumn {
            column: column.into(),
        }
    }

    /// Column name.
    pub fn column(&self) -> &str {
        match self {
            Self::ById { column, .. }
            | Self::ByColumn { column }
            | Self::ByDateColumn { column } => column,
        }
    }

    /// Status kind (`"ID"` or `"COLUMN"`).
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::ById { .. } => "ID",
            Self::ByColumn { .. } | Self::ByDateColumn { .. } => "COLUMN",
        }
    }

    /// Column type for `"COLUMN"` keys (`Some("TIMESTAMPTZ")`, `Some("DATE")`, or `None` for `"ID"`).
    pub const fn column_type_str(&self) -> Option<&'static str> {
        match self {
            Self::ById { .. } => None,
            Self::ByColumn { .. } => Some("TIMESTAMPTZ"),
            Self::ByDateColumn { .. } => Some("DATE"),
        }
    }

    /// Formats the SQL literal used inside `FOR VALUES FROM ('...') TO ('...')`.
    pub fn bound(&self, t: Timestamp) -> String {
        match self {
            Self::ById { prefix, .. } => id_bound(prefix, t),
            Self::ByColumn { .. } => t.strftime("%Y-%m-%d %H:%M:%S+00").to_string(),
            Self::ByDateColumn { .. } => t.strftime("%Y-%m-%d").to_string(),
        }
    }
}

/// Computes the TSID partition bound literal for instant `t`: `<prefix>_<TSID(ms << 22)>`.
///
/// Instants before the Unix epoch are clamped to `1970-01-01T00:00:00Z`.
pub fn id_bound(prefix: &str, t: Timestamp) -> String {
    let ms = t.as_millisecond().max(0) as u64;
    format!("{prefix}_{}", tsid::encode(ms << TSID_INSTANT_SHIFT))
}

/// Returns `(lower_inclusive, upper_exclusive)` TSID bounds for a time window query
/// `WHERE id >= $lo AND id < $hi`.
pub fn id_range(prefix: &str, from: Timestamp, to: Timestamp) -> (String, String) {
    (id_bound(prefix, from), id_bound(prefix, to))
}

/// Returns the partition name `<table>_p<YYYYMMDD>` for an interval starting at `start`.
pub fn partition_name(table: &str, start: Timestamp) -> String {
    format!("{table}_p{}", start.strftime("%Y%m%d"))
}

fn suffix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^_p(\d{8})$").expect("valid suffix regex")
    })
}

/// Parses a framework-managed partition name for `table` and `interval`, returning its UTC
/// interval start if valid.
pub fn parse_partition_name(table: &str, interval: Interval, name: &str) -> Option<Timestamp> {
    if name.len() != table.len() + NAME_SUFFIX_LEN || !name.starts_with(table) {
        return None;
    }
    let caps = suffix_re().captures(&name[table.len()..])?;
    let date = Date::strptime("%Y%m%d", caps.get(1)?.as_str()).ok()?;
    let dt = date.to_zoned_datetime(TimeZone::UTC).ok()?.timestamp();
    if interval.start(dt) == dt {
        Some(dt)
    } else {
        None
    }
}

/// Computes the signed 64-bit PostgreSQL advisory lock key for `schema.table`:
/// FNV-1a 64-bit hash of UTF-8 bytes of `"tarva-partitions:<schema>.<table>"`.
pub fn lock_key(schema: &str, table: &str) -> i64 {
    const FNV_OFFSET: u64 = 14_695_981_039_346_656_037;
    const FNV_PRIME: u64 = 1_099_511_628_211;
    let input = format!("{ADVISORY_KEY_SALT}{schema}.{table}");
    let mut hash = FNV_OFFSET;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash as i64
}
