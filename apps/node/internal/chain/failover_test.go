package chain

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

// A fake clash_api with one selector group `out-d1` over p (primary) and b
// (backup): GET /proxies, GET /proxies/<m>/delay, PUT /proxies/<group>.
type foClash struct {
	srv    *httptest.Server
	mu     sync.Mutex
	now    string
	up     map[string]bool
	puts   []string
	down   bool // the API itself refuses
	probes int
	// flaky[m] is how many of m's next probes fail whatever up says (25.1).
	flaky map[string]int
}

func newFoClash(t *testing.T, secret string) *foClash {
	f := &foClash{now: "p", up: map[string]bool{"p": true, "b": true}, flaky: map[string]int{}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.down || r.Header.Get("Authorization") != "Bearer "+secret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/proxies":
			_ = json.NewEncoder(w).Encode(map[string]any{"proxies": map[string]any{
				"out-d1": map[string]any{"type": "Selector", "now": f.now, "all": []string{"p", "b"}},
			}})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/delay"):
			f.probes++
			m := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/proxies/"), "/delay")
			if r.URL.Query().Get("url") != "http://probe.test/x" || r.URL.Query().Get("timeout") != "3000" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if f.flaky[m] > 0 {
				f.flaky[m]--
			} else if f.up[m] {
				_, _ = io.WriteString(w, `{"delay":42}`)
				return
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"message":"An error occurred in the delay test"}`)
		case r.Method == http.MethodPut && r.URL.Path == "/proxies/out-d1":
			var b struct{ Name string }
			_ = json.NewDecoder(r.Body).Decode(&b)
			f.puts = append(f.puts, b.Name)
			f.now = b.Name
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *foClash) set(m string, up bool) { f.mu.Lock(); f.up[m] = up; f.mu.Unlock() }
func (f *foClash) selected() string      { f.mu.Lock(); defer f.mu.Unlock(); return f.now }
func (f *foClash) putList() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.puts...)
}

const foSecret = "s3cret"

func foConfig(addr string) []byte {
	return []byte(fmt.Sprintf(`{"experimental":{"clash_api":{"external_controller":%q,"secret":%q}},
	 "outbounds":[{"type":"selector","tag":"out-d1","outbounds":["p","b"],"default":"p"}]}`, addr, foSecret))
}

var foSettings = &dto.ChainFailover{ReturnAfterSec: 180, ProbeURL: "http://probe.test/x", ProbeIntervalSec: 30, ProbeTimeoutMs: 3000}

func newTestFailover(t *testing.T, f *foClash, clk *fakeClock, ring *dialRing, prev *failover) *failover {
	t.Helper()
	fo := newFailover(foConfig(strings.TrimPrefix(f.srv.URL, "http://")), foSettings, ring, clk.now, slog.Default(), prev)
	if fo == nil {
		t.Fatal("no controller")
	}
	fo.sleep = func(_ context.Context, d time.Duration) { clk.add(d) }
	return fo
}

func tick(t *testing.T, fo *failover, clk *fakeClock) {
	t.Helper()
	if err := fo.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	clk.add(30 * time.Second)
}

func rowsByTag(fo *failover) map[string]dto.ChainLinkStat {
	m := map[string]dto.ChainLinkStat{}
	for _, r := range fo.rows(map[string]int{}) {
		m[r.Tag] = r
	}
	return m
}

func TestFailoverSwitchesToTheBackupWhenThePrimaryFailsTwoProbes(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)

	tick(t, fo, clk)
	if f.selected() != "p" || rowsByTag(fo)["p"].Health != "up" {
		t.Fatalf("healthy: %s %+v", f.selected(), rowsByTag(fo)["p"])
	}
	f.set("p", false)
	tick(t, fo, clk) // one failed probe: not yet
	if f.selected() != "p" {
		t.Fatal("switched on one failed probe")
	}
	tick(t, fo, clk)
	if got := f.putList(); len(got) != 1 || got[0] != "b" {
		t.Fatalf("puts %v", got)
	}
	r := rowsByTag(fo)
	if r["out-d1"].Now != "b" || r["out-d1"].Failover == nil || !*r["out-d1"].Failover || r["out-d1"].SwitchedAt == "" {
		t.Errorf("group row %+v", r["out-d1"])
	}
	if r["p"].Health != "down" || r["b"].Health != "up" || *r["b"].Selected != true {
		t.Errorf("members %+v %+v", r["p"], r["b"])
	}
	tick(t, fo, clk)
	if len(f.putList()) != 1 {
		t.Error("switched again with nothing to change")
	}
}

func TestFailoverReturnsToThePrimaryAfterReturnAfterSecOfHealth(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	f.set("p", false)
	tick(t, fo, clk)
	tick(t, fo, clk)
	if f.selected() != "b" {
		t.Fatal("no failover")
	}
	f.set("p", true)
	tick(t, fo, clk)         // healthy from here: upSince
	for i := 0; i < 5; i++ { // 150 s of 180
		tick(t, fo, clk)
		if f.selected() != "b" {
			t.Fatalf("returned after %d s", (i+1)*30)
		}
	}
	tick(t, fo, clk) // 180 s
	if f.selected() != "p" {
		t.Fatalf("not back after 180 s: %v", f.putList())
	}
	r := rowsByTag(fo)
	if *r["out-d1"].Failover {
		t.Error("failover still reported")
	}
}

func TestFailoverReturnWaitStartsOverWhenThePrimaryFailsAgain(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	f.set("p", false)
	tick(t, fo, clk)
	tick(t, fo, clk)
	f.set("p", true)
	for i := 0; i < 5; i++ {
		tick(t, fo, clk)
	}
	f.set("p", false) // a flap two probes long
	tick(t, fo, clk)
	tick(t, fo, clk)
	f.set("p", true)
	for i := 0; i < 6; i++ { // 150 s since the flap
		tick(t, fo, clk)
	}
	if f.selected() != "b" {
		t.Fatal("returned although the primary was not healthy for 180 s in a row")
	}
}

func TestFailoverLeavesTheGroupWhenEveryMemberIsDown(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	f.set("p", false)
	f.set("b", false)
	for i := 0; i < 4; i++ {
		tick(t, fo, clk)
	}
	if len(f.putList()) != 0 || f.selected() != "p" {
		t.Fatalf("moved with nothing healthy: %v", f.putList())
	}
	r := rowsByTag(fo)
	if r["p"].Health != "down" || r["b"].Health != "down" {
		t.Errorf("%+v %+v", r["p"], r["b"])
	}
}

func TestFailoverCountsTwentyFailedDialsInThirtySecondsAsDown(t *testing.T) {
	f := newFoClash(t, foSecret) // both probes succeed
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	ring := newDialRing(clk.now)
	fo := newTestFailover(t, f, clk, ring, nil)
	for i := 0; i < 19; i++ {
		ring.add("p")
	}
	if err := fo.tick(context.Background()); err != nil || f.selected() != "p" {
		t.Fatalf("19 dials: %v %s", err, f.selected())
	}
	ring.add("p")
	if err := fo.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.selected() != "b" || rowsByTag(fo)["p"].Health != "down" {
		t.Fatalf("20 dials did not switch: %v", f.putList())
	}
	// Older than 30 s they no longer count (the 2-minute ring still holds them).
	clk.add(31 * time.Second)
	if err := fo.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if rowsByTag(fo)["p"].Health != "up" {
		t.Error("dials of 31 s ago still make it down")
	}
}

func TestFailoverDialsThroughTheGroupCountForTheSelectedMember(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	s := newLinkStats(clk.now)
	s.fo = newTestFailover(t, f, clk, s.ring, nil)
	tick(t, s.fo, clk)
	line := "ERROR [1 2ms] connection: open connection to example.com:80 using outbound/selector[out-d1]: dial tcp 127.0.0.1:1: refused"
	for i := 0; i < 20; i++ {
		s.observe(line)
	}
	if err := s.fo.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.selected() != "b" {
		t.Fatalf("dials via the group did not take the primary down: %v", f.putList())
	}
}

func TestFailoverIsReappliedOnTheFirstTickAfterARestart(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	ring := newDialRing(clk.now)
	fo := newTestFailover(t, f, clk, ring, nil)
	f.set("p", false)
	tick(t, fo, clk)
	tick(t, fo, clk)
	if f.selected() != "b" {
		t.Fatal("no failover")
	}
	// sing-box restarts (or the agent adopts the chain): the selector is back
	// on its default and the controller is a new one, with the old counters.
	f.mu.Lock()
	f.now = "p"
	f.mu.Unlock()
	fo2 := newTestFailover(t, f, clk, ring, fo)
	if err := fo2.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.selected() != "b" {
		t.Fatalf("the group stayed on the dead primary: %v", f.putList())
	}
	if rowsByTag(fo2)["out-d1"].SwitchedAt == "" {
		t.Error("switchedAt lost")
	}
}

func TestFailoverSkipsATickWhenClashAPIIsUnreachable(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	tick(t, fo, clk)
	f.mu.Lock()
	f.down = true
	f.mu.Unlock()
	f.set("p", false)
	if err := fo.tick(context.Background()); err == nil {
		t.Fatal("no error from a refusing API")
	}
	if rowsByTag(fo)["p"].Health != "up" {
		t.Error("an unreachable API counted as a failed probe")
	}
}

func TestFailoverOnlyForSelectorGroupsWithABackupAndAValidBlock(t *testing.T) {
	cfg := foConfig("127.0.0.1:1")
	if newFailover(cfg, nil, nil, nil, nil, nil) != nil {
		t.Error("controller without failover settings")
	}
	bad := *foSettings
	bad.ProbeIntervalSec = 0
	if newFailover(cfg, &bad, nil, nil, nil, nil) != nil {
		t.Error("controller with no interval")
	}
	urltest := []byte(`{"experimental":{"clash_api":{"external_controller":"127.0.0.1:1"}},"outbounds":[{"type":"urltest","tag":"g","outbounds":["a","b"]},{"type":"selector","tag":"s","outbounds":["a"]}]}`)
	if newFailover(urltest, foSettings, nil, nil, nil, nil) != nil {
		t.Error("controller for a urltest and a one-member selector")
	}
}

func TestFailoverBlockKeysOnTheWire(t *testing.T) {
	b, _ := json.Marshal(dto.NodeChain{Failover: foSettings})
	for _, k := range []string{`"failover":{`, `"returnAfterSec":180`, `"probeUrl":"http://probe.test/x"`, `"probeIntervalSec":30`, `"probeTimeoutMs":3000`} {
		if !strings.Contains(string(b), k) {
			t.Errorf("%s missing in %s", k, b)
		}
	}
	b, _ = json.Marshal(dto.NodeChain{})
	if strings.Contains(string(b), "failover") {
		t.Error("failover present without a backup")
	}
	fo := false
	b, _ = json.Marshal(dto.ChainLinkStat{Tag: "g", Failover: &fo, SwitchedAt: "2026-12-08T10:00:00Z", Health: "down"})
	for _, k := range []string{`"failover":false`, `"switchedAt":"2026-12-08T10:00:00Z"`, `"health":"down"`} {
		if !strings.Contains(string(b), k) {
			t.Errorf("%s missing in %s", k, b)
		}
	}
}

const foDialLine = "ERROR [1 2ms] connection: open connection to example.com:80 using outbound/selector[out-d1]: dial tcp 127.0.0.1:1: refused"

// fastSetup is a controller that has polled once on a healthy chain, wired to a
// linkStats, with the pause between out-of-band probes advancing the clock.
func fastSetup(t *testing.T) (*foClash, *fakeClock, *linkStats, *failover) {
	t.Helper()
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	s := newLinkStats(clk.now)
	s.fo = newTestFailover(t, f, clk, s.ring, nil)
	s.fo.sleep = func(_ context.Context, d time.Duration) { clk.add(d) }
	tick(t, s.fo, clk)
	return f, clk, s, s.fo
}

func TestFailoverOneFailedDialOnTheSelectedMemberSwitchesWithinTwoProbesAndTwoSeconds(t *testing.T) {
	f, clk, s, fo := fastSetup(t)
	f.set("p", false)
	start := clk.now()
	s.observe(foDialLine) // one dial, far below the 20 that make a member down
	select {
	case tag := <-fo.dials:
		fo.fast(context.Background(), tag)
	default:
		t.Fatal("a failed dial on the selected member did not reach the controller")
	}
	if got := f.putList(); len(got) != 1 || got[0] != "b" {
		t.Fatalf("puts %v", got)
	}
	if d := clk.now().Sub(start); d != failoverOOBRetry {
		t.Errorf("the second probe came %v after the first, want %v", d, failoverOOBRetry)
	}
	if r := rowsByTag(fo); r["p"].Health != "down" || r["out-d1"].Now != "b" {
		t.Errorf("%+v %+v", r["p"], r["out-d1"])
	}
}

func TestFailoverOutOfBandProbesAreRateLimitedPerMember(t *testing.T) {
	_, clk, s, fo := fastSetup(t)
	s.observe(foDialLine)
	s.observe(foDialLine)
	clk.add(failoverOOBGap - time.Second)
	s.observe(foDialLine)
	if n := len(fo.dials); n != 1 {
		t.Fatalf("%d probe requests inside 5 s, want 1", n)
	}
	clk.add(time.Second)
	s.observe(foDialLine)
	if n := len(fo.dials); n != 2 {
		t.Fatalf("%d probe requests after 5 s, want 2", n)
	}
}

func TestFailoverASuccessfulOutOfBandProbeSwitchesNothing(t *testing.T) {
	f, _, s, fo := fastSetup(t)
	s.observe(foDialLine)
	fo.fast(context.Background(), <-fo.dials)
	if len(f.putList()) != 0 || f.selected() != "p" || rowsByTag(fo)["p"].Health != "up" {
		t.Fatalf("a healthy member was moved off: %v", f.putList())
	}
	// A probe that fails once and then passes is no switch either.
	f.mu.Lock()
	f.up["p"] = false
	f.mu.Unlock()
	fo.sleep = func(context.Context, time.Duration) { f.set("p", true) }
	fo.lastOOB = map[string]time.Time{}
	s.observe(foDialLine)
	fo.fast(context.Background(), <-fo.dials)
	if len(f.putList()) != 0 || rowsByTag(fo)["p"].Health != "up" {
		t.Fatalf("one failed probe switched: %v", f.putList())
	}
}

func TestFailoverFailedDialsOnOtherMembersAreNotProbed(t *testing.T) {
	_, _, s, fo := fastSetup(t)
	s.observe("ERROR [1 2ms] connection: open connection to example.com:80 using outbound/vless[b]: dial tcp 127.0.0.1:1: refused")
	if len(fo.dials) != 0 {
		t.Fatal("a dial on the backup (not selected) asked for a probe")
	}
}

func TestFailoverRunSwitchesOnAFailedDialWithoutWaitingForTheInterval(t *testing.T) {
	f := newFoClash(t, foSecret)
	s := newLinkStats(time.Now)
	s.fo = newTestFailover(t, f, &fakeClock{t: time.Now()}, s.ring, nil) // the 30 s interval
	s.fo.clock = time.Now
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go s.fo.run(ctx, nil)
	wait := func(cond func() bool, what string) {
		t.Helper()
		for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
			if cond() {
				return
			}
		}
		t.Fatal("timeout: " + what)
	}
	wait(func() bool { return rowsByTag(s.fo)["out-d1"].Now == "p" }, "first poll")
	f.set("p", false)
	s.observe(foDialLine)
	wait(func() bool { return f.selected() == "b" }, "the switch (probe, 2 s, probe)")
}

func TestFailoverRestartShowsNoStaleGroupStateUntilTheNextPoll(t *testing.T) {
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	fo := newTestFailover(t, f, clk, newDialRing(clk.now), nil)
	f.set("p", false)
	tick(t, fo, clk)
	tick(t, fo, clk)
	if r := rowsByTag(fo)["out-d1"]; r.Now != "b" || r.Failover == nil || !*r.Failover {
		t.Fatalf("setup: %+v", r)
	}
	fo.restarted()
	r := rowsByTag(fo)["out-d1"]
	if r.Now != "" || r.Failover != nil {
		t.Errorf("a stale group state after a restart: %+v", r)
	}
	if rowsByTag(fo)["p"].Health != "down" {
		t.Error("member health is carried over a restart")
	}
	if len(fo.kick) != 1 {
		t.Error("the restart did not ask for an immediate tick")
	}
	if err := fo.apply(context.Background()); err != nil {
		t.Fatal(err)
	}
	if r := rowsByTag(fo)["out-d1"]; r.Now != "b" || r.Failover == nil || !*r.Failover {
		t.Errorf("after the poll: %+v", r)
	}
}

func TestFailoverRunReappliesAtOnceWhenTheChainProcessRestarts(t *testing.T) {
	f := newFoClash(t, foSecret)
	s := newLinkStats(time.Now)
	s.fo = newTestFailover(t, f, &fakeClock{t: time.Now()}, s.ring, nil)
	s.fo.clock = time.Now
	for i := 0; i < failoverDials; i++ {
		s.ring.add("p") // the primary is known down
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go s.fo.run(ctx, nil)
	waitFor := func(want string) {
		t.Helper()
		for end := time.Now().Add(3 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
			if f.selected() == want {
				return
			}
		}
		t.Fatalf("selected %s, want %s", f.selected(), want)
	}
	waitFor("b")
	// The process is respawned (supervisor OnStart): sing-box starts on `default`.
	f.mu.Lock()
	f.now = "p"
	f.mu.Unlock()
	s.processStarted()
	waitFor("b") // 3 s, not the 30 s interval
}

func TestEveryChainSpawnNotifiesTheFailoverController(t *testing.T) {
	// The supervisor's respawn runs Subprocess.OnStart, with or without Survive.
	f := newFoClash(t, foSecret)
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	m, _ := newTestManager(t, func() ([]byte, error) { return nil, nil })
	m.stats.fo = newTestFailover(t, f, clk, m.stats.ring, nil)
	tick(t, m.stats.fo, clk)
	if m.newProc() == nil {
		t.Fatal("no process")
	}
	m.onStart(4242)
	if r := rowsByTag(m.stats.fo)["out-d1"]; r.Now != "" || len(m.stats.fo.kick) != 1 {
		t.Errorf("the spawn did not reach the controller: %+v", r)
	}
}
