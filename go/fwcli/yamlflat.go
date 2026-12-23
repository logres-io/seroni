package fwcli

import (
	"errors"
	"fmt"
	"strings"
)

// flatYAML reads the YAML that a Seroni application.yaml uses into dotted keys, in file order:
// block mappings, lists of plain values (block `- x` or flow `[x, y]`, written as comma-separated
// text), and plain, single-quoted or double-quoted values; `~`, `null` and an empty value are "".
// Anything else (anchors and aliases, tags, block scalars, flow mappings, values over several
// lines, more than one document) is refused with its line, never guessed at: the module stays
// free of dependencies, and a file this cannot read is converted by hand.
type flatYAML struct {
	path  string
	lines []yamlLine
	m     map[string]string
	order []string
}

type yamlLine struct {
	no     int
	indent int
	text   string // without the indentation
}

func parseFlatYAML(path string, data []byte) (map[string]string, []string, error) {
	p := &flatYAML{path: path, m: map[string]string{}}
	for i, raw := range strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n") {
		trimmed := strings.TrimLeft(raw, " ")
		if strings.HasPrefix(trimmed, "\t") {
			return nil, nil, p.errAt(i+1, "a tab in the indentation")
		}
		body := strings.TrimSpace(trimmed)
		if body == "" || strings.HasPrefix(body, "#") {
			continue
		}
		p.lines = append(p.lines, yamlLine{no: i + 1, indent: len(raw) - len(trimmed), text: strings.TrimRight(trimmed, " \t")})
	}
	if len(p.lines) > 0 && p.lines[0].text == "---" {
		p.lines = p.lines[1:]
	}
	if len(p.lines) == 0 {
		return p.m, p.order, nil
	}
	if p.lines[0].indent != 0 || isSeqItem(p.lines[0].text) {
		return nil, nil, fmt.Errorf("%s: the top level is not a mapping", path)
	}
	next, err := p.mapping(0, 0, "")
	if err != nil {
		return nil, nil, err
	}
	if next < len(p.lines) {
		return nil, nil, p.errAt(p.lines[next].no, "unsupported YAML (a second document, or indentation that does not match)")
	}
	return p.m, p.order, nil
}

func (p *flatYAML) errAt(line int, what string) error {
	return fmt.Errorf("%s:%d: %s; convert this file by hand", p.path, line, what)
}

func (p *flatYAML) set(key, value string) {
	if _, ok := p.m[key]; !ok {
		p.order = append(p.order, key)
	}
	p.m[key] = value
}

func isSeqItem(text string) bool { return text == "-" || strings.HasPrefix(text, "- ") }

// mapping reads the entries at indent from line i on and returns the first line it did not read.
func (p *flatYAML) mapping(i, indent int, prefix string) (int, error) {
	for i < len(p.lines) {
		l := p.lines[i]
		if l.indent < indent {
			return i, nil
		}
		if l.indent > indent {
			return 0, p.errAt(l.no, "unexpected indentation (a value over several lines is not supported)")
		}
		if isSeqItem(l.text) {
			return 0, p.errAt(l.no, "a list item where a key was expected")
		}
		k, rest, err := splitKey(l.text)
		if err != nil {
			return 0, p.errAt(l.no, err.Error())
		}
		key := k
		if prefix != "" {
			key = prefix + "." + k
		}
		i++
		if strings.HasPrefix(rest, "{") {
			if err := p.flowMapping(key, rest); err != nil {
				return 0, p.errAt(l.no, err.Error())
			}
			continue
		}
		if rest != "" && !strings.HasPrefix(rest, "#") {
			v, err := scalarOrFlowList(rest)
			if err != nil {
				return 0, p.errAt(l.no, err.Error())
			}
			p.set(key, v)
			continue
		}
		// An empty value: a nested mapping, a block list, or null.
		if i < len(p.lines) {
			n := p.lines[i]
			switch {
			case isSeqItem(n.text) && n.indent >= indent:
				if i, err = p.sequence(i, n.indent, key); err != nil {
					return 0, err
				}
				continue
			case n.indent > indent:
				if i, err = p.mapping(i, n.indent, key); err != nil {
					return 0, err
				}
				continue
			}
		}
		p.set(key, "")
	}
	return i, nil
}

// flowMapping reads a one-line flow mapping `{ a: 1, b: { c: x }, d: [p, q] }` under key.
func (p *flatYAML) flowMapping(key, text string) error {
	rest, err := p.flowEntries(key, text)
	if err != nil {
		return err
	}
	if rest = strings.TrimSpace(rest); rest != "" && !strings.HasPrefix(rest, "#") {
		return errors.New("text after a flow mapping")
	}
	return nil
}

// flowEntries reads `{ ... }` at the start of text, sets its entries under key, and returns the rest.
func (p *flatYAML) flowEntries(key, text string) (string, error) {
	rest := strings.TrimSpace(text[1:])
	if strings.HasPrefix(rest, "}") { // an empty mapping has no keys
		return rest[1:], nil
	}
	for {
		var k string
		if rest != "" && (rest[0] == '"' || rest[0] == '\'') {
			q, after, err := quoted(rest)
			if err != nil {
				return "", err
			}
			k, rest = q, after
		} else {
			end := strings.Index(rest, ":")
			if end <= 0 {
				return "", errors.New("a flow mapping over several lines, or an entry without ':'")
			}
			k, rest = strings.TrimSpace(rest[:end]), rest[end:]
		}
		if !strings.HasPrefix(rest, ":") {
			return "", errors.New("a flow mapping entry without ':'")
		}
		rest = strings.TrimSpace(rest[1:])
		sub := key + "." + k
		switch {
		case strings.HasPrefix(rest, "{"):
			after, err := p.flowEntries(sub, rest)
			if err != nil {
				return "", err
			}
			rest = strings.TrimSpace(after)
		case strings.HasPrefix(rest, "["):
			end := strings.Index(rest, "]")
			if end < 0 {
				return "", errors.New("a flow list over several lines, or without its ']'")
			}
			v, err := scalarOrFlowList(rest[:end+1])
			if err != nil {
				return "", err
			}
			p.set(sub, v)
			rest = strings.TrimSpace(rest[end+1:])
		case rest != "" && (rest[0] == '"' || rest[0] == '\''):
			q, after, err := quoted(rest)
			if err != nil {
				return "", err
			}
			p.set(sub, q)
			rest = after
		default:
			end := strings.IndexAny(rest, ",}")
			if end < 0 {
				return "", errors.New("a flow mapping over several lines, or without its '}'")
			}
			v, err := scalar(strings.TrimSpace(rest[:end]))
			if err != nil && strings.TrimSpace(rest[:end]) != "" {
				return "", err
			}
			p.set(sub, v)
			rest = rest[end:]
		}
		switch {
		case strings.HasPrefix(rest, ","):
			rest = strings.TrimSpace(rest[1:])
		case strings.HasPrefix(rest, "}"):
			return rest[1:], nil
		default:
			return "", errors.New("a flow mapping over several lines, or without its '}'")
		}
	}
}

// sequence reads a block list of plain values at indent into one comma-separated value.
func (p *flatYAML) sequence(i, indent int, key string) (int, error) {
	var items []string
	for i < len(p.lines) && p.lines[i].indent == indent && isSeqItem(p.lines[i].text) {
		l := p.lines[i]
		item := strings.TrimSpace(strings.TrimPrefix(l.text, "-"))
		if item == "" || strings.HasPrefix(item, "[") || strings.HasPrefix(item, "- ") {
			return 0, p.errAt(l.no, key+": a list of anything but plain values has no .env form")
		}
		if _, _, err := splitKey(item); err == nil && !strings.HasPrefix(item, `"`) && !strings.HasPrefix(item, "'") {
			return 0, p.errAt(l.no, key+": a list of anything but plain values has no .env form")
		}
		v, err := scalar(item)
		if err != nil {
			return 0, p.errAt(l.no, err.Error())
		}
		items = append(items, v)
		i++
	}
	if i < len(p.lines) && p.lines[i].indent > indent {
		return 0, p.errAt(p.lines[i].no, key+": a list of anything but plain values has no .env form")
	}
	p.set(key, strings.Join(items, ","))
	return i, nil
}

// splitKey splits `key: rest` (or `key:`); the key may be quoted.
func splitKey(text string) (key, rest string, err error) {
	if text[0] == '"' || text[0] == '\'' {
		k, after, err := quoted(text)
		if err != nil {
			return "", "", err
		}
		if after != ":" && !strings.HasPrefix(after, ": ") {
			return "", "", errors.New("a quoted key without ':' after it")
		}
		return k, strings.TrimSpace(strings.TrimPrefix(after, ":")), nil
	}
	if strings.HasSuffix(text, ":") && !strings.Contains(text[:len(text)-1], ": ") {
		return text[:len(text)-1], "", nil
	}
	k, rest, ok := strings.Cut(text, ": ")
	if !ok || k == "" || strings.ContainsAny(k[:1], "&*!|>{[%@`#?") {
		return "", "", errors.New("not a `key: value` line")
	}
	return k, strings.TrimSpace(rest), nil
}

// scalarOrFlowList reads a value after `key: `: a flow list `[a, b]` or a scalar.
func scalarOrFlowList(v string) (string, error) {
	if !strings.HasPrefix(v, "[") {
		return scalar(v)
	}
	var items []string
	rest := strings.TrimSpace(v[1:])
	for {
		if strings.HasPrefix(rest, "]") {
			if tail := strings.TrimSpace(rest[1:]); tail != "" && !strings.HasPrefix(tail, "#") {
				return "", errors.New("text after a flow list")
			}
			return strings.Join(items, ","), nil
		}
		var item string
		if rest != "" && (rest[0] == '"' || rest[0] == '\'') {
			q, after, err := quoted(rest)
			if err != nil {
				return "", err
			}
			item, rest = q, strings.TrimSpace(after)
		} else {
			end := strings.IndexAny(rest, ",]")
			if end < 0 {
				return "", errors.New("a flow list over several lines, or without its ']'")
			}
			item, rest = strings.TrimSpace(rest[:end]), rest[end:]
			if item == "" || strings.ContainsAny(item[:1], "[{&*!|>") {
				return "", errors.New("a list of anything but plain values has no .env form")
			}
		}
		items = append(items, item)
		switch {
		case strings.HasPrefix(rest, ","):
			rest = strings.TrimSpace(rest[1:])
		case strings.HasPrefix(rest, "]"):
		default:
			return "", errors.New("a flow list over several lines, or without its ']'")
		}
	}
}

// scalar reads a plain, single-quoted or double-quoted value, with an optional trailing comment.
func scalar(v string) (string, error) {
	if v == "" {
		return "", nil
	}
	if v[0] == '"' || v[0] == '\'' {
		s, after, err := quoted(v)
		if err != nil {
			return "", err
		}
		if after != "" && !strings.HasPrefix(after, "#") {
			return "", errors.New("text after a quoted value")
		}
		return s, nil
	}
	if strings.ContainsAny(v[:1], "&*!|>{%@`") {
		return "", fmt.Errorf("unsupported YAML (an anchor, alias, tag, block scalar or flow mapping: %q)", v[:1])
	}
	if i := strings.Index(v, " #"); i >= 0 {
		v = v[:i]
	}
	if i := strings.Index(v, "\t#"); i >= 0 {
		v = v[:i]
	}
	v = strings.TrimSpace(v)
	switch v {
	case "~", "null", "Null", "NULL":
		return "", nil
	}
	return v, nil
}

// quoted reads a quoted string at the start of s and returns it and the trimmed text after it.
func quoted(s string) (string, string, error) {
	q := s[0]
	var b strings.Builder
	for i := 1; i < len(s); i++ {
		c := s[i]
		switch {
		case q == '\'' && c == '\'':
			if i+1 < len(s) && s[i+1] == '\'' {
				b.WriteByte('\'')
				i++
				continue
			}
			return b.String(), strings.TrimSpace(s[i+1:]), nil
		case q == '"' && c == '"':
			return b.String(), strings.TrimSpace(s[i+1:]), nil
		case q == '"' && c == '\\':
			if i+1 >= len(s) {
				return "", "", errors.New("a double-quoted value that ends in '\\'")
			}
			i++
			switch s[i] {
			case '\\', '"', '/':
				b.WriteByte(s[i])
			case 'n':
				b.WriteByte('\n')
			case 't':
				b.WriteByte('\t')
			case 'r':
				b.WriteByte('\r')
			default:
				return "", "", fmt.Errorf("the escape \\%c is not supported", s[i])
			}
		default:
			b.WriteByte(c)
		}
	}
	return "", "", errors.New("a quoted value over several lines, or without its closing quote")
}
