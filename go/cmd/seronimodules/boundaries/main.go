package boundaries

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const usage = `usage: seronimodules <command> [-dir <directory of go.mod>]

  check      fail on a finding that modules.baseline does not hold, and on a line of it that is fixed
  baseline   remove the fixed findings from modules.baseline (-accept-new also adds the new ones)
  exports    list the exported names that nothing outside their package uses (-module <name>, -keys)
  init       write modules.yaml from the application as it is
`

// Main runs the command and gives its exit code: 0 when all is well, 1 on a finding, 2 when it could
// not run.
func Main(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprint(stderr, usage)
		return 2
	}
	flags := flag.NewFlagSet("seronimodules "+args[0], flag.ContinueOnError)
	flags.SetOutput(stderr)
	dir := flags.String("dir", ".", "the directory of the application's go.mod")
	acceptNew := flags.Bool("accept-new", false, "baseline: also add new findings (when the check is introduced)")
	module := flags.String("module", "", "exports: one module only")
	keys := flags.Bool("keys", false, "exports: names only, one per line, for a script")
	if err := flags.Parse(args[1:]); err != nil {
		return 2
	}
	if flags.NArg() > 0 {
		_, _ = fmt.Fprintf(stderr, "seronimodules: unexpected argument %q\n%s", flags.Arg(0), usage)
		return 2
	}
	var (
		ok  bool
		err error
	)
	switch args[0] {
	case "check":
		ok, err = runCheck(ctx, *dir, stdout)
	case "baseline":
		ok, err = runBaseline(ctx, *dir, *acceptNew, stdout)
	case "exports":
		ok, err = true, runExports(ctx, *dir, *module, *keys, stdout)
	case "init":
		ok, err = true, runInit(ctx, *dir, stdout)
	default:
		_, _ = fmt.Fprintf(stderr, "seronimodules: unknown command %q\n%s", args[0], usage)
		return 2
	}
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "seronimodules:", err)
		return 2
	}
	if !ok {
		return 1
	}
	return 0
}

func findings(ctx context.Context, dir string) ([]Finding, error) {
	cfg, err := loadConfig(dir)
	if err != nil {
		return nil, err
	}
	a, err := load(ctx, dir, cfg)
	if err != nil {
		return nil, err
	}
	return a.check()
}

// compare splits the findings against the baseline: those it does not hold, and its lines that no
// longer match one.
func compare(found []Finding, baseline []string) (fresh []Finding, fixed []string) {
	present := map[string]bool{}
	for _, f := range found {
		present[f.Key] = true
		if !f.Lasting || !slices.Contains(baseline, f.Key) {
			fresh = append(fresh, f)
		}
	}
	for _, key := range baseline {
		if !present[key] {
			fixed = append(fixed, key)
		}
	}
	return fresh, fixed
}

func runCheck(ctx context.Context, dir string, stdout io.Writer) (bool, error) {
	found, err := findings(ctx, dir)
	if err != nil {
		return false, err
	}
	baseline, err := readBaseline(dir)
	if err != nil {
		return false, err
	}
	fresh, fixed := compare(found, baseline)
	for _, f := range fresh {
		_, _ = fmt.Fprintln(stdout, f.Detail)
	}
	for _, key := range fixed {
		_, _ = fmt.Fprintf(stdout, "%s: %q is fixed; remove it (seronimodules baseline)\n", BaselineFile, key)
	}
	if len(fresh)+len(fixed) > 0 {
		_, _ = fmt.Fprintf(stdout, "%d new, %d fixed but still in the baseline\n", len(fresh), len(fixed))
		return false, nil
	}
	_, _ = fmt.Fprintf(stdout, "module boundaries hold (%d old findings in the baseline)\n", len(baseline))
	return true, nil
}

func runBaseline(ctx context.Context, dir string, acceptNew bool, stdout io.Writer) (bool, error) {
	found, err := findings(ctx, dir)
	if err != nil {
		return false, err
	}
	old, err := readBaseline(dir)
	if err != nil {
		return false, err
	}
	fresh, fixed := compare(found, old)
	keep := slices.DeleteFunc(slices.Clone(old), func(k string) bool { return slices.Contains(fixed, k) })
	refused := 0
	for _, f := range fresh {
		if f.Lasting && acceptNew {
			keep = append(keep, f.Key)
			continue
		}
		refused++
		_, _ = fmt.Fprintln(stdout, f.Detail)
	}
	if err := writeBaseline(dir, keep); err != nil {
		return false, err
	}
	_, _ = fmt.Fprintf(stdout, "%s: %d findings, %d removed, %d not added\n", BaselineFile, len(keep), len(fixed), refused)
	return refused == 0, nil
}

const baselineHeader = `# Findings of the module boundary check that existed when it was introduced. This file only shrinks:
# fix one, then run "seronimodules baseline". Do not add a line to get past the check.
`

func readBaseline(dir string) ([]string, error) {
	raw, err := os.ReadFile(filepath.Join(dir, BaselineFile)) //nolint:gosec // the path is the developer's own checkout
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for line := range strings.Lines(string(raw)) {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#") {
			out = append(out, line)
		}
	}
	return out, nil
}

// writeBaseline writes the keys, or removes the file when there are none left.
func writeBaseline(dir string, keys []string) error {
	file := filepath.Join(dir, BaselineFile)
	if len(keys) == 0 {
		if err := os.Remove(file); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return nil
	}
	slices.Sort(keys)
	var b bytes.Buffer
	b.WriteString(baselineHeader)
	for _, k := range slices.Compact(keys) {
		b.WriteString(k + "\n")
	}
	return os.WriteFile(file, b.Bytes(), 0o644) //nolint:gosec // a source file, read by everyone
}
