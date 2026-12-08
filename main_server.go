//go:build server

package main

import "os"

func main() {
	f := parseFlags()
	if handled, code := runSharedCLI(f); handled {
		os.Exit(code)
	}
	os.Exit(runHTTPServer(f))
}
