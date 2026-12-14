package main

import "tarva.logres.io/go/fw"

func newApp(opts ...fw.Option) *fw.App { return fw.New("locks-demo", opts...) }
