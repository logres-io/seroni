// Command service is the push demo's publisher as a real service (push contract section 18): it
// hosts no stream. A push is a PUSH row of its outbox_messages table, which the platform's outbox
// poller posts to the Logres push gateway; the gateway holds the streams. With it the load generator
// in ../loadgen drives the whole chain: service transaction, PUSH row, outbox poller, gateway
// ingest, gateway log, stream.
//
// It serves the routes the generator calls on the demo server (GET /api/demo/ticket,
// POST /api/demo/publish, GET /health/ready), so the generator runs against it with its streams
// opened on the gateway (-stream-host, -stream-port, -stream-ports 1) and nothing else changed. Its
// topic rule ({application}:t:{id}, public) and the public half of its ticket key reach the gateway
// the way a service's do: `service sync`, the sync command of the Logres module
// (POST /api/applications/{application}/push/sync), with the application's service account.
//
// It is a module of its own (go.mod here) because the core module never depends on the Logres
// integration module: run the Go checks in this directory as well as in go/.
//
// The data of a push is {"seq":n,"ts":<unix nanoseconds just before the write>,"n":k,"pad":"..."}.
// seq and ts are the generator's and the demo server's; n counts the pushes of the topic in the
// order their rows were written (the write of a topic is serialised here), so a reader that sees n
// fall has seen the chain reorder a message group, whatever order the generator's requests arrived in.
//
// Configuration, all from the environment:
//
//	DEMO_DATABASE_URL           postgres:// URL of the service's own database (required; ../pgdb
//	                            starts one). The outbox poller reads outbox_messages from it
//	DEMO_PORT                   HTTP port (default 18100)
//	DEMO_APPLICATION            the application's code on the platform (default pushdemo)
//	DEMO_CLIENT                 the identifier of the client the pushes are for (default acme)
//	DEMO_TICKET_CLIENT          the client a ticket names (default DEMO_CLIENT)
//	DEMO_PUBLISH_BATCH          true: the items of one request are one PublishBatchAlone (one
//	                            transaction); default: one PublishAlone each, eight at a time
//	PUSH_TICKET_KEY             <kid>:<base64url of 32 bytes> (required)
//	FLOWCATALYST_BASE_URL       the platform's URL (required)
//	FLOWCATALYST_CLIENT_ID      the service account's OAuth client id (required)
//	FLOWCATALYST_CLIENT_SECRET  its secret (required)
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/usecase"
)

const pushType = "demo.tick"

func main() {
	os.Exit(run())
}

func run() int {
	env := map[string]string{}
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			env[k] = v
		}
	}
	dbURL := env["DEMO_DATABASE_URL"]
	if dbURL == "" {
		fmt.Fprintln(os.Stderr, "push-demo service: DEMO_DATABASE_URL is required")
		return 2
	}
	setDefault(env, "DEMO_APPLICATION", "pushdemo")
	setDefault(env, "DEMO_CLIENT", "acme")
	setDefault(env, "DEMO_TICKET_CLIENT", env["DEMO_CLIENT"])
	setDefault(env, "DEMO_PORT", "18100")
	application := env["DEMO_APPLICATION"]
	client, err := fw.ParseClientID(env["DEMO_CLIENT"])
	if err != nil {
		fmt.Fprintln(os.Stderr, "push-demo service: DEMO_CLIENT:", err)
		return 2
	}
	ticketClient, err := fw.ParseClientID(env["DEMO_TICKET_CLIENT"])
	if err != nil {
		fmt.Fprintln(os.Stderr, "push-demo service: DEMO_TICKET_CLIENT:", err)
		return 2
	}
	setDefault(env, "APP_ENV", "local")
	setDefault(env, "HTTP_HOST", "127.0.0.1")
	setDefault(env, "HTTP_PORT", env["DEMO_PORT"])
	setDefault(env, "HTTP_METRICS_ENABLED", "true")
	setDefault(env, "FLOWCATALYST_APPLICATION", application)
	// the database is the instance "main" of the database module, as in an application
	setDefault(env, "DATABASE_INSTANCES_MAIN_URL", dbURL)
	setDefault(env, "DATABASE_INSTANCES_MAIN_POOL_MAX", "24")
	dir, err := os.MkdirTemp("", "push-demo-service-config")
	if err != nil {
		fmt.Fprintln(os.Stderr, "push-demo service:", err)
		return 1
	}
	defer func() { _ = os.RemoveAll(dir) }()
	// an instance exists once a file names it; its URL comes from the environment
	yaml := "database:\n  instances:\n    main:\n      url: set-by-DATABASE_INSTANCES_MAIN_URL\n"
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte(yaml), 0o600); err != nil {
		fmt.Fprintln(os.Stderr, "push-demo service:", err)
		return 1
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	app := fw.New(application, fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithLogger(logger))
	web := httpfw.Declare(app)
	dbd := database.Declare(app)
	usecase.Declare(app) // the outbox_messages table, by the framework's own migration set
	pd := push.Declare(app)
	rule := application + ":t:{id}"
	pd.PublicTopic(rule)
	fcd := logres.Declare(app)

	build := func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, dbd)
		if err != nil {
			return nil, err
		}
		if err := database.Migrate(ctx, b, dbs); err != nil {
			return nil, err
		}
		db, err := dbs.RequireDefault()
		if err != nil {
			return nil, err
		}
		pushes, err := pd.Build(ctx, b, db, nil)
		if err != nil {
			return nil, err
		}
		// the sync command (and the sync at start-up, when flowcatalyst.sync.on-boot is set) sends
		// the gateway the rule and the public ticket key
		if _, err := logres.Build(ctx, b, fcd, logres.WithDatabases(dbs), logres.WithPushes(pushes)); err != nil {
			return nil, err
		}
		d := &demoRoutes{
			pushes: pushes, rule: rule, batch: env["DEMO_PUBLISH_BATCH"] == "true", log: b.Logger("demo"),
			client: fw.ContextFor(client), ticketFor: fw.ContextFor(ticketClient), lines: map[string]*line{},
		}
		demo := httpfw.NewRoutes("demo")
		demo.Handle("GET /api/demo/ticket", d.ticket)
		demo.Handle("POST /api/demo/publish", d.publish)
		return httpfw.NewServer(b, web, []*httpfw.Routes{demo})
	}
	return app.Launch(context.Background(), os.Args[1:], build)
}

func setDefault(env map[string]string, key, v string) {
	if env[key] == "" {
		env[key] = v
	}
}

// demoRoutes holds the service's routes.
type demoRoutes struct {
	pushes    *push.Pushes
	log       *slog.Logger
	rule      string
	batch     bool
	client    fw.Context // the client the pushes are for
	ticketFor fw.Context // the client a ticket names

	mu      sync.Mutex // guards lines
	lines   map[string]*line
	batchMu sync.Mutex // one batch at a time, so the lines' counters follow the rows
}

// line is one topic's writes: its lock is held from the count to the commit, so the topic's rows
// are in the outbox in the order of n.
type line struct {
	mu sync.Mutex
	n  int64
}

func (d *demoRoutes) line(topic string) *line {
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.lines[topic]
	if l == nil {
		l = &line{}
		d.lines[topic] = l
	}
	return l
}

// ticket is GET /api/demo/ticket: a ticket for any topic of the application, for the demo's client.
func (d *demoRoutes) ticket(w http.ResponseWriter, _ *http.Request) error {
	t, err := d.pushes.Ticket(d.ticketFor, d.rule)
	if err != nil {
		return err
	}
	return httpfw.JSON(w, http.StatusOK, map[string]string{"ticket": t})
}

type publishItem struct {
	Seq   int64  `json:"seq"`
	Topic string `json:"topic"`
	// ID is the push's id (the row id and the gateway's idempotency key); generated when empty.
	ID string `json:"id"`
}

type publishBody struct {
	Items []publishItem `json:"items"`
	Pad   int           `json:"pad"`
}

type publishAnswer struct {
	Published int   `json:"published"`
	Failed    []int `json:"failed"`
}

// make builds the push of one item; the caller holds the topic's line.
func (d *demoRoutes) make(it publishItem, l *line, pad string) (push.Publication, error) {
	l.n++
	data := `{"seq":` + strconv.FormatInt(it.Seq, 10) + `,"ts":` + strconv.FormatInt(time.Now().UnixNano(), 10) +
		`,"n":` + strconv.FormatInt(l.n, 10) + `,"pad":"` + pad + `"}`
	p, err := push.New(it.Topic, pushType, []byte(data))
	if err != nil {
		return push.Publication{}, err
	}
	pub := push.Publication{Context: d.client, Push: p}
	if it.ID != "" {
		pub.Options = []usecase.PushOption{usecase.PushID(it.ID)}
	}
	return pub, nil
}

// publish is POST /api/demo/publish: each item is one PUSH row, written with PublishAlone, up to
// eight at a time, or all of them with one PublishBatchAlone (DEMO_PUBLISH_BATCH).
func (d *demoRoutes) publish(w http.ResponseWriter, r *http.Request) error {
	body, err := httpfw.DecodeJSON[publishBody](r)
	if err != nil {
		return err
	}
	pad := strings.Repeat("x", max(0, min(body.Pad, 8192)))
	if d.batch {
		return httpfw.JSON(w, http.StatusOK, d.publishBatch(r.Context(), body.Items, pad))
	}
	var mu sync.Mutex
	var failed []int
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i, it := range body.Items {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			l := d.line(it.Topic)
			l.mu.Lock()
			defer l.mu.Unlock()
			pub, err := d.make(it, l, pad)
			if err == nil {
				err = d.pushes.PublishAlone(r.Context(), pub.Context, pub.Push, pub.Options...)
			}
			if err != nil {
				mu.Lock()
				failed = append(failed, i)
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	return httpfw.JSON(w, http.StatusOK, publishAnswer{Published: len(body.Items) - len(failed), Failed: failed})
}

// publishBatch writes the items in one transaction; an item that cannot be a push fails alone, a
// failed write fails them all.
func (d *demoRoutes) publishBatch(ctx context.Context, items []publishItem, pad string) publishAnswer {
	d.batchMu.Lock()
	defer d.batchMu.Unlock()
	var failed []int
	var pubs []push.Publication
	var written []int
	for i, it := range items {
		pub, err := d.make(it, d.line(it.Topic), pad)
		if err != nil {
			failed = append(failed, i)
			continue
		}
		pubs, written = append(pubs, pub), append(written, i)
	}
	if err := d.pushes.PublishBatchAlone(ctx, pubs...); err != nil {
		if _, invalid := errors.AsType[*push.InvalidPushError](err); !invalid {
			d.log.WarnContext(ctx, "the batch was not written", slog.Any("error", err))
		}
		failed = append(failed, written...)
	}
	return publishAnswer{Published: len(items) - len(failed), Failed: failed}
}
