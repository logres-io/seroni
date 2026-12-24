package flagsredis_test

import (
	"context"
	"fmt"
	"os"
	"sync"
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

// Operators and a start-up sync write at one moment: nobody's change is lost.
func TestWritersAtTheSameMomentLoseNothing(t *testing.T) {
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
	prefix := "fw:test:race:" + time.Now().Format("20060102150405.000000") + ":"
	t.Cleanup(func() { _ = client.Del(context.Background(), prefix+"flags", prefix+"rev").Err() })

	flag := flags.Bool("redis.race", false)
	defs := []flags.Definition{flag.Definition()}
	store := flagsredis.NewStore(client, prefix, fw.SystemClock())
	if err := store.SyncDefinitions(ctx, defs); err != nil {
		t.Fatal(err)
	}
	const writers = 20
	var wg sync.WaitGroup
	for i := range writers {
		wg.Go(func() {
			in := flags.ClientOverrideInput{Value: true, SetValue: true}
			if _, err := store.SetClientOverride(ctx, fw.Context{}, flag.Key(), fmt.Sprintf("clt_%d", i), in); err != nil {
				t.Errorf("override %d: %v", i, err)
			}
		})
		if i%5 == 0 {
			wg.Go(func() {
				if err := store.SyncDefinitions(ctx, defs); err != nil {
					t.Errorf("sync: %v", err)
				}
			})
		}
	}
	wg.Wait()
	got, err := store.GetFlag(ctx, flag.Key())
	if err != nil || len(got.State.ClientOverrides) != writers || got.Version != writers+1 {
		t.Fatalf("%d overrides at version %d, %v; want %d at %d", len(got.State.ClientOverrides), got.Version, err, writers, writers+1)
	}
}

func TestEachApplicationHasItsOwnPrefix(t *testing.T) {
	if got := flagsredis.PrefixFor("orders"); got != "fw:flags:orders:" {
		t.Errorf("PrefixFor(orders) = %q", got)
	}
}
