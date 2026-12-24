package config

import (
	"cmp"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"
	"time"
)

// WriteEnvExample writes every declared setting as a commented .env line (env-files contract
// section 9): the description, type, default and legacy names in the comment above it, and the
// line itself commented out so that copying the file to .env sets nothing by accident. A secret
// is left empty and marked: it belongs in .env.local or the environment. Settings are in key
// order.
func WriteEnvExample(w io.Writer, settings []Declared) error {
	sorted := slices.Clone(settings)
	slices.SortFunc(sorted, func(x, y Declared) int { return cmp.Compare(x.Setting.Key(), y.Setting.Key()) })
	var sb strings.Builder
	sb.WriteString("# Every setting of this application as a NAME=value line, written by the config-schema --env command.\n")
	sb.WriteString("# Copy the lines you need to .env (values for a developer's machine) or .env.local (secrets and personal\n")
	sb.WriteString("# overrides); both are read only when APP_ENV is local or test. A deployment sets environment variables.\n")
	for _, d := range sorted {
		s := SchemaOf(d.Setting)
		sb.WriteString("\n")
		if s.Description != "" {
			sb.WriteString("# " + s.Description + "\n")
		}
		info := "Type: " + s.Type + "."
		switch {
		case s.Secret:
			info += " Secret: give it in .env.local or the environment, never in .env."
		case s.HasDefault:
			info += " Default: " + cmp.Or(defaultText(d.Setting), "empty") + "."
		}
		if s.Required {
			info += " Required."
		}
		sb.WriteString("# " + info + "\n")
		if len(s.LegacyEnvs) > 0 {
			sb.WriteString("# Also read as: " + strings.Join(s.LegacyEnvs, ", ") + ".\n")
		}
		line := "# " + s.Env + "="
		if !s.Secret && s.HasDefault {
			line += quoteEnvValue(defaultText(d.Setting))
		}
		sb.WriteString(line + "\n")
	}
	_, err := io.WriteString(w, sb.String())
	return err
}

// defaultText is the text of a setting's default as a value in a file.
func defaultText(d Decl) string {
	v, ok := d.defaultValue()
	if !ok {
		return ""
	}
	switch t := v.(type) {
	case []string:
		return strings.Join(t, ",")
	case url.URL:
		return t.String()
	case time.Duration:
		switch {
		case t == 0:
			return "0s"
		case t%time.Hour == 0:
			return fmt.Sprintf("%dh", t/time.Hour)
		case t%time.Minute == 0:
			return fmt.Sprintf("%dm", t/time.Minute)
		case t%time.Second == 0:
			return fmt.Sprintf("%ds", t/time.Second)
		case t%time.Millisecond == 0:
			return fmt.Sprintf("%dms", t/time.Millisecond)
		}
		return fmt.Sprint(t)
	}
	return fmt.Sprint(v)
}

// quoteEnvValue quotes a value when the .env format needs it: a # or a quote in it, or blanks at an end.
func quoteEnvValue(v string) string {
	if v == "" || (v == strings.TrimSpace(v) && !strings.ContainsAny(v, "#\"'\\\n")) {
		return v
	}
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)
	return `"` + r.Replace(v) + `"`
}
