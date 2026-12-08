package chain

// 24.2: the return to the primary without flapping, the live reconfiguration,
// the single-member group.

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

func newFoWith(t *testing.T, f *foClash, clk *fakeClock, set dto.ChainFailover, prev *failover) *failover {
	t.Helper()
	fo := newFailover(foConfig(strings.TrimPrefix(f.srv.URL, "http://")), &set, newDialRing(clk.now), clk.now, slog.Default(), prev)
	if fo == nil {
		t.Fatal("no controller")
	}
	fo.sleep = func(_ context.Context, d time.Duration) { clk.add(d) }
	return fo
}

func putsOf(f *foClash, to string) int {
	n := 0
	for _, p := range f.putList() {
		if p == to {
			n++
		}
	}
	return n
}

// An agent restarted while the primary is down: the chain came back on its
// `default` (the primary), and the agent has no history of it.
func TestARestartedAgentDuringAPrimaryOutageLeavesAtOnceAndDoesNotReturnEarly(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	f.set("p", false)
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)

	// The first probe round: the unconfirmed primary failed, was probed again
	// failoverUnconfirmedRetry (8 s, 26.1) later and failed again, the backup answered: the
	// group leaves the primary now, not a probe interval later.
	t0 := clk.now()
	if err := fo.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if d := clk.now().Sub(t0); d != failoverUnconfirmedRetry {
		t.Errorf("the second probe came %v after the first, want %v", d, failoverUnconfirmedRetry)
	}
	clk.add(30*time.Second - failoverUnconfirmedRetry)
	if got := f.putList(); len(got) != 1 || got[0] != "b" {
		t.Fatalf("puts after the two failed probes: %v", got)
	}
	if h := rowsByTag(fo)["p"].Health; h != "down" {
		t.Errorf("the primary with two failed probes and none good is %q, want down", h)
	}
	tick(t, fo, clk)
	tick(t, fo, clk)
	// The primary comes back. Three good probes alone are not enough; neither
	// is the returnAfterSec that the old code counted from the first judge.
	f.set("p", true)
	for i := 0; i < 5; i++ { // 5 good probes over 120 s
		tick(t, fo, clk)
		if putsOf(f, "p") != 0 {
			t.Fatalf("returned to the primary after %d good probes (%d s)", i+1, i*30)
		}
	}
	if h := rowsByTag(fo)["p"].Health; h != "up" {
		t.Errorf("health after good probes %q", h)
	}
	tick(t, fo, clk) // 180 s of good probes
	tick(t, fo, clk)
	if putsOf(f, "p") != 1 {
		t.Fatalf("not returned after 180 s of good probes: %v", f.putList())
	}
}

// returnAfterSec elapsed, but fewer than returnProbes good probes in a row.
func TestTheGroupWaitsForReturnProbesGoodProbesInARow(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	set := dto.ChainFailover{ReturnAfterSec: 30, ProbeURL: "http://probe.test/x", ProbeIntervalSec: 30, ProbeTimeoutMs: 3000, ReturnProbes: 4}
	fo := newFoWith(t, f, clk, set, nil)
	tick(t, fo, clk)
	f.set("p", false)
	tick(t, fo, clk)
	tick(t, fo, clk)
	f.set("p", true)
	for i := 1; i <= 3; i++ {
		tick(t, fo, clk)
		if putsOf(f, "p") != 0 {
			t.Fatalf("returned after %d good probes with returnProbes 4", i)
		}
	}
	tick(t, fo, clk)
	if putsOf(f, "p") != 1 {
		t.Fatalf("not returned after 4 good probes: %v", f.putList())
	}
}

// A primary that loses every second probe is never healthy: 30 minutes of
// model time, not one return.
func TestAPrimaryLosingEverySecondProbeIsNeverReturnedTo(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	tick(t, fo, clk)
	f.set("p", false)
	tick(t, fo, clk)
	tick(t, fo, clk)
	if f.selected() != "b" {
		t.Fatalf("not moved to the backup: %v", f.putList())
	}
	for i := 0; i < 60; i++ { // 30 min at a 30 s interval
		f.set("p", i%2 == 0)
		tick(t, fo, clk)
	}
	if got := f.putList(); len(got) != 1 {
		t.Fatalf("the group flapped: %v", got)
	}
	// Steady again: it does return.
	f.set("p", true)
	for i := 0; i < 8; i++ {
		tick(t, fo, clk)
	}
	if putsOf(f, "p") != 1 {
		t.Fatalf("a steady primary was not returned to: %v", f.putList())
	}
}

// How long after the primary came back the group returned to it.
func returnWait(t *testing.T, f *foClash, clk *fakeClock, fo *failover) time.Duration {
	t.Helper()
	f.set("p", true)
	start := clk.now()
	before := putsOf(f, "p")
	for i := 0; i < 400; i++ {
		if err := fo.tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		if putsOf(f, "p") > before {
			return clk.now().Sub(start)
		}
		clk.add(30 * time.Second)
	}
	t.Fatal("never returned")
	return 0
}

// The primary fails again soon after each return: the wait doubles, up to the cap.
func TestTheReturnWaitGrowsThreeSixTwelveMinutesAndStopsAtTheCap(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	tick(t, fo, clk)
	drop := func() {
		t.Helper()
		f.set("p", false)
		tick(t, fo, clk)
		tick(t, fo, clk)
		if f.selected() != "b" {
			t.Fatalf("not moved off the primary: %v", f.putList())
		}
	}
	drop()
	var got []time.Duration
	for i := 0; i < 4; i++ {
		got = append(got, returnWait(t, f, clk, fo))
		clk.add(30 * time.Second)
		drop() // fails again within the hour
	}
	want := []time.Duration{3 * time.Minute, 6 * time.Minute, 12 * time.Minute, 12 * time.Minute}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("returns waited %v, want %v", got, want)
		}
	}
	// An hour without a failure after the next return forgets them.
	returnWait(t, f, clk, fo)
	clk.add(61 * time.Minute)
	tick(t, fo, clk)
	drop()
	if w := returnWait(t, f, clk, fo); w != 3*time.Minute {
		t.Fatalf("after an hour without a failure the wait is %v, want 3m", w)
	}
}

func TestReturnBackoffMaxOneKeepsTheWaitFlat(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	set := dto.ChainFailover{ReturnAfterSec: 180, ProbeURL: "http://probe.test/x", ProbeIntervalSec: 30, ProbeTimeoutMs: 3000, ReturnBackoffMax: 1}
	fo := newFoWith(t, f, clk, set, nil)
	tick(t, fo, clk)
	for i := 0; i < 3; i++ {
		f.set("p", false)
		tick(t, fo, clk)
		tick(t, fo, clk)
		if w := returnWait(t, f, clk, fo); w != 3*time.Minute {
			t.Fatalf("round %d waited %v with returnBackoffMax 1", i, w)
		}
		clk.add(30 * time.Second)
	}
}

// A volley of failed dials on the selected member switches at once even though
// the out-of-band probe passes, and is not held back by the 5 s gap.
func TestAVolleyOfFailedDialsSwitchesAtOnceWhileTheProbePasses(t *testing.T) {
	f, clk, s, fo := fastSetup(t)
	s.observe(foDialLine) // the first dial: a probe round, which passes
	fo.fast(context.Background(), <-fo.dials)
	if len(f.putList()) != 0 {
		t.Fatalf("switched on one dial: %v", f.putList())
	}
	for i := 0; i < failoverDials-2; i++ {
		s.observe(foDialLine)
	}
	clk.add(failoverBurstGap)
	s.observe(foDialLine) // the 20th, a second after the last probe round
	select {
	case tag := <-fo.dials:
		fo.fast(context.Background(), tag)
	default:
		t.Fatal("the dial that completed the volley did not reach the controller")
	}
	if got := f.putList(); len(got) != 1 || got[0] != "b" {
		t.Fatalf("puts %v, want the switch to b with p's probe passing", got)
	}
	// And a probe that passes during the volley does not stop the judgement.
	f2, clk2, s2, fo2 := fastSetup(t)
	for i := 0; i < failoverDials; i++ {
		s2.ring.add("p")
	}
	clk2.add(0)
	fo2.fast(context.Background(), "p")
	if got := f2.putList(); len(got) != 1 || got[0] != "b" {
		t.Fatalf("a volley already in the ring: puts %v", got)
	}
}

// The chain process restarts (a supervisor respawn, a changed config) and
// sing-box comes back on `default`: the group goes where it stood before any
// probe is made.
func TestTheGroupIsPutBackWhereItStoodAfterTheChainProcessRestarted(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	tick(t, fo, clk)
	f.set("p", false)
	tick(t, fo, clk)
	tick(t, fo, clk)
	if f.selected() != "b" {
		t.Fatal("not on the backup")
	}
	// The primary answers again, but not for long enough to be returned to.
	f.set("p", true)
	tick(t, fo, clk)
	// A new controller of the new config, the old one's state carried over.
	f.mu.Lock()
	f.now, f.probes = "p", 0
	f.mu.Unlock()
	next := newTestFailover(t, f, clk, fo.ring, fo)
	if err := next.apply(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	probes := f.probes
	f.mu.Unlock()
	if f.selected() != "b" || probes != 0 {
		t.Fatalf("selected %s after %d probes, want b before any probe", f.selected(), probes)
	}
}

func TestOnlyTheFailoverSettingsOrRollbackSecChangedKeepsTheProcess(t *testing.T) {
	f := newFoClash(t, foSecret)
	dir := t.TempDir()
	starts := filepath.Join(dir, "starts")
	bin := fakeEngine(t, "echo start >> "+starts+"; exec sleep 60")
	var listens atomic.Int64
	m := New(Config{BinaryPath: bin, ConfigPath: filepath.Join(dir, "chain", "config.json"), Logger: quiet(),
		Listening: func(int) bool { listens.Add(1); return true }, SettleFor: time.Millisecond})
	defer func() { _ = m.stop("test over") }()
	count := func() int {
		time.Sleep(150 * time.Millisecond)
		body, _ := os.ReadFile(starts)
		return strings.Count(string(body), "start")
	}
	mk := func(returnAfter, rollback int) *dto.NodeChain {
		b := block(string(foConfig(strings.TrimPrefix(f.srv.URL, "http://"))))
		b.Failover = &dto.ChainFailover{ReturnAfterSec: returnAfter, ProbeURL: "http://probe.test/x", ProbeIntervalSec: 30, ProbeTimeoutMs: 3000}
		b.RollbackSec = rollback
		return b
	}
	if err := m.Apply(context.Background(), mk(180, 0)); err != nil {
		t.Fatal(err)
	}
	if n := count(); n != 1 {
		t.Fatalf("%d starts", n)
	}
	m.mu.Lock()
	first := m.proc
	m.mu.Unlock()
	spawns, ctl, settled := m.spawns.Load(), m.stats.fo, listens.Load()
	if ctl == nil {
		t.Fatal("no failover controller")
	}

	if err := m.Apply(context.Background(), mk(600, 0)); err != nil {
		t.Fatal(err)
	}
	if err := m.Apply(context.Background(), mk(600, 40)); err != nil { // rollbackSec alone
		t.Fatal(err)
	}
	m.mu.Lock()
	same, got := m.proc == first, m.accepted
	m.mu.Unlock()
	if n := count(); n != 1 || !same || m.spawns.Load() != spawns {
		t.Fatalf("a settings-only push restarted sing-box: %d starts, same process %v", n, same)
	}
	if listens.Load() != settled {
		t.Error("a settings-only push ran the settle check")
	}
	if got.Failover.ReturnAfterSec != 600 || got.RollbackSec != 40 {
		t.Errorf("the block in force is %+v rollbackSec %d", got.Failover, got.RollbackSec)
	}
	cfg, _ := m.stats.fo.settings()
	if m.stats.fo != ctl || cfg.ReturnAfterSec != 600 {
		t.Errorf("the live controller did not take the settings: same %v, %+v", m.stats.fo == ctl, cfg)
	}

	// Anything else still restarts it, a changed probe URL included? No: that
	// is a failover setting. The config is.
	other := mk(600, 40)
	other.SocksPassword = "another-password-0000000000000000"
	if err := m.Apply(context.Background(), other); err != nil {
		t.Fatal(err)
	}
	if n := count(); n != 2 {
		t.Fatalf("a changed block did not restart the chain: %d starts", n)
	}
}

// A chain without a backup has no clash_api; the dials of a one-member group
// are still the member's.
func TestTheFailedDialsOfAOneMemberGroupCountForItsMember(t *testing.T) {
	cfg, _ := json.Marshal(map[string]any{"outbounds": []any{
		map[string]any{"type": "urltest", "tag": "out-d0", "outbounds": []string{"out-d0-0"}},
		map[string]any{"type": "selector", "tag": "out-d2", "outbounds": []string{"out-d2-0"}},
		map[string]any{"type": "urltest", "tag": "out-d3", "outbounds": []string{"a", "b"}},
	}})
	s := newLinkStats(nil)
	s.reconfigure(context.Background(), cfg, nil)
	defer s.stop()
	for _, g := range []string{"urltest[out-d0]", "selector[out-d2]", "urltest[out-d3]"} {
		s.observe(fmt.Sprintf("ERROR [1 2ms] connection: open connection to example.com:80 using outbound/%s: dial tcp 127.0.0.1:1: refused", g))
	}
	c := s.ring.counts()
	if c["out-d0"] != 1 || c["out-d0-0"] != 1 || c["out-d2-0"] != 1 {
		t.Errorf("counts %v", c)
	}
	if _, ok := c["a"]; ok || c["b"] != 0 {
		t.Errorf("a group of two was attributed without a poll: %v", c)
	}
}

func TestFailoverBlockKeysCarryTheReturnPolicy(t *testing.T) {
	b, _ := json.Marshal(dto.ChainFailover{ReturnAfterSec: 180, ProbeURL: "u", ProbeIntervalSec: 30, ProbeTimeoutMs: 3000})
	if strings.Contains(string(b), "returnProbes") || strings.Contains(string(b), "returnBackoffMax") {
		t.Errorf("unset policy is on the wire: %s", b)
	}
	b, _ = json.Marshal(dto.ChainFailover{ReturnProbes: 5, ReturnBackoffMax: 1})
	if !strings.Contains(string(b), `"returnProbes":5`) || !strings.Contains(string(b), `"returnBackoffMax":1`) {
		t.Errorf("%s", b)
	}
	if p, m := returnPolicy(dto.ChainFailover{}); p != 3 || m != 4 {
		t.Errorf("defaults %d %d", p, m)
	}
}

// 25.1: an agent restarted on a healthy primary whose first probe is lost. The
// group stays, nothing is PUT, and the primary is confirmed by the retry.
func TestARestartedAgentWhoseFirstProbeOfAHealthyPrimaryTimesOutKeepsTheGroupAndPutsNothing(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	f.mu.Lock()
	f.flaky["p"] = 1
	f.mu.Unlock()
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)

	t0 := clk.now()
	if err := fo.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if d := clk.now().Sub(t0); d != failoverUnconfirmedRetry {
		t.Errorf("the retry came %v after the first probe, want %v", d, failoverUnconfirmedRetry)
	}
	clk.add(30 * time.Second)
	if got := f.putList(); len(got) != 0 || f.selected() != "p" {
		t.Fatalf("a lost first probe moved the group: puts %v", got)
	}
	if r := rowsByTag(fo)["p"]; r.Health != "up" || *r.ConsecutiveFails != 0 {
		t.Errorf("the primary after the retry: %+v", r)
	}
	// Later rounds do not retry: a confirmed member fails twice in the usual way.
	f.set("p", false)
	t1 := clk.now()
	tick(t, fo, clk)
	if clk.now().Sub(t1) != 30*time.Second || len(f.putList()) != 0 {
		t.Fatalf("a confirmed member was probed again inside the round, puts %v", f.putList())
	}
}

// The same through run, as a controller started on a chain that was just
// switched to a backup configuration behaves: apply, then the first tick.
func TestAFirstProbeLostOnANewControllerDoesNotMoveTheGroupEither(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	f.mu.Lock()
	f.flaky["p"] = 1
	f.mu.Unlock()
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go fo.run(ctx, nil)
	waitFor(t, "the retry probe judged", func() bool { return rowsByTag(fo)["p"].Health == "up" })
	if got := f.putList(); len(got) != 0 {
		t.Fatalf("puts %v", got)
	}
}
