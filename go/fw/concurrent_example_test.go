package fw_test

import (
	"context"
	"errors"
	"fmt"

	"golang.org/x/sync/errgroup"

	"seroni.logres.io/go/errlog"
)

// priceOf stands for a call that takes time: a query on its own connection, a request to another
// service.
func priceOf(_ context.Context, sku string) (int, error) {
	switch sku {
	case "":
		return 0, errors.New("no sku")
	case "BROKEN":
		panic("nil map write")
	}
	return 100 * len(sku), nil
}

// priceAll prices every sku, at most four at a time. This is the one way to do several things at
// once: an errgroup, written out. There is no helper for it, by ruling (design section 1.5).
func priceAll(ctx context.Context, skus []string) ([]int, error) {
	prices := make([]int, len(skus)) // a slot per piece of work, so no lock is needed

	g, ctx := errgroup.WithContext(ctx) // the first error cancels ctx for the rest
	g.SetLimit(4)                       // always a limit: every piece may hold a connection
	for i, sku := range skus {
		g.Go(func() (err error) {
			// A panic in a goroutine you start ends the whole process, not only this request,
			// unless it is recovered here.
			defer func() {
				if p := recover(); p != nil {
					err = fmt.Errorf("pricing %q %w", sku, errlog.Recovered(p)) // keeps the stack for the log line
				}
			}()
			prices[i], err = priceOf(ctx, sku)
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	return prices, nil
}

func Example_severalThingsAtOnce() {
	ctx := context.Background()

	prices, err := priceAll(ctx, []string{"A-1", "B-22", "C-333"})
	fmt.Println(prices, err)

	_, err = priceAll(ctx, []string{"A-1", "BROKEN"})
	fmt.Println(err)
	// Output:
	// [300 400 500] <nil>
	// pricing "BROKEN" panicked: nil map write
}
