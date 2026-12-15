package flagsredis_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/flags/flagsredis"
	"seroni.logres.io/go/fw"
)

func TestRedisStoreIntegration(t *testing.T) {
	addr := os.Getenv("REDIS_ADDR")
	if addr == "" {
		addr = "127.0.0.1:6379"
	}
	client := redis.NewClient(&redis.Options{Addr: addr})
	t.Cleanup(func() { _ = client.Close() })

	ctx := t.Context()
	if err := client.Ping(ctx).Err(); err != nil {
		t.Skipf("redis not reachable at %s: %v", addr, err)
	}

	prefix := "fw:test:flags:" + time.Now().Format("20060102150405.000000") + ":"
	t.Cleanup(func() {
		_ = client.Del(context.Background(), prefix+"flags", prefix+"rev").Err()
	})

	flagA := flags.Bool("redis.test", false).Governance(flags.GovernanceClientManaged)
	store := flagsredis.NewStore(client, prefix, fw.SystemClock())
	if err := store.SyncDefinitions(ctx, []flags.Definition{flagA.Definition()}); err != nil {
		t.Fatalf("SyncDefinitions: %v", err)
	}

	ev, err := flags.New([]flags.Definition{flagA.Definition()}, store,
		flags.WithManager(store), flags.WithPollInterval(10*time.Minute))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := ev.Refresh(ctx); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	ev.Start(ctx)
	t.Cleanup(func() { _ = ev.Stop(context.Background()) })
	time.Sleep(100 * time.Millisecond)

	acme := fw.MustClientID("acme")
	opCtx := fw.ContextFor(fw.PlatformClient).WithPrincipal(fw.MustPrincipalID("prn_op")).WithTier(fw.TierAnchor)
	if _, err := store.SetClientOverride(ctx, opCtx, flagA.Key(), acme.String(), flags.ClientOverrideInput{
		Value: true, SetValue: true,
	}); err != nil {
		t.Fatalf("SetClientOverride: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if ev.Enabled(fw.ContextFor(acme), flagA) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !ev.Enabled(fw.ContextFor(acme), flagA) {
		t.Fatal("expected Pub/Sub invalidation within 2s")
	}
}
