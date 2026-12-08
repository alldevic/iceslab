// Package subprocess wraps `os/exec` for proxy-core binaries: it adds
// log-streaming to slog, a graceful Stop with SIGTERM-then-SIGKILL deadline,
// crash detection (a watcher goroutine on Wait() so Healthy() reflects
// real subprocess liveness), and a `Running()` query. Hysteria, Xray,
// NaiveProxy adapters all spawn an upstream binary, this package is the
// shared lifecycle manager.
package subprocess

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// StopGracePeriod is how long Stop waits for the process to exit after SIGTERM
// before escalating to SIGKILL.
const StopGracePeriod = 5 * time.Second

// DefaultMaxRestarts / DefaultRestartBackoff (N9): the crash-restart policy the
// proxy-core adapters pass to subprocess.Config. Tuned to ride out transient
// crashes (OOM blip, a flaky upstream reload) without masking a hard
// crash-loop: 5 attempts inside restartResetWindow, then give up and let the
// panel healthcheck report the core down.
const (
	DefaultMaxRestarts    = 5
	DefaultRestartBackoff = 2 * time.Second
)

// restartResetWindow (N9): a process that stays up at least this long is judged
// "stable", so its crash-restart counter resets. A single crash after a long
// healthy run isn't penalised by crashes from hours ago; a tight crash-loop
// still exhausts MaxRestarts within the window.
const restartResetWindow = 60 * time.Second

// MaxRestartBackoff is the ceiling of the growing pause of a RestartForever
// process: base, 2x base, 4x base ... up to this.
const MaxRestartBackoff = 60 * time.Second

// restartBackoff is the pause before restart number attempt (1-based) of a
// RestartForever process: base doubling per consecutive crash, never above
// MaxRestartBackoff. The shift is bounded so a long outage cannot overflow it.
func restartBackoff(base time.Duration, attempt int) time.Duration {
	if base <= 0 {
		return 0
	}
	d := base
	for i := 1; i < attempt && d < MaxRestartBackoff; i++ {
		d *= 2
	}
	if d > MaxRestartBackoff {
		d = MaxRestartBackoff
	}
	return d
}

// Memory watchdog (2026-08-04, operator request). Restart the core BEFORE it
// eats the box, instead of waiting for the kernel OOM killer to do it at a
// random moment. The honest trade: a restart drops every live connection, so
// we swap an unpredictable OOM for a predictable one. That's why the limit is
// meant to sit high (see MemoryLimitBytes) and why every restart is counted
// and reported - a watchdog nobody can see turns "cores keep dying" into
// "users complain while the panel stays green".
const defaultMemoryCheckInterval = 30 * time.Second

// var, not const, purely so tests can shrink the windows; production code never
// assigns to these.
var (
	// memoryBreachesToRestart: consecutive over-limit samples before we act.
	// One sample can catch a transient spike (a burst of connections being
	// set up); two spaced by the check interval means it actually settled
	// above the line.
	memoryBreachesToRestart = 2
	// memoryMinUptime: a process younger than this is never memory-killed.
	// Guards the one way this can go badly wrong - a limit set below the
	// core's normal footprint would otherwise produce an endless
	// kill/respawn storm. With this, the worst case is one restart per
	// memoryMinUptime, and the log says the limit is too low.
	memoryMinUptime = 5 * time.Minute
)

// RestartReason labels why the supervisor respawned the core. Reported to the
// panel so an operator can tell "the core is crashing" (a bug) from "the core
// hit the memory ceiling" (the watchdog doing its job).
type RestartReason string

const (
	RestartReasonCrash  RestartReason = "crash"
	RestartReasonMemory RestartReason = "memory"
)

// RestartEvent is handed to Config.OnRestart just before a respawn. Adapters
// accumulate these: the counters must NOT live on Subprocess, because a config
// push builds a brand-new Subprocess and would reset them to zero, which is
// exactly when an operator is looking at the number.
type RestartEvent struct {
	Reason RestartReason
	// Attempt / Max are the crash-restart budget position (RestartReasonCrash
	// only; a memory restart doesn't spend the crash budget).
	Attempt int
	Max     int
	// RSSBytes / LimitBytes are the measurement that triggered a memory
	// restart. Zero for crashes.
	RSSBytes   uint64
	LimitBytes uint64
	At         time.Time
}

type Config struct {
	// Name appears in log lines (`source=<name>`) and error messages.
	Name string
	// Binary is the absolute path to the executable.
	Binary string
	// Args are passed verbatim after the binary name.
	Args []string
	// Env is added to the agent's own environment for the child, "KEY=value"
	// each (A-265: a core whose log level is set only through its environment).
	// Empty keeps the agent's environment as it is.
	Env []string
	// Logger receives one entry per line of stdout/stderr (Info/Error level).
	Logger *slog.Logger
	// StderrLevel, when set, picks the log level of one stderr line (default
	// Error), for an engine that writes routine notices to stderr.
	StderrLevel func(line string) slog.Level
	// N9 - restart-on-crash policy. MaxRestarts == 0 (the default) disables
	// auto-restart: a crash leaves the process down until something calls Start
	// again (legacy behaviour). When > 0, the crash watcher respawns the process
	// after an UNEXPECTED exit (not a Stop), up to MaxRestarts times within
	// restartResetWindow, waiting RestartBackoff between attempts.
	MaxRestarts    int
	RestartBackoff time.Duration
	// RestartForever lifts the cap for a process whose absence takes more down
	// than itself (the cascade chain): it is respawned after every unexpected
	// exit, and a respawn that fails to exec (binary gone, restored later) is
	// retried too. The pause grows from RestartBackoff by doubling to
	// MaxRestartBackoff; a run longer than restartResetWindow starts it over.
	// MaxRestarts is ignored when this is set.
	RestartForever bool

	// MemoryLimitBytes arms the memory watchdog when > 0: the process is
	// restarted once its RSS stays above this for memoryBreachesToRestart
	// consecutive samples. Callers derive it as a PERCENTAGE of host RAM
	// rather than an absolute number, so the same agent build behaves
	// sensibly on a 1 GB and a 32 GB box.
	//
	// Set it HIGH. A restart kills every live connection (no drain exists),
	// so the ceiling should mean "this is about to end badly anyway", not
	// "this is more than I expected".
	//
	// Requires MaxRestarts > 0: the watchdog kills, and it's the crash
	// watcher that brings the process back. With auto-restart off, arming
	// this would just stop the core, so it is refused and logged.
	MemoryLimitBytes uint64
	// MemoryCheckInterval between RSS samples. Defaults to 30s.
	MemoryCheckInterval time.Duration
	// ReadRSS reads a process's resident set size in bytes. nil means the
	// platform default (/proc/<pid>/statm on Linux). Tests inject a fake to
	// drive the watchdog without a real memory hog.
	ReadRSS func(pid int) (uint64, error)
	// OnRestart is called just before each respawn (and never for a Stop).
	// Optional. Must not block: it runs on the watcher goroutine.
	OnRestart func(RestartEvent)

	// Detached (23.6) makes the process outlive the agent: it is not tied to
	// the Start ctx (a cancelled ctx stops the supervisor, not the process: no
	// exec.CommandContext, so no SIGKILL to the group), and its output goes to
	// LogFile, not through a pipe. A pipe is the other half of the tie: when
	// the agent dies the read end closes and the first line the child writes
	// after it kills a Go program with SIGPIPE. The file is read back by a
	// tailer into the same log writers, so ExitReason and the line stream are
	// what they were. LogFile is required with Detached.
	Detached bool
	LogFile  string
	// Launcher, when set, returns the argv prefix put in front of Binary on
	// each spawn (called per spawn, so a transient unit can be named afresh).
	// The chain uses it to start under `systemd-run --scope`, which moves the
	// process out of the agent's cgroup: the unit's KillMode kills a cgroup,
	// and a process in another one is not touched by an agent restart.
	Launcher func() []string
	// OnStart is called with the pid after each spawn, the first and every
	// respawn. Must not block: it runs under the lock.
	OnStart func(pid int)
	// OnLine (23.4), when set, sees every non-empty line the process writes,
	// on stdout and stderr (a Detached one: the tailed log file), before it is
	// logged. It must not block.
	OnLine func(line string)
}

// Subprocess is a single managed os/exec process. Methods are goroutine-safe.
//
// Concurrency model:
//   - Start spawns the OS process AND a watcher goroutine that blocks in
//     cmd.Wait(). When Wait returns, the watcher closes `exited` and stores
//     the error under mu. This is the SINGLE writer for ProcessState, all
//     reads (Running, Stop) take mu, so there's no data race even when the
//     process crashes mid-Healthy poll.
//   - Stop signals SIGTERM, blocks on either `exited`, the grace timeout,
//     or ctx cancellation. On timeout/cancel, it SIGKILLs and waits a
//     final time for `exited` so we never leak the watcher.
type Subprocess struct {
	cfg Config

	mu      sync.Mutex
	cmd     *exec.Cmd
	exited  chan struct{} // closed by the watcher goroutine on Wait() return
	exitErr error         // set by watcher before closing `exited`; read under mu
	// N9 - restart-on-crash bookkeeping (all under mu).
	ctx          context.Context // Start ctx, reused so a respawn stays ctx-bound
	stopping     bool            // set by Stop so the watcher won't respawn
	restartCount int             // crashes within the current reset window
	lastSpawnAt  time.Time       // when the live process was spawned
	// Memory watchdog state (under mu). memKill is set by the watchdog right
	// before it signals the process, so the crash watcher can tell an
	// intentional memory restart from a real crash and label it accordingly.
	memKill bool
	memRSS  uint64 // last RSS sample, 0 until the watchdog takes one
	// How the most recent process ended, kept past the respawn that clears
	// exitErr, and the stderr of the most recent spawn, for ExitReason.
	lastExit    error
	lastExitSet bool
	stderr      *logWriter
	stdout      *logWriter
}

// New builds a Subprocess; nothing is spawned until Start is called.
func New(cfg Config) *Subprocess {
	return &Subprocess{cfg: cfg}
}

// Start spawns the process. Stdout/stderr are streamed line-by-line into the
// configured logger. A watcher goroutine is spawned to call cmd.Wait(), its
// return marks the process as exited, which is what Running() observes.
//
// Returns an error if the binary cannot be exec'd or if Start has already
// been called.
func (s *Subprocess) Start(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cmd != nil {
		return fmt.Errorf("%s: already started", s.cfg.Name)
	}
	// Fresh Start (after New or a Stop): clear the crash-restart state so a new
	// lifecycle gets a full restart budget and isn't blocked by an old Stop.
	s.stopping = false
	s.restartCount = 0
	return s.spawnLocked(ctx)
}

// spawnLocked execs the binary and launches its crash watcher. Caller MUST hold
// s.mu and have ensured s.cmd == nil. ctx is retained on the struct so a
// crash-restart respawn stays bound to the same lifetime (ctx-cancel still
// kills it).
func (s *Subprocess) spawnLocked(ctx context.Context) error {
	binary, args := s.cfg.Binary, s.cfg.Args
	if s.cfg.Launcher != nil {
		if prefix := s.cfg.Launcher(); len(prefix) > 0 {
			binary = prefix[0]
			args = append(append(append([]string(nil), prefix[1:]...), s.cfg.Binary), s.cfg.Args...)
		}
	}
	var cmd *exec.Cmd
	if s.cfg.Detached {
		// Not CommandContext: its cancel is a kill, and ctx ends with the agent.
		cmd = exec.Command(binary, args...)
	} else {
		cmd = exec.CommandContext(ctx, binary, args...)
	}
	if len(s.cfg.Env) > 0 {
		cmd.Env = append(os.Environ(), s.cfg.Env...)
	}
	// xray writes its reason for dying ("Failed to start: ... bind: address
	// already in use") to stdout and leaves stderr empty, so stdout keeps the
	// last line that looks like a failure for ExitReason.
	stdout := &logWriter{logger: s.cfg.Logger, level: slog.LevelInfo, source: s.cfg.Name, keep: isStartFailure, onLine: s.cfg.OnLine}
	cmd.Stdout = stdout
	stderr := &logWriter{logger: s.cfg.Logger, level: slog.LevelError, source: s.cfg.Name, levelOf: s.cfg.StderrLevel, onLine: s.cfg.OnLine}
	cmd.Stderr = stderr
	var logFile *os.File
	var tailFrom int64
	if s.cfg.Detached {
		if s.cfg.LogFile == "" {
			return fmt.Errorf("spawn %s: a detached process needs a log file", s.cfg.Name)
		}
		if err := os.MkdirAll(filepath.Dir(s.cfg.LogFile), 0o755); err != nil {
			return fmt.Errorf("spawn %s: %w", s.cfg.Name, err)
		}
		f, err := os.OpenFile(s.cfg.LogFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return fmt.Errorf("spawn %s: open log file: %w", s.cfg.Name, err)
		}
		if st, err := f.Stat(); err == nil {
			tailFrom = st.Size()
		}
		logFile = f
		cmd.Stdout, cmd.Stderr = f, f
	}
	// N5 - put the child in its own process group so Stop (and ctx-cancel) can
	// signal the WHOLE group (-pgid), reaping any grandchildren the core forks
	// (helper procs, ACME/cert workers). Without this an orphaned grandchild
	// keeps the listen port and triggers a restart-storm on the next spawn.
	// Platform-specific (unix process groups); see subprocess_unix.go.
	if s.cfg.Detached {
		setOwnGroup(cmd)
	} else {
		setProcessGroup(cmd)
	}
	// N4 - bound cmd.Wait(): if a grandchild inherits the stdout/stderr fd and
	// outlives the parent, Wait() would block forever, deadlocking the watcher
	// (and any restartMu held across it). WaitDelay forces the pipes closed +
	// kills leftovers after the grace period so Wait always returns.
	cmd.WaitDelay = StopGracePeriod
	if err := cmd.Start(); err != nil {
		if logFile != nil {
			_ = logFile.Close()
		}
		return fmt.Errorf("spawn %s: %w", s.cfg.Name, err)
	}
	if logFile != nil {
		_ = logFile.Close() // the child holds its own copy
	}
	s.cmd = cmd
	s.ctx = ctx
	s.stderr = stderr
	s.stdout = stdout
	s.lastSpawnAt = time.Now()
	exited := make(chan struct{})
	s.exited = exited
	s.exitErr = nil
	s.cfg.Logger.Info(s.cfg.Name+" subprocess started", "pid", cmd.Process.Pid)
	go s.watch(cmd, exited, ctx)
	if s.cfg.Detached {
		go TailFile(s.cfg.LogFile, tailFrom, stderr, exited, 0, 0)
	}
	if s.cfg.OnStart != nil {
		s.cfg.OnStart(cmd.Process.Pid)
	}
	if s.cfg.MemoryLimitBytes > 0 {
		if !s.restarts() {
			// Arming the watchdog without a restart policy would kill the core
			// and leave it down, which is strictly worse than the OOM we're
			// trying to pre-empt. Refuse, loudly.
			s.cfg.Logger.Error(s.cfg.Name+" memory watchdog NOT armed: needs MaxRestarts > 0",
				"limitBytes", s.cfg.MemoryLimitBytes)
		} else {
			// The thresholds are package vars; read them here, while the caller
			// still holds the lock, so the watcher never touches them after Stop.
			go s.watchMemory(cmd, exited, ctx, memoryBreachesToRestart, memoryMinUptime)
		}
	}
	return nil
}

// watch blocks on cmd.Wait() and, on exit, records the result, marks the
// process not-running, and (N9) optionally respawns it.
//
// Without the watcher a segfaulted subprocess would leave s.cmd non-nil and
// Running() lying. With it: Wait() returns on any exit, we record the error,
// nil out s.cmd (so a future Start works) and close `exited` (so Running()/Stop
// observe it). When a restart policy is configured AND the exit was unexpected
// (not a Stop, still the current cmd, budget left) we back off and respawn.
func (s *Subprocess) restarts() bool {
	return s.cfg.MaxRestarts > 0 || s.cfg.RestartForever
}

func (s *Subprocess) watch(cmd *exec.Cmd, exited chan struct{}, ctx context.Context) {
	err := cmd.Wait()

	s.mu.Lock()
	s.exitErr = err
	s.lastExit = err
	s.lastExitSet = true
	// Only act if this watcher's cmd is still the active one, Stop() or an
	// earlier restart may have already swapped it out. Compare by pointer.
	isCurrent := s.cmd == cmd
	if isCurrent {
		s.cmd = nil
		s.exited = nil
	}
	restart := false
	exhausted := false
	var backoff time.Duration
	var attempt, maxR int
	// memKill: this exit is the memory watchdog's doing, not a crash. Read and
	// clear it here so a later real crash isn't mislabelled.
	memKill := isCurrent && s.memKill
	s.memKill = false
	rss := s.memRSS
	if isCurrent && !s.stopping && s.restarts() {
		switch {
		case memKill:
			// A memory restart is planned maintenance, so it does NOT spend the
			// crash budget: five ceiling hits over a week must not leave the
			// core down. memoryMinUptime is what bounds this instead - it caps
			// memory restarts at one per that window even with a silly limit.
			s.restartCount = 0
			restart = true
			backoff = s.cfg.RestartBackoff
			maxR = s.cfg.MaxRestarts
		case s.cfg.RestartForever:
			if time.Since(s.lastSpawnAt) > restartResetWindow {
				s.restartCount = 0 // stable run, the pause starts over
			}
			s.restartCount++
			restart = true
			attempt = s.restartCount
			backoff = restartBackoff(s.cfg.RestartBackoff, attempt)
		default:
			if time.Since(s.lastSpawnAt) > restartResetWindow {
				s.restartCount = 0 // stable run, fresh budget
			}
			if s.restartCount < s.cfg.MaxRestarts {
				s.restartCount++
				restart = true
				backoff = s.cfg.RestartBackoff
				attempt = s.restartCount
				maxR = s.cfg.MaxRestarts
			} else {
				exhausted = true
				maxR = s.cfg.MaxRestarts
			}
		}
	}
	limit := s.cfg.MemoryLimitBytes
	onRestart := s.cfg.OnRestart
	s.mu.Unlock()

	close(exited)
	switch {
	case memKill:
		s.cfg.Logger.Warn(s.cfg.Name+" subprocess exited (memory watchdog)",
			"rssBytes", rss, "limitBytes", limit)
	case err != nil:
		s.cfg.Logger.Warn(s.cfg.Name+" subprocess exited", "err", err)
	default:
		s.cfg.Logger.Info(s.cfg.Name + " subprocess exited cleanly")
	}
	if restart && onRestart != nil {
		ev := RestartEvent{Reason: RestartReasonCrash, Attempt: attempt, Max: maxR, At: time.Now()}
		if memKill {
			ev = RestartEvent{
				Reason: RestartReasonMemory, Max: maxR,
				RSSBytes: rss, LimitBytes: limit, At: time.Now(),
			}
		}
		onRestart(ev)
	}
	if exhausted {
		s.cfg.Logger.Error(s.cfg.Name+" exceeded crash-restart budget, leaving down",
			"max", maxR, "window", restartResetWindow)
		return
	}
	if !restart {
		return
	}

	// Back off before respawning, but bail immediately if the lifetime ctx is
	// cancelled (agent shutting down). A RestartForever process whose respawn
	// fails to exec goes round again with a longer pause.
	for {
		if backoff > 0 {
			t := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				t.Stop()
				return
			case <-t.C:
			}
		}
		s.mu.Lock()
		// A Stop (or another Start) during the backoff window wins, don't respawn.
		if s.stopping || s.cmd != nil {
			s.mu.Unlock()
			return
		}
		s.cfg.Logger.Warn(s.cfg.Name+" restarting after crash", "attempt", attempt, "max", maxR)
		err := s.spawnLocked(ctx)
		if err != nil {
			s.cfg.Logger.Error(s.cfg.Name+" crash-restart failed", "err", err)
			if s.cfg.RestartForever {
				s.restartCount++
				attempt = s.restartCount
				backoff = restartBackoff(s.cfg.RestartBackoff, attempt)
			}
		}
		s.mu.Unlock()
		if err == nil || !s.cfg.RestartForever {
			return
		}
	}
}

// watchMemory samples the process's RSS and restarts it once it stays above
// MemoryLimitBytes. One goroutine per spawned process; it exits when that
// process exits (`exited` closed) or the lifetime ctx is cancelled, so a
// respawn gets a fresh watchdog with a clean breach counter.
//
// It does not respawn anything itself: it signals the process and lets the
// crash watcher's restart path bring it back, tagged via s.memKill. One
// restart mechanism, not two.
func (s *Subprocess) watchMemory(cmd *exec.Cmd, exited chan struct{}, ctx context.Context, breachesToRestart int, minUptime time.Duration) {
	interval := s.cfg.MemoryCheckInterval
	if interval <= 0 {
		interval = defaultMemoryCheckInterval
	}
	read := s.cfg.ReadRSS
	if read == nil {
		read = readRSSBytes
	}
	limit := s.cfg.MemoryLimitBytes
	pid := cmd.Process.Pid

	tick := time.NewTicker(interval)
	defer tick.Stop()
	breaches := 0
	readFailed := false

	for {
		select {
		case <-ctx.Done():
			return
		case <-exited:
			return
		case <-tick.C:
		}

		rss, err := read(pid)
		if err != nil {
			// Unsupported platform or the process just went away. Log once so a
			// dev box doesn't spam, then keep looping: the process may still be
			// alive and the next read may work.
			if !readFailed {
				readFailed = true
				s.cfg.Logger.Warn(s.cfg.Name+" memory watchdog: cannot read RSS, ceiling not enforced",
					"pid", pid, "err", err)
			}
			continue
		}
		readFailed = false

		s.mu.Lock()
		s.memRSS = rss
		spawnedAt := s.lastSpawnAt
		stillCurrent := s.cmd == cmd
		s.mu.Unlock()
		if !stillCurrent {
			return // swapped out by a config push; that process has its own watchdog
		}

		if rss <= limit {
			breaches = 0
			continue
		}
		breaches++
		if breaches < breachesToRestart {
			s.cfg.Logger.Warn(s.cfg.Name+" memory above ceiling",
				"rssBytes", rss, "limitBytes", limit,
				"breach", breaches, "needed", breachesToRestart)
			continue
		}
		if uptime := time.Since(spawnedAt); uptime < minUptime {
			// Over the ceiling this soon after a start means the ceiling is
			// below the core's normal footprint. Restarting would just storm.
			s.cfg.Logger.Error(s.cfg.Name+" memory above ceiling right after start, NOT restarting "+
				"(ceiling looks set too low, raise it)",
				"rssBytes", rss, "limitBytes", limit, "uptime", uptime.String())
			breaches = 0
			continue
		}

		s.mu.Lock()
		// Re-check under the lock: a Stop or a config-push swap may have landed
		// while we were deciding, and killing then would fight them.
		if s.stopping || s.cmd != cmd {
			s.mu.Unlock()
			return
		}
		s.memKill = true
		s.mu.Unlock()

		s.cfg.Logger.Warn(s.cfg.Name+" memory ceiling hit, restarting core "+
			"(live connections will drop)",
			"rssBytes", rss, "limitBytes", limit, "pid", pid)
		if err := terminateGroup(cmd); err != nil {
			s.cfg.Logger.Warn(s.cfg.Name+" memory watchdog: sigterm failed", "err", err)
		}
		select {
		case <-exited:
		case <-time.After(StopGracePeriod):
			_ = killGroup(cmd)
		}
		return // the crash watcher respawns; the new process gets a new watchdog
	}
}

// RSSBytes returns the watchdog's most recent resident-size sample, or 0 when
// the watchdog is disarmed or hasn't sampled yet. Reporting only; the panel
// shows it next to the ceiling so an operator can see how close a core runs.
func (s *Subprocess) RSSBytes() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.memRSS
}

// Stop gracefully terminates the process: SIGTERM, wait up to StopGracePeriod
// or until ctx is cancelled, then SIGKILL. Returns nil if the process exited
// cleanly within the grace window.
//
// Safe to call after the process has already crashed, exited is already
// closed, we just clear state and return.
func (s *Subprocess) Stop(_ context.Context) error {
	s.mu.Lock()
	// N9 - tell the crash watcher this exit is intentional so it doesn't
	// respawn. Set BEFORE clearing cmd and unconditionally (even on the
	// already-crashed fast path) so a Stop during a restart-backoff window
	// still cancels the pending respawn.
	s.stopping = true
	cmd := s.cmd
	exited := s.exited
	s.cmd = nil
	s.exited = nil
	s.mu.Unlock()

	if cmd == nil || cmd.Process == nil {
		return nil
	}

	// Fast-path: already exited (crash or earlier Stop).
	select {
	case <-exited:
		return nil
	default:
	}

	// N5 - signal the whole process group (Setpgid in Start made the child a
	// group leader). Reaps grandchildren too. See subprocess_unix.go.
	if err := terminateGroup(cmd); err != nil {
		s.cfg.Logger.Warn("sigterm failed", "name", s.cfg.Name, "err", err)
	}

	select {
	case <-exited:
		return nil
	case <-time.After(StopGracePeriod):
		_ = killGroup(cmd)
		// Block until the watcher reaps the killed process, otherwise
		// the goroutine outlives Stop and ProcessState races with any
		// later (mis-)use of cmd.
		<-exited
		return fmt.Errorf("%s did not stop within %s, killed", s.cfg.Name, StopGracePeriod)
	}
}

// Signal delivers sig to the running process, and to it alone, not to its
// group (Stop is what takes the group down): a core that re-reads its config on
// a signal is told to without a restart, which would drop every connection it
// carries. An error when nothing is running, so the caller can fall back to a
// restart: a process that died between two pushes must not keep the old set.
func (s *Subprocess) Signal(sig os.Signal) error {
	s.mu.Lock()
	exited := s.exited
	cmd := s.cmd
	s.mu.Unlock()
	if cmd == nil || cmd.Process == nil || exited == nil {
		return fmt.Errorf("%s is not running", s.cfg.Name)
	}
	select {
	case <-exited:
		return fmt.Errorf("%s is not running", s.cfg.Name)
	default:
	}
	if err := cmd.Process.Signal(sig); err != nil {
		return fmt.Errorf("%s: signal %v: %w", s.cfg.Name, sig, err)
	}
	return nil
}

// Running reports whether the process has been started and has not exited.
// Safe to call concurrently with Stop / crash, the watcher goroutine is
// the single source of truth for "exited."
func (s *Subprocess) Running() bool {
	s.mu.Lock()
	exited := s.exited
	cmd := s.cmd
	s.mu.Unlock()
	if cmd == nil || cmd.Process == nil || exited == nil {
		return false
	}
	select {
	case <-exited:
		return false
	default:
		return true
	}
}

// StartupGrace is the startup window the adapters give a freshly spawned core
// before they call it started (see AliveAfter). Longer than a core that rejects
// its config or finds its port taken takes to exit (tens of ms; the cores that
// have a `check`/`-test` preflight have already had the config vetted), well
// under DefaultRestartBackoff (2s) so a crashed core has not yet been replaced
// by a second doomed process, and short enough not to slow an ordinary apply.
// Equal to xray's own startupGrace on purpose.
const StartupGrace = 400 * time.Millisecond

// ErrDiedInStartup is what errors.Is finds in the error an adapter returns when
// its core forked but died inside the startup window (see DiedInStartup). Boot
// tolerates it (the agent must stay up to report the fault); a push does not.
var ErrDiedInStartup = errors.New("died inside the startup window")

type startupDeath struct {
	name  string
	grace time.Duration
}

func (e *startupDeath) Error() string {
	return fmt.Sprintf("%s exited within %s of starting", e.name, e.grace)
}

func (e *startupDeath) Unwrap() error { return ErrDiedInStartup }

// DiedInStartup is the error for a core that did not survive grace.
func DiedInStartup(name string, grace time.Duration) error {
	return &startupDeath{name: name, grace: grace}
}

// AliveAfter waits out a startup window and reports whether the process is
// still running at its end. Start only confirms the fork; a binary that dies
// on its own config or on a taken port exits moments later, and without this
// look the caller claims a start that never happened.
//
// Running is false while the supervisor sits out its restart backoff, so a
// core that crashed inside the window is reported dead even though a respawn
// is already scheduled. Keep grace well under RestartBackoff for that reason:
// past it a second doomed process may already be up and the answer is a lie.
//
// A cancelled ctx ends the wait early and asks the same question: the caller
// is shutting down, and claiming a start on the way out is the same lie.
func (s *Subprocess) AliveAfter(ctx context.Context, grace time.Duration) bool {
	t := time.NewTimer(grace)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
	return s.Running()
}

// ExitReason says how the most recent process ended, in words an operator
// can act on: the exit status ("signal: killed", "exit status 1") and the
// last line it wrote to stderr, which is usually the engine's own reason.
// An engine that reports its death on stdout instead (xray: "Failed to
// start: ...") is read from there when stderr says nothing about a taken port.
// Empty while nothing has exited yet.
//
// Kept past a crash-restart: the respawn clears the live exit state, and the
// reason is wanted exactly when the process is down again and the panel asks
// why (E21: the chain died of a cancelled context and the panel was told it
// "left no reason").
//
// A last line saying a port was already in use gets its holder appended, see
// withPortHolder.
func (s *Subprocess) ExitReason() string {
	s.mu.Lock()
	set, err, stderr, stdout := s.lastExitSet, s.lastExit, s.stderr, s.stdout
	s.mu.Unlock()
	if !set {
		return ""
	}
	reason := "exited cleanly"
	if err != nil {
		reason = err.Error()
	}
	var errLine string
	if stderr != nil {
		errLine = stderr.lastLine()
	}
	if errLine == "" || !busyListen.MatchString(errLine) {
		if stdout != nil {
			if line := stdout.lastKept(); line != "" {
				return reason + "; last stdout line: " + withPortHolder(line)
			}
		}
	}
	if errLine != "" {
		reason += "; last stderr line: " + withPortHolder(errLine)
	}
	return reason
}

// ───── log-line writer (moved from hysteria/adapter.go) ─────

// NewLogWriter is a line-splitting io.Writer that logs each line at level,
// for a caller that reads a process's output itself (the chain's adopted
// process, whose log file it tails).
func NewLogWriter(logger *slog.Logger, level slog.Level, source string) io.Writer {
	return newLogWriter(logger, level, source)
}

func newLogWriter(logger *slog.Logger, level slog.Level, source string) io.Writer {
	return &logWriter{logger: logger, level: level, source: source}
}

// NewLogWriterHook is NewLogWriter that also hands every non-empty line to onLine.
func NewLogWriterHook(logger *slog.Logger, level slog.Level, source string, onLine func(string)) io.Writer {
	return &logWriter{logger: logger, level: level, source: source, onLine: onLine}
}

type logWriter struct {
	logger *slog.Logger
	level  slog.Level
	source string
	// levelOf overrides level per line when set.
	levelOf func(line string) slog.Level
	mu      sync.Mutex
	buf     []byte
	// last is the most recent non-empty complete line, for ExitReason.
	last string
	// keep, when set, selects the lines worth remembering in kept (the most
	// recent one that matched), so a later routine line does not push a
	// failure out of ExitReason.
	keep func(line string) bool
	kept string
	// onLine sees each non-empty line (Config.OnLine).
	onLine func(line string)
}

// isStartFailure picks the stdout lines that say why a core did not start.
func isStartFailure(line string) bool {
	return strings.Contains(line, "Failed to start") || busyListen.MatchString(line)
}

func (w *logWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = append(w.buf, p...)
	for {
		idx := indexNewline(w.buf)
		if idx < 0 {
			break
		}
		line := string(w.buf[:idx])
		w.buf = w.buf[idx+1:]
		if t := strings.TrimSpace(line); t != "" {
			w.last = t
			if w.onLine != nil {
				w.onLine(t)
			}
			if w.keep != nil && w.keep(t) {
				w.kept = t
			}
		}
		level := w.level
		if w.levelOf != nil {
			level = w.levelOf(line)
		}
		w.logger.Log(context.Background(), level, line, "source", w.source)
	}
	return len(p), nil
}

// lastLine is the most recent line, or the unterminated tail when the process
// died mid-line, which is how a crash often leaves its last words.
func (w *logWriter) lastLine() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	if t := strings.TrimSpace(string(w.buf)); t != "" {
		return t
	}
	return w.last
}

func indexNewline(b []byte) int {
	for i, c := range b {
		if c == '\n' {
			return i
		}
	}
	return -1
}

// Sentinel for callers that want to assert "no error AND was running".
var ErrNotStarted = errors.New("subprocess not started")

// lastKept is the most recent line keep selected, counting an unterminated
// tail like lastLine does.
func (w *logWriter) lastKept() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	if t := strings.TrimSpace(string(w.buf)); t != "" && w.keep != nil && w.keep(t) {
		return t
	}
	return w.kept
}
