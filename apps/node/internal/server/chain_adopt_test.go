package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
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

// 24.1: push -> the store -> a NEW agent -> restoreFromStore adopts the chain
// process the first one left, whatever bytes the store spells the config in.
// The panel's push carries the chain config as it was rendered (indented here,
// with characters json.MarshalIndent escapes); the store hands it back
// re-indented and escaped.

const adoptPush = `{
  "inbounds": [{"id":"i1","name":"reality","protocol":"xray","port":0,"config":{}}],
  "chain": {
    "engine": "singbox",
    "config": {
      "log": { "level": "warn" },
      "inbounds": [ { "type": "socks", "tag": "in<1>&x", "listen": "127.0.0.1", "listen_port": 26001 } ],
      "outbounds": [ { "type": "direct", "tag": "direct" } ]
    },
    "socks": [ { "tag": 1, "port": 26001 } ],
    "socksPassword": "chain-socks-fixture-password-0000"
  }
}`

type chainAgent struct {
	dir, starts, bin string
}

func newChainAgent(t *testing.T) chainAgent {
	t.Helper()
	dir := t.TempDir()
	starts := filepath.Join(dir, "starts")
	bin := filepath.Join(dir, "sing-box")
	script := "#!/bin/sh\ncase \"$1\" in\n  version) echo 'sing-box version 1.13.14' ;;\n  check) exit 0 ;;\n  run) echo start >> " +
		starts + "; sleep 60 ;;\nesac\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return chainAgent{dir: dir, starts: starts, bin: bin}
}

func (a chainAgent) startCount() int {
	b, _ := os.ReadFile(a.starts)
	return strings.Count(string(b), "start")
}

// run is one agent run: its own manager and server over the shared files.
func (a chainAgent) run(t *testing.T, lifetime context.Context) (*Server, *chain.Manager, *recordingCore) {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	m := chain.New(chain.Config{
		BinaryPath: a.bin,
		ConfigPath: filepath.Join(a.dir, "chain", "config.json"),
		Logger:     logger, Lifetime: lifetime, Survive: true,
		Launcher:  func() []string { return nil },
		AdoptPoll: 20 * time.Millisecond,
	})
	xray := &recordingCore{fakeCore: fakeCore{name: "xray", engine: "xray", running: true}}
	s, err := New(Config{
		Logger: logger, Payload: &payload.Payload{}, Adapters: []core.CoreAdapter{xray},
		Chain: m, InboundsStorePath: filepath.Join(a.dir, "inbounds.json"),
	})
	if err != nil {
		t.Fatal(err)
	}
	return s, m, xray
}

func chainPid(t *testing.T, a chainAgent) int {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(a.dir, "chain", "chain.pid"))
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(l, "pid="); ok {
			var n int
			for _, c := range v {
				n = n*10 + int(c-'0')
			}
			return n
		}
	}
	t.Fatalf("no pid in %q", b)
	return 0
}

func TestARestoreAfterAPushAdoptsTheChainWithoutRestartingIt(t *testing.T) {
	a := newChainAgent(t)
	life1, stop1 := context.WithCancel(context.Background())
	s1, _, _ := a.run(t, life1)
	var req dto.ApplyInboundsRequest
	if err := json.Unmarshal([]byte(adoptPush), &req); err != nil {
		t.Fatal(err)
	}
	o := s1.applyPushOutcome(context.Background(), req)
	if o.failed != 0 {
		t.Fatalf("the push failed: %v", o.reasons)
	}
	if _, _, err := s1.persistAccepted(req, o); err != nil {
		t.Fatal(err)
	}
	stored, _ := os.ReadFile(filepath.Join(a.dir, "inbounds.json"))
	if !strings.Contains(string(stored), `\`+`u003c`) {
		t.Fatalf("the store did not respell the config, the test proves nothing: %s", stored)
	}
	waitStarts(t, a, 1)
	pid := chainPid(t, a)
	stop1() // the agent goes; the chain stays

	s2, m2, xray := a.run(t, context.Background())
	s2.restoreFromStore(context.Background())
	t.Cleanup(func() { _ = m2.Apply(context.Background(), nil) })
	time.Sleep(200 * time.Millisecond)
	if len(xray.appliedPorts) != 1 {
		t.Fatalf("the restore did not run: %v", xray.appliedPorts)
	}
	if n := a.startCount(); n != 1 || chainPid(t, a) != pid {
		t.Fatalf("the chain was restarted by the restore: %d starts, pid %d (was %d)", n, chainPid(t, a), pid)
	}
	if st := m2.Status(); st == nil || !st.Running {
		t.Fatalf("the adopted chain is not running: %+v", st)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

// A node with no inbound of its own (a cascade exit): restoreFromStore takes
// up the chain block alone (25.7), a live process is adopted without a restart,
// and the panel's first push finds it running.
func TestTheRestoreAfterARestartAdoptsTheChainOfANodeWithoutInbounds(t *testing.T) {
	a := newChainAgent(t)
	life1, stop1 := context.WithCancel(context.Background())
	s1, _, _ := a.run(t, life1)
	var req dto.ApplyInboundsRequest
	if err := json.Unmarshal([]byte(adoptPush), &req); err != nil {
		t.Fatal(err)
	}
	req.Inbounds = nil
	o := s1.applyPushOutcome(context.Background(), req)
	if o.failed != 0 {
		t.Fatalf("the push failed: %v", o.reasons)
	}
	if _, _, err := s1.persistAccepted(req, o); err != nil {
		t.Fatal(err)
	}
	waitStarts(t, a, 1)
	pid := chainPid(t, a)
	stop1()

	s2, m2, _ := a.run(t, context.Background())
	s2.restoreFromStore(context.Background())
	t.Cleanup(func() { _ = m2.Apply(context.Background(), nil) })
	if n := a.startCount(); n != 1 {
		t.Fatalf("the restore started the chain of an inbound-less node: %d starts", n)
	}
	if st := m2.Status(); st == nil || !st.Running || chainPid(t, a) != pid {
		t.Fatalf("the restore did not adopt the chain of an inbound-less node: %+v", st)
	}
	// The panel's push, the same chain in the spelling the panel renders.
	var again dto.ApplyInboundsRequest
	if err := json.Unmarshal([]byte(adoptPush), &again); err != nil {
		t.Fatal(err)
	}
	again.Inbounds = nil
	if o := s2.applyPushOutcome(context.Background(), again); o.failed != 0 {
		t.Fatalf("the push failed: %v", o.reasons)
	}
	time.Sleep(200 * time.Millisecond)
	if n := a.startCount(); n != 1 || chainPid(t, a) != pid {
		t.Fatalf("the first push restarted the chain: %d starts, pid %d (was %d)", n, chainPid(t, a), pid)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	_ = m2
}

func waitStarts(t *testing.T, a chainAgent, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for a.startCount() != n && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := a.startCount(); got != n {
		t.Fatalf("%d starts, want %d", got, n)
	}
}
