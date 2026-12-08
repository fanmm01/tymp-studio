CC ?= gcc
CFLAGS := -std=c99 -O2 -Icore -Wall -Wextra -Wno-stringop-truncation
EXT :=
ifeq ($(OS),Windows_NT)
  EXT := .exe
endif

CORE_BINS := core/tymp2musicxml$(EXT) core/musicxml2tymp$(EXT) core/newfileMaker_full0_1$(EXT) core/tympTools$(EXT) core/tymp2svp$(EXT)

.PHONY: all core frontend server server-lite server-lite-linux desktop test clean

all: core frontend server

core:
	$(CC) $(CFLAGS) core/tympUtils.c core/tymp2musicXML.c -o core/tymp2musicxml$(EXT) -lm
	$(CC) $(CFLAGS) core/tympUtils.c core/musicxml2tymp.c -o core/musicxml2tymp$(EXT) -lm
	$(CC) $(CFLAGS) core/newfileMaker_full0_1.c -o core/newfileMaker_full0_1$(EXT)
	$(CC) $(CFLAGS) core/tympTools.c -o core/tympTools$(EXT)
	$(CC) $(CFLAGS) -DTYMP_LIB_MODE core/tympUtils.c core/tymp2musicXML.c core/tymp2svp.c -o core/tymp2svp$(EXT) -lm

frontend:
	cd frontend && npm run build

server: frontend
	go build -tags server -o dist/tymp-studio-server$(EXT) .

server-lite:
	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o dist/tymp-server$(EXT) ./cmd/tymp-server

server-lite-linux:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/tymp-server-linux-amd64 ./cmd/tymp-server
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o dist/tymp-server-linux-arm64 ./cmd/tymp-server

desktop: core
	wails build -clean -o tymp-studio$(EXT)

test: core
	go test ./internal/... ./cmd/... -count=1
	cd frontend && npx vitest run

clean:
	rm -rf dist/* $(CORE_BINS) frontend/dist
