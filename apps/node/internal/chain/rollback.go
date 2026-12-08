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
	"bytes"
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

// saveRefused writes the block given up on to disk; m.mu is not held.
func (m *Manager) saveRefused(key, prev []byte, rb dto.ChainRollback) {
	body, _ := json.Marshal(refusedRecord{Key: shaHex(key), Prev: shaHex(prev), Reason: rb.Reason, At: rb.At})
	if err := os.MkdirAll(filepath.Dir(m.refusedFile()), 0o755); err == nil {
		err = atomicfile.Write(m.refusedFile(), body, 0o600)
		if err != nil {
			m.cfg.Logger.Warn("chain: cannot record the refused block, an agent restart will try it again", "err", err)
		}
	}
}

func (m *Manager) loadRefused() (refusedRecord, bool) {
	b, err := os.ReadFile(m.refusedFile())
	if err != nil {
		return refusedRecord{}, false
	}
	var r refusedRecord
	if json.Unmarshal(b, &r) != nil || r.Key == "" {
		return refusedRecord{}, false
	}
	return r, true
}

// refusedBefore is the answer for a block the rollback gave up on, in this
// process or in an earlier one of the agent, nil for any other.
func (m *Manager) refusedBefore(block *dto.NodeChain) error {
	key := blockKey(block)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rejected == nil || m.rolledBack == nil {
		if rec, ok := m.loadRefused(); ok && rec.Key == shaHex(key) {
			m.rejected, m.rolledBack = key, &dto.ChainRollback{Reason: stripANSI(rec.Reason), At: rec.At}
		}
	}
	if m.rejected == nil || m.rolledBack == nil || !bytes.Equal(m.rejected, key) {
		return nil
	}
	err := fmt.Errorf("this chain config did not come up at %s (%s) and the previous one runs again: "+
		"not tried again until it changes", m.rolledBack.At, m.rolledBack.Reason)
	if m.accepted == nil {
		// A restarted agent: nothing runs on its authority, and it says why.
		m.held = true
		m.lastErr = err.Error()
	}
	return &RolledBackError{Err: err, Rollback: *m.rolledBack}
}

// forgetRollbackFor is forgetRollback for a block that was just put in force
// by an Apply that is not a repeat of the running one. A restarted agent that
// restores the block the rollback had gone back to keeps the file: the panel's
// next push of the refused block is still refused.
func (m *Manager) forgetRollbackFor(block *dto.NodeChain) {
	m.mu.Lock()
	live := m.rolledBack != nil
	m.mu.Unlock()
	if !live {
		if rec, ok := m.loadRefused(); ok && rec.Prev == shaHex(blockKey(block)) {
			return
		}
	}
	m.forgetRollback()
}

// forgetRollback clears the rollback state: the block that failed is no longer
// the one asked for.
func (m *Manager) forgetRollback() {
	m.mu.Lock()
	m.rolledBack, m.rejected = nil, nil
	m.mu.Unlock()
	if err := os.Remove(m.refusedFile()); err != nil && !os.IsNotExist(err) {
		m.cfg.Logger.Warn("chain: cannot remove the refused-block file", "err", err)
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
		back = prev.Config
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
	m.rejected = blockKey(block)
	m.rolledBack = &rb
	m.mu.Unlock()
	m.saveRefused(m.rejected, blockKey(prev), rb)
	m.stats.reconfigure(m.cfg.Lifetime, prev.Config, m.clashErr)
	m.stats.reconfigureFailover(m.cfg.Lifetime, prev.Config, prev.Failover, m.cfg.Logger, m.clashErr)
	m.cfg.Logger.Warn("chain rolled back to the previous config", "reason", reason, "config", m.cfg.ConfigPath)
	return &RolledBackError{Err: why, Rollback: rb}
}
