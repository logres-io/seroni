//! Server-rendered UI kit, Datastar 1.0 SSE adapter, GFM Markdown sanitization, CSP,
//! flash cookies, embedded assets, HTML5 fragment normalizer, and the live-refresh bridge
//! (`docs/contracts/server-rendered-ui.md`).

pub mod assets;
pub mod ds;
pub mod html;
pub mod htmlnorm;
pub mod kit;
pub mod live;
pub mod longruns;
pub mod md;
pub mod push;
pub mod theme;
pub mod views;

pub use assets::Assets;
pub use ds::{
    DEFAULT_RETRY, DatastarError, MAX_SIGNAL_BYTES, PatchMode, PatchNamespace, PatchOptions,
    REQUEST_HEADER, SignalsOptions, format_patch_elements, format_patch_signals, format_redirect,
    is_datastar, is_local_path, read_signals, sse_response,
};
pub use html::{
    AttrValue, Attrs, BLOCKED_URL, CLOSE_DIALOG, DEFAULT_SPRITE_URL, Html, HtmlBuf, LIGHT_DISMISS,
    RenderCtx, SUBMIT_CONFIRM, SUBMIT_FORM, check_url, cx, escape_html, jsq, one_of, open_confirm,
    open_modal, pick, show_modal, signal_attr, valid_id, valid_record_id, validate_id,
    validate_path, validate_signal,
};
pub use htmlnorm::{diff, normalize};
pub use live::{DEFAULT_LIVE_FALLBACK_POLL, LiveOptions, live_stream};
pub use longruns::{DEFAULT_LONG_RUN_PREFIX, ExtrasFn, LongRunViews, RunExtras, RunReader};
pub use md::render_markdown;
pub use push::{DEFAULT_PUSH_PREFIX, PushListeners};
pub use theme::{
    CLIENT_THEME_FILE_NAME, ClientTheme, MAX_BRAND_LOGO_HEIGHT, MAX_BRAND_LOGO_SVG,
    MAX_BRAND_LOGO_URL, MAX_BRAND_NAME_CHARS, MAX_FILE_VALUE_LENGTH, MAX_VALUE_LENGTH, TOKENS_JSON,
    ThemeError, ThemeValues, Token, TokenKind, Values, check_file, check_token_value, check_value,
    lookup, tokens,
};
pub use views::{
    ClientThemeReporter, ClientThemeSource, DEFAULT_LOGIN_PARAM, FLASH_COOKIE, Flash, FlashKind,
    Patches, ShellBuilder, Views, ViewsConfig, ViewsError, csp, csp_with_image_sources,
    csp_with_loopback_sources, csp_with_sources, is_valid_flash_key,
};
