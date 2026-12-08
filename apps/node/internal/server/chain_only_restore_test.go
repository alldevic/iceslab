package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/chain"
	"github.com/icecompany-tech/iceslab/apps/node/internal/core"
	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
	"github.com/icecompany-tech/iceslab/apps/node/internal/payload"
)

// 25.7: a cascade exit (no inbound, chain only) whose bad block was rolled
// back, then an agent restart. The restore must adopt the chain that runs, so
// the panel's next push of the refused block is refused from the disk while the
// previous chain is supervised and reported running.
func TestAChainOnlyNodeRestartedAfterARollbackStillSupervisesThePreviousChain(t *testing.T) {
	a := newChainAgent(t)
	run := func(life context.Context) (*Server, *chain.Manager) {
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		m := chain.New(chain.Config{
			BinaryPath: a.bin, ConfigPath: filepath.Join(a.dir, "chain", "config.json"),
			Logger: logger, Lifetime: life, Survive: true,
			Launcher:  func() []string { return nil },
			AdoptPoll: 20 * time.Millisecond,
			// Only the good block's port ever listens.
			Listening: func(port int) bool { return port == 26000 },
			SettleFor: 50 * time.Millisecond,
		})
		xray := &recordingCore{fakeCore: fakeCore{name: "xray", engine: "xray", running: true}}
		s, err := New(Config{
			Logger: logger, Payload: &payload.Payload{}, Adapters: []core.CoreAdapter{xray},
			Chain: m, InboundsStorePath: filepath.Join(a.dir, "inbounds.json"),
		})
		if err != nil {
			t.Fatal(err)
		}
		return s, m
	}
	good := blockWithPort(26000, oldHandover, `{"log":{"level":"warn"},"outbounds":[{"type":"direct","tag":"direct"}]}`)
	bad := blockWithPort(27000, newHandover, `{"log":{"level":"error"},"outbounds":[{"type":"direct","tag":"direct"}]}`)
	bad.RollbackSec = 1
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
	if o := push(s1, good); o.failed != 0 {
		t.Fatalf("good push: %v", o.reasons)
	}
	if o := push(s1, bad); !o.chainRefused || o.chainRolledBack == nil {
		t.Fatalf("the bad block was not rolled back: %+v", o)
	}
	waitStarts(t, a, 3) // good, bad, good again
	pid := chainPid(t, a)
	starts := a.startCount()
	stop1()

	s2, m2 := run(context.Background())
	t.Cleanup(func() {
		_ = m2.Apply(context.Background(), nil)
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	})
	s2.restoreFromStore(context.Background())
	o := push(s2, bad)
	if !o.chainRefused || o.chainRolledBack == nil {
		t.Fatalf("the refused block was not refused with its rollback: %+v", o)
	}
	time.Sleep(200 * time.Millisecond)
	if n := a.startCount(); n != starts || chainPid(t, a) != pid {
		t.Fatalf("the refused push started something: %d starts (was %d), pid %d (was %d)", n, starts, chainPid(t, a), pid)
	}
	st := m2.Status()
	if st == nil || !st.Running || st.Error != "" {
		t.Fatalf("the previous chain is not reported running: %+v", st)
	}
	acc := m2.Accepted()
	if acc == nil || len(acc.Socks) != 1 || acc.Socks[0].Port != 26000 {
		b, _ := json.Marshal(acc)
		t.Fatalf("accepted is not the previous block: %s", b)
	}
	if st.RolledBack == nil {
		t.Fatalf("the rollback is not reported: %+v", st)
	}
}
