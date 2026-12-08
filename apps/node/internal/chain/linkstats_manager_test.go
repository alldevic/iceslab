package chain

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const failLine = `+0700 2026-12-08 11:50:45 ERROR [1 2ms] connection: open connection to example.com:80 using outbound/socks[leg-d1-0]: dial tcp 127.0.0.1:1: connect: connection refused`

func linksOf(m *Manager, tag string) int {
	st := m.Status()
	if st == nil {
		return -1
	}
	for _, l := range st.Links {
		if l.Tag == tag {
			return l.FailedDials2m
		}
	}
	return 0
}

func TestStatusCarriesLinksOnlyWithAChain(t *testing.T) {
	m, _ := newTestManager(t, func() ([]byte, error) { return nil, nil })
	m.stats.observe(failLine)
	if m.Status() != nil {
		t.Fatal("no chain, no chain block, so no links either")
	}
}

// 23.6: a chain left running by an earlier agent is adopted, and its log keeps
// feeding the counters of the NEW agent; a chain this agent started feeds them
// through the subprocess hook.
func TestFailedDialsAreCountedForAStartedChainAndForAnAdoptedOne(t *testing.T) {
	dir := t.TempDir()
	// The engine writes one failed-dial line every 50 ms.
	bin := fakeEngine(t, "echo start >> "+filepath.Join(dir, "starts")+"; while :; do echo '"+failLine+"'; sleep 0.05; done")
	s := survivor{dir: dir, starts: filepath.Join(dir, "starts"), bin: bin, cfg: filepath.Join(dir, "chain", "config.json")}

	life1, stop1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "agent 1 counts the dials of the process it started", func() bool { return linksOf(m1, "leg-d1-0") >= 3 })
	pid := s.pid(t)

	stop1() // the agent restarts, the chain does not
	life2, stop2 := context.WithCancel(context.Background())
	defer stop2()
	m2 := s.agent(life2)
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	if !m2.isAdopted() || s.pid(t) != pid {
		t.Fatal("the chain was not adopted")
	}
	waitUntil(t, "agent 2 counts the dials of the adopted process", func() bool { return linksOf(m2, "leg-d1-0") >= 3 })
	if err := m2.Apply(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	waitDead(t, pid)
	_ = os.Remove(s.cfg)
}

func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !cond() {
		t.Fatalf("timed out: %s", what)
	}
}
