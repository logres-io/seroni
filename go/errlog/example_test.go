package errlog_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"

	"seroni.logres.io/go/errlog"
)

// withoutTime drops the time, so the example's output is fixed.
func withoutTime(_ []string, a slog.Attr) slog.Attr {
	if a.Key == slog.TimeKey {
		return slog.Attr{}
	}
	return a
}

func Example() {
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{ReplaceAttr: withoutTime}))
	ctx := context.Background()
	err := fmt.Errorf("reading rates.csv: %w", errors.New("unexpected end of file"))

	log.LogAttrs(ctx, slog.LevelError, "import failed", errlog.Attrs(err)...)
	log.ErrorContext(ctx, "import failed", errlog.Args(err)...)
	// Output:
	// level=ERROR msg="import failed" error="reading rates.csv: unexpected end of file" error_type=*errors.errorString
	// level=ERROR msg="import failed" error="reading rates.csv: unexpected end of file" error_type=*errors.errorString
}
