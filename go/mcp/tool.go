package mcp

import (
	"net/http"
	"regexp"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

const (
	maxTools       = 128
	maxDescription = 1024
)

var toolName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

// Tool is a typed operation named as a tool ([ToolFor]). It is a value: the marks return a copy.
type Tool struct {
	op          httpfw.Described
	name        string
	description string
	writes      bool
	destructive bool
	idempotent  bool
}

// ToolFor names a typed operation as a tool. name is what the agent sees, [a-z][a-z0-9_]{0,63} and
// unique in the application. description is written for a model: what the tool does, when to use
// it and what it returns; it is required. The operation must name a permission and be declared
// with httpfw's Declared.Operations. A tool over a GET operation is read-only; over any other
// method it must be marked with [Tool.Writes] or [Tool.Destructive].
func ToolFor(op httpfw.Described, name, description string) Tool {
	return Tool{op: op, name: name, description: description}
}

// Writes marks a tool that changes data. A tool over a method other than GET must say so.
func (t Tool) Writes() Tool {
	t.writes = true
	return t
}

// Destructive marks a tool whose effect cannot be undone by another tool (a delete, a
// cancellation). It implies [Tool.Writes]; a tool over a DELETE operation must be marked.
func (t Tool) Destructive() Tool {
	t.writes, t.destructive = true, true
	return t
}

// Idempotent marks a writing tool that changes nothing more when it is called again with the same
// arguments.
func (t Tool) Idempotent() Tool {
	t.idempotent = true
	return t
}

// Name returns the tool's name.
func (t Tool) Name() string { return t.name }

// problems checks the tool's own rules (contract section 2); the rules that need the other tools
// or the OpenAPI document are checked when the tools are compiled.
func (t Tool) problems() []string {
	label := "tool '" + t.name + "'"
	if t.op == nil {
		return []string{label + " has no operation"}
	}
	info := t.op.Info()
	var out []string
	if !toolName.MatchString(t.name) {
		out = append(out, label+": the name must match [a-z][a-z0-9_]{0,63}")
	}
	switch {
	case strings.TrimSpace(t.description) == "":
		out = append(out, label+" needs a description, written for a model: what it does, when to use it, what it returns")
	case len(t.description) > maxDescription:
		out = append(out, label+": the description is longer than 1024 characters")
	}
	if info.ID == "" {
		out = append(out, label+": its operation "+info.Method+" "+info.Pattern+" has no id")
	}
	if info.Permission == (fw.Permission{}) {
		out = append(out, label+": its operation names no permission; an agent's reach is decided by roles")
	}
	if info.OperatorsOnly {
		out = append(out, label+": an operators-only operation cannot be a tool")
	}
	switch {
	case info.Method == http.MethodGet && t.writes:
		out = append(out, label+" is over a GET operation and cannot be marked as writing")
	case info.Method == http.MethodGet && t.idempotent:
		out = append(out, label+" is over a GET operation, which is read-only; Idempotent is for a writing tool")
	case info.Method == http.MethodDelete && !t.destructive:
		out = append(out, label+" is over a DELETE operation and must be marked Destructive()")
	case info.Method != http.MethodGet && !t.writes:
		out = append(out, label+" is over a "+info.Method+" operation and must be marked Writes() or Destructive(); a tool is read-only unless marked")
	}
	return out
}
