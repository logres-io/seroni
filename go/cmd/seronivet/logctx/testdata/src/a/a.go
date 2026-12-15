package a

import (
	"context"
	"log/slog"
	"net/http"
)

func withContext(ctx context.Context, log *slog.Logger) {
	log.Info("started")              // want `log call without the context: use InfoContext\(ctx, \.\.\.\)`
	log.Error("failed", "why", "x")  // want `use ErrorContext\(ctx, \.\.\.\)`
	slog.Warn("package level")       // want `use WarnContext\(ctx, \.\.\.\)`
	log.InfoContext(ctx, "fine")
	log.LogAttrs(ctx, slog.LevelInfo, "fine")
	log.With("k", "v").Debug("derived") // want `use DebugContext\(ctx, \.\.\.\)`
}

func otherName(runCtx context.Context, log *slog.Logger) {
	log.Info("started") // want `use InfoContext\(runCtx, \.\.\.\)`
}

func noContext(log *slog.Logger) {
	log.Info("no context to log with")
}

func blank(_ context.Context, log *slog.Logger) {
	log.Info("the context is not named")
}

func later(ctx context.Context, log *slog.Logger) func() {
	return func() {
		log.Info("runs after ctx may have ended") // a literal without a context of its own
	}
}

func nested(ctx context.Context, log *slog.Logger) func(context.Context) {
	return func(inner context.Context) {
		log.Info("has its own") // want `use InfoContext\(inner, \.\.\.\)`
	}
}

type notSlog struct{}

func (notSlog) Info(string) {}

func other(ctx context.Context, l notSlog) {
	l.Info("not a slog logger")
}

func httpHandler(w http.ResponseWriter, r *http.Request, log *slog.Logger) {
	_ = w
	log.Warn("missing request context") // want `use WarnContext\(r\.Context\(\), \.\.\.\)`
	log.WarnContext(r.Context(), "fine")
}

func httpBlank(w http.ResponseWriter, _ *http.Request, log *slog.Logger) {
	_ = w
	log.Info("request is blank")
}
