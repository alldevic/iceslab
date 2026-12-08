package chain

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

// 24.1, part one: a restarted agent adopts the chain whatever the bytes its
// store hands the config back in.

// storedSpelling is what the agent's store gives a config back as: re-indented
// by json.MarshalIndent, `<` `>` `&` escaped.
func storedSpelling(t *testing.T, raw string) string {
	t.Helper()
	b, err := json.MarshalIndent(struct {
		C json.RawMessage `json:"c"`
	}{json.RawMessage(raw)}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	var back struct {
		C json.RawMessage `json:"c"`
	}
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	return string(back.C)
}

const htmlConfig = `{"log":{"level":"warn"},"inbounds":[{"type":"socks","tag":"in<1>&x","listen":"127.0.0.1","listen_port":26001}],"outbounds":[{"type":"direct","tag":"direct"}]}`

func TestARestartedAgentAdoptsTheChainWhenTheStoreSpelledTheConfigAnotherWay(t *testing.T) {
	stored := storedSpelling(t, htmlConfig)
	if stored == htmlConfig || !strings.Contains(stored, `\u003c`) {
		t.Fatalf("the fixture does not differ in bytes: %s", stored)
	}
	s := newSurvivor(t)
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := s.agent(life1)
	// The first push: the panel's bytes verbatim.
	if err := m1.Apply(context.Background(), block(htmlConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid := s.pid(t)
	stopAgent1()

	// The restart: restoreFromStore pushes what the store holds.
	m2 := s.agent(context.Background())
	defer func() { _ = m2.stop("test over") }()
	if err := m2.Apply(context.Background(), block(stored)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if n := s.startCount(); n != 1 || !m2.isAdopted() || s.pid(t) != pid || !alive(pid) {
		t.Fatalf("the chain was restarted: starts=%d adopted=%v pid=%d (was %d)", n, m2.isAdopted(), s.pid(t), pid)
	}
}

func TestAChainAnOlderAgentStartedIsAdoptedOnItsRawOrCompactedSha(t *testing.T) {
	for name, spell := range map[string]func(string) string{
		"raw":       func(c string) string { return c },
		"compacted": func(c string) string { return strings.Join(strings.Fields(c), "") },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSurvivor(t)
			life1, stopAgent1 := context.WithCancel(context.Background())
			m1 := s.agent(life1)
			if err := m1.Apply(context.Background(), block(goldenConfig)); err != nil {
				t.Fatal(err)
			}
			s.waitStarts(t, 1)
			pid := s.pid(t)
			stopAgent1()
			// The record as the 23.6 agent wrote it: the sha of the bytes.
			rec := pidRecord{PID: pid, SHA: shaHex([]byte(spell(goldenConfig))), Config: s.cfg}
			rec.Start, _ = procStart(pid)
			if err := os.WriteFile(filepath.Join(filepath.Dir(s.cfg), "chain.pid"), rec.encode(), 0o600); err != nil {
				t.Fatal(err)
			}
			if name == "compacted" {
				// Its file held the compacted bytes too.
				if err := os.WriteFile(s.cfg, []byte(spell(goldenConfig)), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			m2 := s.agent(context.Background())
			defer func() { _ = m2.stop("test over") }()
			if err := m2.Apply(context.Background(), block(goldenConfig)); err != nil {
				t.Fatal(err)
			}
			time.Sleep(200 * time.Millisecond)
			if n := s.startCount(); n != 1 || !m2.isAdopted() || !alive(pid) {
				t.Fatalf("not adopted: starts=%d adopted=%v", n, m2.isAdopted())
			}
		})
	}
}

// A chain that runs another config, even by one value, is still not adopted.
func TestACanonicalShaStillTellsAnotherConfigApart(t *testing.T) {
	if canonSHA([]byte(`{"a":1,"b":"<"}`)) != canonSHA([]byte("{ \"b\": \"\\u003c\",\n \"a\": 1 }")) {
		t.Error("one meaning, two shas")
	}
	for _, other := range []string{`{"a":2,"b":"<"}`, `{"a":1,"b":"<","c":[]}`, `{"a":1.0,"b":"<"}`} {
		if canonSHA([]byte(`{"a":1,"b":"<"}`)) == canonSHA([]byte(other)) {
			t.Errorf("%s has the sha of another config", other)
		}
	}
}

// 24.1, part two: the rollback. Engine: dies at once on a config that names BAD
// (as a bind failure does), else sleeps.

func rollbackAgent(t *testing.T, bin, cfg string, listening func(int) bool) *Manager {
	t.Helper()
	m := New(Config{
		BinaryPath: bin, ConfigPath: cfg, Logger: quiet(),
		Listening: listening, SettleFor: 100 * time.Millisecond,
	})
	t.Cleanup(func() { _ = m.stop("test over") })
	return m
}

func badEngine(t *testing.T) (bin, starts string) {
	t.Helper()
	dir := t.TempDir()
	starts = filepath.Join(dir, "starts")
	bin = fakeEngine(t, `echo "$3" >> `+starts+`; if grep -q BAD "$3"; then echo "FATAL start service: listen tcp 127.0.0.1:1: bind: address already in use" >&2; exit 1; fi; exec sleep 60`)
	return bin, starts
}

func startsOf(starts string) int {
	b, _ := os.ReadFile(starts)
	return strings.Count(string(b), "\n")
}

func TestANewConfigThatDiesAtStartIsRolledBackToThePreviousOne(t *testing.T) {
	bin, starts := badEngine(t)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	ctx := context.Background()
	good := block(goldenConfig)
	if err := m.Apply(ctx, good); err != nil {
		t.Fatal(err)
	}
	bad := block(strings.Replace(goldenConfig, `"warn"`, `"warn", "x": "BAD"`, 1))
	bad.RollbackSec = 5

	err := m.Apply(ctx, bad)
	if err == nil || !strings.Contains(err.Error(), "previous one is back") {
		t.Fatalf("the failed block was not reported as rolled back: %v", err)
	}
	st := m.Status()
	if !st.Running || st.RolledBack == nil || !strings.Contains(st.RolledBack.Reason, "exited") || st.RolledBack.At == "" {
		t.Fatalf("status after the rollback: %+v", st)
	}
	if got, _ := os.ReadFile(cfg); string(got) != goldenConfig {
		t.Fatalf("the previous config is not on disk: %s", got)
	}
	if a := m.Accepted(); a == nil || string(a.Config) != goldenConfig {
		t.Fatalf("accepted is not the previous block: %+v", a)
	}
	// good, bad, the supervisor's restart of bad (one exit is let pass, 25.1),
	// good again (the shell may not have written its line yet)
	waitFor(t, "the previous config started again", func() bool { return startsOf(starts) >= 4 })
	if n := startsOf(starts); n != 4 {
		t.Fatalf("%d starts, want 4", n)
	}

	// The same bad block again: refused at once, nothing is started.
	if err := m.Apply(ctx, bad); err == nil || !strings.Contains(err.Error(), "not tried again") {
		t.Fatalf("a repeated bad block: %v", err)
	}
	if n := startsOf(starts); n != 4 {
		t.Fatalf("the repeated bad block started the engine: %d starts", n)
	}
	// Even through a rewrite of its whitespace.
	spaced := *bad
	spaced.Config = json.RawMessage(strings.ReplaceAll(string(bad.Config), ",", ",\n"))
	if err := m.Apply(ctx, &spaced); err == nil || startsOf(starts) != 4 {
		t.Fatalf("the respelled bad block was tried: %v, %d starts", err, startsOf(starts))
	}

	// A changed block is tried; the one that comes up clears the rollback.
	fixed := block(strings.Replace(goldenConfig, `"warn"`, `"error"`, 1))
	if err := m.Apply(ctx, fixed); err != nil {
		t.Fatalf("a changed block: %v", err)
	}
	if st := m.Status(); !st.Running || st.RolledBack != nil {
		t.Fatalf("status after a good block: %+v", st)
	}
}

func TestANewConfigWhosePortsStayClosedIsRolledBackAtTheDeadline(t *testing.T) {
	dir := t.TempDir()
	bin := fakeEngine(t, `exec sleep 60`)
	cfg := filepath.Join(dir, "chain", "config.json")
	var pmu sync.Mutex
	badPorts := map[int]bool{}
	m := rollbackAgent(t, bin, cfg, func(p int) bool { pmu.Lock(); defer pmu.Unlock(); return !badPorts[p] })
	ctx := context.Background()
	if err := m.Apply(ctx, block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	next := block(strings.Replace(goldenConfig, `"warn"`, `"error"`, 1))
	next.Socks = []dto.ChainSocks{{Tag: 1, Port: 26001}, {Tag: 2, Port: 26002}}
	next.RollbackSec = 1
	pmu.Lock()
	badPorts[26002] = true
	pmu.Unlock()
	t0 := time.Now()
	err := m.Apply(ctx, next)
	if err == nil || time.Since(t0) < time.Second {
		t.Fatalf("rolled back after %s: %v", time.Since(t0), err)
	}
	if st := m.Status(); !st.Running || st.RolledBack == nil || !strings.Contains(st.RolledBack.Reason, "not listening") {
		t.Fatalf("status: %+v", st)
	}
	if ports := m.ReservedPorts(); len(ports) != 2 {
		t.Fatalf("the ports are not the previous block's: %+v", ports)
	}
}

func TestWithoutAPreviousConfigNothingIsRolledBack(t *testing.T) {
	bin, _ := badEngine(t)
	m := rollbackAgent(t, bin, filepath.Join(t.TempDir(), "chain", "config.json"), func(int) bool { return true })
	bad := block(strings.Replace(goldenConfig, `"warn"`, `"warn", "x": "BAD"`, 1))
	bad.RollbackSec = 5
	if err := m.Apply(context.Background(), bad); err != nil {
		t.Fatalf("the first block was refused: %v", err)
	}
	if st := m.Status(); st == nil || st.RolledBack != nil {
		t.Fatalf("status: %+v", st)
	}
}

func TestTheRollbackWindowDefaultsAndIsBounded(t *testing.T) {
	for in, want := range map[int]time.Duration{0: 45 * time.Second, -3: 45 * time.Second, 4: 4 * time.Second, 9999: 120 * time.Second} {
		if got := rollbackWindow(&dto.NodeChain{RollbackSec: in}); got != want {
			t.Errorf("rollbackSec %d: %s, want %s", in, got, want)
		}
	}
}

// The real engine: a config whose second inbound takes a port somebody holds.
// `sing-box check` passes it; `run` does not.
func TestTheRealEngineBindFailureIsRolledBack(t *testing.T) {
	bin := singBoxBin(t)
	good, other, taken := freePort(t), freePort(t), freePort(t)
	hold, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", taken))
	if err != nil {
		t.Fatal(err)
	}
	defer hold.Close()
	cfgOf := func(second int) string {
		return fmt.Sprintf(`{"log":{"level":"warn"},"inbounds":[
		 {"type":"socks","tag":"in-a","listen":"127.0.0.1","listen_port":%d},
		 {"type":"socks","tag":"in-b","listen":"127.0.0.1","listen_port":%d}],
		 "outbounds":[{"type":"direct","tag":"direct"}]}`, good, second)
	}
	blk := func(second int) *dto.NodeChain {
		b := block(cfgOf(second))
		b.Socks = []dto.ChainSocks{{Tag: 1, Port: good}}
		b.RollbackSec = 10
		return b
	}
	m := New(Config{
		BinaryPath: bin, ConfigPath: filepath.Join(t.TempDir(), "chain", "config.json"),
		Logger: quiet(), Listening: DialListening, SettleFor: 500 * time.Millisecond,
	})
	defer func() { _ = m.stop("test over") }()
	ctx := context.Background()
	if err := m.Apply(ctx, blk(other)); err != nil {
		t.Fatalf("the good config: %v", err)
	}
	t0 := time.Now()
	err = m.Apply(ctx, blk(taken))
	if err == nil || !strings.Contains(err.Error(), "previous one is back") {
		t.Fatalf("bind failure: %v", err)
	}
	if d := time.Since(t0); d > 8*time.Second {
		t.Errorf("took %s, the death should be seen in well under the window", d)
	}
	waitFor(t, "the previous chain listening again", func() bool { return DialListening(good) && DialListening(other) })
	st := m.Status()
	if !st.Running || st.RolledBack == nil {
		t.Fatalf("status: %+v", st)
	}
	t.Logf("rolled back: %s", st.RolledBack.Reason)
}

// 25.1: one exit of the new process in the window is the supervisor's business.
func TestAProcessThatExitsOnceAtStartKeepsTheNewConfigAndIsNotRolledBack(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "died-once")
	starts := filepath.Join(dir, "starts")
	bin := fakeEngine(t, `echo "$3" >> `+starts+`; if grep -q FLAKY "$3" && [ ! -f `+marker+` ]; then touch `+marker+`; echo "FATAL start service: transient" >&2; exit 1; fi; exec sleep 60`)
	cfg := filepath.Join(dir, "chain", "config.json")
	m := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	ctx := context.Background()
	if err := m.Apply(ctx, block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	next := block(strings.Replace(goldenConfig, `"warn"`, `"warn", "x": "FLAKY"`, 1))
	next.RollbackSec = 20
	if err := m.Apply(ctx, next); err != nil {
		t.Fatalf("a start that failed once was rolled back: %v", err)
	}
	if st := m.Status(); !st.Running || st.RolledBack != nil {
		t.Fatalf("status: %+v", st)
	}
	if got, _ := os.ReadFile(cfg); !strings.Contains(string(got), "FLAKY") {
		t.Fatalf("the new config is not on disk: %s", got)
	}
	if a := m.Accepted(); a == nil || !strings.Contains(string(a.Config), "FLAKY") {
		t.Fatalf("accepted: %+v", a)
	}
	if _, err := os.Stat(filepath.Join(dir, "chain", "chain.refused")); err == nil {
		t.Fatal("a refused-block file for a block that came up")
	}
	// good, flaky (died), flaky again (lives)
	if n := startsOf(starts); n != 3 {
		t.Fatalf("%d starts, want 3", n)
	}
}

// The second exit in the window is the verdict (the engine that always dies is
// covered by TestANewConfigThatDiesAtStartIsRolledBackToThePreviousOne).

// 25.1: the refused block is on disk beside chain.pid, keyed by processPart,
// and an agent restart does not try it again.
func TestARefusedBlockSurvivesAnAgentRestartAndIsNotTriedAgain(t *testing.T) {
	bin, starts := badEngine(t)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	refusedFile := filepath.Join(filepath.Dir(cfg), "chain.refused")
	m1 := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	ctx := context.Background()
	good := block(goldenConfig)
	if err := m1.Apply(ctx, good); err != nil {
		t.Fatal(err)
	}
	bad := block(strings.Replace(goldenConfig, `"warn"`, `"warn", "x": "BAD"`, 1))
	bad.RollbackSec = 10
	err := m1.Apply(ctx, bad)
	if rb := RolledBack(err); rb == nil || rb.Reason == "" || rb.At == "" {
		t.Fatalf("the rollback is not in the error: %v", err)
	}
	if _, serr := os.Stat(refusedFile); serr != nil {
		t.Fatalf("no refused-block file: %v", serr)
	}
	waitFor(t, "the previous config started again", func() bool { return startsOf(starts) >= 4 })
	before := startsOf(starts)

	// The agent restarts: a new Manager over the same files (the old one is
	// left to the test cleanup, its process still holds nothing we need).
	m2 := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	// The restore pushes what the agent had accepted: the previous block. It
	// is a different block from the refused one, but must not make it forgotten.
	if err := m2.Apply(ctx, good); err != nil {
		t.Fatal(err)
	}
	if _, serr := os.Stat(refusedFile); serr != nil {
		t.Fatalf("the restore of the previous block forgot the refused one: %v", serr)
	}
	// The panel's push of the bad block, with other failover settings and
	// rollbackSec (not the process's part): refused without a start.
	retuned := *bad
	retuned.RollbackSec = 30
	retuned.Failover = &dto.ChainFailover{ProbeURL: "http://x/", ProbeIntervalSec: 30, ProbeTimeoutMs: 3000}
	err = m2.Apply(ctx, &retuned)
	if rb := RolledBack(err); err == nil || rb == nil || !strings.Contains(err.Error(), "not tried again") {
		t.Fatalf("the refused block after an agent restart: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	// good started once more by m2 (a fresh process), the bad one never.
	if n := startsOf(starts); n > before+1 {
		t.Fatalf("the refused block was started after the restart: %d starts, %d before", n, before)
	}

	// A third block that comes up makes the refused one forgotten, file too.
	fixed := block(strings.Replace(goldenConfig, `"warn"`, `"error"`, 1))
	if err := m2.Apply(ctx, fixed); err != nil {
		t.Fatal(err)
	}
	if _, serr := os.Stat(refusedFile); serr == nil {
		t.Fatal("the refused-block file outlived a block that came up")
	}
}

// 25.1: with no earlier config (an agent restart's restore, the first push) the
// push does not wait for the chain: the user's cores are not held up.
func TestAFirstChainBlockDoesNotHoldThePushForTheChainWindow(t *testing.T) {
	bin := fakeEngine(t, `exec sleep 60`)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m := rollbackAgent(t, bin, cfg, func(int) bool { return false }) // never listens
	first := block(goldenConfig)
	first.RollbackSec = 30
	t0 := time.Now()
	if err := m.Apply(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("the first push waited %s for the chain", d)
	}
	// With an earlier config the same block is waited for (and rolled back).
	next := block(strings.Replace(goldenConfig, `"warn"`, `"error"`, 1))
	next.RollbackSec = 1
	t0 = time.Now()
	if err := m.Apply(context.Background(), next); err == nil || time.Since(t0) < time.Second {
		t.Fatalf("a changed block was not waited for: %v after %s", err, time.Since(t0))
	}
}

// 25.1: a config that is up stops waiting as soon as its ports listen for
// SettleFor, not at the end of the window.
func TestASoundConfigDoesNotWaitOutTheWindow(t *testing.T) {
	bin := fakeEngine(t, `exec sleep 60`)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	if err := m.Apply(context.Background(), block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	next := block(strings.Replace(goldenConfig, `"warn"`, `"error"`, 1))
	t0 := time.Now()
	if err := m.Apply(context.Background(), next); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > 3*time.Second { // default window 45 s
		t.Fatalf("a sound config waited %s", d)
	}
}

// A rollback puts the previous file back byte for byte, also when the agent
// adopted the chain from the store's respelling of it: the operator compares
// the file's sha before and after.
func TestARollbackAfterAdoptionPutsBackTheFileBytesNotTheStoresSpelling(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("adoption reads /proc")
	}
	// Not exec'd: an adopted process is recognised by its argv.
	bin := fakeEngine(t, `if grep -q BAD "$3"; then echo "FATAL start service: listen tcp 127.0.0.1:1: bind: address already in use" >&2; exit 1; fi; sleep 60`)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	mk := func(lifetime context.Context) *Manager {
		m := New(Config{
			BinaryPath: bin, ConfigPath: cfg, Logger: quiet(), Lifetime: lifetime,
			Survive: true, Launcher: func() []string { return nil },
			AdoptPoll: 20 * time.Millisecond, AdoptBackoff: 50 * time.Millisecond,
			Listening: func(int) bool { return true }, SettleFor: 100 * time.Millisecond,
		})
		t.Cleanup(func() { _ = m.stop("test over") })
		return m
	}
	stored := storedSpelling(t, htmlConfig)
	life1, stopAgent1 := context.WithCancel(context.Background())
	m1 := mk(life1)
	if err := m1.Apply(context.Background(), block(htmlConfig)); err != nil {
		t.Fatal(err)
	}
	original, _ := os.ReadFile(cfg)
	if string(original) != htmlConfig {
		t.Fatalf("fixture: %s", original)
	}
	stopAgent1()

	m2 := mk(context.Background())
	if err := m2.Apply(context.Background(), block(stored)); err != nil {
		t.Fatal(err)
	}
	if !m2.isAdopted() {
		t.Fatal("the chain was not adopted")
	}
	if got, _ := os.ReadFile(cfg); string(got) != string(original) {
		t.Fatalf("adoption rewrote the file: %s", got)
	}
	bad := block(strings.Replace(htmlConfig, `"warn"`, `"warn","x":"BAD"`, 1))
	bad.RollbackSec = 5
	err := m2.Apply(context.Background(), bad)
	if err == nil || !strings.Contains(err.Error(), "previous one is back") {
		t.Fatalf("not rolled back: %v", err)
	}
	if got, _ := os.ReadFile(cfg); string(got) != string(original) {
		t.Fatalf("the file after the rollback differs:\n got %s\nwant %s", got, original)
	}
}
