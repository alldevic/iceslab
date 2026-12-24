package chain

// 24.1: a chain config that does not come up is not kept.
//
// Apply asks the engine (`sing-box check`) before it touches anything, but a
// config that passes the check can still fail to run: a port another process
// holds (the check does not bind), an interface that is not there. The old
// process has been stopped by then, so the node carries no cascade until the
// supervisor's restarts, onto the same config, which fail the same way. The
// review of 23 found a link down for as long as nobody noticed.
//
// So after the new process starts, Apply holds it to coming up within the
// block's rollbackSec (45 s when absent, counted from the start of the
// process: a node with big rule-sets starts slowly): the process alive and
// every socks port accepting connections, for SettleFor in a row, which is
// also when a sound config stops waiting. When it does not, the failed process
// is stopped, the previous accepted config is written back and started, the
// rollback is said in the log and in /healthz (chain.rolledBack), and the
// block is remembered as given up: the same block pushed again is refused at
// once, not tried (and restarted) on every push, until it changes.
//
// 25.1: the memory is a file beside chain.pid too (chain.refused), so an agent
// restart does not try the bad block again; the key is the part of the block
// that restarts the process (processPart), not the whole block. One exit of the
// new process in the window is the supervisor's business (it restarts it, a
// start that failed once for a passing reason is not a bad config); the
// rollback comes at the second exit or when the window ends without the
// process up. A block that is the first one the agent runs (a restore after an
// agent restart, the very first push) has nothing to go back to, so it is not
// waited for: the push returns and the verification is only logged.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/atomicfile"
	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

const (
	rollbackPoll = 50 * time.Millisecond
	// maxRollbackSec bounds a panel-supplied wait: Apply blocks the push for it.
	maxRollbackSec = 120
)

// DialListening is Config.Listening of an agent: a TCP connect to loopback.
func DialListening(port int) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 200*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func rollbackWindow(block *dto.NodeChain) time.Duration {
	sec := block.RollbackSec
	if sec <= 0 {
		sec = dto.DefaultChainRollbackSec
	}
	if sec > maxRollbackSec {
		sec = maxRollbackSec
	}
	return time.Duration(sec) * time.Second
}

// RolledBackError is Apply's answer for a block the agent gave up on: it did
// not come up and the previous one was put back, or it is the one given up on
// earlier. Rollback is what the panel is told (chainRolledBack).
type RolledBackError struct {
	Err      error
	Rollback dto.ChainRollback
}

func (e *RolledBackError) Error() string { return e.Err.Error() }
func (e *RolledBackError) Unwrap() error { return e.Err }

// RolledBack is the rollback an Apply error carries, nil for any other error.
func RolledBack(err error) *dto.ChainRollback {
	var rb *RolledBackError
	if errors.As(err, &rb) {
		r := rb.Rollback
		return &r
	}
	return nil
}

// blockKey is the block as compared for "the same one": the part of it that
// restarts the process (processPart), its config compacted. The failover
// settings and rollbackSec are not in it: changing them does not make a block
// that failed to come up a different one.
func blockKey(b *dto.NodeChain) []byte {
	k, err := json.Marshal(processPart(b))
	if err != nil {
		return nil
	}
	return k
}

// ansiSeq matches the terminal escape sequences sing-box colours its log lines
// with (CSI ... final byte, and the OSC form): they have no place in a reason
// an operator reads in the panel.
var ansiSeq = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)

func stripANSI(s string) string { return ansiSeq.ReplaceAllString(s, "") }

// refusedFile is the file beside chain.pid that holds the block given up on.
func (m *Manager) refusedFile() string {
	return filepath.Join(filepath.Dir(m.pidPath()), "chain.refused")
}

type refusedRecord struct {
	Key string `json:"key"` // sha of blockKey of the block given up on
	// Prev is the same of the block the rollback went back to: a restarted
	// agent restoring it must not make the refused one forgotten.
	Prev   string `json:"prev,omitempty"`
	Reason string `json:"reason"`
	At     string `json:"at"`
}

// 26.1: the file holds a list of records (at most dto.ChainRefusedMax, the
// oldest dropped), so a second bad block does not make the first one forgotten.
// A 25.1 file holds one record as a bare object; it is read as a list of one.

// refusedLocked is the refused blocks, read from disk when the agent holds none
// in memory (a restarted agent, or a file an operator put back). m.mu is held.
func (m *Manager) refusedLocked() []refusedRecord {
	if len(m.refused) == 0 {
		m.refused = m.loadRefused()
	}
	return m.refused
}

func (m *Manager) loadRefused() []refusedRecord {
	b, err := os.ReadFile(m.refusedFile())
	if err != nil {
		return nil
	}
	var list []refusedRecord
	if json.Unmarshal(b, &list) != nil {
		var one refusedRecord
		if json.Unmarshal(b, &one) != nil {
			return nil
		}
		list = []refusedRecord{one}
	}
	out := list[:0]
	for _, r := range list {
		if r.Key != "" {
			r.Reason = stripANSI(r.Reason)
			out = append(out, r)
		}
	}
	if len(out) > dto.ChainRefusedMax {
		out = out[len(out)-dto.ChainRefusedMax:]
	}
	return out
}

// persistRefusedLocked writes m.refused (or removes the file when it is empty).
// m.mu is held.
func (m *Manager) persistRefusedLocked() {
	if len(m.refused) == 0 {
		if err := os.Remove(m.refusedFile()); err != nil && !os.IsNotExist(err) {
			m.cfg.Logger.Warn("chain: cannot remove the refused-block file", "err", err)
		}
		return
	}
	body, _ := json.Marshal(m.refused)
	if err := os.MkdirAll(filepath.Dir(m.refusedFile()), 0o755); err == nil {
		err = atomicfile.Write(m.refusedFile(), body, 0o600)
		if err != nil {
			m.cfg.Logger.Warn("chain: cannot record the refused block, an agent restart will try it again", "err", err)
		}
	}
}

// saveRefused adds the block given up on to the list, on disk too.
func (m *Manager) saveRefused(key, prev []byte, rb dto.ChainRollback) {
	rec := refusedRecord{Key: shaHex(key), Prev: shaHex(prev), Reason: rb.Reason, At: rb.At}
	m.mu.Lock()
	defer m.mu.Unlock()
	list := make([]refusedRecord, 0, len(m.refusedLocked())+1)
	for _, r := range m.refused {
		if r.Key != rec.Key {
			list = append(list, r)
		}
	}
	list = append(list, rec)
	if len(list) > dto.ChainRefusedMax {
		list = list[len(list)-dto.ChainRefusedMax:]
	}
	m.refused = list
	m.persistRefusedLocked()
}

// Retry (26.1) lifts the refusal of the block with this key ("all": every one),
// so the next push of that block is tried again. It returns how many were
// lifted; a key that is not refused lifts none. The rollback shown in /healthz
// stays until a block comes up: the running config is still the one it went
// back to.
func (m *Manager) Retry(key string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := m.refusedLocked()
	kept := make([]refusedRecord, 0, len(list))
	for _, r := range list {
		if key != "all" && r.Key != key {
			kept = append(kept, r)
		}
	}
	cleared := len(list) - len(kept)
	if cleared > 0 {
		m.refused = kept
		m.persistRefusedLocked()
		m.cfg.Logger.Info("chain: refused blocks lifted by the panel's retry", "key", key, "count", cleared)
	}
	return cleared
}

// refusedStatusLocked is the list /healthz reports. m.mu is held.
func (m *Manager) refusedStatusLocked() []dto.ChainRefused {
	list := m.refusedLocked()
	if len(list) == 0 {
		return nil
	}
	out := make([]dto.ChainRefused, 0, len(list))
	for _, r := range list {
		out = append(out, dto.ChainRefused{Key: r.Key, At: r.At, Reason: r.Reason})
	}
	return out
}

// refusedBefore is the answer for a block the rollback gave up on, in this
// process or in an earlier one of the agent, nil for any other.
func (m *Manager) refusedBefore(block *dto.NodeChain) error {
	key := shaHex(blockKey(block))
	m.mu.Lock()
	defer m.mu.Unlock()
	var rec *refusedRecord
	for _, r := range m.refusedLocked() {
		if r.Key == key {
			r := r
			rec = &r
		}
	}
	if rec == nil {
		return nil
	}
	rb := dto.ChainRollback{Reason: stripANSI(rec.Reason), At: rec.At}
	m.rolledBack = &rb
	err := fmt.Errorf("this chain config did not come up at %s (%s) and the previous one runs again: "+
		"not tried again until it changes", rb.At, rb.Reason)
	if m.accepted == nil {
		// A restarted agent: nothing runs on its authority, and it says why.
		m.held = true
		m.lastErr = err.Error()
	}
	return &RolledBackError{Err: err, Rollback: rb}
}

// forgetRollbackFor is the rule for "this block is in force" (it came up, was
// adopted, or was pushed while running). 27.3: a refusal whose key is that
// block is dropped (it came up, so it is not bad); a refusal whose prev is that
// block is KEPT, whether or not it was adopted (a restart that starts the
// block the rollback went back to says nothing about the refused one, and the
// next push of the refused block must not restart the clients again); every
// other refusal is dropped, as before. The rollback /healthz shows (26.1) is
// the latest kept refusal's, nil when none is kept. Pushing the running block
// is no longer a way to lift refusals: POST /chain/retry is (25.1 removed the
// file there as an operator's way out; the retry is that way now).
func (m *Manager) forgetRollbackFor(block *dto.NodeChain) {
	k := shaHex(blockKey(block))
	m.mu.Lock()
	defer m.mu.Unlock()
	list := m.refusedLocked()
	kept := make([]refusedRecord, 0, len(list))
	for _, r := range list {
		if r.Prev == k && r.Key != k {
			kept = append(kept, r)
		}
	}
	m.rolledBack = nil
	if n := len(kept); n > 0 {
		m.rolledBack = &dto.ChainRollback{Reason: kept[n-1].Reason, At: kept[n-1].At}
	}
	if len(kept) != len(list) {
		m.refused = kept
		m.persistRefusedLocked()
	}
}

// settle holds the process Apply just started to coming up, and rolls back to
// prev when it does not. Nil: it is up (or there is nothing to verify with).
func (m *Manager) settle(ctx context.Context, proc engine, block, prev *dto.NodeChain, prevFile []byte) error {
	if m.cfg.Listening == nil {
		m.forgetRollbackFor(block)
		return nil
	}
	if prev == nil {
		// Nothing to go back to, so waiting decides nothing: the supervisor
		// keeps trying as it always did, and the user's cores are not held up
		// for the window of the chain (an agent restart, the first push). The
		// verdict is only logged.
		m.forgetRollbackFor(block)
		go func() {
			if reason := m.waitUp(m.cfg.Lifetime, proc, block); reason != "" && m.currentProc() == proc {
				m.cfg.Logger.Error("the new chain config did not come up and there is no earlier one to return to",
					"reason", reason)
			}
		}()
		return nil
	}
	reason := m.waitUp(ctx, proc, block)
	if reason == "" {
		m.forgetRollbackFor(block)
		return nil
	}
	return m.rollback(ctx, proc, block, prev, prevFile, reason)
}

func (m *Manager) currentProc() engine {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.proc
}

// waitUp is "" when the process is up, else why it is not. A context that
// ends (the push's, the agent's) is not a failure of the config. The first
// exit of the process is let be: the supervisor restarts it, and the window
// goes on; the second exit, or the window ending, is the verdict.
func (m *Manager) waitUp(ctx context.Context, proc engine, block *dto.NodeChain) string {
	settle := m.cfg.SettleFor
	if settle <= 0 {
		settle = time.Second
	}
	window := rollbackWindow(block)
	base := m.spawns.Load()
	deadline := time.Now().Add(window)
	var upSince time.Time
	exits, wasRunning := 0, true
	t := time.NewTicker(rollbackPoll)
	defer t.Stop()
	for {
		// spawns is read before running: a process counted in respawns is
		// then older than the running flag.
		respawns := int(m.spawns.Load() - base)
		running := proc.Running()
		if wasRunning && !running {
			exits++
		}
		wasRunning = running
		// A respawn is an exit even when the poll missed it, and a process
		// that is down now after a respawn is one more: a process that dies
		// in a few milliseconds is not seen running by a late poll (a loaded
		// host), and its exit would wait for the next respawn.
		exits = max(exits, respawns)
		if respawns > 0 && !running {
			exits = max(exits, respawns+1)
		}
		if exits >= 2 {
			return "the chain process exited twice right after it started: " + proc.ExitReason()
		}
		if running && m.listening(block) {
			if upSince.IsZero() {
				upSince = time.Now()
			}
			if time.Since(upSince) >= settle {
				return ""
			}
		} else {
			upSince = time.Time{}
		}
		if time.Now().After(deadline) {
			if exits > 0 && !running {
				return fmt.Sprintf("the chain process exited and was not up again within %s: %s", window, proc.ExitReason())
			}
			return fmt.Sprintf("its socks ports were not listening within %s", window)
		}
		select {
		case <-ctx.Done():
			return ""
		case <-m.cfg.Lifetime.Done():
			return ""
		case <-t.C:
		}
	}
}

func (m *Manager) listening(block *dto.NodeChain) bool {
	for _, s := range block.Socks {
		if s.Port > 0 && !m.cfg.Listening(s.Port) {
			return false
		}
	}
	return true
}

// rollback puts prev back in force after block did not come up.
func (m *Manager) rollback(ctx context.Context, failed engine, block, prev *dto.NodeChain, prevFile []byte, reason string) error {
	reason = stripANSI(reason)
	m.cfg.Logger.Error("the new chain config did not come up, returning to the previous one", "reason", reason)
	_ = failed.Stop(context.Background())
	m.reapLeftover()

	why := fmt.Errorf("the new chain config did not come up (%s); the previous one is back", reason)
	// The bytes that were on disk, not prev.Config: after an agent restart that
	// is the store's re-indented spelling, and the operator's before/after sha
	// of the file must match.
	back := prevFile
	if len(back) == 0 {
		back = withChainDNS(prev.Config)
	}
	if err := writeConfig(m.cfg.ConfigPath, back); err != nil {
		m.mu.Lock()
		m.proc = nil
		m.mu.Unlock()
		return m.fail(fmt.Errorf("%w, but writing it failed: %v", why, err))
	}
	// The tunnels the block changed go back with it; best effort, the process
	// does not need them to start.
	if err := m.applyTunnels(ctx, prev.Tunnels); err != nil {
		m.cfg.Logger.Warn("rollback: the previous leg tunnels did not all come back", "err", err)
	}
	proc := m.newProc()
	if err := proc.Start(m.cfg.Lifetime); err != nil {
		m.mu.Lock()
		m.proc = nil
		m.mu.Unlock()
		return m.fail(fmt.Errorf("%w, but starting it failed: %v", why, err))
	}
	restored := *prev
	m.mu.Lock()
	m.proc = proc
	m.accepted = &restored
	m.socks = append([]dto.ChainSocks(nil), prev.Socks...)
	m.tproxyPort = tproxyPortOf(prev)
	m.lastErr = ""
	rb := dto.ChainRollback{Reason: reason, At: time.Now().UTC().Format(time.RFC3339)}
	m.rolledBack = &rb
	m.mu.Unlock()
	m.saveRefused(blockKey(block), blockKey(prev), rb)
	m.stats.reconfigure(m.cfg.Lifetime, prev.Config, m.clashErr)
	m.stats.reconfigureFailover(m.cfg.Lifetime, prev.Config, prev.Failover, m.cfg.Logger, m.clashErr)
	m.cfg.Logger.Warn("chain rolled back to the previous config", "reason", reason, "config", m.cfg.ConfigPath)
	return &RolledBackError{Err: why, Rollback: rb}
}
