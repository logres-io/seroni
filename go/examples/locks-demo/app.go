package main

import "seroni.logres.io/go/fw"

func newApp(opts ...fw.Option) *fw.App { return fw.New("locks-demo", opts...) }
