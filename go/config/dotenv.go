package config

import (
	"regexp"
	"strings"
)

// The .env format (env-files contract section 4). The vector conformance/config/dotenv.json is
// run by dotenv_test.go.

// dotenvEntry is one NAME=value line of a file.
type dotenvEntry struct {
	name, value string
	line        int
}

// The kinds of a failing line, as the vector names them.
const (
	failBadName         = "bad-name"
	failNoEquals        = "no-equals"
	failUnquotedComment = "unquoted-comment"
	failUnclosedQuote   = "unclosed-quote"
	failBadEscape       = "bad-escape"
	failAfterQuote      = "after-quote"
	failDuplicate       = "duplicate"
)

// dotenvFailure is one line that does not follow the format. name is the line's name when it has
// one; the value is never kept.
type dotenvFailure struct {
	line       int
	kind, name string
	// first is the line of the first NAME=value of a duplicate.
	first int
}

var dotenvName = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)

// parseDotenv reads the text of a file: its entries in file order, and every failing line.
func parseDotenv(text string) ([]dotenvEntry, []dotenvFailure) {
	text = strings.TrimPrefix(text, "\ufeff")
	var entries []dotenvEntry
	var failures []dotenvFailure
	firstLine := map[string]int{}
	for i, line := range strings.Split(text, "\n") {
		no := i + 1
		line = strings.TrimSuffix(line, "\r")
		e, fail := parseDotenvLine(line)
		switch {
		case fail != nil:
			fail.line = no
			failures = append(failures, *fail)
		case e == nil:
		default:
			if first, dup := firstLine[e.name]; dup {
				failures = append(failures, dotenvFailure{line: no, kind: failDuplicate, name: e.name, first: first})
				continue
			}
			firstLine[e.name] = no
			e.line = no
			entries = append(entries, *e)
		}
	}
	return entries, failures
}

const blanks = " \t"

// parseDotenvLine reads one line: an entry, a failure, or neither for a blank or comment line.
func parseDotenvLine(line string) (*dotenvEntry, *dotenvFailure) {
	s := strings.TrimLeft(line, blanks)
	if s == "" || s[0] == '#' {
		return nil, nil
	}
	if rest, ok := strings.CutPrefix(s, "export"); ok && rest != "" && strings.ContainsRune(blanks, rune(rest[0])) {
		s = strings.TrimLeft(rest, blanks)
	}
	name, rest, ok := strings.Cut(s, "=")
	if !ok {
		return nil, &dotenvFailure{kind: failNoEquals}
	}
	name = strings.TrimRight(name, blanks)
	if !dotenvName.MatchString(name) {
		return nil, &dotenvFailure{kind: failBadName, name: name}
	}
	rest = strings.TrimLeft(rest, blanks)
	value, kind := dotenvValue(rest)
	if kind != "" {
		return nil, &dotenvFailure{kind: kind, name: name}
	}
	return &dotenvEntry{name: name, value: value}, nil
}

// dotenvValue reads what follows "NAME=" (its leading blanks removed): the value, or the kind of
// the failure.
func dotenvValue(rest string) (value, failure string) {
	switch {
	case strings.HasPrefix(rest, "'"):
		end := strings.IndexByte(rest[1:], '\'')
		if end < 0 {
			return "", failUnclosedQuote
		}
		return rest[1 : 1+end], afterQuote(rest[end+2:])
	case strings.HasPrefix(rest, `"`):
		return doubleQuoted(rest[1:])
	}
	rest = strings.TrimRight(rest, blanks)
	if strings.HasPrefix(rest, "#") || strings.Contains(rest, " #") || strings.Contains(rest, "\t#") {
		return "", failUnquotedComment
	}
	return rest, ""
}

// doubleQuoted reads the text after an opening double quote: \\, \" and \n are escapes.
func doubleQuoted(rest string) (value, failure string) {
	var sb strings.Builder
	for i := 0; i < len(rest); i++ {
		switch c := rest[i]; c {
		case '"':
			return sb.String(), afterQuote(rest[i+1:])
		case '\\':
			if i+1 == len(rest) {
				return "", failUnclosedQuote
			}
			i++
			switch rest[i] {
			case '\\', '"':
				sb.WriteByte(rest[i])
			case 'n':
				sb.WriteByte('\n')
			default:
				return "", failBadEscape
			}
		default:
			sb.WriteByte(c)
		}
	}
	return "", failUnclosedQuote
}

// afterQuote checks what follows a closing quote: blanks, or blanks and then a comment.
func afterQuote(rest string) string {
	t := strings.TrimLeft(rest, blanks)
	if t == "" || (strings.HasPrefix(t, "#") && len(t) < len(rest)) {
		return ""
	}
	return failAfterQuote
}
