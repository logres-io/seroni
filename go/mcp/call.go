package mcp

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"

	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/trace"
)

const noContentText = "Done. The operation returned no content."

// detail is one entry of a VALIDATION failure the adapter makes itself, in the framework's form.
type detail struct{ field, text string }

// callTool serves tools/call (contract sections 2 and 6).
func (s *server) callTool(c *call) error {
	const label = "tools/call"
	var p struct {
		Name      string         `json:"name"`
		Arguments jsontext.Value `json:"arguments"`
	}
	if err := json.Unmarshal(c.msg.Params, &p); err != nil || p.Name == "" {
		return s.fail(c, label, http.StatusOK, codeInvalidParams, "a tool call needs a name and, when the tool takes any, an arguments object", nil)
	}
	sp, ok := s.byName[p.Name]
	if !ok {
		return s.fail(c, label, http.StatusOK, codeInvalidParams, "Unknown tool: "+clip(p.Name, 64), nil)
	}
	if c.modern && headerValue(c.r.Header.Get(headerName)) != p.Name {
		return s.fail(c, label, http.StatusBadRequest, codeHeaderMismatch, "the Mcp-Name header does not match the tool's name", nil)
	}
	trace.SpanFromContext(c.r.Context()).SetAttr(trace.String("fw.mcp.tool", sp.tool.name))
	if !c.cx.HasPermission(sp.permission) {
		s.requests.With(label, "refused").Inc()
		return s.insufficient(c.w, sp.permission)
	}
	args := map[string]jsontext.Value{}
	if len(p.Arguments) > 0 && p.Arguments.Kind() != jsontext.KindNull {
		if err := json.Unmarshal(p.Arguments, &args); err != nil {
			return s.fail(c, label, http.StatusOK, codeInvalidParams, "arguments must be an object", nil)
		}
	}
	start := s.clock.Now()
	request, problems := sp.request(args, s.cfg.maxResult)
	var res httpfw.OperationResult
	if len(problems) == 0 {
		var err error
		if res, err = httpfw.CallOperation(c.r, sp.tool.op, request); err != nil {
			return err // the tool's operation has no route here: a wiring mistake, answered as 500
		}
	}
	took := s.clock.Now().Sub(start)

	out := objectWriter{}
	failed, code := false, ""
	switch {
	case len(problems) > 0:
		failed, code = true, "VALIDATION"
		out.add("content", textBlocks(string(validationEnvelope(problems))))
	case res.TooLarge:
		failed, code = true, "RESULT_TOO_LARGE"
		out.add("content", textBlocks(string(tooLargeEnvelope(sp, s.cfg.maxResult))))
	case res.Status < 200 || res.Status > 299:
		failed, code = true, envelopeCode(res.Body)
		texts := []string{string(res.Body)}
		if secs := res.Header.Get("Retry-After"); secs != "" {
			if n, err := strconv.Atoi(secs); err == nil && n > 0 {
				texts = append(texts, "Retry after "+strconv.Itoa(n)+" seconds.")
			}
		}
		out.add("content", textBlocks(texts...))
	case len(res.Body) == 0:
		out.add("content", textBlocks(noContentText))
	default:
		out.add("content", textBlocks(string(res.Body)))
		if body := jsontext.Value(res.Body); sp.output != nil && body.IsValid() {
			out.add("structuredContent", body)
		}
	}
	if failed {
		out.add("isError", jsontext.Value(`true`))
	}

	outcome := "ok"
	fields := []any{
		slog.String("tool", sp.tool.name), slog.String("operation", sp.operation),
		slog.Int("status", res.Status), slog.Int64("took_ms", took.Milliseconds()),
	}
	if failed {
		outcome = "error"
		fields = append(fields, slog.String("error_code", code))
	}
	s.calls.With(sp.tool.name, outcome).Inc()
	s.durations.With(sp.tool.name).Record(took)
	s.log.InfoContext(c.r.Context(), "tool call", fields...)
	return s.result(c, label, out)
}

// request turns a tool call's arguments into the operation's request. What it cannot place (an
// unknown argument, a value that is not text, a number or a boolean where a parameter is expected,
// a missing path parameter or body) is returned as problems; everything else is the route's to
// validate, as for an HTTP request.
func (sp *spec) request(args map[string]jsontext.Value, maxResult int64) (httpfw.OperationCall, []detail) {
	call := httpfw.OperationCall{Path: map[string]string{}, Query: url.Values{}, MaxResponse: maxResult}
	var problems []detail
	known := map[string]bool{}
	for _, p := range sp.params {
		known[p.name] = true
		v, given := args[p.name]
		if !given || v.Kind() == jsontext.KindNull {
			if p.inPath {
				problems = append(problems, detail{p.name, "REQUIRED: is required"})
			}
			continue // an absent query parameter is the route's to accept or refuse
		}
		values, ok := scalars(v, p.list)
		switch {
		case !ok && p.list:
			problems = append(problems, detail{p.name, "INVALID: must be a list of strings, numbers or booleans"})
		case !ok:
			problems = append(problems, detail{p.name, "INVALID: must be a string, a number or a boolean"})
		case p.inPath && values[0] == "":
			problems = append(problems, detail{p.name, "REQUIRED: is required"})
		case p.inPath:
			call.Path[p.name] = values[0]
		default:
			call.Query[p.name] = values
		}
	}
	if sp.hasBody {
		known["body"] = true
		if body, given := args["body"]; given {
			call.Body = body
		} else {
			problems = append(problems, detail{"body", "REQUIRED: is required"})
		}
	}
	for _, name := range slices.Sorted(maps.Keys(args)) {
		if !known[name] {
			problems = append(problems, detail{clip(name, 100), "UNKNOWN: the tool takes no such argument"})
		}
	}
	return call, problems
}

// scalars returns the text of a JSON string, number or boolean, or of each element of an array of
// them when list is true.
func scalars(v jsontext.Value, list bool) ([]string, bool) {
	if list && v.Kind() == jsontext.KindBeginArray {
		var items []jsontext.Value
		if err := json.Unmarshal(v, &items); err != nil {
			return nil, false
		}
		out := make([]string, 0, len(items))
		for _, item := range items {
			one, ok := scalars(item, false)
			if !ok {
				return nil, false
			}
			out = append(out, one[0])
		}
		return out, true
	}
	switch v.Kind() { //nolint:exhaustive // every other kind is refused below
	case jsontext.KindString:
		return []string{unquote(v)}, true
	case jsontext.KindNumber, jsontext.KindTrue, jsontext.KindFalse:
		return []string{string(v)}, true
	}
	return nil, false
}

// textBlocks writes a content array of text blocks.
func textBlocks(texts ...string) jsontext.Value {
	out := []byte{'['}
	for i, t := range texts {
		if i > 0 {
			out = append(out, ',')
		}
		b := objectWriter{}
		b.add("type", mustJSON("text"))
		b.add("text", mustJSON(t))
		out = append(out, b.value()...)
	}
	return append(out, ']')
}

// validationEnvelope is the framework's error envelope for a VALIDATION failure.
func validationEnvelope(problems []detail) jsontext.Value {
	details := objectWriter{}
	seen := map[string]bool{}
	for _, p := range problems {
		if !seen[p.field] {
			seen[p.field] = true
			details.add(p.field, mustJSON(p.text))
		}
	}
	o := objectWriter{}
	o.add("error", mustJSON("VALIDATION"))
	o.add("message", mustJSON("request is invalid"))
	o.add("details", details.value())
	return o.value()
}

func tooLargeEnvelope(sp *spec, limit int64) jsontext.Value {
	message := "the result is larger than " + strconv.FormatInt(limit, 10) + " bytes and was not returned; ask for less (a filter or a smaller page)"
	if sp.tool.writes {
		message = "the operation ran and its change was made, but " + message
	}
	o := objectWriter{}
	o.add("error", mustJSON("RESULT_TOO_LARGE"))
	o.add("message", mustJSON(message))
	return o.value()
}

// envelopeCode reads the "error" value of an error envelope, "" when the body is not one.
func envelopeCode(body []byte) string {
	var e struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &e) != nil {
		return ""
	}
	return e.Error
}
