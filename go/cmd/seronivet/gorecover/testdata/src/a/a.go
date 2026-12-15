package a

import "golang.org/x/sync/errgroup"

func bad() {
	go func() { // want `goroutine lacks defer recover\(\)`
		_ = 1
	}()

	var g errgroup.Group
	g.Go(func() error { // want `errgroup\.Group\.Go callback lacks defer recover\(\)`
		return nil
	})

	go unsafeWorker() // want `goroutine lacks defer recover\(\)`
}

func unsafeWorker() {}

func safeWorker() {
	defer func() { _ = recover() }()
}

func recoverHelper() {
	_ = recover()
}

func good() {
	go func() {
		defer func() { _ = recover() }()
		_ = 1
	}()

	go func() {
		defer recoverHelper()
		_ = 1
	}()

	go safeWorker()

	var g errgroup.Group
	g.Go(func() error {
		defer func() { _ = recover() }()
		return nil
	})
}
