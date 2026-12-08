package main

import (
	"embed"
	"io/fs"
)

//go:embed all:frontend/dist
var embeddedAssets embed.FS

func frontendFS() fs.FS {
	sub, err := fs.Sub(embeddedAssets, "frontend/dist")
	if err != nil {
		return embeddedAssets
	}
	return sub
}
