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
// block's rollbackSec (15 s when absent): the process alive and every socks
// port accepting connections, for SettleFor in a row. When it does not, the
// failed process is stopped, the previous accepted config is written back and
// started, the rollback is said in the log and in /healthz (chain.rolledBack),
// and the block is remembered as given up: the same block pushed again is
// refused at once, not tried (and restarted) on every push, until it changes.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"strconv"
	"time"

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

// blockKey is the block as compared for "the same one": its config compacted.
func blockKey(b *dto.NodeChain) []byte {
	k, err := json.Marshal(compactBlock(b))
	if err != nil {
		return nil
	}
	return k
}

// refusedBefore is the answer for a block the rollback gave up on, nil for any
// other.
func (m *Manager) refusedBefore(block *dto.NodeChain) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.rejected == nil || m.rolledBack == nil || !bytes.Equal(m.rejected, blockKey(block)) {
		return nil
	}
	return fmt.Errorf("this chain config did not come up at %s (%s) and the previous one runs again: "+
		"not tried again until it changes", m.rolledBack.At, m.rolledBack.Reason)
}

// forgetRollback clears the rollback state: the block that failed is no longer
// the one asked for.
func (m *Manager) forgetRollback() {
	m.mu.Lock()
	m.rolledBack, m.rejected = nil, nil
	m.mu.Unlock()
}

// settle holds the process Apply just started to coming up, and rolls back to
// prev when it does not. Nil: it is up (or there is nothing to verify with).
func (m *Manager) settle(ctx context.Context, proc engine, block, prev *dto.NodeChain) error {
	if m.cfg.Listening == nil {
		m.forgetRollback()
		return nil
	}
	reason := m.waitUp(ctx, proc, block)
	if reason == "" {
		m.forgetRollback()
		return nil
	}
	if prev == nil {
		// Nothing to go back to: the supervisor keeps trying, as it always did.
		m.cfg.Logger.Error("the new chain config did not come up and there is no earlier one to return to",
			"reason", reason)
		return nil
	}
	return m.rollback(ctx, proc, block, prev, reason)
}

// waitUp is "" when the process is up, else why it is not. A context that
// ends (the push's, the agent's) is not a failure of the config.
func (m *Manager) waitUp(ctx context.Context, proc engine, block *dto.NodeChain) string {
	settle := m.cfg.SettleFor
	if settle <= 0 {
		settle = time.Second
	}
	window := rollbackWindow(block)
	base := m.spawns.Load()
	deadline := time.Now().Add(window)
	var upSince time.Time
	t := time.NewTicker(rollbackPoll)
	defer t.Stop()
	for {
		if !proc.Running() || m.spawns.Load() != base {
			return "the chain process exited right after it started: " + proc.ExitReason()
		}
		if m.listening(block) {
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
func (m *Manager) rollback(ctx context.Context, failed engine, block, prev *dto.NodeChain, reason string) error {
	m.cfg.Logger.Error("the new chain config did not come up, returning to the previous one", "reason", reason)
	_ = failed.Stop(context.Background())
	m.reapLeftover()

	why := fmt.Errorf("the new chain config did not come up (%s); the previous one is back", reason)
	if err := writeConfig(m.cfg.ConfigPath, prev.Config); err != nil {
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
	m.rejected = blockKey(block)
	m.rolledBack = &dto.ChainRollback{Reason: reason, At: time.Now().UTC().Format(time.RFC3339)}
	m.mu.Unlock()
	m.stats.reconfigure(m.cfg.Lifetime, prev.Config, m.clashErr)
	m.stats.reconfigureFailover(m.cfg.Lifetime, prev.Config, prev.Failover, m.cfg.Logger, m.clashErr)
	m.cfg.Logger.Warn("chain rolled back to the previous config", "reason", reason, "config", m.cfg.ConfigPath)
	return why
}
