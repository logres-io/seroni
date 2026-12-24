//! Setting declarations and the handles that read them.

use std::any::Any;
use std::fmt;
use std::marker::PhantomData;

use super::key::Key;
use super::status::is_credential_key;
use super::types::SettingType;

/// Presence marker: the setting may have no value; read it with [`super::Config::find`].
#[derive(Debug, Clone, Copy)]
pub struct Optional;

/// Presence marker: the setting always has a value (it has a default, or is required); read it
/// with [`super::Config::get`], which cannot fail.
#[derive(Debug, Clone, Copy)]
pub struct Present;

/// A declared setting: key, type, default, whether it is required, and a description. Declared as
/// a `const`, so the key is checked when the crate compiles:
///
/// ```
/// use std::time::Duration;
/// use seroni_core::config::{Key, Present, Setting};
/// const PORT: Setting<u16, Present> = Setting::new(Key::of("http.port"), "port to listen on").default(8080);
/// const DRAIN: Setting<Duration, Present> =
///     Setting::new(Key::of("app.shutdown.drain"), "time each shutdown step may take").default(Duration::from_secs(10));
/// ```
pub struct Setting<T: SettingType, P = Optional> {
    key: Key,
    description: &'static str,
    default: Option<T::Const>,
    required: bool,
    range: Option<&'static str>,
    legacy: &'static [Key],
    presence: PhantomData<fn() -> (T, P)>,
}

impl<T: SettingType, P> Clone for Setting<T, P> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T: SettingType, P> Copy for Setting<T, P> {}

impl<T: SettingType, P> fmt::Debug for Setting<T, P> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Setting")
            .field("key", &self.key)
            .field("required", &self.required)
            .field("has_default", &self.default.is_some())
            .finish()
    }
}

impl<T: SettingType> Setting<T, Optional> {
    /// An optional setting with no default.
    #[must_use]
    pub const fn new(key: Key, description: &'static str) -> Self {
        Self {
            key,
            description,
            default: None,
            required: false,
            range: None,
            legacy: &[],
            presence: PhantomData,
        }
    }

    /// Gives the setting a default. A secret's default type has no values, so a secret cannot get
    /// one.
    #[must_use]
    pub const fn default(self, value: T::Const) -> Setting<T, Present> {
        Setting {
            key: self.key,
            description: self.description,
            default: Some(value),
            required: self.required,
            range: self.range,
            legacy: self.legacy,
            presence: PhantomData,
        }
    }

    /// Marks the setting required: start-up fails when no source gives it a value.
    #[must_use]
    pub const fn required(self) -> Setting<T, Present> {
        Setting {
            key: self.key,
            description: self.description,
            default: self.default,
            required: true,
            range: self.range,
            legacy: self.legacy,
            presence: PhantomData,
        }
    }
}

impl Setting<Vec<String>, Optional> {
    /// Gives a list setting a default; a separate method because an array literal does not coerce
    /// to a slice through the generic [`Setting::default`].
    #[must_use]
    pub const fn default_list(
        self,
        value: &'static [&'static str],
    ) -> Setting<Vec<String>, Present> {
        self.default(value)
    }
}

impl<T: SettingType, P> Setting<T, P> {
    /// The key.
    #[must_use]
    pub const fn key(&self) -> Key {
        self.key
    }

    /// The description, for tooling.
    #[must_use]
    pub const fn description(&self) -> &'static str {
        self.description
    }

    /// Whether the setting is required.
    #[must_use]
    pub const fn is_required(&self) -> bool {
        self.required
    }

    /// Whether values are secrets.
    #[must_use]
    pub fn is_secret(&self) -> bool {
        T::SECRET
    }

    /// Annotates the setting with a human-readable range or constraint description for
    /// `config-schema` (for example `"1..=100000"`).
    #[must_use]
    pub const fn with_range(mut self, range: &'static str) -> Self {
        self.range = Some(range);
        self
    }

    /// Declares other spellings of the key that are still read (config-and-code contract section
    /// 8a). Per source (each file, the environment) a value under a legacy key is the value of
    /// the canonical key in that source; a source that gives two spellings of the setting fails
    /// start-up; a legacy key that is used is logged once per setting at `WARN`, never with the
    /// value. The legacy key's environment variable follows the usual rule. Reading by handle,
    /// the settings report and the schema all use the canonical key.
    ///
    /// ```
    /// use seroni_core::config::{Key, Optional, Setting};
    /// const BASE_URL: Setting<String, Optional> = Setting::new(Key::of("logres.base-url"), "platform URL")
    ///     .with_legacy_keys(&[Key::of("flowcatalyst.base-url")]);
    /// assert_eq!(BASE_URL.legacy_keys()[0].as_str(), "flowcatalyst.base-url");
    /// ```
    #[must_use]
    pub const fn with_legacy_keys(mut self, keys: &'static [Key]) -> Self {
        self.legacy = keys;
        self
    }

    /// The legacy keys the setting is also read under.
    #[must_use]
    pub const fn legacy_keys(&self) -> &'static [Key] {
        self.legacy
    }

    /// The declared range or constraint description, if any.
    #[must_use]
    pub const fn range(&self) -> Option<&'static str> {
        self.range
    }
}

/// The proof that a setting was declared: returned by
/// [`crate::Declarations::setting`], and the only way to read the value.
pub struct SettingHandle<T: SettingType, P> {
    pub(crate) key: Key,
    pub(crate) presence: PhantomData<fn() -> (T, P)>,
}

impl<T: SettingType, P> Clone for SettingHandle<T, P> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T: SettingType, P> Copy for SettingHandle<T, P> {}

impl<T: SettingType, P> fmt::Debug for SettingHandle<T, P> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "SettingHandle({})", self.key)
    }
}

impl<T: SettingType, P> SettingHandle<T, P> {
    /// The key.
    #[must_use]
    pub fn key(&self) -> Key {
        self.key
    }
}

/// What resolving a setting against its sources gave.
pub(crate) enum Resolved {
    Value {
        boxed: Box<dyn Any + Send + Sync>,
        display: String,
        from_default: bool,
    },
    Missing {
        required: bool,
    },
    Malformed,
}

/// A declaration with its type erased, so declarations of every type live in one list.
pub(crate) trait ErasedSetting: Send + Sync {
    fn key(&self) -> Key;
    fn is_secret(&self) -> bool;
    fn is_required(&self) -> bool;
    fn description(&self) -> &'static str;
    fn legacy_keys(&self) -> &'static [Key];
    fn describe(&self) -> String;
    fn default_display(&self) -> Option<String>;
    fn default_text(&self) -> Option<String>;
    fn range(&self) -> Option<&'static str>;
    fn resolve(&self, text: Option<&str>) -> Resolved;
}

impl<T: SettingType, P: 'static> ErasedSetting for Setting<T, P> {
    fn key(&self) -> Key {
        self.key
    }
    fn is_secret(&self) -> bool {
        T::SECRET
    }
    fn is_required(&self) -> bool {
        self.required
    }
    fn description(&self) -> &'static str {
        self.description
    }
    fn legacy_keys(&self) -> &'static [Key] {
        self.legacy
    }
    fn describe(&self) -> String {
        T::describe()
    }
    fn default_display(&self) -> Option<String> {
        if T::SECRET || is_credential_key(self.key.as_str()) {
            return None;
        }
        self.default.map(|c| T::from_const(c).display_value())
    }
    fn default_text(&self) -> Option<String> {
        if T::SECRET || is_credential_key(self.key.as_str()) {
            return None;
        }
        self.default.map(|c| T::from_const(c).text_value())
    }
    fn range(&self) -> Option<&'static str> {
        self.range
    }
    fn resolve(&self, text: Option<&str>) -> Resolved {
        match text {
            Some(text) => match T::parse(text) {
                Ok(v) => {
                    let display = v.display_value();
                    Resolved::Value {
                        boxed: Box::new(v),
                        display,
                        from_default: false,
                    }
                }
                Err(_) => Resolved::Malformed,
            },
            None => match self.default {
                Some(c) => {
                    let v = T::from_const(c);
                    let display = v.display_value();
                    Resolved::Value {
                        boxed: Box::new(v),
                        display,
                        from_default: true,
                    }
                }
                None => Resolved::Missing {
                    required: self.required,
                },
            },
        }
    }
}
