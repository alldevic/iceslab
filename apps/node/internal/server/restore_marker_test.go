package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/chain"
	"github.com/icecompany-tech/iceslab/apps/node/internal/core"
	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
	"github.com/icecompany-tech/iceslab/apps/node/internal/payload"
)

func markerServer(t *testing.T, store, marker string, adapters ...core.CoreAdapter) *Server {
	t.Helper()
	s, err := New(Config{
		Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Payload:           &payload.Payload{},
		Adapters:          adapters,
		InboundsStorePath: store,
		RestoreMarkerPath: marker,
		AgentVersion:      "9.9.9",
	})
	if err != nil {
		t.Fatal(err)
	}
	s.startedAt = time.Date(2026, 12, 9, 10, 0, 0, 5, time.UTC)
	return s
}

func readMarker(t *testing.T, path string) (dto.RestoreMarker, map[string]any) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("no marker: %v", err)
	}
	var m dto.RestoreMarker
	var raw map[string]any
	if json.Unmarshal(b, &m) != nil || json.Unmarshal(b, &raw) != nil {
		t.Fatalf("marker is not JSON: %s", b)
	}
	return m, raw
}

func TestTheRestoreMarkerIsWrittenAfterTheRestoreWithTheCores(t *testing.T) {
	dir := t.TempDir()
	store := filepath.Join(dir, "inbounds.json")
	if err := os.WriteFile(store, []byte(storedPush), 0o600); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "run", "iceslab-node", "restore.json")
	xray := &recordingCore{fakeCore: fakeCore{name: "xray", engine: "xray", running: true}}
	s := markerServer(t, store, marker, xray)
	s.restoreAndMark(context.Background())

	m, raw := readMarker(t, marker)
	if m.AgentStartedAt != "2026-12-09T10:00:00.000000005Z" || m.Version != "9.9.9" || m.FinishedAt == "" {
		t.Fatalf("marker: %+v", m)
	}
	if len(m.Cores) != 1 || m.Cores[0].Name != "xray@xray" || !m.Cores[0].OK || m.Cores[0].Error != "" {
		t.Fatalf("cores: %+v", m.Cores)
	}
	if !m.Chain.OK || m.Chain.Adopted {
		t.Fatalf("chain: %+v", m.Chain)
	}
	if _, has := raw["cores"].([]any)[0].(map[string]any)["error"]; has {
		t.Fatal("error present for a core that is ok")
	}
	fi, _ := os.Stat(marker)
	di, _ := os.Stat(filepath.Dir(marker))
	if fi.Mode().Perm() != 0o644 || di.Mode().Perm() != 0o755 {
		t.Fatalf("modes: file %v dir %v", fi.Mode().Perm(), di.Mode().Perm())
	}
}

func TestTheRestoreMarkerSaysWhichCoreDidNotComeUp(t *testing.T) {
	dir := t.TempDir()
	store := filepath.Join(dir, "inbounds.json")
	if err := os.WriteFile(store, []byte(storedPush), 0o600); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "restore.json")
	bad := &fakeAdapter{name: "xray", engine: "xray", failOnApply: "port taken"}
	markerServer(t, store, marker, bad).restoreAndMark(context.Background())
	m, _ := readMarker(t, marker)
	if len(m.Cores) != 1 || m.Cores[0].OK || !strings.Contains(m.Cores[0].Error, "port taken") {
		t.Fatalf("cores: %+v", m.Cores)
	}
}

func TestTheRestoreMarkerIsWrittenWithoutAStoreAndReplacesAnOldOne(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "restore.json")
	if err := os.WriteFile(marker, []byte(`{"agentStartedAt":"old"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	xray := &recordingCore{fakeCore: fakeCore{name: "xray", engine: "xray", running: true}}
	markerServer(t, filepath.Join(dir, "absent.json"), marker, xray).restoreAndMark(context.Background())
	m, raw := readMarker(t, marker)
	if m.AgentStartedAt == "old" || len(m.Cores) != 0 || !m.Chain.OK {
		t.Fatalf("marker: %+v", m)
	}
	if _, ok := raw["cores"].([]any); !ok {
		t.Fatalf("cores is not an array: %v", raw["cores"])
	}
}

func TestNoMarkerIsWrittenWhenNoPathIsConfigured(t *testing.T) {
	dir := t.TempDir()
	markerServer(t, filepath.Join(dir, "absent.json"), "").restoreAndMark(context.Background())
	if ents, _ := os.ReadDir(dir); len(ents) != 0 {
		t.Fatalf("files: %v", ents)
	}
}

// The rollback reaches /healthz right after the restore, before any push.
func TestHealthzShowsTheRollbackRightAfterTheRestoreAndRetryLiftsTheRefusal(t *testing.T) {
	a := newChainAgent(t)
	good := blockWithPort(26000, oldHandover, `{"log":{"level":"warn"},"outbounds":[{"type":"direct","tag":"direct"}]}`)
	bad := blockWithPort(27000, newHandover, `{"log":{"level":"error"},"outbounds":[{"type":"direct","tag":"direct"}]}`)
	bad.RollbackSec = 1
	run := func(life context.Context) (*Server, *chain.Manager) {
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		m := chain.New(chain.Config{
			BinaryPath: a.bin, ConfigPath: filepath.Join(a.dir, "chain", "config.json"),
			Logger: logger, Lifetime: life, Survive: true,
			Launcher:  func() []string { return nil },
			AdoptPoll: 20 * time.Millisecond,
			Listening: func(port int) bool { return port == 26000 },
			SettleFor: 50 * time.Millisecond,
		})
		xray := &recordingCore{fakeCore: fakeCore{name: "xray", engine: "xray", running: true}}
		s, err := New(Config{
			Logger: logger, Payload: &payload.Payload{}, Adapters: []core.CoreAdapter{xray},
			Chain: m, InboundsStorePath: filepath.Join(a.dir, "inbounds.json"),
			RestoreMarkerPath: filepath.Join(a.dir, "restore.json"),
		})
		if err != nil {
			t.Fatal(err)
		}
		return s, m
	}
	push := func(s *Server, b *dto.NodeChain) pushOutcome {
		req := dto.ApplyInboundsRequest{Chain: b}
		o := s.applyPushOutcome(context.Background(), req)
		if _, _, err := s.persistAccepted(req, o); err != nil {
			t.Fatal(err)
		}
		return o
	}
	life1, stop1 := context.WithCancel(context.Background())
	s1, _ := run(life1)
	push(s1, good)
	if o := push(s1, bad); o.chainRolledBack == nil {
		t.Fatalf("no rollback: %+v", o)
	}
	waitStarts(t, a, 3)
	pid := chainPid(t, a)
	stop1()

	s2, m2 := run(context.Background())
	t.Cleanup(func() {
		_ = m2.Apply(context.Background(), nil)
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	})
	s2.restoreAndMark(context.Background())

	marker, _ := readMarker(t, filepath.Join(a.dir, "restore.json"))
	if !marker.Chain.OK || !marker.Chain.Adopted {
		t.Fatalf("marker chain: %+v", marker.Chain)
	}
	health := func() dto.ChainStatusDto {
		rr := httptest.NewRecorder()
		s2.routes().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/healthz", nil))
		var out dto.HealthcheckResponse
		if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil || out.Chain == nil {
			t.Fatalf("healthz: %v %s", err, rr.Body.String())
		}
		return *out.Chain
	}
	st := health()
	if st.RolledBack == nil || len(st.Refused) != 1 || st.Refused[0].At != st.RolledBack.At {
		t.Fatalf("chain in healthz right after the restore: %+v", st)
	}
	call := func(body string) *httptest.ResponseRecorder {
		rr := httptest.NewRecorder()
		s2.routes().ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/chain/retry", bytes.NewBufferString(body)))
		return rr
	}
	if rr := call(`{"key":"` + st.Refused[0].Key + `"}`); rr.Code != 200 || strings.TrimSpace(rr.Body.String()) != `{"ok":true,"cleared":1}` {
		t.Fatalf("retry: %d %s", rr.Code, rr.Body.String())
	}
	if st := health(); len(st.Refused) != 0 {
		t.Fatalf("refused after retry: %+v", st.Refused)
	}
	if rr := call(`{"key":"all"}`); rr.Code != 200 || !strings.Contains(rr.Body.String(), `"cleared":0`) {
		t.Fatalf("retry all again: %d %s", rr.Code, rr.Body.String())
	}
	if rr := call(`{}`); rr.Code != 400 {
		t.Fatalf("empty key: %d", rr.Code)
	}
	rr := httptest.NewRecorder()
	s2.routes().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/chain/retry", nil))
	if rr.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET: %d", rr.Code)
	}
}

func TestChainRetryOnAnAgentWithoutAChainIs404(t *testing.T) {
	s := markerServer(t, "", "")
	rr := httptest.NewRecorder()
	s.routes().ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/chain/retry", bytes.NewBufferString(`{"key":"all"}`)))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("%d", rr.Code)
	}
}
