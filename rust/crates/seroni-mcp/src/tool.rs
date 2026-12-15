//! MCP tool declarations over typed `seroni-http` operations (`docs/contracts/mcp.md` §2).

use seroni_core::Permission;
use seroni_http::openapi::OperationSpec;

/// Maximum number of MCP tools an application may declare.
pub const MAX_TOOLS: usize = 128;

/// Maximum character length of a tool's description.
pub const MAX_DESCRIPTION_LEN: usize = 1024;

/// A typed HTTP operation explicitly declared as an MCP tool.
///
/// Tools are read-only by default (valid only for `GET` operations). Non-`GET` operations must be
/// marked with [`Self::writes`] or [`Self::destructive`], and `DELETE` operations must be marked
/// with [`Self::destructive`].
#[derive(Debug, Clone)]
pub struct McpTool {
    pub(crate) operation: OperationSpec,
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) writes: bool,
    pub(crate) destructive: bool,
    pub(crate) idempotent: bool,
}

impl McpTool {
    /// Declares `operation` as an MCP tool with agent-facing `name` (`[a-z][a-z0-9_]{0,63}`) and
    /// `description` (non-blank, at most 1,024 characters).
    #[must_use]
    pub fn for_operation(
        operation: OperationSpec,
        name: impl Into<String>,
        description: impl Into<String>,
    ) -> Self {
        Self {
            operation,
            name: name.into(),
            description: description.into(),
            writes: false,
            destructive: false,
            idempotent: false,
        }
    }

    /// Marks this tool as modifying state. Required for non-`GET` operations; refused for `GET`.
    #[must_use]
    pub const fn writes(mut self) -> Self {
        self.writes = true;
        self
    }

    /// Marks this tool as destructive (cannot be undone by another tool). Implies [`Self::writes`].
    /// Required for `DELETE` operations; refused for `GET`.
    #[must_use]
    pub const fn destructive(mut self) -> Self {
        self.writes = true;
        self.destructive = true;
        self
    }

    /// Marks a writing tool as idempotent when repeated with identical arguments. Refused for `GET`
    /// (read-only tools are already idempotent).
    #[must_use]
    pub const fn idempotent(mut self) -> Self {
        self.idempotent = true;
        self
    }

    /// Agent-facing tool name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Agent-facing tool description.
    #[must_use]
    pub fn description(&self) -> &str {
        &self.description
    }

    /// Underlying typed HTTP operation specification.
    #[must_use]
    pub const fn operation(&self) -> &OperationSpec {
        &self.operation
    }

    /// Reports whether this tool is marked as writing.
    #[must_use]
    pub const fn is_writes(&self) -> bool {
        self.writes
    }

    /// Reports whether this tool is marked as destructive.
    #[must_use]
    pub const fn is_destructive(&self) -> bool {
        self.destructive
    }

    /// Reports whether this tool is marked as idempotent.
    #[must_use]
    pub const fn is_idempotent(&self) -> bool {
        self.idempotent
    }

    /// Checks this tool's individual rules (MCP contract §2).
    pub(crate) fn validate(&self) -> Vec<String> {
        let label = format!("tool '{}'", self.name);
        let mut problems = Vec::new();

        if !is_valid_tool_name(&self.name) {
            problems.push(format!(
                "{label}: the name must match [a-z][a-z0-9_]{{0,63}}"
            ));
        }

        if self.description.trim().is_empty() {
            problems.push(format!(
                "{label} needs a description, written for a model: what it does, when to use it, what it returns"
            ));
        } else if self.description.chars().count() > MAX_DESCRIPTION_LEN {
            problems.push(format!(
                "{label}: the description is longer than {MAX_DESCRIPTION_LEN} characters"
            ));
        }

        if self.operation.id.is_empty() {
            problems.push(format!(
                "{label}: its operation {} {} has no id",
                self.operation.method, self.operation.pattern
            ));
        }

        match self.operation.permission.as_deref() {
            None | Some("") => {
                problems.push(format!(
                    "{label}: its operation names no permission; an agent's reach is decided by roles"
                ));
            }
            Some(perm) => {
                if let Err(err) = Permission::try_from(perm) {
                    problems.push(format!(
                        "{label}: its operation permission '{perm}' is invalid: {err}"
                    ));
                }
            }
        }

        if self.operation.operators_only {
            problems.push(format!(
                "{label}: an operators-only operation cannot be a tool"
            ));
        }

        let method = self.operation.method.to_ascii_uppercase();
        match method.as_str() {
            "GET" if self.writes => {
                problems.push(format!(
                    "{label} is over a GET operation and cannot be marked as writing"
                ));
            }
            "GET" if self.idempotent => {
                problems.push(format!(
                    "{label} is over a GET operation, which is read-only; idempotent() is for a writing tool"
                ));
            }
            "DELETE" if !self.destructive => {
                problems.push(format!(
                    "{label} is over a DELETE operation and must be marked destructive()"
                ));
            }
            m if m != "GET" && !self.writes => {
                problems.push(format!(
                    "{label} is over a {m} operation and must be marked writes() or destructive(); a tool is read-only unless marked"
                ));
            }
            _ => {}
        }

        problems
    }
}

pub(crate) fn is_valid_tool_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}
