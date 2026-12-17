package fw

import (
	"cmp"
	"context"
	"encoding/json/v2"
	"fmt"
	"io"
	"slices"
	"strings"
	"text/tabwriter"

	"seroni.logres.io/go/config"
)

type commandInfo struct {
	Name   string `json:"name"`
	Module string `json:"module"`
	Phase  string `json:"phase"`
}

type schemaEntry struct {
	Module string `json:"module"`
	config.SettingSchema
}

type sectionSchemaEntry struct {
	Module     string                 `json:"module"`
	Path       string                 `json:"path"`
	Capability string                 `json:"capability"`
	NoDefault  bool                   `json:"noDefault,omitzero"`
	Keys       []config.SettingSchema `json:"keys"`
}

type configSchemaOutput struct {
	Settings []schemaEntry        `json:"settings"`
	Sections []sectionSchemaEntry `json:"sections,omitzero"`
}

func (a *App) listCommand(_ context.Context, args []string, out io.Writer) int {
	a.mu.Lock()
	cmds := make([]commandInfo, 0, len(a.declared)+1)
	cmds = append(cmds, commandInfo{Name: "serve", Module: coreModule, Phase: "default"})
	for _, c := range a.declared {
		cmds = append(cmds, commandInfo{Name: c.name, Module: c.module, Phase: "declaration"})
	}
	a.mu.Unlock()
	slices.SortFunc(cmds, func(x, y commandInfo) int { return cmp.Compare(x.Name, y.Name) })

	if slices.Contains(args, "--json") {
		raw, err := json.Marshal(cmds)
		if err != nil {
			return 1
		}
		_, _ = fmt.Fprintln(out, string(raw))
		return 0
	}
	tw := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "COMMAND\tPHASE\tMODULE")
	for _, c := range cmds {
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\n", c.Name, c.Phase, c.Module)
	}
	_ = tw.Flush()
	return 0
}

func (a *App) configSchemaCommand(_ context.Context, args []string, out io.Writer) int {
	a.mu.Lock()
	settings := slices.Clone(a.settings)
	sections := slices.Clone(a.sections)
	a.mu.Unlock()

	doc := configSchemaOutput{
		Settings: make([]schemaEntry, 0, len(settings)),
		Sections: make([]sectionSchemaEntry, 0, len(sections)),
	}
	for _, d := range settings {
		doc.Settings = append(doc.Settings, schemaEntry{
			Module:        d.Module,
			SettingSchema: config.SchemaOf(d.Setting),
		})
	}
	slices.SortFunc(doc.Settings, func(x, y schemaEntry) int { return cmp.Compare(x.Key, y.Key) })

	for _, sec := range sections {
		keys := make([]config.SettingSchema, 0, len(sec.Keys))
		for _, k := range sec.Keys {
			keys = append(keys, config.SchemaOf(k))
		}
		slices.SortFunc(keys, func(x, y config.SettingSchema) int { return cmp.Compare(x.Key, y.Key) })
		doc.Sections = append(doc.Sections, sectionSchemaEntry{
			Module:     sec.Module,
			Path:       sec.Path,
			Capability: sec.Capability,
			NoDefault:  sec.NoDefault,
			Keys:       keys,
		})
	}
	slices.SortFunc(doc.Sections, func(x, y sectionSchemaEntry) int { return cmp.Compare(x.Path, y.Path) })

	if slices.Contains(args, "--json") {
		raw, err := json.Marshal(doc)
		if err != nil {
			return 1
		}
		_, _ = fmt.Fprintln(out, string(raw))
		return 0
	}
	tw := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	// the ALSO READ AS column (legacy keys, config-and-code contract section 8a) only when a setting has one
	alsoRead := slices.ContainsFunc(doc.Settings, func(s schemaEntry) bool { return len(s.LegacyKeys) > 0 })
	header := "KEY\tENV\tTYPE\tDEFAULT\tFLAGS\tMODULE"
	if alsoRead {
		header += "\tALSO READ AS"
	}
	_, _ = fmt.Fprintln(tw, header)
	for _, s := range doc.Settings {
		def := "-"
		if s.HasDefault {
			def = s.Default
		}
		line := fmt.Sprintf("%s\t%s\t%s\t%s\t%s\t%s", s.Key, s.Env, s.Type, def, settingFlags(s.SettingSchema), s.Module)
		if alsoRead {
			also := "-"
			if len(s.LegacyKeys) > 0 {
				also = strings.Join(s.LegacyKeys, ",")
			}
			line += "\t" + also
		}
		_, _ = fmt.Fprintln(tw, line)
	}
	for _, sec := range doc.Sections {
		for _, k := range sec.Keys {
			def := "-"
			if k.HasDefault {
				def = k.Default
			}
			fullKey := sec.Path + ".instances.<name>." + k.Key
			line := fmt.Sprintf("%s\t%s\t%s\t%s\t%s\t%s", fullKey, config.EnvName(fullKey), k.Type, def, settingFlags(k), sec.Module)
			if alsoRead {
				line += "\t-"
			}
			_, _ = fmt.Fprintln(tw, line)
		}
	}
	_ = tw.Flush()
	return 0
}

func settingFlags(s config.SettingSchema) string {
	var flags []string
	if s.Required {
		flags = append(flags, "required")
	}
	if s.Secret {
		flags = append(flags, "secret")
	}
	if len(flags) == 0 {
		return "-"
	}
	return strings.Join(flags, ",")
}
