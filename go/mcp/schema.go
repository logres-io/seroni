package mcp

import (
	"bytes"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"seroni.logres.io/go/fw"
)

// spec is a tool as the endpoint serves it: what tools/list answers and what a call needs to turn
// arguments into the operation's request.
type spec struct {
	tool       Tool
	permission fw.Permission
	operation  string // the operation id
	title      string
	params     []param
	hasBody    bool
	input      jsontext.Value
	output     jsontext.Value // nil when the response is not an object
	listed     jsontext.Value // the tool as tools/list answers it
}

// param is one path or query parameter of the operation.
type param struct {
	name     string
	inPath   bool
	required bool
	list     bool
}

// the parts of the OpenAPI document the adapter reads
type document struct {
	Paths      map[string]map[string]docOperation `json:"paths"`
	Components struct {
		Schemas map[string]jsontext.Value `json:"schemas"`
	} `json:"components"`
}

type docOperation struct {
	ID          string                 `json:"operationId"`
	Summary     string                 `json:"summary"`
	Parameters  []docParam             `json:"parameters"`
	RequestBody *docContent            `json:"requestBody"`
	Responses   map[string]docResponse `json:"responses"`
}

type docParam struct {
	Name     string         `json:"name"`
	In       string         `json:"in"`
	Required bool           `json:"required"`
	Schema   jsontext.Value `json:"schema"`
}

type docContent struct {
	Content map[string]struct {
		Schema jsontext.Value `json:"schema"`
	} `json:"content"`
}

type docResponse struct {
	Content map[string]struct {
		Schema jsontext.Value `json:"schema"`
	} `json:"content"`
}

const (
	componentRef = `"$ref":"#/components/schemas/`
	defsRef      = `"$ref":"#/$defs/`
)

var refName = regexp.MustCompile(`"\$ref":"#/\$defs/([^"]+)"`)

// compile checks the tools together and describes each from the OpenAPI document. doc is the
// document of the declared operations (httpfw's Declared.OperationsDocument).
func compile(tools []Tool, doc []byte) ([]*spec, []string) {
	var problems []string
	if len(tools) > maxTools {
		problems = append(problems, fmt.Sprintf("%d tools are declared; at most %d", len(tools), maxTools))
	}
	var d document
	if err := json.Unmarshal(doc, &d); err != nil {
		return nil, append(problems, "the OpenAPI document cannot be read: "+err.Error())
	}
	byID := map[string]docOperation{}
	for _, methods := range d.Paths {
		for _, op := range methods {
			if op.ID != "" {
				byID[op.ID] = op
			}
		}
	}
	names, operations := map[string]bool{}, map[string]string{}
	var out []*spec
	for _, t := range tools {
		if ps := t.problems(); len(ps) > 0 {
			problems = append(problems, ps...)
			continue
		}
		info := t.op.Info()
		label := "tool '" + t.name + "'"
		if names[t.name] {
			problems = append(problems, "two tools are named '"+t.name+"'")
			continue
		}
		names[t.name] = true
		if first, dup := operations[info.ID]; dup {
			problems = append(problems, label+" and tool '"+first+"' are over one operation, "+info.ID)
			continue
		}
		operations[info.ID] = t.name
		op, ok := byID[info.ID]
		if !ok {
			problems = append(problems, label+": its operation "+info.ID+" is not declared (Declared.Operations)")
			continue
		}
		s, ps := describe(t, op, d.Components.Schemas)
		for _, p := range ps {
			problems = append(problems, label+": "+p)
		}
		if len(ps) == 0 {
			out = append(out, s)
		}
	}
	if len(problems) > 0 {
		return nil, problems
	}
	return out, nil
}

// describe builds one tool's schemas and its tools/list entry.
func describe(t Tool, op docOperation, components map[string]jsontext.Value) (*spec, []string) {
	info := t.op.Info()
	s := &spec{tool: t, permission: info.Permission, operation: info.ID, title: op.Summary}
	var problems []string
	if op.RequestBody != nil {
		s.hasBody = true
	}
	seen := map[string]bool{}
	properties := objectWriter{}
	var required []string
	for _, p := range op.Parameters {
		if p.In != "path" && p.In != "query" {
			continue
		}
		switch {
		case seen[p.Name]:
			problems = append(problems, "a path and a query parameter are both named '"+p.Name+"'")
			continue
		case p.Name == "body" && s.hasBody:
			problems = append(problems, "a parameter is named 'body', which is the argument that holds the request body")
			continue
		}
		seen[p.Name] = true
		schema, err := compact(p.Schema)
		if err != nil {
			problems = append(problems, "parameter '"+p.Name+"' has no schema in the document")
			continue
		}
		q := param{name: p.Name, inPath: p.In == "path", required: p.Required || p.In == "path", list: schemaType(schema) == "array"}
		s.params = append(s.params, q)
		properties.add(p.Name, localRefs(schema))
		if q.required {
			required = append(required, p.Name)
		}
	}
	if s.hasBody {
		body, err := compact(op.RequestBody.Content["application/json"].Schema)
		if err != nil {
			problems = append(problems, "the request body has no application/json schema in the document")
		} else {
			properties.add("body", localRefs(body))
			required = append(required, "body")
		}
	}
	if len(problems) > 0 {
		return nil, problems
	}
	input := objectWriter{}
	input.add("type", jsontext.Value(`"object"`))
	input.add("properties", properties.value())
	if len(required) > 0 {
		input.add("required", mustJSON(required))
	}
	input.add("additionalProperties", jsontext.Value(`false`))
	withDefs, err := addDefs(input.value(), components)
	if err != nil {
		return nil, []string{err.Error()}
	}
	s.input = withDefs

	if out, ok := successSchema(op); ok {
		root := localRefs(out)
		// a response that is a reference to a component is described by the component itself, so
		// that the schema's root says "type": "object" for clients of the older revisions
		if m := refName.FindSubmatch(root); m != nil && len(m[0]) == len(root)-2 {
			if c, found := components[string(m[1])]; found {
				if cc, err := compact(c); err == nil {
					root = localRefs(cc)
				}
			}
		}
		if schemaType(root) == "object" {
			withDefs, err := addDefs(root, components)
			if err != nil {
				return nil, []string{err.Error()}
			}
			s.output = withDefs
		}
	}
	s.listed = s.list()
	return s, nil
}

// list writes the tool as tools/list answers it.
func (s *spec) list() jsontext.Value {
	t := s.tool
	readOnly := !t.writes
	o := objectWriter{}
	o.add("name", mustJSON(t.name))
	if s.title != "" {
		o.add("title", mustJSON(s.title))
	}
	o.add("description", mustJSON(t.description))
	o.add("inputSchema", s.input)
	if s.output != nil {
		o.add("outputSchema", s.output)
	}
	a := objectWriter{}
	a.add("readOnlyHint", mustJSON(readOnly))
	a.add("destructiveHint", mustJSON(t.destructive))
	a.add("idempotentHint", mustJSON(readOnly || t.idempotent))
	a.add("openWorldHint", jsontext.Value(`false`))
	o.add("annotations", a.value())
	return o.value()
}

// successSchema returns the schema of the operation's success response, when it has a body.
func successSchema(op docOperation) (jsontext.Value, bool) {
	for _, status := range []string{"200", "201", "202"} {
		r, ok := op.Responses[status]
		if !ok {
			continue
		}
		schema, err := compact(r.Content["application/json"].Schema)
		if err != nil {
			return nil, false
		}
		return schema, true
	}
	return nil, false
}

// compact returns v without insignificant space, or an error for an absent value.
func compact(v jsontext.Value) (jsontext.Value, error) {
	if len(bytes.TrimSpace(v)) == 0 {
		return nil, fmt.Errorf("no value")
	}
	c := slices.Clone(v)
	if err := c.Compact(); err != nil {
		return nil, err
	}
	return c, nil
}

// localRefs points every reference to a component of the document at the schema's own $defs. v is
// compact, so a reference is the exact text "$ref":"#/components/schemas/Name", which cannot occur
// inside a JSON string (a quote there is written \").
func localRefs(v jsontext.Value) jsontext.Value {
	return bytes.ReplaceAll(v, []byte(componentRef), []byte(defsRef))
}

// addDefs appends to the object schema root a $defs member holding every component the schema
// reaches, by name.
func addDefs(root jsontext.Value, components map[string]jsontext.Value) (jsontext.Value, error) {
	defs := map[string]jsontext.Value{}
	pending := refsOf(root)
	for len(pending) > 0 {
		name := pending[0]
		pending = pending[1:]
		if _, done := defs[name]; done {
			continue
		}
		c, ok := components[name]
		if !ok {
			return nil, fmt.Errorf("the document has no schema named '%s'", name)
		}
		cc, err := compact(c)
		if err != nil {
			return nil, fmt.Errorf("the document's schema '%s' cannot be read", name)
		}
		defs[name] = localRefs(cc)
		pending = append(pending, refsOf(defs[name])...)
	}
	if len(defs) == 0 {
		return root, nil
	}
	names := make([]string, 0, len(defs))
	for n := range defs {
		names = append(names, n)
	}
	slices.Sort(names)
	d := objectWriter{}
	for _, n := range names {
		d.add(n, defs[n])
	}
	trimmed := bytes.TrimSuffix(root, []byte("}"))
	out := slices.Clone(trimmed)
	if !bytes.HasSuffix(trimmed, []byte("{")) {
		out = append(out, ',')
	}
	out = append(out, `"$defs":`...)
	out = append(out, d.value()...)
	return append(out, '}'), nil
}

func refsOf(v jsontext.Value) []string {
	var out []string
	for _, m := range refName.FindAllSubmatch(v, -1) {
		out = append(out, string(m[1]))
	}
	return out
}

// schemaType returns a schema's "type" when it is one string, else "".
func schemaType(v jsontext.Value) string {
	var s struct {
		Type jsontext.Value `json:"type"`
	}
	if err := json.Unmarshal(v, &s); err != nil {
		return ""
	}
	return strings.Trim(string(s.Type), `"`)
}

// objectWriter writes a JSON object member by member, in the order added.
type objectWriter struct{ buf []byte }

func (o *objectWriter) add(name string, v jsontext.Value) {
	if len(o.buf) == 0 {
		o.buf = append(o.buf, '{')
	} else {
		o.buf = append(o.buf, ',')
	}
	o.buf = append(o.buf, mustJSON(name)...)
	o.buf = append(o.buf, ':')
	o.buf = append(o.buf, v...)
}

// merge adds the members of other after o's own.
func (o *objectWriter) merge(other objectWriter) {
	switch {
	case len(other.buf) == 0:
	case len(o.buf) == 0:
		o.buf = slices.Clone(other.buf)
	default:
		o.buf = append(append(o.buf, ','), other.buf[1:]...)
	}
}

func (o *objectWriter) value() jsontext.Value {
	if len(o.buf) == 0 {
		return jsontext.Value(`{}`)
	}
	return append(slices.Clone(o.buf), '}')
}

// mustJSON encodes a string, a bool, a number or a list of strings; none of them can fail.
func mustJSON(v any) jsontext.Value {
	b, err := json.Marshal(v)
	if err != nil {
		panic("mcp: cannot encode a " + fmt.Sprintf("%T", v))
	}
	return b
}
