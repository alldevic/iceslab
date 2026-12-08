package chain

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

// testdata/dial-failures.txt is sing-box 1.13.14's own output (level warn, the
// chain's level), captured from the real binary: one failed dial of a socks, a
// vless and a hysteria2 outbound, then of a urltest group (two lines for the
// one dial, the second names the group). The lines of the live test
// (linkstats_live_test.go) are the same shapes.

func TestDialFailureLinesOfTheRealEngineYieldTheOutboundTag(t *testing.T) {
	raw, err := os.ReadFile("testdata/dial-failures.txt")
	if err != nil {
		t.Fatal(err)
	}
	var tags []string
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if tag, ok := parseDialFailure(line); ok {
			tags = append(tags, tag)
		}
	}
	// Four failed dials, five lines: the urltest dial's first line
	// (`outbound/urltest[out-d1]: dial tcp ...`) is the same dial and is not counted.
	want := []string{"leg-d1-0", "leg-v", "leg-h", "out-d1"}
	if strings.Join(tags, ",") != strings.Join(want, ",") {
		t.Fatalf("tags %v, want %v", tags, want)
	}
}

func TestOtherLogLinesAreNotDialFailures(t *testing.T) {
	for _, l := range []string{
		"",
		"+0700 2026-12-08 11:50:45 INFO [1 2ms] inbound/socks[socks-in]: inbound connection from 127.0.0.1:5",
		"+0700 2026-12-08 11:50:45 ERROR [1 2ms] connection: connection upload closed: raw-read tcp 1->2: EOF",
		"+0700 2026-12-08 11:50:45 ERROR [1 2ms] outbound/urltest[out-d1]: dial tcp 127.0.0.1:1: connect: connection refused",
		"FATAL start service: initialize outbound[2]: using outbound/socks[x]: boom",
	} {
		if tag, ok := parseDialFailure(l); ok {
			t.Errorf("%q parsed as a dial failure of %q", l, tag)
		}
	}
	if tag, ok := parseDialFailure("ERROR [1 2ms] connection: open packet connection to 1.1.1.1:53 using outbound/hysteria2[leg-h]: x"); !ok || tag != "leg-h" {
		t.Errorf("packet connection: %q %v", tag, ok)
	}
}

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *fakeClock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func TestTheDialRingCountsTwoMinutesAndForgetsAfter(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_800_000_000, 0)}
	r := newDialRing(clk.now)
	for i := 0; i < 5; i++ {
		r.add("a")
	}
	clk.add(60 * time.Second)
	r.add("a")
	r.add("b")
	if c := r.counts(); c["a"] != 6 || c["b"] != 1 {
		t.Fatalf("at 60s: %v", c)
	}
	clk.add(59 * time.Second) // the first five are 119 s old: still in
	if c := r.counts(); c["a"] != 6 {
		t.Fatalf("at 119s: %v", c)
	}
	clk.add(2 * time.Second) // 121 s: out
	if c := r.counts(); c["a"] != 1 || c["b"] != 1 {
		t.Fatalf("at 121s: %v", c)
	}
	clk.add(2 * time.Minute)
	if c := r.counts(); len(c) != 0 {
		t.Fatalf("after the window: %v", c)
	}
	// A bucket reused by a later second starts from zero.
	r.add("a")
	clk.add(DialWindow)
	r.add("a")
	if c := r.counts(); c["a"] != 1 {
		t.Fatalf("reused bucket: %v", c)
	}
}

func TestTheDialRingIsBoundedAgainstDistinctTags(t *testing.T) {
	r := newDialRing(nil)
	for i := 0; i < maxDialTags+50; i++ {
		r.add("t" + string(rune('a'+i%26)) + strings.Repeat("x", i))
	}
	if n := len(r.counts()); n > maxDialTags {
		t.Fatalf("%d tags kept", n)
	}
}

func TestParseClashSpec(t *testing.T) {
	cfg := `{"experimental":{"clash_api":{"external_controller":"127.0.0.1:25001","secret":"s"}},
	 "outbounds":[{"type":"urltest","tag":"a","interval":"3m"},{"type":"urltest","tag":"b","interval":"45s"},{"type":"direct","tag":"d","interval":"1s"}]}`
	spec, ok := parseClashSpec([]byte(cfg))
	if !ok || spec.addr != "127.0.0.1:25001" || spec.secret != "s" || spec.interval != 45*time.Second {
		t.Fatalf("%+v %v", spec, ok)
	}
	spec, ok = parseClashSpec([]byte(`{"experimental":{"clash_api":{"external_controller":"127.0.0.1:1"}},"outbounds":[{"type":"urltest","tag":"a"}]}`))
	if !ok || spec.interval != time.Minute {
		t.Fatalf("default interval: %+v", spec)
	}
	for _, none := range []string{`{"outbounds":[]}`, `{"experimental":{}}`, `not json`} {
		if _, ok := parseClashSpec([]byte(none)); ok {
			t.Errorf("%s has no clash_api", none)
		}
	}
}

// fakeClash serves /proxies from a mutable document, refusing a wrong bearer.
type fakeClash struct {
	mu   sync.Mutex
	body string
	hits int
	srv  *httptest.Server
}

func newFakeClash(t *testing.T, secret string) *fakeClash {
	f := &fakeClash{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.hits++
		if r.URL.Path != "/proxies" || (secret != "" && r.Header.Get("Authorization") != "Bearer "+secret) {
			http.Error(w, `{"message":"Unauthorized"}`, http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(f.body))
	}))
	t.Cleanup(f.srv.Close)
	return f
}
func (f *fakeClash) set(body string) { f.mu.Lock(); f.body = body; f.mu.Unlock() }
func (f *fakeClash) spec(secret string) clashSpec {
	return clashSpec{addr: strings.TrimPrefix(f.srv.URL, "http://"), secret: secret, interval: time.Minute}
}

// doc is the shape of 1.13.14's /proxies (the live test reads the real one): the group with now/all, each member with at most one history entry.
func doc(now string, up, dead string) string {
	return `{"proxies":{
	 "GLOBAL":{"type":"Fallback","now":"out-g","all":["out-g","dead"],"history":[]},
	 "out-g":{"type":"URLTest","now":"` + now + `","all":["dead","up"],"history":[]},
	 "up":{"type":"Direct","history":` + up + `},
	 "dead":{"type":"SOCKS","history":` + dead + `}}}`
}

func hist(t string, d int) string {
	b, _ := json.Marshal([]map[string]any{{"time": t, "delay": d}})
	return string(b)
}

func rowOf(rows []dto.ChainLinkStat, tag string) dto.ChainLinkStat {
	for _, r := range rows {
		if r.Tag == tag {
			return r
		}
	}
	return dto.ChainLinkStat{}
}

func TestClashPollReadsSelectedMemberAndProbes(t *testing.T) {
	f := newFakeClash(t, "sek")
	s := newLinkStats(nil)
	hc := &http.Client{Timeout: time.Second}

	// Wrong secret: refused, nothing kept.
	f.set(doc("up", hist("t1", 80), "[]"))
	if err := s.poll(context.Background(), hc, f.spec("nope")); err == nil {
		t.Fatal("a wrong bearer must fail the poll")
	}
	if len(s.snapshot()) != 0 {
		t.Fatalf("rows after a failed poll: %+v", s.snapshot())
	}

	// First poll: up answered in 80 ms, dead has no history while up's probe is
	// new: a probe ran and dead failed it.
	if err := s.poll(context.Background(), hc, f.spec("sek")); err != nil {
		t.Fatal(err)
	}
	rows := s.snapshot()
	g, up, dead := rowOf(rows, "out-g"), rowOf(rows, "up"), rowOf(rows, "dead")
	if g.Now != "up" || g.Group != "" {
		t.Errorf("group row %+v", g)
	}
	if up.Group != "out-g" || up.Selected == nil || !*up.Selected || up.LastDelayMs == nil || *up.LastDelayMs != 80 || *up.ConsecutiveFails != 0 {
		t.Errorf("up %+v", up)
	}
	if dead.Selected == nil || *dead.Selected || dead.LastDelayMs != nil || dead.ConsecutiveFails == nil || *dead.ConsecutiveFails != 1 {
		t.Errorf("dead %+v", dead)
	}
	if rowOf(rows, "GLOBAL").Tag != "" {
		t.Error("a Fallback group is not a urltest group")
	}

	// The same document again: no new probe, no new failure.
	_ = s.poll(context.Background(), hc, f.spec("sek"))
	if d := rowOf(s.snapshot(), "dead"); *d.ConsecutiveFails != 1 {
		t.Errorf("an unchanged poll counted a probe: %d", *d.ConsecutiveFails)
	}
	// Next cycle: up probed again, dead failed again; then up fails with delay 0.
	f.set(doc("up", hist("t2", 90), "[]"))
	_ = s.poll(context.Background(), hc, f.spec("sek"))
	f.set(doc("dead", hist("t3", 0), "[]"))
	_ = s.poll(context.Background(), hc, f.spec("sek"))
	rows = s.snapshot()
	up, dead = rowOf(rows, "up"), rowOf(rows, "dead")
	if *dead.ConsecutiveFails != 3 || *up.ConsecutiveFails != 1 || up.LastDelayMs != nil || !*dead.Selected {
		t.Errorf("up %+v dead %+v", up, dead)
	}
	// dead recovers.
	f.set(doc("dead", hist("t4", 120), hist("t4", 120)))
	_ = s.poll(context.Background(), hc, f.spec("sek"))
	if d := rowOf(s.snapshot(), "dead"); *d.ConsecutiveFails != 0 || *d.LastDelayMs != 120 {
		t.Errorf("recovered %+v", d)
	}
}

func TestAMemberNeverProbedInAnIdleGroupIsUnknownNotFailed(t *testing.T) {
	f := newFakeClash(t, "")
	s := newLinkStats(nil)
	f.set(doc("dead", "[]", "[]"))
	if err := s.poll(context.Background(), &http.Client{}, f.spec("")); err != nil {
		t.Fatal(err)
	}
	for _, r := range s.snapshot() {
		if r.ConsecutiveFails != nil {
			t.Errorf("%s: consecutiveFails %d with no probe at all", r.Tag, *r.ConsecutiveFails)
		}
	}
}

func TestADialThroughAGroupCountsForTheGroupAndItsSelectedMember(t *testing.T) {
	f := newFakeClash(t, "")
	s := newLinkStats(nil)
	line := func(tag string) string {
		return "ERROR [1 2ms] connection: open connection to x:80 using outbound/urltest[" + tag + "]: dial tcp 1.1.1.1:1: i/o timeout"
	}
	s.observe(line("out-g")) // before any poll: the group only
	f.set(doc("up", hist("t1", 80), "[]"))
	_ = s.poll(context.Background(), &http.Client{}, f.spec(""))
	s.observe(line("out-g"))
	s.observe(line("out-g"))
	s.observe("ERROR [1 2ms] connection: open connection to x:80 using outbound/socks[leg-other]: refused")
	rows := s.snapshot()
	if g := rowOf(rows, "out-g"); g.FailedDials2m != 3 {
		t.Errorf("group %+v", g)
	}
	if u := rowOf(rows, "up"); u.FailedDials2m != 2 {
		t.Errorf("selected member %+v", u)
	}
	if d := rowOf(rows, "dead"); d.FailedDials2m != 0 {
		t.Errorf("other member %+v", d)
	}
	if o := rowOf(rows, "leg-other"); o.FailedDials2m != 1 || o.Group != "" || o.Selected != nil {
		t.Errorf("ungrouped %+v", o)
	}
}

func TestThePollerRunsOnlyForAConfigWithClashAPIAndStopsWithIt(t *testing.T) {
	f := newFakeClash(t, "k")
	f.set(doc("up", hist("t1", 5), "[]"))
	s := newLinkStats(nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	s.reconfigure(ctx, []byte(`{"outbounds":[]}`), nil)
	time.Sleep(50 * time.Millisecond)
	if f.hits != 0 {
		t.Fatal("polled without clash_api")
	}
	cfg := `{"experimental":{"clash_api":{"external_controller":"` + strings.TrimPrefix(f.srv.URL, "http://") +
		`","secret":"k"}},"outbounds":[{"type":"urltest","tag":"out-g","interval":"1m"}]}`
	s.reconfigure(ctx, []byte(cfg), nil)
	deadline := time.Now().Add(3 * time.Second)
	for len(s.snapshot()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if rowOf(s.snapshot(), "out-g").Now != "up" {
		t.Fatalf("no rows from the poller: %+v", s.snapshot())
	}
	s.reconfigure(ctx, []byte(`{"outbounds":[]}`), nil)
	if len(s.snapshot()) != 0 {
		t.Fatal("the old config's groups outlived it")
	}
}
