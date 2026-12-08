package subprocess

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type sink struct {
	mu sync.Mutex
	b  strings.Builder
}

func (s *sink) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *sink) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// 23.6: a Detached process is not bound to the Start ctx, and what it writes
// goes to a file, not a pipe that closes with the agent.
func TestADetachedProcessOutlivesItsContextAndWritesToAFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix only")
	}
	log := filepath.Join(t.TempDir(), "x.log")
	ctx, cancel := context.WithCancel(context.Background())
	p := New(Config{Name: "d", Binary: "/bin/sh", Args: []string{"-c", "echo hi >&2; sleep 30"},
		Logger: quiet(), Detached: true, LogFile: log})
	var pid int
	p.cfg.OnStart = func(n int) { pid = n }
	if err := p.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer p.Stop(context.Background())
	cancel()
	time.Sleep(300 * time.Millisecond)
	if !p.Running() || pid == 0 {
		t.Fatal("the detached process died with its context")
	}
	if b, _ := os.ReadFile(log); !strings.Contains(string(b), "hi") {
		t.Fatalf("output not in the log file: %q", b)
	}
}

func TestTailFileReadsAppendsAndTruncatesWhatItConsumed(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.log")
	if err := os.WriteFile(path, []byte("old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var out sink
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() { TailFile(path, 4, &out, stop, 10*time.Millisecond, 16); close(done) }()
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	_, _ = f.WriteString("one\ntwo\nthree-three-three\n")
	time.Sleep(150 * time.Millisecond)
	if st, _ := os.Stat(path); st.Size() != 0 {
		t.Fatalf("a consumed file over the cap was not truncated: %d", st.Size())
	}
	_, _ = f.WriteString("four\n") // the writer carries on at the new end
	_ = f.Close()
	close(stop)
	<-done
	got := out.String()
	if strings.Contains(got, "old") || !strings.Contains(got, "one\ntwo\nthree-three-three\n") || !strings.Contains(got, "four\n") {
		t.Fatalf("tail read %q", got)
	}
}
