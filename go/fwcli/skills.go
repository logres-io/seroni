package fwcli

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// skillHomes are the two places agents look for skills (skills/README.md).
var skillHomes = []string{".agents/skills", ".claude/skills"}

// skillSet is the skills that one kind of repository gets.
type skillSet struct {
	files embed.FS
	root  string
	// prefix marks the framework's skills; any other folder is the application's.
	prefix string
}

var (
	// frameworkSkillSet describes the framework in Go, Java, Rust and TypeScript.
	frameworkSkillSet = skillSet{skillsFS, "skills", "flowcatalyst-"}
	// bloodSkills describes the experimental Blood port, which the other skills do not cover.
	bloodSkills = skillSet{bloodSkillsFS, "blood-skills", "seroni-blood"}
)

// skillSetOf is the set for the repository in dir: a Blood package at its top gets the Blood one.
func skillSetOf(dir string) (skillSet, error) {
	switch _, err := os.Stat(filepath.Join(dir, bloodManifest)); {
	case err == nil:
		return bloodSkills, nil
	case errors.Is(err, fs.ErrNotExist):
		return frameworkSkillSet, nil
	default:
		return skillSet{}, err
	}
}

// ErrVersionMismatch is returned by the skills commands when the repository's go.mod requires a
// framework version other than the one this fw carries skills for.
var ErrVersionMismatch = errors.New("the framework version differs")

// SkillsResult says what a skills command did.
type SkillsResult struct {
	Written []string
	Removed []string
}

// UpdateSkills replaces every flowcatalyst-* skill in both homes of dir with this fw's, removes
// flowcatalyst-* skills this fw no longer has, and leaves every other folder alone. With install
// true it refuses a repository that has framework skills already. It refuses when go.mod requires
// another version of the framework's core module than this fw's set, so that a skill never
// describes an API the application's framework does not have. It never touches code, AGENTS.md
// or CLAUDE.md; it updates .fw/template.json when there is one. A repository with a package.blood gets
// the Blood skill instead, in the same way.
func UpdateSkills(dir string, install bool) (SkillsResult, error) {
	var res SkillsResult
	if err := checkFrameworkVersion(dir); err != nil {
		return res, err
	}
	set, err := skillSetOf(dir)
	if err != nil {
		return res, err
	}
	names, err := skillNames(set)
	if err != nil {
		return res, err
	}
	if install {
		for _, home := range skillHomes {
			have, err := frameworkSkills(filepath.Join(dir, home), set)
			if err != nil {
				return res, err
			}
			if len(have) > 0 {
				return res, fmt.Errorf("%s already holds the framework's skills: run seroni skills update", home)
			}
		}
	}
	files, err := skillFiles(set)
	if err != nil {
		return res, err
	}
	for _, home := range skillHomes {
		have, err := frameworkSkills(filepath.Join(dir, home), set)
		if err != nil {
			return res, err
		}
		for _, name := range have {
			if err := os.RemoveAll(filepath.Join(dir, home, name)); err != nil {
				return res, err
			}
			if !slices.Contains(names, name) {
				res.Removed = append(res.Removed, filepath.Join(home, name))
			}
		}
	}
	for _, f := range files {
		target := filepath.Join(dir, filepath.FromSlash(f.path))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil { //nolint:gosec // a repository's folders, read by everyone who clones it
			return res, err
		}
		if err := os.WriteFile(target, f.data, f.mode); err != nil {
			return res, err
		}
		res.Written = append(res.Written, f.path)
	}
	return res, updateRecord(dir)
}

// frameworkSkills are the folders in one home that a set's prefix marks.
func frameworkSkills(home string, set skillSet) ([]string, error) {
	entries, err := os.ReadDir(home)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), set.prefix) {
			out = append(out, e.Name())
		}
	}
	return out, nil
}

// checkFrameworkVersion compares go.mod's requirement of the core module with this fw's set. A
// repository without a go.mod, or one that does not require the core module, is not checked.
func checkFrameworkVersion(dir string) error {
	mod, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	required := requiredVersion(string(mod), frameworkModule)
	want := moduleSet()[frameworkModule]
	if required == "" || required == want {
		return nil
	}
	return fmt.Errorf("%w: go.mod requires %s %s, and this seroni (%s) carries the skills of %s. Run the seroni released with %s: "+
		"go run seroni.logres.io/go/fwcli/cmd/seroni@<version> skills update (seroni version prints the set a release was made for)",
		ErrVersionMismatch, frameworkModule, required, Version(), want, required)
}

// requiredVersion is the version go.mod requires of a module, "" when it requires none.
func requiredVersion(mod, module string) string {
	inRequire := false
	for raw := range strings.SplitSeq(mod, "\n") {
		line, _, _ := strings.Cut(raw, "//")
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if inRequire {
			if line == ")" {
				inRequire = false
				continue
			}
			fields := strings.Fields(line)
			if len(fields) >= 2 && fields[0] == module {
				return fields[1]
			}
			continue
		}
		if rest, ok := strings.CutPrefix(line, "require"); ok {
			rest = strings.TrimSpace(rest)
			if strings.HasPrefix(rest, "(") {
				inRequire = true
				continue
			}
			fields := strings.Fields(rest)
			if len(fields) >= 2 && fields[0] == module {
				return fields[1]
			}
		}
	}
	return ""
}

// updateRecord records this fw as the skills' source in .fw/template.json, when it exists.
func updateRecord(dir string) error {
	p := filepath.Join(dir, filepath.FromSlash(recordPath))
	raw, err := os.ReadFile(p)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var r Record
	if err := json.Unmarshal(raw, &r); err != nil {
		return fmt.Errorf("%s: %w", recordPath, err)
	}
	r.Skills = Version()
	out, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, append(out, '\n'), 0o644) //nolint:gosec // a committed file of the repository, not a secret
}
