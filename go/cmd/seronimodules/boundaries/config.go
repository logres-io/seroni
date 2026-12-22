// Package boundaries is the implementation of the seronimodules command: the modules of an application,
// what each may import, and which tables each owns.
package boundaries

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"go.yaml.in/yaml/v3"
)

const (
	// ConfigFile declares the modules; it is in the directory of the application's go.mod.
	ConfigFile = "modules.yaml"
	// BaselineFile holds the findings that existed when the check was introduced. It only shrinks.
	BaselineFile = "modules.baseline"
)

// Config is modules.yaml. Every path is relative to the directory of the file, with forward slashes,
// and covers the directories below it; where two entries cover a package, the longer path wins.
type Config struct {
	// Version is the version of the file's form, 1.
	Version int `yaml:"version"`
	// Roots are the packages that put the application together (main, app, tools). They may import
	// every module, and no module may import them.
	Roots []string `yaml:"roots"`
	// Shared are packages of no module, which every module may import. They import no module.
	Shared []string `yaml:"shared,omitempty"`
	// Queries are the directories of checked SQL that lie outside the modules' own directories. Every
	// file in them is claimed by one module's Queries.
	Queries []string `yaml:"queries,omitempty"`
	// Modules are the application's modules by name.
	Modules map[string]Module `yaml:"modules"`
}

// Module is one entry of Config.Modules.
type Module struct {
	// Paths are the module's directories.
	Paths []string `yaml:"paths"`
	// Uses names the modules it may import.
	Uses []string `yaml:"uses,omitempty"`
	// Queries are its files of checked SQL outside Paths. A .sql file under Paths is the module's
	// without being named.
	Queries []string `yaml:"queries,omitempty"`
	// Tables are tables it owns whose migrations are not under Paths; naming one here takes it from the
	// module whose migration created it. A table created by a migration under Paths (a file in a
	// directory named migrations) is the module's without being named.
	Tables []string `yaml:"tables,omitempty"`
	// Reads are tables of other modules that its SQL may read, and never write.
	Reads []string `yaml:"reads,omitempty"`
}

func loadConfig(dir string) (*Config, error) {
	raw, err := os.ReadFile(filepath.Join(dir, ConfigFile)) //nolint:gosec // the path is the developer's own checkout
	if err != nil {
		return nil, err
	}
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	dec.KnownFields(true)
	var cfg Config
	if err := dec.Decode(&cfg); err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("%s: %w", ConfigFile, err)
	}
	if err := cfg.validate(); err != nil {
		return nil, fmt.Errorf("%s: %w", ConfigFile, err)
	}
	return &cfg, nil
}

func (c *Config) validate() error {
	var errs []error
	if c.Version != 1 {
		errs = append(errs, fmt.Errorf("version is %d; this command reads version 1", c.Version))
	}
	if len(c.Modules) == 0 {
		errs = append(errs, errors.New("no modules are declared"))
	}
	owners := map[string]string{}
	claim := func(owner string, paths []string) {
		for _, p := range paths {
			if p != path.Clean(p) || path.IsAbs(p) || p == ".." || strings.HasPrefix(p, "../") {
				errs = append(errs, fmt.Errorf("%s: path %q is not a clean relative path", owner, p))
			}
			if prev, taken := owners[p]; taken {
				errs = append(errs, fmt.Errorf("path %q is given to both %s and %s", p, prev, owner))
			}
			owners[p] = owner
		}
	}
	claim("roots", c.Roots)
	claim("shared", c.Shared)
	for _, name := range sortedKeys(c.Modules) {
		m := c.Modules[name]
		if len(m.Paths) == 0 {
			errs = append(errs, fmt.Errorf("module %s has no paths", name))
		}
		claim("module "+name, m.Paths)
		for _, use := range m.Uses {
			if _, ok := c.Modules[use]; !ok || use == name {
				errs = append(errs, fmt.Errorf("module %s uses %q, which is not another module", name, use))
			}
		}
	}
	return errors.Join(errs...)
}

// ownerKind says what a directory belongs to.
type ownerKind int

const (
	unowned ownerKind = iota
	rootOwner
	sharedOwner
	moduleOwner
)

type owner struct {
	kind ownerKind
	name string // the module's name, for moduleOwner
}

// ownerOf gives the entry whose path covers dir, the longest one if several do. A root path of "."
// covers the top directory only: as a prefix it would cover every package nobody declared.
func (c *Config) ownerOf(dir string) owner {
	best, bestLen := owner{}, -1
	consider := func(o owner, paths []string) {
		for _, p := range paths {
			if (p == dir || (p != "." && strings.HasPrefix(dir, p+"/"))) && len(p) > bestLen {
				best, bestLen = o, len(p)
			}
		}
	}
	consider(owner{kind: rootOwner}, c.Roots)
	consider(owner{kind: sharedOwner}, c.Shared)
	for _, name := range sortedKeys(c.Modules) {
		consider(owner{kind: moduleOwner, name: name}, c.Modules[name].Paths)
	}
	return best
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}
