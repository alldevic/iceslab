package chain

// 23.8, A: the agent keeps each selector group of the chain on its best
// healthy link.
//
// A cascade step with a backup link renders its group as a `selector`
// (m23-08, B): the members are in rank order, the first is the primary, and
// sing-box itself never moves a selector. This controller does, through
// clash_api, which the panel renders into the chain config on such a node:
//
//   - every probeIntervalSec each member is probed with
//     GET /proxies/<member>/delay?url=&timeout= (sing-box probes on demand,
//     whether or not traffic flows);
//   - a member is down after 2 failed probes in a row (one that has not
//     answered since the controller started is probed again
//     failoverUnconfirmedRetry (8 s) after its first failure, 25.1/26.1), or while it has 20 or
//     more failed dials in the last 30 s (dials the chain log reports, those
//     through the group counted for the member it had selected: 23.4), and up
//     again after one successful probe (and, for dials, once they age out);
//   - the selected member is down: PUT /proxies/<group> to the first member
//     by rank that is not; none is: the group is left alone;
//   - a selector that sits on a later member returns to an earlier one that has
//     answered returnProbes probes in a row (none failed since) over at least
//     returnAfterSec, which doubles (up to returnBackoffMax) for each time that
//     member failed again within an hour of the group's return to it (24.2).
//
// Two fast paths (23.8, after the stand) keep a failover from waiting out the
// probe interval:
//
//   - a failed dial counted for the member a group has selected (linkstats
//     calls noteDial) starts an out-of-band probe of it, at most once per
//     failoverOOBGap per member; failed again failoverOOBRetry later, it is
//     down and the group moves on at once;
//   - a (re)start of the chain process (restarted) makes the controller
//     re-apply the decision before probing anything, and forgets what it knew
//     about the groups' selection until it has read it again.
//
// The decision is made from what clash_api says is selected NOW, so a chain
// that restarted (or was adopted by a restarted agent) and came back on its
// `default` is put right on the first tick. The counters carry over a
// reconfigure by tag, so that first tick already knows a primary was down.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

const (
	// failoverProbeFails is the failed probes in a row that make a member down.
	failoverProbeFails = 2
	// failoverDials is the failed dials in failoverDialWindow that do.
	failoverDials      = 20
	failoverDialWindow = 30 * time.Second
	// failoverRetry is how soon a tick that could not reach clash_api (the
	// chain is still starting) is tried again, at most.
	failoverRetry = 2 * time.Second
	// failoverOOBGap is the least time between two out-of-band probe rounds
	// of one member; failoverOOBRetry is the pause between the two probes of a
	// round.
	failoverOOBGap   = 5 * time.Second
	failoverOOBRetry = 2 * time.Second
	// failoverUnconfirmedRetry (26.1) is the pause before the second probe of a
	// selected member that has never answered since the controller started: a
	// restarted agent's first probe may meet a core that is still warming up,
	// and 2 s was too short for "two failures in a row" to mean anything.
	failoverUnconfirmedRetry = 8 * time.Second
	// failoverBurstGap is that gap while the failed dials of the member reach
	// failoverDials: the group is judged at once, probe or no probe.
	failoverBurstGap = time.Second
	// failoverBackoffWindow is how long after the group's return to a member
	// its next failure counts as a repeated one, and how long without a
	// failure resets the count.
	failoverBackoffWindow = time.Hour
)

type foMember struct {
	tag       string
	probed    bool
	fails     int
	lastDelay int
	known     bool // judged at least once
	down      bool
	// everUp: a probe has succeeded since the controller started (24.2). Until
	// then the member is "unknown", not "up".
	everUp bool
	// goodRun is the successful probes in a row; upSince when that run began
	// (zero while the last probe failed or the member is down).
	goodRun int
	upSince time.Time
	// 24.2 backoff: returnedAt is when the group last went back to this
	// member (zero once it failed after that), strikes the repeated failures
	// within an hour of such a return, lastFail the last time it went down.
	returnedAt time.Time
	strikes    int
	lastFail   time.Time
}

// failed is the member having gone down at now: a failure within an hour of the
// group's return to it is a repeated one.
func (m *foMember) failed(now time.Time) {
	switch {
	case !m.returnedAt.IsZero() && now.Sub(m.returnedAt) < failoverBackoffWindow:
		m.strikes++
	case now.Sub(m.lastFail) >= failoverBackoffWindow:
		m.strikes = 0
	}
	m.returnedAt = time.Time{}
	m.lastFail = now
}

// multiplier is what returnAfterSec is multiplied by now: 2 per repeated
// failure, an hour without a failure forgetting them, capped by max.
func (m *foMember) multiplier(now time.Time, max int) int {
	k := m.strikes
	if k > 0 && now.Sub(m.lastFail) >= failoverBackoffWindow {
		k = 0
	}
	mult := 1
	for ; k > 0 && mult < max; k-- {
		mult *= 2
	}
	return min(mult, max)
}

type foGroup struct {
	name       string
	members    []*foMember
	now        string
	switchedAt time.Time
	// want is the member the group stood on when last seen or put there: a
	// restarted chain process comes back on its `default`, and the controller
	// puts the group back where it was before probing anything (24.2).
	want string
}

func (g *foGroup) member(tag string) *foMember {
	for _, m := range g.members {
		if m.tag == tag && tag != "" {
			return m
		}
	}
	return nil
}

type failover struct {
	spec  clashSpec
	cfg   dto.ChainFailover
	ring  *dialRing
	clock func() time.Time
	log   *slog.Logger
	hc    *http.Client

	mu     sync.Mutex
	groups []*foGroup
	// epoch counts process (re)starts: a round that began before one must not
	// write what it read from the old process.
	epoch   int
	lastOOB map[string]time.Time
	// kick asks run for an immediate re-apply; dials carries the members whose
	// selected dial failed. Both are non-blocking for the sender.
	kick  chan struct{}
	dials chan string
	// sleep is the pause between the two probes of an out-of-band round.
	sleep func(ctx context.Context, d time.Duration)
}

// parseSelectors is every selector group of a chain config with a backup (two
// or more members), name and members in order.
func parseSelectors(cfg []byte) []*foGroup {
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
	var out []*foGroup
	for _, o := range c.Outbounds {
		if o.Type != "selector" || o.Tag == "" || len(o.Outbounds) < 2 {
			continue
		}
		g := &foGroup{name: o.Tag}
		for _, t := range o.Outbounds {
			g.members = append(g.members, &foMember{tag: t})
		}
		out = append(out, g)
	}
	return out
}

// newFailover is nil when the block asks for none or the config has no such
// group. prev's counters carry over by group and member tag.
func newFailover(cfg []byte, fo *dto.ChainFailover, ring *dialRing, clock func() time.Time, log *slog.Logger, prev *failover) *failover {
	if fo == nil || fo.ProbeURL == "" || fo.ProbeIntervalSec <= 0 || fo.ProbeTimeoutMs <= 0 {
		return nil
	}
	spec, ok := parseClashSpec(cfg)
	groups := parseSelectors(cfg)
	if !ok || len(groups) == 0 {
		return nil
	}
	if clock == nil {
		clock = time.Now
	}
	if log == nil {
		log = slog.Default()
	}
	f := &failover{spec: spec, cfg: *fo, ring: ring, clock: clock, log: log, groups: groups,
		lastOOB: map[string]time.Time{}, kick: make(chan struct{}, 1), dials: make(chan string, 8),
		sleep: func(ctx context.Context, d time.Duration) {
			t := time.NewTimer(d)
			defer t.Stop()
			select {
			case <-ctx.Done():
			case <-t.C:
			}
		},
		hc: &http.Client{Timeout: time.Duration(fo.ProbeTimeoutMs)*time.Millisecond + clashTimeout}}
	if prev != nil {
		prev.mu.Lock()
		for _, g := range f.groups {
			for _, pg := range prev.groups {
				if pg.name != g.name {
					continue
				}
				g.switchedAt = pg.switchedAt // now: unknown until read again
				g.want = pg.want
				for _, m := range g.members {
					for _, pm := range pg.members {
						if pm.tag == m.tag {
							*m = *pm
						}
					}
				}
			}
		}
		prev.mu.Unlock()
	}
	return f
}

// settings are the block's settings in force, and the client they size.
func (f *failover) settings() (dto.ChainFailover, *http.Client) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cfg, f.hc
}

// retune takes new settings into the live controller: the next probe and the
// next decision use them, the counters and the process are untouched (24.2).
func (f *failover) retune(fo *dto.ChainFailover) {
	f.mu.Lock()
	f.cfg = *fo
	f.hc = &http.Client{Timeout: time.Duration(fo.ProbeTimeoutMs)*time.Millisecond + clashTimeout}
	f.mu.Unlock()
	select {
	case f.kick <- struct{}{}: // run: pick up the pace now
	default:
	}
}

// returnPolicy is the settings' probes and backoff cap with their defaults.
func returnPolicy(c dto.ChainFailover) (probes, max int) {
	probes, max = c.ReturnProbes, c.ReturnBackoffMax
	if probes <= 0 {
		probes = dto.DefaultChainReturnProbes
	}
	if max <= 0 {
		max = dto.DefaultChainReturnBackoffMax
	}
	return probes, min(max, 1<<10)
}

func (f *failover) request(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://"+f.spec.addr+path, rd)
	if err != nil {
		return nil, err
	}
	if f.spec.secret != "" {
		req.Header.Set("Authorization", "Bearer "+f.spec.secret)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	_, hc := f.settings()
	return hc.Do(req)
}

// selected reads GET /proxies: the member each selector has selected.
func (f *failover) selected(ctx context.Context) (map[string]string, error) {
	resp, err := f.request(ctx, http.MethodGet, "/proxies", nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("clash_api /proxies: %s", resp.Status)
	}
	var body struct {
		Proxies map[string]clashProxy `json:"proxies"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(nil, resp.Body, clashBodyCap)).Decode(&body); err != nil {
		return nil, fmt.Errorf("clash_api /proxies: %w", err)
	}
	out := map[string]string{}
	for name, p := range body.Proxies {
		out[name] = p.Now
	}
	return out, nil
}

// probe is one member's delay in ms; 0 is a failed probe (a refusal, a
// timeout, an answer that is not a delay). err is only clash_api itself being
// unreachable, which says nothing about the member.
func (f *failover) probe(ctx context.Context, tag string) (int, error) {
	cfg, _ := f.settings()
	q := fmt.Sprintf("/proxies/%s/delay?url=%s&timeout=%d", url.PathEscape(tag), url.QueryEscape(cfg.ProbeURL), cfg.ProbeTimeoutMs)
	resp, err := f.request(ctx, http.MethodGet, q, nil)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return 0, nil
	}
	var d struct {
		Delay int `json:"delay"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&d) != nil || d.Delay < 0 {
		return 0, nil
	}
	return d.Delay, nil
}

func (f *failover) put(ctx context.Context, group, member string) error {
	body, _ := json.Marshal(map[string]string{"name": member})
	resp, err := f.request(ctx, http.MethodPut, "/proxies/"+url.PathEscape(group), body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("clash_api PUT /proxies/%s: %s", group, resp.Status)
	}
	return nil
}

type foSwitch struct {
	group *foGroup
	from  string
	to    string
	why   string
}

// tick is one round: read the selection, probe every member, judge, switch.
// An error means clash_api could not be reached; nothing was judged.
func (f *failover) tick(ctx context.Context) error {
	f.mu.Lock()
	epoch := f.epoch
	f.mu.Unlock()
	sel, err := f.selected(ctx)
	if err != nil {
		return err
	}
	f.mu.Lock()
	groups := append([]*foGroup(nil), f.groups...)
	f.mu.Unlock()

	type result struct {
		g     *foGroup
		m     *foMember
		delay int
		err   error
	}
	var wg sync.WaitGroup
	var rmu sync.Mutex
	var results []result
	for _, g := range groups {
		for _, m := range g.members {
			wg.Add(1)
			go func() {
				defer wg.Done()
				d, err := f.probe(ctx, m.tag)
				rmu.Lock()
				results = append(results, result{g, m, d, err})
				rmu.Unlock()
			}()
		}
	}
	wg.Wait()
	for _, r := range results {
		if r.err != nil {
			return r.err
		}
	}

	f.mu.Lock()
	now := f.clock()
	for _, r := range results {
		noteProbe(r.m, r.delay, now)
	}
	// 25.1: a selected member that has never answered a probe and failed the
	// first one is probed again failoverUnconfirmedRetry later, and judged only then:
	// after an agent restart (or the first switching on of a backup) a single
	// lost probe of a healthy primary must not take the group to the backup.
	var again []*foMember
	for _, g := range f.groups {
		if m := g.member(sel[g.name]); m != nil && !m.everUp && m.fails == 1 {
			again = append(again, m)
		}
	}
	f.mu.Unlock()
	if len(again) > 0 {
		f.sleep(ctx, failoverUnconfirmedRetry)
		if ctx.Err() != nil {
			return nil
		}
		for _, m := range again {
			d, err := f.probe(ctx, m.tag)
			if err != nil {
				return err
			}
			f.mu.Lock()
			noteProbe(m, d, f.clock())
			f.mu.Unlock()
		}
	}
	return f.judge(ctx, sel, epoch, false)
}

// noteProbe folds one probe (delay 0 is a failure) into the member, f.mu held.
// A failed probe ends the good run: the member has to start over to be returned
// to (24.2).
func noteProbe(m *foMember, delay int, now time.Time) {
	m.probed = true
	if delay > 0 {
		m.fails, m.lastDelay = 0, delay
		m.everUp = true
		m.goodRun++
		if m.upSince.IsZero() {
			m.upSince = now
		}
		return
	}
	m.fails++
	m.lastDelay = 0
	m.goodRun = 0
	m.upSince = time.Time{}
}

// judge decides from the members' state and the selection read (sel) and
// switches. pre: only members judged before count (a re-apply after a restart,
// before anything is probed). A round of an older epoch writes nothing.
func (f *failover) judge(ctx context.Context, sel map[string]string, epoch int, pre bool) error {
	now := f.clock()
	f.mu.Lock()
	if epoch != f.epoch {
		f.mu.Unlock()
		return nil
	}
	var todo []foSwitch
	probes, maxMult := returnPolicy(f.cfg)
	for _, g := range f.groups {
		for _, m := range g.members {
			if pre && !m.known {
				continue
			}
			m.known = true
			was := m.down
			m.down = m.fails >= failoverProbeFails || f.ring.countWithin(m.tag, failoverDialWindow) >= failoverDials
			if m.down {
				if !was {
					m.failed(now)
				}
				m.goodRun, m.upSince = 0, time.Time{}
			}
		}
		cur, ok := sel[g.name]
		idx := -1
		for i, m := range g.members {
			if m.tag == cur {
				idx = i
			}
		}
		if !ok || idx < 0 {
			continue
		}
		g.now = cur
		if pre {
			// A chain process that came back on its `default`: the group goes
			// where it stood, before anything is probed.
			if w := g.member(g.want); w != nil && g.want != cur && !w.down {
				todo = append(todo, foSwitch{g, cur, w.tag, "restore: the group stood on it before the restart"})
				continue
			}
		} else {
			g.want = cur
		}
		sm := g.members[idx]
		// 25.1: a member that never answered is judged like any other, after
		// two failed probes in a row (tick probes it again before judging).
		if sm.down {
			for _, m := range g.members {
				// Not one that has failed and never answered either.
				if m.down || m.tag == cur || (!m.everUp && m.fails >= 1) {
					continue
				}
				todo = append(todo, foSwitch{g, cur, m.tag, "down"})
				break
			}
			continue
		}
		for _, m := range g.members[:idx] {
			if m.down || m.fails != 0 || m.goodRun < probes || m.upSince.IsZero() {
				continue
			}
			mult := m.multiplier(now, maxMult)
			after := time.Duration(f.cfg.ReturnAfterSec) * time.Second * time.Duration(mult)
			if now.Sub(m.upSince) >= after {
				todo = append(todo, foSwitch{g, cur, m.tag, fmt.Sprintf(
					"return: %d good probes in a row over %s, returnAfter %s (x%d for %d repeated failures)",
					m.goodRun, now.Sub(m.upSince).Round(time.Second), after, mult, m.strikes)})
				break
			}
		}
	}
	f.mu.Unlock()

	for _, s := range todo {
		if err := f.put(ctx, s.group.name, s.to); err != nil {
			f.log.Warn("chain: failover switch failed", "group", s.group.name, "to", s.to, "err", err)
			continue
		}
		f.mu.Lock()
		if epoch == f.epoch {
			s.group.now, s.group.switchedAt, s.group.want = s.to, f.clock(), s.to
			if m := s.group.member(s.to); m != nil && strings.HasPrefix(s.why, "return") {
				m.returnedAt = f.clock()
			}
		}
		f.mu.Unlock()
		f.log.Info("chain: failover switched a group", "group", s.group.name, "from", s.from, "to", s.to, "why", s.why)
	}
	return nil
}

// apply re-applies the decision from what is known, probing nothing: the first
// thing after the chain process (re)started.
func (f *failover) apply(ctx context.Context) error {
	f.mu.Lock()
	epoch := f.epoch
	f.mu.Unlock()
	sel, err := f.selected(ctx)
	if err != nil {
		return err
	}
	return f.judge(ctx, sel, epoch, true)
}

// restarted is the chain process having been (re)started: the selection the
// controller knew is gone with the old process, so it is shown as unknown, and
// run is asked to re-apply at once. Never blocks.
func (f *failover) restarted() {
	f.mu.Lock()
	f.epoch++
	for _, g := range f.groups {
		g.now = ""
	}
	f.mu.Unlock()
	select {
	case f.kick <- struct{}{}:
	default:
	}
}

// noteDial is the dial counter reporting a failed dial counted for tag. When
// tag is the member a group has selected and has not been probed out of band
// for failoverOOBGap, run is asked to probe it. Never blocks.
func (f *failover) noteDial(tag string) {
	f.mu.Lock()
	selected := false
	for _, g := range f.groups {
		if g.now == tag {
			selected = true
		}
	}
	now := f.clock()
	gap := failoverOOBGap
	if f.ring.countWithin(tag, failoverDialWindow) >= failoverDials {
		gap = failoverBurstGap
	}
	if !selected || now.Sub(f.lastOOB[tag]) < gap {
		f.mu.Unlock()
		return
	}
	f.lastOOB[tag] = now
	f.mu.Unlock()
	select {
	case f.dials <- tag:
	default:
	}
}

// fast is one out-of-band round for a member whose selected dial failed: a
// probe, and when it fails another failoverOOBRetry later; two failures in a
// row make the member down and the group moves on. A success changes nothing
// but the member's own probe state.
func (f *failover) fast(ctx context.Context, tag string) {
	f.mu.Lock()
	epoch := f.epoch
	var m *foMember
	for _, g := range f.groups {
		if g.now != tag {
			continue
		}
		for _, x := range g.members {
			if x.tag == tag {
				m = x
			}
		}
	}
	f.mu.Unlock()
	if m == nil {
		return
	}
	// The dials of the window already say down: no probe changes that (24.2).
	if f.ring.countWithin(tag, failoverDialWindow) >= failoverDials {
		f.judgeNow(ctx, epoch)
		return
	}
	for attempt := 0; attempt < failoverProbeFails; attempt++ {
		if attempt > 0 {
			f.sleep(ctx, failoverOOBRetry)
		}
		d, err := f.probe(ctx, tag)
		if err != nil || ctx.Err() != nil {
			return
		}
		f.mu.Lock()
		if epoch != f.epoch {
			f.mu.Unlock()
			return
		}
		noteProbe(m, d, f.clock())
		f.mu.Unlock()
		if d > 0 {
			// The probe passed, but the dials of the window may not have.
			if f.ring.countWithin(tag, failoverDialWindow) >= failoverDials {
				f.judgeNow(ctx, epoch)
			}
			return
		}
	}
	f.log.Info("chain: failover: a failed dial and two failed probes in a row", "member", tag)
	f.judgeNow(ctx, epoch)
}

// judgeNow reads the selection and judges.
func (f *failover) judgeNow(ctx context.Context, epoch int) {
	sel, err := f.selected(ctx)
	if err != nil {
		return
	}
	_ = f.judge(ctx, sel, epoch, false)
}

// run ticks until ctx ends: re-applies what is known and ticks at once, then
// ticks every probe interval; a tick that cannot reach clash_api is retried
// sooner. A restart of the chain process (kick) re-applies and ticks at once, a
// failed dial on the selected member runs an out-of-band probe of it.
func (f *failover) run(ctx context.Context, onErr func(error)) {
	for {
		cfg, _ := f.settings()
		interval := time.Duration(cfg.ProbeIntervalSec) * time.Second
		wait := interval
		err := f.apply(ctx)
		if err == nil {
			err = f.tick(ctx)
		}
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if onErr != nil {
				onErr(err)
			}
			wait = min(interval, failoverRetry)
		}
		timer := time.NewTimer(wait)
	wait:
		for {
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				break wait
			case <-f.kick:
				timer.Stop()
				break wait
			case tag := <-f.dials:
				f.fast(ctx, tag)
			}
		}
	}
}

// selectedOf is the member a selector group of this controller has selected,
// "" for any other tag.
func (f *failover) selectedOf(tag string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, g := range f.groups {
		if g.name == tag {
			return g.now
		}
	}
	return ""
}

// rows are the /healthz rows of the selector groups: the group (selected
// member, failover, switchedAt) and each member (health, probe, dials).
func (f *failover) rows(counts map[string]int) []dto.ChainLinkStat {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []dto.ChainLinkStat
	for _, g := range f.groups {
		row := dto.ChainLinkStat{Tag: g.name, Now: g.now, FailedDials2m: counts[g.name]}
		if g.now != "" { // unknown after a restart until the selection is read
			fo := g.now != g.members[0].tag
			row.Failover = &fo
		}
		if !g.switchedAt.IsZero() {
			row.SwitchedAt = g.switchedAt.UTC().Format(time.RFC3339)
		}
		out = append(out, row)
		for _, m := range g.members {
			sel := m.tag == g.now
			r := dto.ChainLinkStat{Tag: m.tag, Group: g.name, Selected: &sel, FailedDials2m: counts[m.tag]}
			if m.probed {
				fails := m.fails
				r.ConsecutiveFails = &fails
				if m.lastDelay > 0 {
					d := m.lastDelay
					r.LastDelayMs = &d
				}
			}
			// 24.2: `up` is a member that has answered a probe; one that has not
			// (an agent that just started, a member that never worked) is
			// `unknown` until it is judged down.
			if m.known {
				switch {
				case m.down:
					r.Health = "down"
				case m.everUp:
					r.Health = "up"
				default:
					r.Health = "unknown"
				}
			}
			out = append(out, r)
		}
	}
	return out
}
