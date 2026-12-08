CC ?= gcc
CFLAGS := -std=c99 -O2 -Icore -Wall -Wextra -Wno-stringop-truncation
EXT :=
ifeq ($(OS),Windows_NT)
  EXT := .exe
endif

.PHONY: all core frontend server desktop test clean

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

desktop: core
	wails build -clean -o tymp-studio$(EXT)

test: core
	go test ./internal/... -count=1
	cd frontend && npx vitest run

clean:
	rm -rf dist/* core/*$(EXT) frontend/dist
