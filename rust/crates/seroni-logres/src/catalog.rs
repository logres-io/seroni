//! The definitions an application declares for the platform, in code (flowcatalyst contract
//! section 2): [`Definitions`] collects them module by module, [`Definitions::catalog`] validates
//! them against the application code, and [`crate::sync`] sends the validated [`Catalog`].

use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::slice;

use serde_json::Value;
use seroni_admin::AdminSection;
use seroni_core::{ApplicationCode, Problem};
use seroni_usecase::AnyJobType;
use url::Url;

use crate::definitions::{
    ConnectionDef, DispatchPoolDef, DocDef, EventTypeDef, FlagDef, FlagValueType, JobTargetConfig,
    JobTypeDef, MailTypeDef, MeterDef, PermissionDef, ProcessDef, PushSyncDef, ResourceDef,
    RoleDef, ScheduledJobDef, SubscriptionDef, canonical_resource_uri,
    check_client_managed_role_conflicts, resolve_job_targets,
};

/// The module the admin sections' definitions are attributed to.
const ADMIN_MODULE: &str = "admin";

/// The name of the role [`Definitions::admin_definitions`] suggests.
const ADMIN_ROLE: &str = "admin";

#[derive(Debug, Clone)]
enum Def {
    EventType(EventTypeDef),
    MailType(MailTypeDef),
    Permission(PermissionDef),
    Role(RoleDef),
    Connection(ConnectionDef),
    Subscription(SubscriptionDef),
    DispatchPool(DispatchPoolDef),
    ScheduledJob(ScheduledJobDef),
    Process(ProcessDef),
    Doc(DocDef),
    Push(PushSyncDef),
    Flag(FlagDef),
    Meter(MeterDef),
    Resource(ResourceDef),
    JobType(JobTypeDef),
}

#[derive(Debug, Clone)]
struct Contribution {
    module: String,
    def: Def,
}

/// The definitions of an application, contributed by its modules where the application is
/// assembled. Nothing is checked here: validation needs the application code, which is
/// configuration, so it happens in [`Definitions::catalog`].
#[derive(Debug, Clone, Default)]
pub struct Definitions {
    list: Vec<Contribution>,
}

impl Definitions {
    /// An empty set.
    #[must_use]
    pub const fn new() -> Self {
        Self { list: Vec::new() }
    }

    /// The collector of one contributing module (a module id such as `"orders"`, named in the
    /// problems [`Definitions::catalog`] reports).
    pub fn module(&mut self, module: impl Into<String>) -> ModuleDefinitions<'_> {
        ModuleDefinitions {
            module: module.into(),
            defs: self,
        }
    }

    fn add(&mut self, module: &str, def: Def) {
        self.list.push(Contribution {
            module: module.to_owned(),
            def,
        });
    }

    /// Adds the definitions the admin sections need on the platform (admin contract section 11):
    /// every permission the sections require, and one suggested role, `admin` (on the platform
    /// `{app}:admin`), that grants all of them one by one, because the sync accepts no wildcard
    /// in a role. The role is not client-managed, so it may hold operators-only permissions.
    ///
    /// Call it after every admin section is registered and after the application's own roles
    /// are declared: an application that declares a role `admin` itself keeps it as declared and
    /// gets no role added. With no sections nothing is added.
    pub fn admin_definitions(&mut self, sections: &[AdminSection]) {
        if sections.is_empty() {
            return;
        }
        let mut declared_permissions = BTreeSet::new();
        let mut own_admin_role = false;
        for c in &self.list {
            match &c.def {
                Def::Role(r) if short_role_name(&r.name) == ADMIN_ROLE => own_admin_role = true,
                Def::Permission(p) => {
                    declared_permissions.insert(p.code.clone());
                }
                Def::Role(_)
                | Def::EventType(_)
                | Def::MailType(_)
                | Def::Connection(_)
                | Def::Subscription(_)
                | Def::DispatchPool(_)
                | Def::ScheduledJob(_)
                | Def::Process(_)
                | Def::Doc(_)
                | Def::Push(_)
                | Def::Flag(_)
                | Def::Meter(_)
                | Def::Resource(_)
                | Def::JobType(_) => {}
            }
        }
        let mut codes = BTreeSet::new();
        for s in sections {
            if !s.permission.is_empty() {
                codes.insert(s.permission.clone());
            }
            for op in &s.operations {
                if let Some(p) = &op.spec.permission {
                    codes.insert(p.clone());
                }
            }
        }
        for code in &codes {
            if !declared_permissions.contains(code) {
                self.add(
                    ADMIN_MODULE,
                    Def::Permission(PermissionDef {
                        code: code.clone(),
                        description: "A permission of the application's admin area.".to_owned(),
                    }),
                );
            }
        }
        if own_admin_role {
            return;
        }
        self.add(
            ADMIN_MODULE,
            Def::Role(
                RoleDef::new(ADMIN_ROLE, codes)
                    .with_display_name("Administrator")
                    .with_description(
                        "Opens the application's admin area and every section of it.",
                    ),
            ),
        );
    }

    /// Validates the contributions against the application code and returns the [`Catalog`]
    /// the sync sends, or every problem found, one per issue, naming the contributing module.
    ///
    /// The rules are stricter than the platform's, as the Go and Java modules' are: lower-case
    /// `[a-z0-9][a-z0-9_-]*` segments; event type, permission and process codes start with the
    /// application code; a role's name is `{role}` or `{application}:{role}`; a role names its
    /// permissions one by one, no wildcard; a cron has six fields, seconds first; a subscription
    /// names at least one event type; codes are unique across modules; a client-managed role
    /// must not grant the permission of an operators-only admin section.
    ///
    /// # Errors
    ///
    /// Returns the problems when any definition breaks a rule.
    pub fn catalog(
        &self,
        application: &ApplicationCode,
        config: &CatalogConfig<'_>,
    ) -> Result<Catalog, Vec<Problem>> {
        let mut v = Validation {
            app: application.as_str().to_owned(),
            targets: &config.targets,
            problems: Vec::new(),
            first: HashMap::new(),
            cat: Catalog {
                application: application.clone(),
                event_types: Vec::new(),
                mail_types: Vec::new(),
                permissions: Vec::new(),
                roles: Vec::new(),
                connections: Vec::new(),
                subscriptions: Vec::new(),
                dispatch_pools: Vec::new(),
                scheduled_jobs: Vec::new(),
                processes: Vec::new(),
                docs: Vec::new(),
                push: None,
                flags: Vec::new(),
                meters: Vec::new(),
                resources: Vec::new(),
                job_types: Vec::new(),
            },
        };
        for c in &self.list {
            v.check(&c.module, &c.def);
        }
        for message in check_client_managed_role_conflicts(&v.cat.roles, config.admin_sections) {
            v.problems
                .push(Problem::new(Some("flowcatalyst"), Some("roles"), message));
        }
        if v.problems.is_empty() {
            Ok(v.cat)
        } else {
            Err(v.problems)
        }
    }
}

/// The collector of one module's definitions ([`Definitions::module`]). Each method adds one
/// definition at once and returns the collector, so declarations chain; the value returned by
/// the last one may be dropped.
#[derive(Debug)]
pub struct ModuleDefinitions<'a> {
    module: String,
    defs: &'a mut Definitions,
}

impl ModuleDefinitions<'_> {
    fn with(self, def: Def) -> Self {
        self.defs.add(&self.module, def);
        self
    }

    /// Declares an event type. `code` is the text of the event's type constant
    /// (`seroni_usecase::EventType::as_str`), so the declaration and the event cannot drift apart.
    pub fn event_type(self, code: &str, name: &str, description: &str) -> Self {
        self.with(Def::EventType(EventTypeDef {
            code: code.to_owned(),
            name: name.to_owned(),
            description: description.to_owned(),
        }))
    }

    /// Declares a permission.
    pub fn permission(self, code: &str, description: &str) -> Self {
        self.with(Def::Permission(PermissionDef {
            code: code.to_owned(),
            description: description.to_owned(),
        }))
    }

    /// Declares a role.
    pub fn role(self, role: RoleDef) -> Self {
        self.with(Def::Role(role))
    }

    /// Declares a subscription.
    pub fn subscription(self, subscription: SubscriptionDef) -> Self {
        self.with(Def::Subscription(subscription))
    }

    /// Declares a connection.
    pub fn connection(self, code: &str, name: &str) -> Self {
        self.connection_described(code, name, "")
    }

    /// Declares a connection with a description (an empty one is not sent).
    pub fn connection_described(self, code: &str, name: &str, description: &str) -> Self {
        self.with(Def::Connection(ConnectionDef {
            code: code.to_owned(),
            name: name.to_owned(),
            description: description.to_owned(),
        }))
    }

    /// Declares a dispatch pool.
    pub fn dispatch_pool(self, pool: DispatchPoolDef) -> Self {
        self.with(Def::DispatchPool(pool))
    }

    /// Declares a scheduled job.
    pub fn scheduled_job(self, job: ScheduledJobDef) -> Self {
        self.with(Def::ScheduledJob(job))
    }

    /// Declares a documented process.
    pub fn process(self, process: ProcessDef) -> Self {
        self.with(Def::Process(process))
    }

    /// Declares a documentation page.
    pub fn docs(self, slug: &str, content: &str) -> Self {
        self.docs_titled(slug, "", content)
    }

    /// Declares a documentation page with a title (an empty one lets the platform take the
    /// content's first heading).
    pub fn docs_titled(self, slug: &str, title: &str, content: &str) -> Self {
        self.with(Def::Doc(DocDef {
            slug: slug.to_owned(),
            content: content.to_owned(),
            title: title.to_owned(),
        }))
    }

    /// Declares a mail message type (mail contract sections 2 and 15).
    pub fn mail_type(self, mail_type: MailTypeDef) -> Self {
        self.with(Def::MailType(mail_type))
    }

    /// Declares the push gateway's topic rules and public ticket JWKS
    /// (push contract amendment 17.17).
    pub fn push(self, push: PushSyncDef) -> Self {
        self.with(Def::Push(push))
    }

    /// Declares a feature flag (flags contract sections 2 and 5).
    pub fn flag(self, flag: FlagDef) -> Self {
        self.with(Def::Flag(flag))
    }

    /// Declares a usage meter (metering contract section 2).
    pub fn meter(self, meter: MeterDef) -> Self {
        self.with(Def::Meter(meter))
    }

    /// Declares a protected resource, typically the application's MCP endpoint
    /// (MCP contract section 4.4).
    pub fn resource(self, resource: ResourceDef) -> Self {
        self.with(Def::Resource(resource))
    }

    /// Declares a job type the application only sends (write-path contract section 7b), so the
    /// module lists it ([`Catalog::job_types`]). A job type the application receives is listed by
    /// its [`crate::Receivers::on_job`] registration and is not declared here as well. Sending does
    /// not require a declaration. [`Definitions::catalog`] refuses a code that does not start with
    /// the application's code, and a code declared twice.
    pub fn job_type(self, job_type: &impl AnyJobType) -> Self {
        self.with(Def::JobType(JobTypeDef {
            code: job_type.code().to_owned(),
            payload_type: job_type.payload_type().to_owned(),
            module: String::new(),
        }))
    }
}

/// What [`Definitions::catalog`] needs beside the application code.
#[derive(Clone, Default)]
pub struct CatalogConfig<'a> {
    /// How a path target and a scheduled job without a target resolve
    /// (`flowcatalyst.subscription-target-base-url`, the receivers' path and state).
    pub targets: JobTargetConfig,
    /// The registered admin sections, for the operators-only check on client-managed roles.
    pub admin_sections: &'a [AdminSection],
}

impl fmt::Debug for CatalogConfig<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let sections: Vec<&str> = self.admin_sections.iter().map(|s| s.id.as_str()).collect();
        f.debug_struct("CatalogConfig")
            .field("targets", &self.targets)
            .field("admin_sections", &sections)
            .finish()
    }
}

/// A scheduled job of the [`Catalog`] with the target the sync sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogJob {
    /// The job as declared.
    pub job: ScheduledJobDef,
    /// The resolved target URL; `None` sends none.
    pub target_url: Option<String>,
}

/// The validated definitions of an application: codes unique across modules, in contribution
/// order, role names without the application's prefix, targets resolved. Only
/// [`Definitions::catalog`] makes one, so a catalog always passed the rules.
#[derive(Debug, Clone)]
pub struct Catalog {
    application: ApplicationCode,
    event_types: Vec<EventTypeDef>,
    mail_types: Vec<MailTypeDef>,
    permissions: Vec<PermissionDef>,
    roles: Vec<RoleDef>,
    connections: Vec<ConnectionDef>,
    subscriptions: Vec<SubscriptionDef>,
    dispatch_pools: Vec<DispatchPoolDef>,
    scheduled_jobs: Vec<CatalogJob>,
    processes: Vec<ProcessDef>,
    docs: Vec<DocDef>,
    push: Option<PushSyncDef>,
    flags: Vec<FlagDef>,
    meters: Vec<MeterDef>,
    resources: Vec<ResourceDef>,
    job_types: Vec<JobTypeDef>,
}

impl Catalog {
    /// The application the definitions belong to.
    #[must_use]
    pub const fn application(&self) -> &ApplicationCode {
        &self.application
    }

    /// The event types.
    #[must_use]
    pub fn event_types(&self) -> &[EventTypeDef] {
        &self.event_types
    }

    /// The mail message types.
    #[must_use]
    pub fn mail_types(&self) -> &[MailTypeDef] {
        &self.mail_types
    }

    /// The permissions.
    #[must_use]
    pub fn permissions(&self) -> &[PermissionDef] {
        &self.permissions
    }

    /// The roles, each named without the application's prefix.
    #[must_use]
    pub fn roles(&self) -> &[RoleDef] {
        &self.roles
    }

    /// The connections.
    #[must_use]
    pub fn connections(&self) -> &[ConnectionDef] {
        &self.connections
    }

    /// The subscriptions, each with its target resolved.
    #[must_use]
    pub fn subscriptions(&self) -> &[SubscriptionDef] {
        &self.subscriptions
    }

    /// The dispatch pools.
    #[must_use]
    pub fn dispatch_pools(&self) -> &[DispatchPoolDef] {
        &self.dispatch_pools
    }

    /// The scheduled jobs with their resolved targets.
    #[must_use]
    pub fn scheduled_jobs(&self) -> &[CatalogJob] {
        &self.scheduled_jobs
    }

    /// The documented processes.
    #[must_use]
    pub fn processes(&self) -> &[ProcessDef] {
        &self.processes
    }

    /// The documentation pages.
    #[must_use]
    pub fn docs(&self) -> &[DocDef] {
        &self.docs
    }

    /// The push gateway sync definition (rules and public JWKS), if declared.
    #[must_use]
    pub const fn push(&self) -> Option<&PushSyncDef> {
        self.push.as_ref()
    }

    /// The feature flags.
    #[must_use]
    pub fn flags(&self) -> &[FlagDef] {
        &self.flags
    }

    /// The usage meters.
    #[must_use]
    pub fn meters(&self) -> &[MeterDef] {
        &self.meters
    }

    /// The protected resources (canonicalized RFC 8707 URIs).
    #[must_use]
    pub fn resources(&self) -> &[ResourceDef] {
        &self.resources
    }

    /// The job types the application declared as sent ([`ModuleDefinitions::job_type`]), each with
    /// its declaring module, in contribution order.
    #[must_use]
    pub fn job_types(&self) -> &[JobTypeDef] {
        &self.job_types
    }

    /// The declared permissions no role grants. Permissions reach the platform only through
    /// roles, so these are not sent; the sync logs a warning for each.
    #[must_use]
    pub fn permissions_without_role(&self) -> Vec<&str> {
        let granted: BTreeSet<String> = self
            .roles
            .iter()
            .flat_map(|r| r.permissions.iter().map(|p| p.to_lowercase()))
            .collect();
        self.permissions
            .iter()
            .filter(|p| !granted.contains(&p.code))
            .map(|p| p.code.as_str())
            .collect()
    }
}

/// The role's name without an application prefix: the text after the last `:`.
fn short_role_name(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

/// `[a-z0-9][a-z0-9_-]*`.
fn is_segment(s: &str) -> bool {
    let mut chars = s.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// `[a-z][a-z0-9_-]*`.
fn is_code(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// `[a-z0-9][a-z0-9-]*`.
fn is_slug(s: &str) -> bool {
    let mut chars = s.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// `[a-z][a-z0-9-]*`.
fn is_lower_hyphen(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// `[a-z][a-z0-9._-]{0,99}`.
fn is_flag_key(s: &str) -> bool {
    let mut chars = s.chars();
    !s.is_empty()
        && s.len() <= 100
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

/// `[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`.
fn is_flag_enum_value(s: &str) -> bool {
    let mut chars = s.chars();
    !s.is_empty()
        && s.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `[0-9A-Za-z_.-]+`.
fn is_push_segment(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// `{[a-z][A-Za-z0-9]*}`.
fn is_push_placeholder(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 3 || b[0] != b'{' || b[b.len() - 1] != b'}' {
        return false;
    }
    let inner = &b[1..b.len() - 1];
    inner[0].is_ascii_lowercase() && inner[1..].iter().all(u8::is_ascii_alphanumeric)
}

fn absolute_http(value: &str) -> bool {
    Url::parse(value).is_ok_and(|u| {
        (u.scheme() == "http" || u.scheme() == "https")
            && u.host_str().is_some_and(|h| !h.is_empty())
    })
}

const SEGMENT_PATTERN: &str = "^[a-z0-9][a-z0-9_-]*$";
const CODE_PATTERN: &str = "^[a-z][a-z0-9_-]*$";
const SLUG_PATTERN: &str = "^[a-z0-9][a-z0-9-]*$";
const MAX_MAIL_REPEAT_WINDOW_SECONDS: i64 = 24 * 60 * 60;
const MAX_FLAG_DESCRIPTION_CHARS: usize = 500;
const MAX_METER_CODE_LEN: usize = 255;
const MAX_METER_UNIT_LEN: usize = 32;
const MAX_METER_NAME_CHARS: usize = 100;
const MAX_METER_DESCRIPTION_CHARS: usize = 1000;
const MAX_PUSH_PATTERN_LEN: usize = 255;

struct Validation<'a> {
    app: String,
    targets: &'a JobTargetConfig,
    problems: Vec<Problem>,
    first: HashMap<String, String>,
    cat: Catalog,
}

impl Validation<'_> {
    fn problem(&mut self, module: &str, key: &str, message: impl Into<String>) {
        self.problems
            .push(Problem::new(Some(module), Some(key), message));
    }

    fn unique(&mut self, module: &str, what: &str, key: &str) -> bool {
        let id = format!("{what}/{key}");
        if let Some(first) = self.first.get(&id) {
            let message = format!("duplicate {what}, already declared by module '{first}'");
            self.problem(module, key, message);
            return false;
        }
        self.first.insert(id, module.to_owned());
        true
    }

    fn four_part(&mut self, module: &str, what: &str, value: &str, own: bool) {
        let parts: Vec<&str> = value.split(':').collect();
        if parts.len() != 4 || !parts.iter().all(|p| is_segment(p)) {
            self.problem(
                module,
                value,
                format!(
                    "{what} code must be {{application}}:{{domain}}:{{aggregate}}:{{action}}, lowercase, matching {SEGMENT_PATTERN} in each part"
                ),
            );
        } else if own && parts.first().copied() != Some(self.app.as_str()) {
            let message = format!("{what} code must start with the application '{}'", self.app);
            self.problem(module, value, message);
        }
    }

    fn code(&mut self, module: &str, what: &str, value: &str) {
        if !is_code(value) {
            self.problem(
                module,
                value,
                format!("{what} code must match {CODE_PATTERN}"),
            );
        }
    }

    fn non_blank(&mut self, module: &str, key: &str, field: &str, value: &str) {
        if value.trim().is_empty() {
            self.problem(module, key, format!("{field} is blank"));
        }
    }

    fn has_target_base(&self) -> bool {
        self.targets
            .subscription_target_base_url
            .as_deref()
            .is_some_and(|b| !b.trim().is_empty())
    }

    /// A path target against `flowcatalyst.subscription-target-base-url`: the base without a
    /// trailing slash, then the path. Anything else is sent as declared.
    fn resolve_target(&self, target: &str) -> String {
        let target = target.trim();
        match self
            .targets
            .subscription_target_base_url
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty())
        {
            Some(base) if target.starts_with('/') => {
                format!("{}{target}", base.trim_end_matches('/'))
            }
            Some(_) | None => target.to_owned(),
        }
    }

    fn check(&mut self, module: &str, def: &Def) {
        match def {
            Def::EventType(d) => {
                self.four_part(module, "event type", &d.code, true);
                self.non_blank(module, &d.code, "name", &d.name);
                if self.unique(module, "event type", &d.code) {
                    self.cat.event_types.push(d.clone());
                }
            }
            Def::MailType(d) => self.mail_type(module, d),
            Def::Permission(d) => {
                self.four_part(module, "permission", &d.code, true);
                if self.unique(module, "permission", &d.code) {
                    self.cat.permissions.push(d.clone());
                }
            }
            Def::Role(d) => self.role(module, d),
            Def::Connection(d) => {
                self.code(module, "connection", &d.code);
                self.non_blank(module, &d.code, "name", &d.name);
                if self.unique(module, "connection", &d.code) {
                    self.cat.connections.push(d.clone());
                }
            }
            Def::Subscription(d) => self.subscription(module, d),
            Def::DispatchPool(d) => {
                self.code(module, "dispatch pool", &d.code);
                self.non_blank(module, &d.code, "name", &d.name);
                if self.unique(module, "dispatch pool", &d.code) {
                    self.cat.dispatch_pools.push(d.clone());
                }
            }
            Def::ScheduledJob(d) => self.scheduled_job(module, d),
            Def::Process(d) => {
                let parts: Vec<&str> = d.code.split(':').collect();
                if parts.len() != 3 || !parts.iter().all(|p| is_segment(p)) {
                    self.problem(
                        module,
                        &d.code,
                        "process code must be {application}:{subdomain}:{process}",
                    );
                } else if parts.first().copied() != Some(self.app.as_str()) {
                    let message = format!(
                        "process code must start with the application '{}'",
                        self.app
                    );
                    self.problem(module, &d.code, message);
                }
                self.non_blank(module, &d.code, "name", &d.name);
                if self.unique(module, "process", &d.code) {
                    self.cat.processes.push(d.clone());
                }
            }
            Def::Doc(d) => {
                if !is_slug(&d.slug) {
                    self.problem(
                        module,
                        &d.slug,
                        format!("documentation slug must be kebab-case, matching {SLUG_PATTERN}"),
                    );
                }
                self.non_blank(module, &d.slug, "content", &d.content);
                if self.unique(module, "documentation page", &d.slug) {
                    self.cat.docs.push(d.clone());
                }
            }
            Def::Push(d) => self.push(module, d),
            Def::Flag(d) => self.flag(module, d),
            Def::Meter(d) => self.meter(module, d),
            Def::Resource(d) => self.resource(module, d),
            Def::JobType(d) => {
                if d.code.split(':').next() != Some(self.app.as_str()) {
                    let message = format!(
                        "job type code must start with the application '{}': the platform creates a job only under the code of the application that sends it",
                        self.app
                    );
                    self.problem(module, &d.code, message);
                }
                if self.unique(module, "job type", &d.code) {
                    let mut def = d.clone();
                    def.module = module.to_owned();
                    self.cat.job_types.push(def);
                }
            }
        }
    }

    /// A role is named `{role}` or `{application}:{role}` (the name a sign-in carries); the
    /// catalog keeps the name without the prefix, which is what the platform's sync takes.
    fn role(&mut self, module: &str, d: &RoleDef) {
        let prefix = format!("{}:", self.app);
        let short = d.name.strip_prefix(&prefix).unwrap_or(&d.name).to_owned();
        if short.contains(':') {
            let message = format!(
                "role name must be '{{role}}' or '{}:{{role}}'; the platform adds the application's prefix",
                self.app
            );
            self.problem(module, &d.name, message);
        } else if !is_code(&short) {
            self.problem(
                module,
                &d.name,
                format!("role name must match {CODE_PATTERN}"),
            );
        }
        for p in &d.permissions {
            let what = format!("permission of role '{short}'");
            self.four_part(module, &what, p, false);
        }
        if self.unique(module, "role", &short) {
            let mut role = d.clone();
            role.name = short;
            self.cat.roles.push(role);
        }
    }

    fn subscription(&mut self, module: &str, s: &SubscriptionDef) {
        self.code(module, "subscription", &s.code);
        self.non_blank(module, &s.code, "name", &s.name);
        if s.event_types.is_empty() {
            self.problem(
                module,
                &s.code,
                "a subscription needs at least one event type",
            );
        }
        for et in &s.event_types {
            let what = format!("event type of subscription '{}'", s.code);
            self.four_part(module, &what, et, false);
        }
        if s.shared_connection && s.connection_code.is_empty() {
            self.problem(module, &s.code, "sharedConnection needs a connection code");
        }
        if !s.connection_code.is_empty() {
            let what = format!("connection of subscription '{}'", s.code);
            self.code(module, &what, &s.connection_code);
        }
        if !s.dispatch_pool_code.is_empty() {
            let what = format!("dispatch pool of subscription '{}'", s.code);
            self.code(module, &what, &s.dispatch_pool_code);
        }
        let target = s.target.trim();
        if target.is_empty() {
            self.problem(module, &s.code, "target is blank");
        } else if target.starts_with('/') {
            if !self.has_target_base() {
                self.problem(
                    module,
                    &s.code,
                    format!(
                        "target '{target}' is a path; set flowcatalyst.subscription-target-base-url or use an absolute URL"
                    ),
                );
            }
        } else if !absolute_http(target) {
            self.problem(
                module,
                &s.code,
                "target must be an absolute http(s) URL or a path starting with '/'",
            );
        }
        if self.unique(module, "subscription", &s.code) {
            let mut sub = s.clone();
            sub.target = self.resolve_target(&s.target);
            self.cat.subscriptions.push(sub);
        }
    }

    fn scheduled_job(&mut self, module: &str, j: &ScheduledJobDef) {
        self.code(module, "scheduled job", &j.code);
        self.non_blank(module, &j.code, "name", &j.name);
        for cron in j.crons() {
            if cron.split_whitespace().count() != 6 {
                self.problem(
                    module,
                    &j.code,
                    format!(
                        "cron '{cron}' must have 6 fields, seconds first (a 5-field cron never fires)"
                    ),
                );
            }
        }
        let target_url = match resolve_job_targets(slice::from_ref(j), self.targets) {
            Ok(mut resolved) => resolved.pop().flatten(),
            Err(messages) => {
                for message in messages {
                    self.problem(module, &j.code, message);
                }
                None
            }
        };
        if self.unique(module, "scheduled job", &j.code) {
            self.cat.scheduled_jobs.push(CatalogJob {
                job: j.clone(),
                target_url,
            });
        }
    }

    fn mail_type(&mut self, module: &str, m: &MailTypeDef) {
        let parts: Vec<&str> = m.code.split(':').collect();
        if parts.len() != 4 || !parts.iter().all(|p| is_lower_hyphen(p)) {
            self.problem(
                module,
                &m.code,
                "mail type code must be {application}:{subdomain}:{aggregate}:{message}, four segments matching [a-z][a-z0-9-]*",
            );
        } else if parts.first().copied() != Some(self.app.as_str()) {
            let message = format!(
                "mail type code must start with the application '{}'",
                self.app
            );
            self.problem(module, &m.code, message);
        }
        self.non_blank(module, &m.code, "name", &m.name);
        if !(0..=MAX_MAIL_REPEAT_WINDOW_SECONDS).contains(&m.repeat_window_seconds) {
            self.problem(
                module,
                &m.code,
                format!(
                    "repeatWindowSeconds must be 0 (off) to {MAX_MAIL_REPEAT_WINDOW_SECONDS} (24h)"
                ),
            );
        }
        if self.unique(module, "mail type", &m.code) {
            self.cat.mail_types.push(m.clone());
        }
    }

    fn push(&mut self, module: &str, p: &PushSyncDef) {
        match p.keys.as_object().and_then(|obj| obj.get("keys")) {
            Some(Value::Array(keys)) => {
                for (i, entry) in keys.iter().enumerate() {
                    let Some(obj) = entry.as_object() else {
                        self.problem(
                            module,
                            "push.keys",
                            format!("push JWKS keys[{i}] must be a JSON object"),
                        );
                        continue;
                    };
                    if obj.contains_key("d") {
                        self.problem(
                            module,
                            "push.keys",
                            format!(
                                "push JWKS keys[{i}] contains private key material ('d'); only public keys may be synced"
                            ),
                        );
                    }
                }
            }
            Some(_) | None => {
                self.problem(
                    module,
                    "push.keys",
                    "push JWKS must be a JSON object with a 'keys' array",
                );
            }
        }
        for rule in &p.rules {
            let pat = &rule.pattern;
            if pat.len() > MAX_PUSH_PATTERN_LEN {
                self.problem(
                    module,
                    pat,
                    format!("push rule pattern is at most {MAX_PUSH_PATTERN_LEN} characters"),
                );
            } else {
                let parts: Vec<&str> = pat.split(':').collect();
                if parts.len() < 2 || !is_lower_hyphen(parts[0]) {
                    self.problem(
                        module,
                        pat,
                        "push rule pattern must be {application}:{segment}(:{segment})* with a literal application",
                    );
                } else if parts[0] != self.app {
                    let message = format!(
                        "push rule pattern must start with the application '{}'",
                        self.app
                    );
                    self.problem(module, pat, message);
                } else if !parts[1..]
                    .iter()
                    .all(|s| is_push_segment(s) || is_push_placeholder(s))
                {
                    self.problem(
                        module,
                        pat,
                        "push rule pattern segment must match [0-9A-Za-z_.-]+ or {name}",
                    );
                } else if rule.public {
                    if !rule.requires.is_empty() {
                        self.problem(
                            module,
                            pat,
                            "a public push rule must not require permissions",
                        );
                    }
                } else if rule.requires.is_empty() && !parts[1..].contains(&"{principal}") {
                    self.problem(
                        module,
                        pat,
                        "a protected push rule needs a {principal} placeholder or at least one required permission",
                    );
                }
            }
            self.unique(module, "push rule", pat);
        }
        if self.unique(module, "push sync", "push") {
            self.cat.push = Some(p.clone());
        }
    }

    fn flag(&mut self, module: &str, f: &FlagDef) {
        if !is_flag_key(&f.key) {
            self.problem(
                module,
                &f.key,
                "feature flag key must match ^[a-z][a-z0-9._-]{0,99}$",
            );
        }
        if f.description.chars().count() > MAX_FLAG_DESCRIPTION_CHARS {
            self.problem(
                module,
                &f.key,
                format!("description is at most {MAX_FLAG_DESCRIPTION_CHARS} characters"),
            );
        }
        match f.value_type {
            FlagValueType::Bool => {
                if !f.default_value.is_boolean() {
                    self.problem(
                        module,
                        &f.key,
                        "BOOL feature flag defaultValue must be a boolean",
                    );
                }
                if !f.allowed_values.is_empty() {
                    self.problem(
                        module,
                        &f.key,
                        "BOOL feature flag must not declare allowedValues",
                    );
                }
            }
            FlagValueType::Enum => {
                if f.allowed_values.is_empty() {
                    self.problem(
                        module,
                        &f.key,
                        "ENUM feature flag must declare at least one allowed value",
                    );
                } else {
                    for v in &f.allowed_values {
                        if !is_flag_enum_value(v) {
                            self.problem(
                                module,
                                &f.key,
                                format!(
                                    "ENUM feature flag allowed value '{v}' must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{{0,63}}$"
                                ),
                            );
                        }
                    }
                    let valid_default = f
                        .default_value
                        .as_str()
                        .is_some_and(|s| f.allowed_values.iter().any(|v| v == s));
                    if !valid_default {
                        self.problem(
                            module,
                            &f.key,
                            "ENUM feature flag defaultValue must be one of allowedValues",
                        );
                    }
                }
            }
        }
        if self.unique(module, "feature flag", &f.key) {
            self.cat.flags.push(f.clone());
        }
    }

    fn meter(&mut self, module: &str, m: &MeterDef) {
        let parts: Vec<&str> = m.code.split(':').collect();
        if m.code.len() > MAX_METER_CODE_LEN
            || parts.len() != 4
            || !parts.iter().all(|p| is_lower_hyphen(p))
        {
            self.problem(
                module,
                &m.code,
                format!(
                    "meter code must be {{application}}:{{subdomain}}:{{aggregate}}:{{meter}}, each segment [a-z][a-z0-9-]*, at most {MAX_METER_CODE_LEN} characters"
                ),
            );
        } else if parts.first().copied() != Some(self.app.as_str()) {
            let message = format!("meter code must start with the application '{}'", self.app);
            self.problem(module, &m.code, message);
        }
        if m.unit.len() > MAX_METER_UNIT_LEN || !is_lower_hyphen(&m.unit) {
            self.problem(
                module,
                &m.code,
                format!("meter unit '{}' must match [a-z][a-z0-9-]{{0,31}}", m.unit),
            );
        }
        if m.name.trim().is_empty() || m.name.chars().count() > MAX_METER_NAME_CHARS {
            self.problem(
                module,
                &m.code,
                format!("name must be 1 to {MAX_METER_NAME_CHARS} characters"),
            );
        }
        if m.description.chars().count() > MAX_METER_DESCRIPTION_CHARS {
            self.problem(
                module,
                &m.code,
                format!("description is at most {MAX_METER_DESCRIPTION_CHARS} characters"),
            );
        }
        if self.unique(module, "meter", &m.code) {
            self.cat.meters.push(m.clone());
        }
    }

    fn resource(&mut self, module: &str, r: &ResourceDef) {
        self.non_blank(module, &r.uri, "name", &r.name);
        match canonical_resource_uri(&r.uri) {
            Ok(canonical) => {
                if self.unique(module, "protected resource", &canonical) {
                    self.cat.resources.push(ResourceDef {
                        uri: canonical,
                        name: r.name.clone(),
                    });
                }
            }
            Err(reason) => {
                self.problem(module, &r.uri, format!("protected resource URI {reason}"));
            }
        }
    }
}
