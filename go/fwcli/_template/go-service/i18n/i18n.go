// Package i18n holds the service's messages: one catalog per language (en.json), layered over the
// UI kit's, so a second language is a second file and not a rewrite of the pages.
package i18n

import (
	"embed"
	"fmt"
	"strings"

	"seroni.logres.io/go/ui/i18n"
)

//go:embed *.json
var catalogs embed.FS

// Bundle is the kit's messages with the service's on top.
func Bundle() (*i18n.Bundle, error) {
	entries, err := catalogs.ReadDir(".")
	if err != nil {
		return nil, err
	}
	layer := i18n.Layer{}
	for _, e := range entries {
		data, err := catalogs.ReadFile(e.Name())
		if err != nil {
			return nil, err
		}
		c, err := i18n.ParseCatalog(data)
		if err != nil {
			return nil, fmt.Errorf("i18n/%s: %w", e.Name(), err)
		}
		layer[i18n.NormalizeTag(strings.TrimSuffix(e.Name(), ".json"))] = c
	}
	return i18n.Kit().With(layer), nil
}
