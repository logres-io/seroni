//! Theme preference cookies, `<html>` theme attributes, and user-menu theme picker
//! (`ui-kit/components/app-shell.md`, Theme).

use http::HeaderMap;
use http::header::COOKIE;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx};
use crate::kit::icon::icon_named;

/// Cookie storing an explicit user theme choice (`"light"` or `"dark"`; absent means system).
pub const THEME_COOKIE: &str = "fc_theme";

/// Cookie storing the last OS color scheme observed by the browser (`"light"` or `"dark"`).
pub const SCHEME_COOKIE: &str = "fc_scheme";

const THEME_WATCH_EXPR: &str = "const m = window.matchMedia('(prefers-color-scheme: dark)'); const sync = () => { if ($theme !== 'system') return; $dark = m.matches; document.cookie = 'fc_scheme=' + (m.matches ? 'dark' : 'light') + ';path=/;max-age=31536000;samesite=lax' }; sync(); m.addEventListener('change', sync)";

/// User's theme preference: follow the system scheme, or always use light or dark.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Theme {
    /// Follow the OS `prefers-color-scheme` media query.
    #[default]
    System,
    /// Always use the light palette.
    Light,
    /// Always use the dark palette.
    Dark,
}

impl Theme {
    /// Returns the wire/signal string (`"system"`, `"light"`, or `"dark"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }

    /// Parses an exact theme choice string (`"system"`, `"light"`, or `"dark"`).
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "system" => Some(Self::System),
            "light" => Some(Self::Light),
            "dark" => Some(Self::Dark),
            _ => None,
        }
    }

    /// Parses a theme string, falling back to [`Theme::System`] for empty or unrecognized values.
    #[must_use]
    pub fn from_str_or_system(s: &str) -> Self {
        match s {
            "light" => Self::Light,
            "dark" => Self::Dark,
            _ => Self::System,
        }
    }
}

/// Reads the `fc_theme` and `fc_scheme` cookies from request headers (contract section 10).
///
/// Returns `(choice, dark)` where `dark` is `true` when `choice` is [`Theme::Dark`] or when
/// `choice` is [`Theme::System`] and `fc_scheme` equals `"dark"`.
#[must_use]
pub fn theme_from_headers(headers: &HeaderMap) -> (Theme, bool) {
    let choice = cookie_value(headers, THEME_COOKIE)
        .as_deref()
        .map_or(Theme::System, Theme::from_str_or_system);
    let dark = match choice {
        Theme::Dark => true,
        Theme::System => cookie_value(headers, SCHEME_COOKIE).as_deref() == Some("dark"),
        Theme::Light => false,
    };
    (choice, dark)
}

/// Returns the `<html>` theme attributes (`data-signals:theme`, `data-signals:dark`,
/// `data-class:dark`, `data-init`, and `class="dark"` when `dark` is `true`).
#[must_use]
pub fn theme_html_attrs(choice: Theme, dark: bool) -> Attrs {
    let mut attrs = Attrs::new()
        .set("data-signals:theme", format!("'{}'", choice.as_str()))
        .set("data-signals:dark", if dark { "true" } else { "false" })
        .set("data-class:dark", "$dark")
        .set("data-init", THEME_WATCH_EXPR);
    if dark {
        attrs = attrs.set("class", "dark");
    }
    attrs
}

struct ThemeOption {
    choice: Theme,
    key: &'static str,
    icon: &'static str,
    click: &'static str,
}

const THEME_OPTIONS: [ThemeOption; 3] = [
    ThemeOption {
        choice: Theme::System,
        key: "kit.theme.system",
        icon: "monitor",
        click: "$theme = 'system'; $dark = window.matchMedia('(prefers-color-scheme: dark)').matches; document.cookie = 'fc_theme=;path=/;max-age=0;samesite=lax'; document.cookie = 'fc_scheme=' + ($dark ? 'dark' : 'light') + ';path=/;max-age=31536000;samesite=lax'",
    },
    ThemeOption {
        choice: Theme::Light,
        key: "kit.theme.light",
        icon: "sun",
        click: "$theme = 'light'; $dark = false; document.cookie = 'fc_theme=light;path=/;max-age=31536000;samesite=lax'",
    },
    ThemeOption {
        choice: Theme::Dark,
        key: "kit.theme.dark",
        icon: "moon",
        click: "$theme = 'dark'; $dark = true; document.cookie = 'fc_theme=dark;path=/;max-age=31536000;samesite=lax'",
    },
];

/// Renders the three-option theme picker group used inside the user menu (`app-shell.md`, Theme).
#[must_use]
pub fn theme_choices(ctx: &RenderCtx, current: Theme) -> Html {
    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("class", "fc-theme-choice")
        .attr("role", "group")
        .attr("aria-label", &ctx.t("kit.theme.label"))
        .gt();

    for opt in &THEME_OPTIONS {
        let pressed = if current == opt.choice {
            "true"
        } else {
            "false"
        };
        let pressed_expr = format!("$theme === '{}' ? 'true' : 'false'", opt.choice.as_str());
        b.open("button")
            .attr("type", "button")
            .attr("class", "fc-theme-option")
            .attr("aria-pressed", pressed)
            .attr("data-attr:aria-pressed", &pressed_expr)
            .attr("data-on:click", opt.click)
            .gt();
        b.push(&icon_named(ctx, opt.icon, "size-[0.95rem]"));
        b.text(&ctx.t(opt.key));
        b.close("button");
    }

    b.close("div");
    b.finish()
}

/// Alias for [`theme_choices`] rendering the user-menu theme picker.
#[must_use]
pub fn theme_menu(ctx: &RenderCtx, current: Theme) -> Html {
    theme_choices(ctx, current)
}

pub(crate) fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    for value in headers.get_all(COOKIE) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            if let Some((k, v)) = pair.trim().split_once('=')
                && k.trim() == name
            {
                return Some(v.trim().to_owned());
            }
        }
    }
    None
}
