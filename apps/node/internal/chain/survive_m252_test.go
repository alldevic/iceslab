package chain

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// 25.2: decommission, chain.log size, a transient scope probe failure, a chain
// process with no pid file.

func TestDecommissionStopsTheChainAndRemovesItsRecords(t *testing.T) {
	s := newSurvivor(t)
	m := s.agent(context.Background())
	if err := m.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid := s.pid(t)
	refused := filepath.Join(filepath.Dir(s.cfg), "chain.refused")
	if err := os.WriteFile(refused, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	m.Decommission("the node was removed from the panel")

	waitDead(t, pid)
	for _, f := range []string{"chain.pid", "chain.refused"} {
		if _, err := os.Stat(filepath.Join(filepath.Dir(s.cfg), f)); err == nil {
			t.Errorf("%s is left after decommission", f)
		}
	}
	if m.Active() {
		t.Error("the chain is still in force")
	}
}

func TestDecommissionStopsAnAdoptedChain(t *testing.T) {
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	if err := s.agent(life1).Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	pid := s.pid(t)
	stopAgent1()
	m2 := s.agent(context.Background())
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	if !m2.isAdopted() {
		t.Fatal("not adopted")
	}
	m2.Decommission("gone")
	waitDead(t, pid)
}

func TestChainLogOverTheLimitIsCutToItsTailOnStart(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, "chain.log")
	big := bytes.Repeat([]byte("0123456789"), int(LogMaxBytes/10)+10)
	copy(big[len(big)-5:], "TAIL\n")
	if err := os.WriteFile(log, big, 0o600); err != nil {
		t.Fatal(err)
	}
	m := New(Config{ConfigPath: filepath.Join(dir, "config.json"), LogFile: log, Logger: quiet(), Survive: true})
	m.trimLog()
	b, _ := os.ReadFile(log)
	if int64(len(b)) != LogKeepBytes {
		t.Fatalf("log is %d bytes, want the %d tail", len(b), LogKeepBytes)
	}
	if !bytes.HasSuffix(b, []byte("TAIL\n")) {
		t.Fatal("the tail was not kept")
	}
	// Under the limit: untouched.
	small := []byte("small\n")
	_ = os.WriteFile(log, small, 0o600)
	m.trimLog()
	if b, _ := os.ReadFile(log); !bytes.Equal(b, small) {
		t.Fatal("a small log was changed")
	}
}

func TestChainLogIsTrimmedBeforeAFreshStartAndBeforeAdoption(t *testing.T) {
	s := newSurvivor(t)
	log := filepath.Join(filepath.Dir(s.cfg), "chain.log")
	if err := os.MkdirAll(filepath.Dir(s.cfg), 0o755); err != nil {
		t.Fatal(err)
	}
	fat := func() {
		if err := os.WriteFile(log, bytes.Repeat([]byte("x"), int(LogMaxBytes)+1), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	fat()
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(log); st.Size() > LogKeepBytes+1024 {
		t.Fatalf("fresh start left a %d byte log", st.Size())
	}
	stopAgent1()
	fat()
	m2 := s.agent(context.Background())
	defer m2.Decommission("test over")
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	if !m2.isAdopted() {
		t.Fatal("not adopted")
	}
	if st, _ := os.Stat(log); st.Size() > LogKeepBytes+1024 {
		t.Fatalf("adoption left a %d byte log", st.Size())
	}
}

func TestATransientScopeProbeFailureIsAskedAgainOnlyAfterFiveMinutes(t *testing.T) {
	if _, err := exec.LookPath("systemd-run"); err != nil {
		t.Skip("probeScope answers 'no systemd' for good without systemd-run")
	}
	if st, err := os.Stat("/run/systemd/system"); err != nil || !st.IsDir() {
		t.Skip("not booted by systemd")
	}
	var calls atomic.Int32
	clock := time.Now()
	m := New(Config{
		Now:        func() time.Time { return clock },
		BinaryPath: "x", ConfigPath: filepath.Join(t.TempDir(), "c.json"), Logger: quiet(), Survive: true,
		Run: func(context.Context, string, ...string) ([]byte, error) {
			if calls.Add(1) == 1 {
				return []byte("busy"), os.ErrDeadlineExceeded
			}
			return nil, nil
		},
	})
	if got := m.launcher(); got != nil {
		t.Fatalf("a failed probe gave a scope prefix %v", got)
	}
	clock = clock.Add(time.Minute)
	if got := m.launcher(); got != nil || calls.Load() != 1 {
		t.Fatalf("a spawn within 5 minutes probed again: %v, %d probes", got, calls.Load())
	}
	clock = clock.Add(5 * time.Minute)
	if got := m.launcher(); len(got) == 0 || got[0] != "systemd-run" {
		t.Fatalf("the second start was not asked again: %v (probe ran %d times)", got, calls.Load())
	}
	m.launcher()
	if calls.Load() != 2 {
		t.Fatalf("a good answer was not kept: %d probes", calls.Load())
	}
}

// A chain process nobody recorded (no pid file) holds the ports: the next start
// stops it. A process on another config path (a client core) is left alone.
func TestAChainProcessWithNoPidFileIsStoppedBeforeAFreshStart(t *testing.T) {
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	if err := s.agent(life1).Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	orphan := s.pid(t)
	stopAgent1()
	if err := os.Remove(filepath.Join(filepath.Dir(s.cfg), "chain.pid")); err != nil {
		t.Fatal(err)
	}

	// A look-alike on another config: a client core.
	other := filepath.Join(s.dir, "singbox-core.json")
	bystander := exec.Command(s.bin, "run", "-c", other)
	if err := bystander.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bystander.Process.Kill(); _, _ = bystander.Process.Wait() }()

	m2 := s.agent(context.Background())
	defer m2.Decommission("test over")
	if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	waitDead(t, orphan)
	if m2.isAdopted() {
		t.Error("a process with no record was adopted")
	}
	if !alive(bystander.Process.Pid) {
		t.Error("a process on another config path was killed")
	}
	s.waitStarts(t, 3) // the first chain, the bystander, the fresh chain
	if p := s.pid(t); p == orphan || !alive(p) {
		t.Fatalf("no fresh chain: pid %d", p)
	}
}

func TestIsChainProcMatchesOnlyTheExactArgv(t *testing.T) {
	s := newSurvivor(t)
	m := s.agent(context.Background())
	run := func(argv ...string) int {
		c := exec.Command(argv[0], argv[1:]...)
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Process.Kill(); _, _ = c.Process.Wait() })
		time.Sleep(100 * time.Millisecond)
		return c.Process.Pid
	}
	if !m.isChainProc(run(s.bin, "run", "-c", s.cfg)) {
		t.Error("the chain's own argv does not match")
	}
	if m.isChainProc(run(s.bin, "run", "-c", s.cfg+".other")) {
		t.Error("another config matched")
	}
	if m.isChainProc(run("sleep", "60", "run", "-c", s.cfg)) {
		t.Error("another binary matched")
	}
	if m.isChainProc(run("sleep", "60")) {
		t.Error("an unrelated process matched")
	}
}
