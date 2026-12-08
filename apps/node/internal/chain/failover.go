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
//   - a member is down after 2 failed probes in a row, or while it has 20 or
//     more failed dials in the last 30 s (dials the chain log reports, those
//     through the group counted for the member it had selected: 23.4), and up
//     again after one successful probe (and, for dials, once they age out);
//   - the selected member is down: PUT /proxies/<group> to the first member
//     by rank that is not; none is: the group is left alone;
//   - a selector that sits on a later member returns to an earlier one that has
//     been healthy for returnAfterSec without a break.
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
)

type foMember struct {
	tag       string
	probed    bool
	fails     int
	lastDelay int
	known     bool // judged at least once
	down      bool
	upSince   time.Time // zero while down
}

type foGroup struct {
	name       string
	members    []*foMember
	now        string
	switchedAt time.Time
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
		hc: &http.Client{Timeout: time.Duration(fo.ProbeTimeoutMs)*time.Millisecond + clashTimeout}}
	if prev != nil {
		prev.mu.Lock()
		for _, g := range f.groups {
			for _, pg := range prev.groups {
				if pg.name != g.name {
					continue
				}
				g.now, g.switchedAt = pg.now, pg.switchedAt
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
	return f.hc.Do(req)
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
	q := fmt.Sprintf("/proxies/%s/delay?url=%s&timeout=%d", url.PathEscape(tag), url.QueryEscape(f.cfg.ProbeURL), f.cfg.ProbeTimeoutMs)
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

	now := f.clock()
	f.mu.Lock()
	for _, r := range results {
		m := r.m
		m.probed = true
		if r.delay > 0 {
			m.fails, m.lastDelay = 0, r.delay
		} else {
			m.fails++
			m.lastDelay = 0
		}
	}
	var todo []foSwitch
	for _, g := range groups {
		for _, m := range g.members {
			m.known = true
			m.down = m.fails >= failoverProbeFails || f.ring.countWithin(m.tag, failoverDialWindow) >= failoverDials
			if m.down {
				m.upSince = time.Time{}
			} else if m.upSince.IsZero() {
				m.upSince = now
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
		if g.members[idx].down {
			for _, m := range g.members {
				if !m.down && m.tag != cur {
					todo = append(todo, foSwitch{g, cur, m.tag, "down"})
					break
				}
			}
			continue
		}
		after := time.Duration(f.cfg.ReturnAfterSec) * time.Second
		for _, m := range g.members[:idx] {
			if !m.down && !m.upSince.IsZero() && now.Sub(m.upSince) >= after {
				todo = append(todo, foSwitch{g, cur, m.tag, "return"})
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
		s.group.now, s.group.switchedAt = s.to, f.clock()
		f.mu.Unlock()
		f.log.Info("chain: failover switched a group", "group", s.group.name, "from", s.from, "to", s.to, "why", s.why)
	}
	return nil
}

// run ticks until ctx ends: at once, then every probe interval; a tick that
// cannot reach clash_api is retried sooner.
func (f *failover) run(ctx context.Context, onErr func(error)) {
	interval := time.Duration(f.cfg.ProbeIntervalSec) * time.Second
	for {
		wait := interval
		if err := f.tick(ctx); err != nil {
			if ctx.Err() != nil {
				return
			}
			if onErr != nil {
				onErr(err)
			}
			wait = min(interval, failoverRetry)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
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
		fo := g.now != "" && g.now != g.members[0].tag
		row := dto.ChainLinkStat{Tag: g.name, Now: g.now, FailedDials2m: counts[g.name], Failover: &fo}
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
			if m.known {
				r.Health = "up"
				if m.down {
					r.Health = "down"
				}
			}
			out = append(out, r)
		}
	}
	return out
}
