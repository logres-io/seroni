//! MCP configuration keys, [`McpConfig`], [`McpModule`] declaration, and the `mcp-tools`
//! declaration command (`docs/contracts/mcp.md` §7).

use std::fs;
use std::io::Write;
use std::process::ExitCode;
use std::sync::Arc;

use seroni_core::config::{Config, Optional, Present, SettingHandle};
use seroni_core::{DeclarationCommand, Declarations, Module, ModuleId};
use url::Url;

use crate::resource::{ProtectedResource, canonical_resource};
use crate::schema::compile_tools;
use crate::schema::format_manifest;
use crate::tool::McpTool;

/// Module id for the MCP adapter; claims the `mcp` configuration component.
pub const MODULE_ID: ModuleId = ModuleId::of("mcp");

/// Transition setting allowing platform-issuer tokens on the MCP endpoint for one release
/// (`docs/contracts/mcp.md` §4.4).
pub const ISSUER_AUDIENCE_SETTING: &str = "mcp.accept-issuer-audience";

/// Default MCP endpoint path.
pub const DEFAULT_PATH: &str = "/mcp";

/// Default maximum tool result size in bytes (`256 KiB`).
pub const DEFAULT_MAX_RESULT_BYTES: usize = 256 * 1024;

/// Minimum allowed `mcp.max-result-bytes` (`1 KiB`).
pub const MIN_MAX_RESULT_BYTES: usize = 1024;

/// Maximum allowed `mcp.max-result-bytes` (`4 MiB`).
pub const MAX_MAX_RESULT_BYTES: usize = 4 * 1024 * 1024;

/// RFC 9728 OAuth Protected Resource Metadata well-known path prefix.
pub const WELL_KNOWN_PROTECTED_RESOURCE: &str = "/.well-known/oauth-protected-resource";

/// Declared `mcp.*` configuration settings (`docs/contracts/mcp.md` §7).
pub mod settings {
    use seroni_core::config::{Key, Optional, Present, Setting};

    use super::{DEFAULT_MAX_RESULT_BYTES, DEFAULT_PATH, ISSUER_AUDIENCE_SETTING};

    /// `mcp.enabled` (bool, default `false`): serve the MCP endpoint.
    pub const ENABLED: Setting<bool, Present> = Setting::new(
        Key::of("mcp.enabled"),
        "Serve the application's tools to agents over MCP.",
    )
    .default(false);

    /// `mcp.path` (string, default `"/mcp"`): literal segments, no trailing slash.
    pub const PATH: Setting<String, Present> = Setting::new(
        Key::of("mcp.path"),
        "Path of the MCP endpoint: literal segments, no trailing slash.",
    )
    .default(DEFAULT_PATH);

    /// `mcp.public-url` (optional string): public URL of the MCP endpoint (canonical form is the
    /// RFC 8707 resource URI).
    pub const PUBLIC_URL: Setting<String, Optional> = Setting::new(
        Key::of("mcp.public-url"),
        "The MCP endpoint's public URL; defaults to auth.public-base-url followed by mcp.path.",
    );

    /// `mcp.authorization-server` (optional string): FlowCatalyst platform base URL (`auth.issuer`).
    pub const AUTHORIZATION_SERVER: Setting<String, Optional> = Setting::new(
        Key::of("mcp.authorization-server"),
        "The FlowCatalyst platform's base URL, where an agent signs in; defaults to auth.issuer.",
    );

    /// `mcp.accept-issuer-audience` (bool, default `false`): one-release transition accepting
    /// platform-issuer tokens on the MCP endpoint.
    pub const ACCEPT_ISSUER_AUDIENCE: Setting<bool, Present> = Setting::new(
        Key::of(ISSUER_AUDIENCE_SETTING),
        "Transition, for one release: the MCP endpoint also accepts a token issued for the platform (audience the issuer), not for the endpoint.",
    )
    .default(false);

    /// `mcp.allowed-origins` (string list, default empty): browser origins allowed to call the
    /// MCP endpoint.
    pub const ALLOWED_ORIGINS: Setting<Vec<String>, Present> = Setting::new(
        Key::of("mcp.allowed-origins"),
        "Origins (scheme://host[:port]) a browser-based MCP client may call from; a request with any other Origin is refused.",
    )
    .default_list(&[]);

    /// `mcp.max-result-bytes` (i64, default `262144`): largest tool result returned, in bytes.
    pub const MAX_RESULT_BYTES: Setting<i64, Present> = Setting::new(
        Key::of("mcp.max-result-bytes"),
        "Largest tool result returned, in bytes (1,024 to 4,194,304).",
    )
    .default(DEFAULT_MAX_RESULT_BYTES as i64);

    /// `mcp.max-response-bytes` (optional i64): alias for `mcp.max-result-bytes` when configured.
    pub const MAX_RESPONSE_BYTES: Setting<i64, Optional> = Setting::new(
        Key::of("mcp.max-response-bytes"),
        "Optional alias for mcp.max-result-bytes (1,024 to 4,194,304).",
    );

    /// `mcp.instructions` (optional string): optional server instructions for agents.
    pub const INSTRUCTIONS: Setting<String, Optional> = Setting::new(
        Key::of("mcp.instructions"),
        "Optional server-wide instructions given to agents during discovery/initialize.",
    );
}

/// Typed handles returned by [`McpModule::declare`].
#[derive(Debug, Clone, Copy)]
pub struct McpDeclared {
    /// `mcp.enabled` handle.
    pub enabled: SettingHandle<bool, Present>,
    /// `mcp.path` handle.
    pub path: SettingHandle<String, Present>,
    /// `mcp.public-url` handle.
    pub public_url: SettingHandle<String, Optional>,
    /// `mcp.authorization-server` handle.
    pub authorization_server: SettingHandle<String, Optional>,
    /// `mcp.accept-issuer-audience` handle.
    pub accept_issuer_audience: SettingHandle<bool, Present>,
    /// `mcp.allowed-origins` handle.
    pub allowed_origins: SettingHandle<Vec<String>, Present>,
    /// `mcp.max-result-bytes` handle.
    pub max_result_bytes: SettingHandle<i64, Present>,
    /// `mcp.max-response-bytes` handle.
    pub max_response_bytes: SettingHandle<i64, Optional>,
    /// `mcp.instructions` handle.
    pub instructions: SettingHandle<String, Optional>,
}

/// Framework module declaring the `mcp.*` settings, claiming the `mcp` component, and registering
/// the declaration-phase `mcp-tools` command.
#[derive(Debug, Clone)]
pub struct McpModule {
    tools: Arc<Vec<McpTool>>,
}

impl McpModule {
    /// Creates an [`McpModule`] carrying the application's declared tools (for `mcp-tools`).
    #[must_use]
    pub fn new(tools: impl IntoIterator<Item = McpTool>) -> Self {
        Self {
            tools: Arc::new(tools.into_iter().collect()),
        }
    }

    /// Creates an [`McpModule`] with no tools declared (primarily for config-only tests).
    #[must_use]
    pub fn empty() -> Self {
        Self {
            tools: Arc::new(Vec::new()),
        }
    }
}

impl Module for McpModule {
    type Declared = McpDeclared;

    fn id(&self) -> ModuleId {
        MODULE_ID
    }

    fn declare(self, d: &mut Declarations<'_>) -> McpDeclared {
        d.claim_component("mcp");
        let declared = McpDeclared {
            enabled: d.setting(settings::ENABLED),
            path: d.setting(settings::PATH),
            public_url: d.setting(settings::PUBLIC_URL),
            authorization_server: d.setting(settings::AUTHORIZATION_SERVER),
            accept_issuer_audience: d.setting(settings::ACCEPT_ISSUER_AUDIENCE),
            allowed_origins: d.setting(settings::ALLOWED_ORIGINS),
            max_result_bytes: d.setting(settings::MAX_RESULT_BYTES),
            max_response_bytes: d.setting(settings::MAX_RESPONSE_BYTES),
            instructions: d.setting(settings::INSTRUCTIONS),
        };
        d.declaration_command(McpToolsCommand { tools: self.tools });
        declared
    }
}

struct McpToolsCommand {
    tools: Arc<Vec<McpTool>>,
}

impl DeclarationCommand for McpToolsCommand {
    fn name(&self) -> &'static str {
        "mcp-tools"
    }

    fn run(&self, args: Vec<String>, out: &mut dyn Write) -> ExitCode {
        let out_file = match args.as_slice() {
            [] => None,
            [flag, path] if flag == "--out" => Some(path.as_str()),
            _ => {
                if writeln!(out, "usage: mcp-tools [--out <file>]").is_err() {
                    return ExitCode::FAILURE;
                }
                return ExitCode::from(2);
            }
        };
        let compiled = match compile_tools(&self.tools) {
            Ok(c) => c,
            Err(problems) => {
                if writeln!(
                    out,
                    "the tools cannot be listed: {} problem(s)",
                    problems.len()
                )
                .is_ok()
                {
                    for p in problems {
                        if writeln!(out, "  - {p}").is_err() {
                            break;
                        }
                    }
                }
                return ExitCode::FAILURE;
            }
        };
        let manifest = format_manifest(&compiled);
        if let Some(path) = out_file {
            if let Err(err) = fs::write(path, manifest) {
                if writeln!(out, "cannot write {path}: {err}").is_err() {
                    return ExitCode::FAILURE;
                }
                return ExitCode::FAILURE;
            }
            return ExitCode::SUCCESS;
        }
        if out.write_all(manifest.as_bytes()).is_err() {
            return ExitCode::FAILURE;
        }
        ExitCode::SUCCESS
    }
}

/// Runtime configuration for [`crate::McpServer`].
#[derive(Debug, Clone)]
pub struct McpConfig {
    /// Application code (`serverInfo.name`, `resource_name`, door permission `{app}:admin:mcp:call`).
    pub app_name: String,
    /// Serve the MCP endpoint (`mcp.enabled`, default `false`).
    pub enabled: bool,
    /// Endpoint path (`mcp.path`, default `"/mcp"`, literal segments without trailing slash).
    pub path: String,
    /// Public URL of the MCP endpoint (`mcp.public-url`, required when enabled).
    pub public_url: Option<String>,
    /// FlowCatalyst platform authorization server base URL (`mcp.authorization-server`, required when enabled).
    pub authorization_server: Option<String>,
    /// One-release transition flag accepting platform-issuer tokens (`mcp.accept-issuer-audience`).
    pub accept_issuer_audience: bool,
    /// Allowed browser `Origin` values (`mcp.allowed-origins`, default empty).
    pub allowed_origins: Vec<String>,
    /// Maximum response size returned for a tool call (`mcp.max-result-bytes`, default `262_144`).
    pub max_result_bytes: usize,
    /// Optional server-wide agent instructions written in code.
    pub instructions: Option<String>,
    /// Server version reported in `serverInfo` (default `"0"`).
    pub version: String,
    /// `APP_ENV` (`"local"`, `"test"`, `"staging"`, `"production"`, default `"local"`).
    pub environment: String,
}

impl McpConfig {
    /// Creates a default (disabled) [`McpConfig`] for `app_name`.
    #[must_use]
    pub fn new(app_name: impl Into<String>) -> Self {
        Self {
            app_name: app_name.into(),
            enabled: false,
            path: DEFAULT_PATH.to_owned(),
            public_url: None,
            authorization_server: None,
            accept_issuer_audience: false,
            allowed_origins: Vec::new(),
            max_result_bytes: DEFAULT_MAX_RESULT_BYTES,
            instructions: None,
            version: "0".to_owned(),
            environment: "local".to_owned(),
        }
    }

    /// Reads [`McpConfig`] from resolved [`Config`] and [`McpDeclared`] handles, applying the
    /// contract fallbacks (`auth.public-base-url` + `mcp.path` and `auth.issuer`) when provided.
    #[must_use]
    pub fn from_config(
        app_name: impl Into<String>,
        cfg: &Config,
        declared: &McpDeclared,
        auth_public_base_url: Option<&str>,
        auth_issuer: Option<&str>,
    ) -> Self {
        let path = cfg.get(declared.path);
        let public_url = cfg
            .find(declared.public_url)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                auth_public_base_url
                    .filter(|s| !s.trim().is_empty())
                    .map(|base| format!("{}{}", base.trim_end_matches('/'), path))
            });
        let authorization_server = cfg
            .find(declared.authorization_server)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                auth_issuer
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
            });
        let raw_max = cfg
            .find(declared.max_response_bytes)
            .unwrap_or_else(|| cfg.get(declared.max_result_bytes));
        let max_result_bytes = usize::try_from(raw_max).unwrap_or(0);
        let instructions = cfg
            .find(declared.instructions)
            .filter(|s| !s.trim().is_empty());

        Self {
            app_name: app_name.into(),
            enabled: cfg.get(declared.enabled),
            path,
            public_url,
            authorization_server,
            accept_issuer_audience: cfg.get(declared.accept_issuer_audience),
            allowed_origins: cfg.get(declared.allowed_origins),
            max_result_bytes,
            instructions,
            version: "0".to_owned(),
            environment: cfg.environment().to_owned(),
        }
    }

    /// Enables or disables the MCP endpoint.
    #[must_use]
    pub const fn with_enabled(mut self, enabled: bool) -> Self {
        self.enabled = enabled;
        self
    }

    /// Sets the MCP endpoint path (default `"/mcp"`).
    #[must_use]
    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        self.path = path.into();
        self
    }

    /// Sets `mcp.public-url`.
    #[must_use]
    pub fn with_public_url(mut self, url: impl Into<String>) -> Self {
        self.public_url = Some(url.into());
        self
    }

    /// Sets `mcp.authorization-server`.
    #[must_use]
    pub fn with_authorization_server(mut self, url: impl Into<String>) -> Self {
        self.authorization_server = Some(url.into());
        self
    }

    /// Sets the one-release transition flag `mcp.accept-issuer-audience`.
    #[must_use]
    pub const fn with_accept_issuer_audience(mut self, accept: bool) -> Self {
        self.accept_issuer_audience = accept;
        self
    }

    /// Sets `mcp.allowed-origins`.
    #[must_use]
    pub fn with_allowed_origins(mut self, origins: Vec<String>) -> Self {
        self.allowed_origins = origins;
        self
    }

    /// Sets `mcp.max-result-bytes`.
    #[must_use]
    pub const fn with_max_result_bytes(mut self, bytes: usize) -> Self {
        self.max_result_bytes = bytes;
        self
    }

    /// Alias for [`Self::with_max_result_bytes`].
    #[must_use]
    pub const fn with_max_response_bytes(mut self, bytes: usize) -> Self {
        self.max_result_bytes = bytes;
        self
    }

    /// Sets optional server-wide agent instructions.
    #[must_use]
    pub fn with_instructions(mut self, instructions: impl Into<String>) -> Self {
        self.instructions = Some(instructions.into());
        self
    }

    /// Sets the server version reported in `serverInfo` (default `"0"`).
    #[must_use]
    pub fn with_version(mut self, version: impl Into<String>) -> Self {
        self.version = version.into();
        self
    }

    /// Sets `APP_ENV` (`"local"`, `"test"`, `"staging"`, `"production"`).
    #[must_use]
    pub fn with_environment(mut self, env: impl Into<String>) -> Self {
        self.environment = env.into();
        self
    }

    /// Returns the protected resource to sync to the FlowCatalyst platform (`RESOURCES` category),
    /// or `Ok(None)` when `mcp.enabled` is `false` (MCP contract §4.5).
    ///
    /// # Errors
    ///
    /// Returns an error message when `enabled` is `true` and `mcp.public-url` is missing or not
    /// acceptable as a resource URI.
    pub fn protected_resource(&self) -> Result<Option<ProtectedResource>, String> {
        if !self.enabled {
            return Ok(None);
        }
        let local = is_local_env(&self.environment);
        let raw = self.public_url.as_deref().unwrap_or("");
        if let Err(msg) = check_url(raw, local) {
            return Err(format!("mcp.public-url {msg}"));
        }
        let uri = canonical_resource(raw).map_err(|e| {
            format!(
                "mcp.public-url is not acceptable as a resource the platform can issue tokens for: it {}",
                e.reason()
            )
        })?;
        Ok(Some(ProtectedResource {
            uri,
            name: format!("{} tools", self.app_name),
        }))
    }
}

pub(crate) fn is_local_env(env: &str) -> bool {
    env == "local" || env == "test"
}

/// Validates `mcp.path` (`^(/[A-Za-z0-9._~-]+)+$`).
pub(crate) fn is_valid_literal_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    for seg in rest.split('/') {
        if seg.is_empty() {
            return false;
        }
        if !seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-'))
        {
            return false;
        }
    }
    true
}

/// Validates an allowed browser origin (`http(s)://host[:port]`, nothing after it).
pub(crate) fn check_origin(origin: &str) -> Result<(), String> {
    let Ok(u) = Url::parse(origin) else {
        return Err(format!(
            "'{origin}' is not an origin: scheme://host[:port], nothing after it"
        ));
    };
    let scheme = u.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(format!(
            "'{origin}' is not an origin: scheme://host[:port], nothing after it"
        ));
    }
    let Some(host) = u.host_str() else {
        return Err(format!(
            "'{origin}' is not an origin: scheme://host[:port], nothing after it"
        ));
    };
    let expected = match u.port() {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    };
    if origin != expected {
        return Err(format!(
            "'{origin}' is not an origin: scheme://host[:port], nothing after it"
        ));
    }
    Ok(())
}

/// Checks an absolute `http(s)` URL with no userinfo, query, or fragment.
pub(crate) fn check_url(raw: &str, local: bool) -> Result<(), &'static str> {
    if raw.trim().is_empty() {
        return Err("is required when mcp.enabled is true");
    }
    let Ok(u) = Url::parse(raw) else {
        return Err("must be an absolute http or https URL");
    };
    let scheme = u.scheme();
    if (scheme != "http" && scheme != "https") || u.host_str().is_none() {
        return Err("must be an absolute http or https URL");
    }
    if scheme == "http" && !local {
        return Err("must be https (http is allowed only when APP_ENV is local or test)");
    }
    // Check raw string for `?` and `#` as well so empty query (`?`) or empty fragment (`#`) is refused.
    if !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
        || raw.contains('?')
        || raw.contains('#')
    {
        return Err("must carry no user, query or fragment");
    }
    Ok(())
}
