package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/chain"
	"github.com/icecompany-tech/iceslab/apps/node/internal/core"
	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
	"github.com/icecompany-tech/iceslab/apps/node/internal/payload"
)

// 25.1: the 500 ADAPTER_FAILED body of /applyInbounds says what became of the
// chain block, additive to error and message.

func rollingChain(t *testing.T) *chain.Manager {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "sing-box")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nsleep 60\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	m := chain.New(chain.Config{
		BinaryPath: bin,
		ConfigPath: filepath.Join(dir, "chain", "config.json"),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		Run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
			if len(args) > 0 && args[0] == "version" {
				return []byte("sing-box version 1.13.14\n"), nil
			}
			return nil, nil
		},
		// Only the old block's port ever listens.
		Listening: func(port int) bool { return port == 26000 },
		SettleFor: 50 * time.Millisecond,
	})
	t.Cleanup(func() { _ = m.Apply(context.Background(), nil) })
	return m
}

func pushBody(t *testing.T, s *Server, b *dto.NodeChain) (int, map[string]any) {
	t.Helper()
	body, _ := json.Marshal(dto.ApplyInboundsRequest{Chain: b})
	rec := httptest.NewRecorder()
	s.handleApplyInbounds(rec, httptest.NewRequest(http.MethodPost, "/applyInbounds", strings.NewReader(string(body))))
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestTheFailedPushBodySaysTheChainBlockWasRefusedAndRolledBack(t *testing.T) {
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	s, err := New(Config{
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Payload: &payload.Payload{},
		Adapters: []core.CoreAdapter{xray}, Chain: rollingChain(t),
	})
	if err != nil {
		t.Fatal(err)
	}
	good := blockWithPort(26000, oldHandover, `{"log":{"level":"warn"},"outbounds":[{"type":"direct","tag":"direct"}]}`)
	bad := blockWithPort(27000, newHandover, `{"log":{"level":"error"},"outbounds":[{"type":"direct","tag":"direct"}]}`)
	bad.RollbackSec = 1

	if code, body := pushBody(t, s, good); code != http.StatusOK || body["chainRefused"] != nil {
		t.Fatalf("good push: %d %v", code, body)
	}
	for i := 0; i < 2; i++ { // the second time it is the block given up on
		code, body := pushBody(t, s, bad)
		if code != http.StatusInternalServerError || body["error"] != "ADAPTER_FAILED" || body["chainRefused"] != true {
			t.Fatalf("push %d: %d %v", i, code, body)
		}
		rb, _ := body["chainRolledBack"].(map[string]any)
		if rb == nil || rb["reason"] == "" || rb["at"] == "" {
			t.Fatalf("push %d: no chainRolledBack in %v", i, body)
		}
	}
}

// A block the engine's check refuses is refused but not rolled back.
func TestTheFailedPushBodyOfACheckRefusalHasNoRollback(t *testing.T) {
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	s, err := New(Config{
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Payload: &payload.Payload{},
		Adapters: []core.CoreAdapter{xray}, Chain: pickyChain(t),
	})
	if err != nil {
		t.Fatal(err)
	}
	code, body := pushBody(t, s, blockWithPort(27000, newHandover, `{"refuse-me":true}`))
	if code != http.StatusInternalServerError || body["chainRefused"] != true {
		t.Fatalf("%d %v", code, body)
	}
	if _, ok := body["chainRolledBack"]; ok {
		t.Fatalf("a rollback that did not happen: %v", body)
	}
}
