package boundaries

import (
	"strings"
	"unicode"
)

// tableUse is one mention of a table in SQL.
type tableUse struct {
	table string
	write bool
	line  int
}

type sqlToken struct {
	text string // a word in lower case, a quoted identifier as written, or one character
	word bool
	line int
}

// lex splits SQL into words and single characters, leaving out comments and string literals.
func lex(sql string) []sqlToken {
	var out []sqlToken
	line := 1
	rs := []rune(sql)
	for i := 0; i < len(rs); {
		r := rs[i]
		switch {
		case r == '\n':
			line++
			i++
		case unicode.IsSpace(r):
			i++
		case r == '-' && i+1 < len(rs) && rs[i+1] == '-':
			for i < len(rs) && rs[i] != '\n' {
				i++
			}
		case r == '/' && i+1 < len(rs) && rs[i+1] == '*':
			depth := 0
			for i < len(rs) {
				switch {
				case rs[i] == '/' && i+1 < len(rs) && rs[i+1] == '*':
					depth++
					i++
				case rs[i] == '*' && i+1 < len(rs) && rs[i+1] == '/':
					depth--
					i++
				case rs[i] == '\n':
					line++
				}
				i++
				if depth == 0 {
					break
				}
			}
		case r == '\'':
			i++
			for i < len(rs) {
				if rs[i] == '\n' {
					line++
				}
				if rs[i] == '\'' {
					i++
					if i >= len(rs) || rs[i] != '\'' {
						break
					}
				}
				i++
			}
		case r == '"':
			start := i + 1
			i++
			for i < len(rs) && rs[i] != '"' {
				i++
			}
			out = append(out, sqlToken{text: string(rs[start:min(i, len(rs))]), word: true, line: line})
			i++
		case r == '_' || unicode.IsLetter(r):
			start := i
			for i < len(rs) && (rs[i] == '_' || rs[i] == '$' || unicode.IsLetter(rs[i]) || unicode.IsDigit(rs[i])) {
				i++
			}
			out = append(out, sqlToken{text: strings.ToLower(string(rs[start:i])), word: true, line: line})
		default:
			out = append(out, sqlToken{text: string(r), line: line})
			i++
		}
	}
	return out
}

// endsFrom are the words that close a FROM list, after which a comma no longer names a table.
var endsFrom = map[string]bool{
	"where": true, "group": true, "order": true, "having": true, "window": true, "limit": true,
	"offset": true, "fetch": true, "for": true, "union": true, "intersect": true, "except": true,
	"set": true, "returning": true, "select": true, "values": true, "when": true,
}

// tableUses gives the tables of known that the statements in sql name where a table stands. It is not
// a parser: it follows the words that introduce a table (FROM, JOIN, USING, INTO, UPDATE) and the
// commas of a FROM list, and leaves out names a WITH clause defines. A name that is not a known table
// is ignored, so a framework's table or a set-returning function gives nothing.
func tableUses(sql string, known map[string]string) []tableUse {
	var out []tableUse
	toks := lex(sql)
	at := func(i int) string {
		if i < 0 || i >= len(toks) {
			return ""
		}
		return toks[i].text
	}
	ctes := map[string]bool{}
	inFrom := []bool{false}
	expect, write := false, false
	for i := 0; i < len(toks); i++ {
		t := toks[i]
		top := len(inFrom) - 1
		if !t.word {
			switch t.text {
			case ";":
				ctes, inFrom, expect = map[string]bool{}, []bool{false}, false
			case "(":
				// "FROM (a JOIN b ...)" goes on naming tables inside the parenthesis
				inFrom = append(inFrom, expect)
				if at(i+1) == "select" || at(i+1) == "with" || at(i+1) == "values" {
					expect = false
				}
			case ")":
				if top > 0 {
					inFrom = inFrom[:top]
				}
				expect = false
			case ",":
				expect, write = inFrom[top], false
			}
			continue
		}
		if expect {
			switch t.text {
			case "only", "lateral", "table":
				continue
			}
			expect = false
			name := t.text
			if at(i+1) == "." && i+2 < len(toks) { // schema-qualified
				i += 2
				name = toks[i].text
			}
			if _, ok := known[name]; ok && !ctes[name] && at(i+1) != "(" || ok && write {
				out = append(out, tableUse{table: name, write: write, line: t.line})
			}
			continue
		}
		switch t.text {
		case "from":
			if at(i-1) == "distinct" && (at(i-2) == "is" || at(i-2) == "not") {
				continue // IS [NOT] DISTINCT FROM compares values
			}
			expect, write = true, at(i-1) == "delete"
			inFrom[top] = !write
		case "join":
			expect, write = true, false
		case "using":
			if at(i+1) != "(" || at(i+2) == "select" { // JOIN ... USING (column) names no table
				expect, write, inFrom[top] = true, false, true
			}
		case "into":
			expect, write = at(i-1) == "insert" || at(i-1) == "merge", true
		case "update":
			switch at(i - 1) {
			case "for", "do", "key", "then", "on": // a row lock, an upsert, a merge branch, a constraint
			default:
				expect, write = true, true
			}
		case "truncate":
			expect, write = true, true
		case "as":
			// name AS ( ... ) and name (columns) AS ( ... ) after WITH, or after the comma of one
			next := i + 1
			if at(next) == "not" {
				next++
			}
			if at(next) == "materialized" {
				next++
			}
			if at(next) == "(" && i > 0 {
				if name := cteName(toks, i-1); name != "" {
					ctes[name] = true
				}
			}
		default:
			if endsFrom[t.text] {
				inFrom[top] = false
			}
		}
	}
	return out
}

// cteName gives the name a WITH clause defines when toks[i] is the last token before its AS.
func cteName(toks []sqlToken, i int) string {
	if toks[i].text == ")" {
		for i > 0 && toks[i].text != "(" {
			i--
		}
		i--
	}
	if i < 1 || !toks[i].word {
		return ""
	}
	if prev := toks[i-1].text; prev != "with" && prev != "recursive" && prev != "," {
		return ""
	}
	return toks[i].text
}

// createdTables follows one migration: the tables it creates, renames and drops, applied to owned.
func createdTables(sql, module string, owned map[string]string) {
	toks := lex(sql)
	at := func(i int) string {
		if i >= len(toks) {
			return ""
		}
		return toks[i].text
	}
	// name gives the table named at i, after IF [NOT] EXISTS, ONLY and a schema.
	name := func(i int) (string, int) {
		for at(i) == "if" || at(i) == "not" || at(i) == "exists" || at(i) == "only" {
			i++
		}
		if at(i+1) == "." {
			i += 2
		}
		return at(i), i
	}
	for i := range toks {
		if at(i) != "table" || i == 0 {
			continue
		}
		table, end := name(i + 1)
		switch at(i - 1) {
		case "create", "unlogged":
			if at(end+1) == "partition" && at(end+2) == "of" {
				continue // a partition is part of its parent
			}
			owned[table] = module
		case "alter":
			if at(end+1) == "rename" && at(end+2) == "to" {
				delete(owned, table)
				owned[at(end+3)] = module
			}
		case "drop":
			delete(owned, table)
		}
	}
}
