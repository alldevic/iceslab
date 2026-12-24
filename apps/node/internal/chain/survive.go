package chain

// 23.6: the chain survives the agent.
//
// Until now the chain process died with the agent: it lived in the agent's
// cgroup, the unit's default KillMode kills a cgroup, and the agent's own
// shutdown cancelled the context the process was bound to. So every restart of
// the agent, an update included, cut every connection riding the cascade on the
// node, and an in-place agent update was not something the installer could offer.
//
// The design, and why it is this one:
//
//   - The chain is started under `systemd-run --scope`: a transient scope is a
//     cgroup of its own, so `systemctl restart iceslab-node` (KillMode left at
//     its default, control-group) kills the agent's cgroup and not the chain's.
//     The alternative, KillMode=process on the agent's unit, would spare EVERY
//     core process, not only the chain: an agent that crashed or was OOM-killed
//     would leave xray and hysteria running on stale config while the next agent
//     start spawns a second copy onto the same ports. Only the chain is meant
//     to outlive the agent, so only the chain leaves the cgroup.
//   - The process is Detached (core/subprocess): not bound to the agent's
//     context, its output in a file the agent tails, not a pipe that closes
//     with the agent and kills the process with SIGPIPE on its next line.
//   - A pid file beside the config says which process is ours: pid, its start
//     time (a recycled pid is not it), and the sha256 of the config it was
//     started on. The agent, on the first push that carries a chain block,
//     adopts a live process whose cmdline is exactly `<sing-box> run -c <our
//     config>`, whose start time matches, and whose config (the record and the
//     file on disk) is the block's, by meaning (24.1: canonSHA, not bytes): it supervises it and starts
//     nothing. Any other case is what it was: the old process is stopped and a
//     new one started.
//   - An adopted process is not our child, so no Wait: it is polled. On its
//     death the supervisor starts a fresh one, with the backoff of the
//     RestartForever policy (2 s doubling to a minute).
//
// Everything is gated by Config.Survive; unset (tests, a dev box) the chain is
// what it was and dies with the agent.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/atomicfile"
	"github.com/icecompany-tech/iceslab/apps/node/internal/core/subprocess"
)

// pidRecord is what the pid file holds.
type pidRecord struct {
	PID    int
	Start  uint64 // /proc/<pid>/stat field 22, clock ticks since boot
	SHA    string // sha256 hex of the config the process was started on
	Config string
}

func (r pidRecord) encode() []byte {
	return []byte(fmt.Sprintf("pid=%d\nstart=%d\nsha=%s\nconfig=%s\n", r.PID, r.Start, r.SHA, r.Config))
}

func parsePidRecord(b []byte) (pidRecord, bool) {
	var r pidRecord
	seen := 0
	for _, line := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		switch k {
		case "pid":
			n, err := strconv.Atoi(v)
			if err != nil || n <= 1 {
				return r, false
			}
			r.PID = n
			seen++
		case "start":
			n, err := strconv.ParseUint(v, 10, 64)
			if err != nil {
				return r, false
			}
			r.Start = n
			seen++
		case "sha":
			r.SHA = v
			seen++
		case "config":
			r.Config = v
		}
	}
	return r, seen == 3 && r.SHA != ""
}

func shaHex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// canonSHA is the sha256 of a JSON config by its MEANING, not its bytes (24.1).
// The first push writes the block's bytes as the panel sent them, while the
// agent's store (json.MarshalIndent of a RawMessage: re-indented, `<` `>` `&`
// as \u003c...) hands the same config back in other bytes, so a byte sha made
// every restart of the agent look like a config change and restarted the chain.
// Decoded and encoded again (numbers kept as written, keys sorted, one escaping)
// two spellings of one config have one sha. Not JSON: its raw sha.
func canonSHA(b []byte) string {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return shaHex(b)
	}
	if _, err := dec.Token(); err != io.EOF {
		return shaHex(b)
	}
	out, err := json.Marshal(v)
	if err != nil {
		return shaHex(b)
	}
	return shaHex(out)
}

// shaMatches says whether a pid record's sha stands for the config b: the
// meaning-sha it is written with now, or the sha of the raw or the compacted
// bytes, which is what an agent before 24.1 wrote (a process it left running is
// still adopted, on the bytes it was started with).
func shaMatches(recSHA string, b []byte) bool {
	if recSHA == canonSHA(b) || recSHA == shaHex(b) {
		return true
	}
	var buf bytes.Buffer
	return json.Compact(&buf, b) == nil && recSHA == shaHex(buf.Bytes())
}

func (m *Manager) pidPath() string {
	if m.cfg.PidFile != "" {
		return m.cfg.PidFile
	}
	return filepath.Join(filepath.Dir(m.cfg.ConfigPath), "chain.pid")
}

func (m *Manager) logPath() string {
	if m.cfg.LogFile != "" {
		return m.cfg.LogFile
	}
	return filepath.Join(filepath.Dir(m.cfg.ConfigPath), "chain.log")
}

// onStart is Subprocess.OnStart of every chain process.
func (m *Manager) onStart(pid int) {
	m.spawns.Add(1)
	if m.cfg.Survive {
		m.recordStart(pid)
	}
	m.stats.processStarted()
}

// recordStart is the part of onStart: the process the agent just spawned, and the
// config it was spawned on, go into the pid file.
func (m *Manager) recordStart(pid int) {
	start, ok := procStart(pid)
	cfg, err := os.ReadFile(m.cfg.ConfigPath)
	if !ok || err != nil {
		m.cfg.Logger.Warn("chain: cannot record the process for adoption, an agent restart will restart it",
			"pid", pid, "readStart", ok, "readConfig", err)
		_ = os.Remove(m.pidPath())
		return
	}
	rec := pidRecord{PID: pid, Start: start, SHA: canonSHA(cfg), Config: m.cfg.ConfigPath}
	if err := atomicfile.Write(m.pidPath(), rec.encode(), 0o600); err != nil {
		m.cfg.Logger.Warn("chain: cannot write the pid file", "path", m.pidPath(), "err", err)
	}
}

// liveRecord is the pid file's process, when it is alive and is OUR sing-box on
// OUR config: same start time (a recycled pid has another), cmdline
// `<binary> run -c <config>`. The executable behind /proc/<pid>/exe is not
// compared: an upgrade replaces the file ("(deleted)") and the cmdline is what
// names the binary and the config.
func (m *Manager) liveRecord() (pidRecord, bool) {
	b, err := os.ReadFile(m.pidPath())
	if err != nil {
		return pidRecord{}, false
	}
	rec, ok := parsePidRecord(b)
	if !ok || m.cfg.BinaryPath == "" {
		return rec, false
	}
	start, alive := procStart(rec.PID)
	if !alive || start != rec.Start {
		return rec, false
	}
	if !m.isChainProc(rec.PID) {
		return rec, false
	}
	return rec, true
}

// isChainProc: the process's cmdline is exactly `<binary> run -c <config>` of
// THIS chain. The client-core sing-box processes run on other config paths, so
// they never match; nothing else is ever taken for the chain.
func (m *Manager) isChainProc(pid int) bool {
	if m.cfg.BinaryPath == "" {
		return false
	}
	argv, ok := procCmdline(pid)
	n := len(argv)
	if !ok || n < 4 || argv[n-3] != "run" || argv[n-2] != "-c" || argv[n-1] != m.cfg.ConfigPath {
		return false
	}
	// `<binary> run -c <config>`; a script the kernel started through its
	// interpreter reads `<interp> <binary> run -c <config>`, so the binary may
	// also be the second word.
	return argv[0] == m.cfg.BinaryPath || (n == 5 && argv[1] == m.cfg.BinaryPath)
}

// adoptCandidate looks for a chain process left by an earlier agent. It returns
// it as an adopted process, and whether it runs exactly cfg. The caller adopts
// it when it does, and stops it otherwise: a chain running another config is
// not one to leave holding the ports.
func (m *Manager) adoptCandidate(cfg []byte) (ad *adopted, same bool) {
	if !m.cfg.Survive {
		return nil, false
	}
	rec, ok := m.liveRecord()
	if !ok {
		_ = os.Remove(m.pidPath())
		return nil, false
	}
	ad = newAdopted(rec, m.cfg.AdoptPoll)
	onDisk, err := os.ReadFile(m.cfg.ConfigPath)
	// 29.2: the block's config with the chain's DNS, or without it (a process
	// an agent before 29.2 started): neither is a reason to restart it.
	ofBlock := shaMatches(rec.SHA, cfg) || shaMatches(rec.SHA, withChainDNS(cfg))
	same = err == nil && ofBlock && shaMatches(rec.SHA, onDisk)
	return ad, same
}

// engine is what the manager supervises: a process it started or one it adopted.
type engine interface {
	Running() bool
	Stop(ctx context.Context) error
	ExitReason() string
}

// adopted is a chain process the agent did not start. It is not our child, so
// it is polled, not waited on.
type adopted struct {
	rec  pidRecord
	poll time.Duration

	mu       sync.Mutex
	stopping bool
	gone     chan struct{} // closed once the process is gone
	stopTail chan struct{}
	exitedAt time.Time
}

func newAdopted(rec pidRecord, poll time.Duration) *adopted {
	if poll <= 0 {
		poll = time.Second
	}
	return &adopted{rec: rec, poll: poll, gone: make(chan struct{}), stopTail: make(chan struct{})}
}

func (a *adopted) alive() bool {
	start, ok := procStart(a.rec.PID)
	return ok && start == a.rec.Start
}

func (a *adopted) Running() bool {
	select {
	case <-a.gone:
		return false
	default:
	}
	return a.alive()
}

func (a *adopted) ExitReason() string {
	return fmt.Sprintf("the chain process %d, adopted after an agent restart, exited", a.rec.PID)
}

// watch polls until the process is gone, then reports unless it was stopped.
func (a *adopted) watch(onExit func()) {
	t := time.NewTicker(a.poll)
	defer t.Stop()
	for range t.C {
		if a.alive() {
			continue
		}
		a.mu.Lock()
		stopping := a.stopping
		a.exitedAt = time.Now()
		a.mu.Unlock()
		close(a.gone)
		close(a.stopTail)
		if !stopping {
			onExit()
		}
		return
	}
}

// Stop is SIGTERM to the group, then SIGKILL after the same grace period as a
// child's Stop.
func (a *adopted) Stop(context.Context) error {
	a.mu.Lock()
	a.stopping = true
	a.mu.Unlock()
	if !a.alive() {
		return nil
	}
	signalGroup(a.rec.PID, false)
	deadline := time.Now().Add(subprocess.StopGracePeriod)
	for time.Now().Before(deadline) {
		if !a.alive() {
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	signalGroup(a.rec.PID, true)
	for i := 0; i < 100 && a.alive(); i++ {
		time.Sleep(20 * time.Millisecond)
	}
	return fmt.Errorf("chain process %d did not stop within %s, killed", a.rec.PID, subprocess.StopGracePeriod)
}

// adopt puts an adopted process under supervision: its log file tailed from the
// end, and a respawn when it dies.
func (m *Manager) adopt(ad *adopted) {
	m.trimLog()
	var from int64
	if st, err := os.Stat(m.logPath()); err == nil {
		from = st.Size()
	}
	w := subprocess.NewLogWriterHook(m.cfg.Logger, slog.LevelError, "chain", m.stats.observe)
	go subprocess.TailFile(m.logPath(), from, w, ad.stopTail, 0, 0)
	go ad.watch(func() { m.respawnAfter(ad) })
}

// respawnAfter is the RestartForever policy for an adopted process that died:
// a fresh process after a pause growing from DefaultRestartBackoff to
// MaxRestartBackoff, retried while the exec fails, abandoned when an Apply
// replaced or withdrew the chain meanwhile or the agent is going down.
func (m *Manager) respawnAfter(ad *adopted) {
	m.cfg.Logger.Warn("chain: the adopted process exited, starting a new one", "pid", ad.rec.PID)
	backoff := subprocess.DefaultRestartBackoff
	if m.cfg.AdoptBackoff > 0 {
		backoff = m.cfg.AdoptBackoff
	}
	for {
		t := time.NewTimer(backoff)
		select {
		case <-m.cfg.Lifetime.Done():
			t.Stop()
			return
		case <-t.C:
		}
		m.applyMu.Lock()
		m.mu.Lock()
		cur := m.proc
		m.mu.Unlock()
		if cur != engine(ad) {
			m.applyMu.Unlock()
			return
		}
		m.addChainDNS()
		proc := m.newProc()
		err := proc.Start(m.cfg.Lifetime)
		if err == nil {
			m.mu.Lock()
			m.proc = proc
			m.mu.Unlock()
			m.applyMu.Unlock()
			return
		}
		m.applyMu.Unlock()
		m.cfg.Logger.Error("chain: starting a process after the adopted one exited failed", "err", err)
		if backoff *= 2; backoff > subprocess.MaxRestartBackoff {
			backoff = subprocess.MaxRestartBackoff
		}
	}
}

// addChainDNS (29.2) rewrites the file of the block in force when it is the one
// an earlier agent wrote, without the chain's DNS: the process that ran on it is
// gone, so the next one gets the section. Any other file is left alone. Under
// applyMu.
func (m *Manager) addChainDNS() {
	block := m.Accepted()
	if block == nil {
		return
	}
	want := withChainDNS(block.Config)
	onDisk, err := os.ReadFile(m.cfg.ConfigPath)
	if err != nil || canonSHA(onDisk) != canonSHA(block.Config) || canonSHA(onDisk) == canonSHA(want) {
		return
	}
	if err := writeConfig(m.cfg.ConfigPath, want); err != nil {
		m.cfg.Logger.Warn("chain: cannot add the chain's DNS to the config, starting it as it is", "err", err)
	}
}

// reapOrphan stops a chain process left by an earlier agent that this agent is
// not going to keep (another config, or no chain at all), and forgets the record.
func (m *Manager) reapOrphan(ad *adopted) {
	if ad != nil {
		m.cfg.Logger.Info("chain: stopping the process an earlier agent left, it runs another config", "pid", ad.rec.PID)
		_ = ad.Stop(context.Background())
	}
	_ = os.Remove(m.pidPath())
	m.reapStray()
}

// reapStray (25.2) stops a chain process nobody recorded: the pid file is gone
// or stale (a failed write, removed by hand, an installer --reset), yet the
// process still holds the chain's ports and a new one would loop on "address
// already in use". Found by cmdline, `<binary> run -c <this config>` exactly
// (isChainProc), so no other process is touched.
func (m *Manager) reapStray() {
	for _, pid := range procList() {
		if pid == os.Getpid() || !m.isChainProc(pid) {
			continue
		}
		start, ok := procStart(pid)
		if !ok {
			continue
		}
		m.cfg.Logger.Warn("chain: stopping a chain process with no pid file, it holds the ports", "pid", pid)
		_ = newAdopted(pidRecord{PID: pid, Start: start}, m.cfg.AdoptPoll).Stop(context.Background())
	}
}

// reapLeftover is reapOrphan for the callers that have no candidate in hand:
// the chain is being withdrawn, or a fresh process is about to take the ports.
func (m *Manager) reapLeftover() {
	if !m.cfg.Survive {
		return
	}
	var ad *adopted
	if rec, ok := m.liveRecord(); ok {
		ad = newAdopted(rec, m.cfg.AdoptPoll)
	}
	m.reapOrphan(ad)
}

// newProc is the Subprocess every fresh chain start uses.
func (m *Manager) newProc() *subprocess.Subprocess {
	cfg := subprocess.Config{
		Name:   "chain",
		Binary: m.cfg.BinaryPath,
		Args:   []string{"run", "-c", m.cfg.ConfigPath},
		Logger: m.cfg.Logger,
		OnLine: m.stats.observe,
		// Every spawn, the supervisor's respawns included: the failover
		// controller re-applies its decision on the new process at once.
		OnStart: m.onStart,
		// Not under the five-restart policy of the user cores (the one
		// exception, see TestEveryCoreSpawnsUnderTheSharedRestartPolicy): the
		// chain carries the channels of every entry protocol, and on the 21.1
		// stand it stayed down after the cap although its binary was back. It
		// is respawned without a limit, the pause growing to a minute; the
		// healthcheck says "not running" for as long as it is down.
		RestartForever: true,
		RestartBackoff: subprocess.DefaultRestartBackoff,
	}
	if m.cfg.Survive {
		m.trimLog()
		cfg.Detached = true
		cfg.LogFile = m.logPath()
		cfg.Launcher = m.launcher
	}
	return subprocess.New(cfg)
}

// launcher is the argv prefix of a spawn: a transient scope when systemd can
// give one, else nothing (the chain then lives in the agent's cgroup and an
// agent restart cuts it, said once in the log).
func (m *Manager) launcher() []string {
	if m.cfg.Launcher != nil {
		return m.cfg.Launcher()
	}
	// 25.2: a transient failure of the probe is not remembered, the next spawn
	// asks again; only an answer that cannot change (no systemd) is kept.
	m.scopeMu.Lock()
	if !m.scopeKnown {
		now := time.Now
		if m.cfg.Now != nil {
			now = m.cfg.Now
		}
		// A failed probe may cost 15 s: not repeated within scopeRetry, or every
		// respawn and the rollback window would pay it.
		if m.scopeFailAt.IsZero() || now().Sub(m.scopeFailAt) >= scopeRetry {
			m.scopeOK, m.scopeKnown = probeScope(m.cfg)
			if !m.scopeKnown {
				m.scopeFailAt = now()
			}
		}
	}
	ok := m.scopeOK
	m.scopeMu.Unlock()
	if !ok {
		return nil
	}
	return []string{"systemd-run", "--scope", "--quiet", "--collect",
		"--unit=iceslab-chain-" + strconv.FormatInt(time.Now().UnixMilli(), 10),
		"--description=Iceslab cascade chain (outlives iceslab-node)", "--"}
}

// probeScope runs a no-op in a transient scope once: systemd-run is there, the
// machine is booted by systemd and the agent's sandbox lets it reach the manager.
// A chain started under a scope that cannot start would never come up, which is
// worse than a chain that dies with the agent, so the question is asked first.
//
// known says the answer is final: ok, or no systemd here. A failed run of the
// probe is not final (a busy manager, a timeout), it is asked again.
func probeScope(cfg Config) (ok, known bool) {
	if _, err := exec.LookPath("systemd-run"); err != nil {
		return false, true
	}
	if st, err := os.Stat("/run/systemd/system"); err != nil || !st.IsDir() {
		return false, true
	}
	truePath, err := exec.LookPath("true")
	if err != nil {
		return false, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := cfg.Run(ctx, "systemd-run", "--scope", "--quiet", "--collect",
		"--unit=iceslab-chain-probe-"+strconv.Itoa(os.Getpid()), "--", truePath)
	if err != nil {
		cfg.Logger.Warn("chain: systemd-run --scope is not usable here, the chain will NOT survive an agent restart",
			"err", err, "out", strings.TrimSpace(string(out)))
		return false, false
	}
	return true, true
}

// scopeRetry is the least time between two probes after a transient failure.
const scopeRetry = 5 * time.Minute

// LogMaxBytes is the size past which the agent cuts chain.log when it starts or
// adopts the chain; LogKeepBytes is the tail it keeps. Above logrotate's 50M
// (copytruncate, installed by 25.6), so the agent only acts where logrotate did
// not: a log that grew while the agent was down or crash-looping.
const (
	LogMaxBytes  int64 = 64 << 20
	LogKeepBytes int64 = 8 << 20
)

// trimLog cuts chain.log to its last LogKeepBytes when it is over LogMaxBytes.
// The live process may hold the file O_APPEND, so it is truncated in place and
// the tail written back, never replaced.
func (m *Manager) trimLog() {
	if err := trimFile(m.logPath(), LogMaxBytes, LogKeepBytes); err != nil {
		m.cfg.Logger.Warn("chain: cannot trim the log", "path", m.logPath(), "err", err)
	}
}

func trimFile(path string, max, keep int64) error {
	st, err := os.Stat(path)
	if err != nil || st.Size() <= max {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	tail := make([]byte, keep)
	n, err := f.ReadAt(tail, st.Size()-keep)
	f.Close()
	if err != nil && err != io.EOF {
		return err
	}
	if err := os.Truncate(path, 0); err != nil {
		return err
	}
	w, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer w.Close()
	_, err = w.Write(tail[:n])
	return err
}
