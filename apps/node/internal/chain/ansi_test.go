package chain

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 25.7: sing-box colours its log lines; the escape codes must not reach a
// rollback reason or the reason the chain is not running.
func TestAnsiColourCodesAreStrippedFromTheReasonsAChainGives(t *testing.T) {
	const raw = "exit status 1; last stderr line: \x1b[31mFATAL\x1b[0m[0000] \x1b[1;33mstart service\x1b[0m: boom"
	if got := stripANSI(raw); got != "exit status 1; last stderr line: FATAL[0000] start service: boom" {
		t.Fatalf("stripANSI: %q", got)
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "sing-box")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nsleep 60\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	m := New(Config{
		BinaryPath: bin, ConfigPath: filepath.Join(dir, "chain", "config.json"),
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
			return []byte("\x1b[31mFATAL\x1b[0m decode config"), errors.New("exit status 1")
		},
	})
	t.Cleanup(func() { _ = m.Apply(context.Background(), nil) })
	if err := m.Apply(context.Background(), block(goldenConfig)); err == nil {
		t.Fatal("the check should refuse")
	}
	st := m.Status()
	if st == nil || strings.Contains(st.Error, "\x1b") || !strings.Contains(st.Error, "FATAL decode config") {
		t.Fatalf("status error: %+v", st)
	}
}
