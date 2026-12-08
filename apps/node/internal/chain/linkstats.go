package chain

// 23.4, A: what the agent can say about the links the chain dials.
//
// Two sources, and neither changes the chain config:
//
//   - the chain's own log. Every failed dial of an outbound is an ERROR line,
//     which the log level the chain already runs at (warn) lets through; the
//     lines are counted per outbound tag in a ring of two minutes, on every
//     chain, cascade with a backup link or not. The line format was measured
//     on sing-box 1.13.14 (testdata/dial-failures.txt, linkstats_live_test.go):
//
//     +0700 2026-12-08 11:50:45 ERROR [3667507708 34ms] connection: open connection to example.com:80 using outbound/socks[leg-d1-0]: dial tcp 127.0.0.1:1: connect: connection refused
//
//     A dial that goes through a urltest group names the GROUP, never the
//     member it picked: `using outbound/urltest[out-d1]`. The agent attributes
//     it to the member the group had selected at that moment (from the last
//     clash_api poll), so a backup link's own failures are countable.
//   - clash_api, which the panel renders into the chain config only on a node
//     with a backup group (m23-03 addendum): the agent finds the address and
//     the secret in the config it applies, and polls GET /proxies once per
//     probe interval for each urltest group's selected member and each member's
//     last probe.

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

const (
	// DialWindow is how far back failed dials are counted.
	DialWindow = 2 * time.Minute
	// defaultProbeInterval is the poll pace when no urltest group names one.
	defaultProbeInterval = time.Minute
	// maxDialTags bounds the ring's memory against a flood of distinct tags.
	maxDialTags   = 512
	clashTimeout  = 5 * time.Second
	clashBodyCap  = 4 << 20
	windowSeconds = int(DialWindow / time.Second)
)

var (
	ansiRe = regexp.MustCompile(`\x1b\[[0-9;]*m`)
	// `... open connection to HOST:PORT using outbound/TYPE[TAG]: ERR`, and the
	// same for `open packet connection`. The sibling line sing-box also writes
	// for the same dial (`outbound/urltest[out-d1]: dial tcp ...`, same
	// connection id) is not matched: one failed dial is one count.
	dialFailRe = regexp.MustCompile(`open (?:packet )?connection to \S+ using outbound/[A-Za-z0-9_-]+\[([^\]]+)\]: `)
)

// parseDialFailure returns the outbound tag a chain log line reports a failed
// dial of.
func parseDialFailure(line string) (tag string, ok bool) {
	if !strings.Contains(line, "using outbound/") {
		return "", false
	}
	m := dialFailRe.FindStringSubmatch(ansiRe.ReplaceAllString(line, ""))
	if m == nil {
		return "", false
	}
	return m[1], true
}

// dialRing counts events per tag in one-second buckets over DialWindow.
type dialRing struct {
	mu    sync.Mutex
	now   func() time.Time
	byTag map[string]*tagRing
}

type tagRing struct {
	sec [windowSeconds]int64
	n   [windowSeconds]int
}

func newDialRing(now func() time.Time) *dialRing {
	if now == nil {
		now = time.Now
	}
	return &dialRing{now: now, byTag: map[string]*tagRing{}}
}

func (r *dialRing) add(tag string) {
	sec := r.now().Unix()
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.byTag[tag]
	if t == nil {
		if len(r.byTag) >= maxDialTags {
			r.pruneLocked(sec)
			if len(r.byTag) >= maxDialTags {
				return
			}
		}
		t = &tagRing{}
		r.byTag[tag] = t
	}
	i := int(sec % int64(windowSeconds))
	if t.sec[i] != sec {
		t.sec[i], t.n[i] = sec, 0
	}
	t.n[i]++
}

func (t *tagRing) count(sec int64) int { return t.countWithin(sec, windowSeconds) }

func (t *tagRing) countWithin(sec int64, window int) int {
	total := 0
	for i := range t.sec {
		if t.sec[i] > sec-int64(window) && t.sec[i] <= sec {
			total += t.n[i]
		}
	}
	return total
}

func (r *dialRing) pruneLocked(sec int64) {
	for tag, t := range r.byTag {
		if t.count(sec) == 0 {
			delete(r.byTag, tag)
		}
	}
}

// countWithin is the tag's events in the last d (at most DialWindow).
func (r *dialRing) countWithin(tag string, d time.Duration) int {
	sec := r.now().Unix()
	r.mu.Lock()
	defer r.mu.Unlock()
	t := r.byTag[tag]
	if t == nil {
		return 0
	}
	return t.countWithin(sec, int(d/time.Second))
}

// counts is every tag with at least one failed dial in the window.
func (r *dialRing) counts() map[string]int {
	sec := r.now().Unix()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pruneLocked(sec)
	out := make(map[string]int, len(r.byTag))
	for tag, t := range r.byTag {
		out[tag] = t.count(sec)
	}
	return out
}

// clashMember is one member of a urltest group as the last poll saw it.
type clashMember struct {
	tag       string
	lastDelay int    // ms of the last probe, 0 when it failed or none was made
	probed    bool   // a probe has been seen
	fails     int    // consecutive failed probes
	lastTime  string // `time` of the last history entry counted
}

type clashGroup struct {
	name    string
	now     string
	members []*clashMember
}

// linkStats is everything the agent knows about the chain's links. It belongs
// to the Manager, not to a process: an adopted chain's log tail keeps feeding
// the same ring.
type linkStats struct {
	ring *dialRing

	mu     sync.Mutex
	groups []*clashGroup
	// cancel ends the poller of the config in force.
	cancel context.CancelFunc
	// fo (23.8) is the failover controller of the config in force, if any.
	fo       *failover
	foCancel context.CancelFunc
	// single (24.2) maps a group of the config with exactly one member
	// (urltest or selector) to it: no clash_api is needed to know which
	// member its failed dials belong to.
	single map[string]string
}

func newLinkStats(now func() time.Time) *linkStats {
	return &linkStats{ring: newDialRing(now)}
}

// observe is the log hook: one chain log line.
func (s *linkStats) observe(line string) {
	tag, ok := parseDialFailure(line)
	if !ok {
		return
	}
	s.ring.add(tag)
	s.noteDial(tag)
	// A group's own dial is the selected member's, and that member's own
	// selection when it is a group too (a pool under a selector), a few levels.
	for range 3 {
		member := s.selectedOf(tag)
		if member == "" || member == tag {
			return
		}
		s.ring.add(member)
		s.noteDial(member)
		tag = member
	}
}

// noteDial tells the failover controller of a failed dial counted for tag.
func (s *linkStats) noteDial(tag string) {
	s.mu.Lock()
	fo := s.fo
	s.mu.Unlock()
	if fo != nil {
		fo.noteDial(tag)
	}
}

// processStarted is the chain process having been (re)started.
func (s *linkStats) processStarted() {
	s.mu.Lock()
	fo := s.fo
	s.mu.Unlock()
	if fo != nil {
		fo.restarted()
	}
}

// selectedOf is the member the urltest or selector group `tag` has selected.
func (s *linkStats) selectedOf(tag string) string {
	s.mu.Lock()
	fo := s.fo
	for _, g := range s.groups {
		if g.name == tag {
			now := g.now
			s.mu.Unlock()
			return now
		}
	}
	only := s.single[tag]
	s.mu.Unlock()
	if fo != nil {
		if now := fo.selectedOf(tag); now != "" {
			return now
		}
	}
	return only
}

// parseSingles is every urltest or selector group of a chain config with one
// member, group to member: the dials through it are that member's whatever
// clash_api says (or does not, a chain without a backup has none).
func parseSingles(cfg []byte) map[string]string {
	var c struct {
		Outbounds []struct {
			Type      string   `json:"type"`
			Tag       string   `json:"tag"`
			Outbounds []string `json:"outbounds"`
		} `json:"outbounds"`
	}
	if json.Unmarshal(cfg, &c) != nil {
		return nil
	}
	var out map[string]string
	for _, o := range c.Outbounds {
		if (o.Type != "urltest" && o.Type != "selector") || o.Tag == "" || len(o.Outbounds) != 1 || o.Outbounds[0] == o.Tag {
			continue
		}
		if out == nil {
			out = map[string]string{}
		}
		out[o.Tag] = o.Outbounds[0]
	}
	return out
}

// clashSpec is what the applied chain config says about clash_api.
type clashSpec struct {
	addr     string
	secret   string
	interval time.Duration
}

// parseClashSpec reads experimental.clash_api and the shortest urltest
// `interval` (default 1m) out of a chain config. ok is false when there is no
// clash_api, which is every chain without a backup link.
func parseClashSpec(cfg []byte) (spec clashSpec, ok bool) {
	var c struct {
		Experimental struct {
			ClashAPI *struct {
				Controller string `json:"external_controller"`
				Secret     string `json:"secret"`
			} `json:"clash_api"`
		} `json:"experimental"`
		Outbounds []struct {
			Type     string `json:"type"`
			Interval string `json:"interval"`
		} `json:"outbounds"`
	}
	if json.Unmarshal(cfg, &c) != nil || c.Experimental.ClashAPI == nil || c.Experimental.ClashAPI.Controller == "" {
		return spec, false
	}
	spec.addr = c.Experimental.ClashAPI.Controller
	spec.secret = c.Experimental.ClashAPI.Secret
	for _, o := range c.Outbounds {
		if o.Type != "urltest" || o.Interval == "" {
			continue
		}
		if d, err := time.ParseDuration(o.Interval); err == nil && d > 0 && (spec.interval == 0 || d < spec.interval) {
			spec.interval = d
		}
	}
	if spec.interval == 0 {
		spec.interval = defaultProbeInterval
	}
	return spec, true
}

type clashProxy struct {
	Type    string   `json:"type"`
	Now     string   `json:"now"`
	All     []string `json:"all"`
	History []struct {
		Time  string `json:"time"`
		Delay int    `json:"delay"`
	} `json:"history"`
}

// poll reads GET /proxies once and folds it into the stats. On any failure the
// clash half is dropped: a stale "selected" is worse than none.
func (s *linkStats) poll(ctx context.Context, hc *http.Client, spec clashSpec) error {
	err := s.pollOnce(ctx, hc, spec)
	if err != nil {
		s.mu.Lock()
		s.groups = nil
		s.mu.Unlock()
	}
	return err
}

func (s *linkStats) pollOnce(ctx context.Context, hc *http.Client, spec clashSpec) error {
	ctx, cancel := context.WithTimeout(ctx, clashTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+spec.addr+"/proxies", nil)
	if err != nil {
		return err
	}
	if spec.secret != "" {
		req.Header.Set("Authorization", "Bearer "+spec.secret)
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("clash_api /proxies: %s", resp.Status)
	}
	var body struct {
		Proxies map[string]clashProxy `json:"proxies"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(nil, resp.Body, clashBodyCap))
	if err := dec.Decode(&body); err != nil {
		return fmt.Errorf("clash_api /proxies: %w", err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	prev := map[string]*clashMember{}
	for _, g := range s.groups {
		for _, m := range g.members {
			prev[g.name+"\x00"+m.tag] = m
		}
	}
	names := make([]string, 0, len(body.Proxies))
	for name, p := range body.Proxies {
		if strings.EqualFold(p.Type, "urltest") {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	groups := make([]*clashGroup, 0, len(names))
	for _, name := range names {
		gp := body.Proxies[name]
		g := &clashGroup{name: name, now: gp.Now}
		for _, tag := range gp.All {
			m := prev[name+"\x00"+tag]
			if m == nil {
				m = &clashMember{tag: tag}
			}
			g.members = append(g.members, m)
		}
		foldGroup(g, body.Proxies)
		groups = append(groups, g)
	}
	s.groups = groups
	return nil
}

// foldGroup folds one poll of a group's members into their counters.
//
// What sing-box 1.13.14 does (measured, linkstats_live_test.go): a successful
// probe stores {time, delay} for the member and replaces the previous entry,
// a failed probe DELETES the member's history, and a group that nobody uses
// stops probing after idle_timeout, leaving the old entries as they were. So:
//
//   - an entry with a new `time` is a new probe: delay > 0 is a success, 0 a
//     failure (the spec's "0 / missing");
//   - the same `time` as last poll is no news, nothing is counted;
//   - a missing entry is a failed probe only when a probe demonstrably ran:
//     the member had an entry before (it was removed), or another member of
//     the group has a new one this poll. A member that never answered in a
//     group nobody has probed yet is unknown, not failed: the panel's other
//     signal, the failed dials, covers a link that never worked.
func foldGroup(g *clashGroup, procs map[string]clashProxy) {
	latest := func(tag string) (time string, delay int, ok bool) {
		h := procs[tag].History
		if len(h) == 0 {
			return "", 0, false
		}
		e := h[len(h)-1]
		return e.Time, e.Delay, true
	}
	cycle := false
	for _, m := range g.members {
		if t, _, ok := latest(m.tag); ok && t != m.lastTime {
			cycle = true
		}
	}
	for _, m := range g.members {
		t, d, ok := latest(m.tag)
		switch {
		case ok && t != m.lastTime:
			m.probed, m.lastTime, m.lastDelay = true, t, d
			if d > 0 {
				m.fails = 0
			} else {
				m.fails++
			}
		case ok:
			// Same probe as before.
		case m.lastTime != "" || cycle:
			// Removed (or never there while the group probed): failed.
			m.probed, m.lastTime, m.lastDelay = true, "", 0
			m.fails++
		}
	}
}

// run polls until ctx ends: at once, then every interval.
func (s *linkStats) run(ctx context.Context, spec clashSpec, onErr func(error)) {
	hc := &http.Client{Timeout: clashTimeout}
	t := time.NewTicker(spec.interval)
	defer t.Stop()
	for {
		if err := s.poll(ctx, hc, spec); err != nil && ctx.Err() == nil && onErr != nil {
			onErr(err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// reconfigure replaces the poller with one for cfg (none when it has no
// clash_api) and forgets the old config's groups.
func (s *linkStats) reconfigure(parent context.Context, cfg []byte, onErr func(error)) {
	spec, ok := parseClashSpec(cfg)
	s.mu.Lock()
	if s.cancel != nil {
		s.cancel()
		s.cancel = nil
	}
	s.groups = nil
	s.single = parseSingles(cfg)
	var ctx context.Context
	if ok {
		ctx, s.cancel = context.WithCancel(parent)
	}
	s.mu.Unlock()
	if ok {
		go s.run(ctx, spec, onErr)
	}
}

// reconfigureFailover replaces the failover controller with one for cfg and
// the block's settings (none when there is no selector group with a backup),
// keeping the old one's counters. It runs after reconfigure.
func (s *linkStats) reconfigureFailover(parent context.Context, cfg []byte, fo *dto.ChainFailover, log *slog.Logger, onErr func(error)) {
	s.mu.Lock()
	prev := s.fo
	if s.foCancel != nil {
		s.foCancel()
		s.foCancel = nil
	}
	s.fo = newFailover(cfg, fo, s.ring, s.ring.now, log, prev)
	f := s.fo
	var ctx context.Context
	if f != nil {
		ctx, s.foCancel = context.WithCancel(parent)
	}
	s.mu.Unlock()
	if f != nil {
		go f.run(ctx, onErr)
	}
}

// retuneFailover is a block whose config is the one in force and whose failover
// settings changed: the live controller takes them, nothing else moves. A
// controller that is not there yet (the block had no settings) or is no longer
// wanted is made or dropped as reconfigureFailover does.
func (s *linkStats) retuneFailover(parent context.Context, cfg []byte, fo *dto.ChainFailover, log *slog.Logger, onErr func(error)) {
	s.mu.Lock()
	cur := s.fo
	s.mu.Unlock()
	if cur != nil && fo != nil && fo.ProbeURL != "" && fo.ProbeIntervalSec > 0 && fo.ProbeTimeoutMs > 0 {
		cur.retune(fo)
		return
	}
	s.reconfigureFailover(parent, cfg, fo, log, onErr)
}

// stop ends the pollers and forgets the groups; the dial ring stays (it ages out).
func (s *linkStats) stop() {
	s.mu.Lock()
	if s.cancel != nil {
		s.cancel()
		s.cancel = nil
	}
	if s.foCancel != nil {
		s.foCancel()
		s.foCancel = nil
	}
	s.fo = nil
	s.groups = nil
	s.single = nil
	s.mu.Unlock()
}

// snapshot is chain.links[] of /healthz: a row per urltest group (its selected
// member in `now`), a row per member (selected, last probe, consecutive failed
// probes), and a row for every other outbound that failed a dial. Every row
// carries failedDials2m. Nil when there is nothing to say.
func (s *linkStats) snapshot() []dto.ChainLinkStat {
	counts := s.ring.counts()
	s.mu.Lock()
	fo := s.fo
	defer s.mu.Unlock()
	var out []dto.ChainLinkStat
	seen := map[string]bool{}
	if fo != nil {
		for _, r := range fo.rows(counts) {
			out = append(out, r)
			seen[r.Tag] = true
		}
	}
	for _, g := range s.groups {
		out = append(out, dto.ChainLinkStat{Tag: g.name, Now: g.now, FailedDials2m: counts[g.name]})
		seen[g.name] = true
		for _, m := range g.members {
			sel := m.tag == g.now
			row := dto.ChainLinkStat{Tag: m.tag, Group: g.name, Selected: &sel, FailedDials2m: counts[m.tag]}
			if m.probed {
				fails := m.fails
				row.ConsecutiveFails = &fails
				if m.lastDelay > 0 {
					d := m.lastDelay
					row.LastDelayMs = &d
				}
			}
			out = append(out, row)
			seen[m.tag] = true
		}
	}
	var rest []string
	for tag := range counts {
		if !seen[tag] {
			rest = append(rest, tag)
		}
	}
	sort.Strings(rest)
	for _, tag := range rest {
		out = append(out, dto.ChainLinkStat{Tag: tag, FailedDials2m: counts[tag]})
	}
	return out
}
