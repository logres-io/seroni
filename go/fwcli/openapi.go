package fwcli

import (
	"slices"
	"strings"
)

// openAPIPath is the committed OpenAPI document. Its paths, its schemas and its tags are sorted by
// name, and the names hold tokens, so after the replacement they are sorted again: the document
// is then the one the service's openapi command writes (the service's own test compares them).
const openAPIPath = "web/openapi.json"

// sortOpenAPI sorts the entries of the document's maps that are keyed by name. It works on the
// emitter's layout (two spaces an indent, one member per line), and leaves anything else as it is.
func sortOpenAPI(doc string) string {
	lines := strings.Split(doc, "\n")
	lines = sortBlock(lines, `  "paths": {`)
	lines = sortBlock(lines, `    "schemas": {`)
	lines = sortBlock(lines, `  "tags": [`)
	return strings.Join(lines, "\n")
}

// sortBlock sorts the entries of the object or array that opens on the line equal to opening.
// An entry starts on a line indented two spaces more than the opening line and runs to the line
// before the next one; its text sorts it (for an object entry, its key comes first).
func sortBlock(lines []string, opening string) []string {
	start := slices.Index(lines, opening)
	if start < 0 {
		return lines
	}
	indent := strings.Repeat(" ", len(opening)-len(strings.TrimLeft(opening, " ")))
	inner := indent + "  "
	end := -1
	for i := start + 1; i < len(lines); i++ {
		if strings.HasPrefix(lines[i], indent) && !strings.HasPrefix(lines[i], inner) {
			end = i // the closing line
			break
		}
	}
	if end < 0 {
		return lines
	}
	var entries [][]string
	for _, l := range lines[start+1 : end] {
		if strings.HasPrefix(l, inner) && !strings.HasPrefix(l, inner+" ") && !strings.HasPrefix(strings.TrimPrefix(l, inner), "}") && !strings.HasPrefix(strings.TrimPrefix(l, inner), "]") {
			entries = append(entries, nil)
		}
		if len(entries) == 0 {
			return lines // not the layout this expects
		}
		entries[len(entries)-1] = append(entries[len(entries)-1], l)
	}
	for _, e := range entries {
		e[len(e)-1] = strings.TrimSuffix(e[len(e)-1], ",")
	}
	slices.SortStableFunc(entries, func(a, b []string) int { return strings.Compare(strings.Join(a, "\n"), strings.Join(b, "\n")) })
	out := slices.Clone(lines[:start+1])
	for i, e := range entries {
		if i < len(entries)-1 {
			e[len(e)-1] += ","
		}
		out = append(out, e...)
	}
	return append(out, lines[end:]...)
}
