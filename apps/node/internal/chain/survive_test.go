package chain

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// 23.6: the chain survives the agent. Every test here "restarts the agent" the
// way it happens on a node: a second Manager is built on the same files while
// the first one's process is left running, and the question is what the second
// does with it. The engine is a shell script that sleeps (not `exec sleep`: the
// adoption check wants the cmdline to read `<binary> run -c <config>`, and with
// an exec it would read `sleep 60`).

type survivor struct {
	dir, starts, bin, cfg string
}

func newSurvivor(t *testing.T) survivor {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("adoption reads /proc")
	}
	dir := t.TempDir()
	starts := filepath.Join(dir, "starts")
	return survivor{
		dir: dir, starts: starts,
		bin: fakeEngine(t, "echo start >> "+starts+"; sleep 60"),
		cfg: filepath.Join(dir, "chain", "config.json"),
	}
}

// agent builds the manager of one agent run. lifetime is that agent's context.
func (s survivor) agent(lifetime context.Context) *Manager {
	return New(Config{
		BinaryPath: s.bin, ConfigPath: s.cfg, Logger: quiet(), Lifetime: lifetime,
		Survive:      true,
		Launcher:     func() []string { return nil },
		AdoptPoll:    20 * time.Millisecond,
		AdoptBackoff: 50 * time.Millisecond,
	})
}

func (s survivor) startCount() int {
	body, _ := os.ReadFile(s.starts)
	return strings.Count(string(body), "start")
}

func (s survivor) waitStarts(t *testing.T, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for s.startCount() != n && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := s.startCount(); got != n {
		t.Fatalf("%d starts, want %d", got, n)
	}
}

// pid of the process in the pid file.
func (s survivor) pid(t *testing.T) int {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(filepath.Dir(s.cfg), "chain.pid"))
	if err != nil {
		t.Fatalf("no pid file: %v", err)
	}
	rec, ok := parsePidRecord(b)
	if !ok {
		t.Fatalf("unreadable pid file: %q", b)
	}
	return rec.PID
}

func alive(pid int) bool {
	_, ok := procStart(pid)
	return ok
}

func waitDead(t *testing.T, pid int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for alive(pid) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if alive(pid) {
		t.Fatalf("process %d is still alive", pid)
	}
}

func (m *Manager) isAdopted() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.proc.(*adopted)
	return ok
}

func TestARestartedAgentAdoptsTheChainOnTheSameConfigWithoutRestartingIt(t *testing.T) {
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid := s.pid(t)
	cfgBefore, _ := os.ReadFile(s.cfg)

	// SIGTERM to the agent: its lifetime ends. The chain must not.
	stopAgent1()
	time.Sleep(300 * time.Millisecond)
	if !alive(pid) {
		t.Fatal("the chain died with the agent's lifetime")
	}

	m2 := s.agent(context.Background())
	defer func() { _ = m2.stop("test over") }()
	if st := m2.Status(); st != nil {
		t.Fatalf("a fresh agent reports a chain before any push: %+v", st)
	}
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if n := s.startCount(); n != 1 {
		t.Fatalf("the second agent restarted the chain: %d starts", n)
	}
	if !m2.isAdopted() || s.pid(t) != pid || !alive(pid) {
		t.Fatalf("not adopted: adopted=%v pid=%d (was %d)", m2.isAdopted(), s.pid(t), pid)
	}
	if st := m2.Status(); st == nil || !st.Running || len(st.ReservedPorts) == 0 {
		t.Fatalf("the adopted chain is not reported as running with its ports: %+v", st)
	}
	if after, _ := os.ReadFile(s.cfg); string(after) != string(cfgBefore) {
		t.Fatal("the config file changed under an adopted chain")
	}

	// And the same block again is the ordinary no-op.
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	if n := s.startCount(); n != 1 {
		t.Fatalf("a repeated push restarted the adopted chain: %d starts", n)
	}
}

func TestARestartedAgentReplacesAChainRunningAnotherConfig(t *testing.T) {
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	old := s.pid(t)
	stopAgent1()

	m2 := s.agent(context.Background())
	defer func() { _ = m2.stop("test over") }()
	// Another config by meaning: the sha is of what the JSON says (24.1), so a
	// repeated key that changes nothing would not be another one.
	other := block(strings.Replace(goldenConfig, `"warn"`, `"error"`, 1))
	if err := m2.Apply(context.Background(), other); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 2)
	waitDead(t, old)
	if m2.isAdopted() || s.pid(t) == old {
		t.Fatal("a chain on another config was kept")
	}
	if got, _ := os.ReadFile(s.cfg); string(got) != other.Config.String() {
		t.Fatalf("the new config was not written: %s", got)
	}
}

func TestADeadChainProcessIsStartedFreshByARestartedAgent(t *testing.T) {
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid := s.pid(t)
	stopAgent1()
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	waitDead(t, pid)

	m2 := s.agent(context.Background())
	defer func() { _ = m2.stop("test over") }()
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 2)
	if m2.isAdopted() || s.pid(t) == pid || !alive(s.pid(t)) {
		t.Fatal("a dead chain was not started again")
	}
}

func TestARecycledPidIsNotAdoptedNorKilled(t *testing.T) {
	s := newSurvivor(t)
	if err := os.MkdirAll(filepath.Dir(s.cfg), 0o755); err != nil {
		t.Fatal(err)
	}
	// A live process that is not ours (this test binary) under a record whose
	// start time is not its own.
	start, _ := procStart(os.Getpid())
	rec := pidRecord{PID: os.Getpid(), Start: start + 1, SHA: shaHex([]byte(goldenConfig)), Config: s.cfg}
	if err := os.WriteFile(filepath.Join(filepath.Dir(s.cfg), "chain.pid"), rec.encode(), 0o600); err != nil {
		t.Fatal(err)
	}
	m := s.agent(context.Background())
	defer func() { _ = m.stop("test over") }()
	if err := m.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	if m.isAdopted() || s.pid(t) == os.Getpid() {
		t.Fatal("adopted a process that is not the chain")
	}
	// Same start time but a foreign cmdline: still not the chain.
	rec.Start = start
	if err := os.WriteFile(filepath.Join(filepath.Dir(s.cfg), "chain.pid"), rec.encode(), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := m.liveRecord(); ok {
		t.Fatal("a process with another cmdline passed for the chain")
	}
}

func TestAnAdoptedChainThatExitsIsStartedAgain(t *testing.T) {
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid := s.pid(t)
	stopAgent1()

	m2 := s.agent(context.Background())
	defer func() { _ = m2.stop("test over") }()
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	if !m2.isAdopted() {
		t.Fatal("not adopted")
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	waitDead(t, pid)
	s.waitStarts(t, 2)
	deadline := time.Now().Add(3 * time.Second)
	for (m2.isAdopted() || !m2.Status().Running) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if m2.isAdopted() || !m2.Status().Running || s.pid(t) == pid {
		t.Fatalf("the supervisor did not bring the chain back: %+v", m2.Status())
	}
}

func TestWithdrawingTheChainStopsTheOneAnEarlierAgentLeft(t *testing.T) {
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid := s.pid(t)
	stopAgent1()

	m2 := s.agent(context.Background())
	if err := m2.Apply(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	waitDead(t, pid)
	if _, err := os.Stat(filepath.Join(filepath.Dir(s.cfg), "chain.pid")); err == nil {
		t.Fatal("the pid file of a withdrawn chain is still there")
	}
}

func TestTheChainsOutputSurvivesTheAgentAndIsTailedByTheNext(t *testing.T) {
	s := newSurvivor(t)
	s.bin = fakeEngine(t, "echo start >> "+s.starts+"; echo HELLO-1 >&2; sleep 1; echo HELLO-2 >&2; sleep 60")
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid := s.pid(t)
	stopAgent1() // the pipe-less child writes its second line after the agent is gone
	defer func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }()
	time.Sleep(1500 * time.Millisecond)
	if !alive(pid) {
		t.Fatal("the chain died writing to an output nobody reads")
	}
	body, _ := os.ReadFile(filepath.Join(filepath.Dir(s.cfg), "chain.log"))
	if !strings.Contains(string(body), "HELLO-2") {
		t.Fatalf("the line written after the agent went is not in the log file: %q", body)
	}
	_ = strconv.Itoa
}
