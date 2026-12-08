package chain

// 26.1: several refused blocks, the rollback taken up at start, "retry".

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

func badBlock(tag string) *dto.NodeChain {
	b := block(strings.Replace(goldenConfig, `"warn"`, `"warn", "x": "BAD`+tag+`"`, 1))
	b.RollbackSec = 10
	return b
}

// The review's DB test: after an agent restart the rollback was gone from the
// card until the next push of the refused block.
func TestARollbackIsInHealthzRightAfterAnAgentRestartBeforeAnyPush(t *testing.T) {
	bin, _ := badEngine(t)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m1 := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	ctx := context.Background()
	good := block(goldenConfig)
	if err := m1.Apply(ctx, good); err != nil {
		t.Fatal(err)
	}
	if err := m1.Apply(ctx, badBlock("1")); RolledBack(err) == nil {
		t.Fatalf("no rollback: %v", err)
	}
	was := m1.Status().RolledBack

	m2 := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	if err := m2.Apply(ctx, good); err != nil { // the restore
		t.Fatal(err)
	}
	st := m2.Status()
	if st.RolledBack == nil || st.RolledBack.At != was.At || st.RolledBack.Reason != was.Reason {
		t.Fatalf("rolledBack after the restart: %+v, want %+v", st.RolledBack, was)
	}
	if len(st.Refused) != 1 || st.Refused[0].At != was.At {
		t.Fatalf("refused: %+v", st.Refused)
	}
}

func TestTwoDifferentBadBlocksAreBothRefusedAndRetryLiftsThem(t *testing.T) {
	bin, starts := badEngine(t)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	ctx := context.Background()
	if err := m.Apply(ctx, block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	a, b := badBlock("A"), badBlock("B")
	for _, x := range []*dto.NodeChain{a, b} {
		if err := m.Apply(ctx, x); RolledBack(err) == nil {
			t.Fatalf("no rollback: %v", err)
		}
	}
	waitFor(t, "the previous config running", func() bool { return startsOf(starts) >= 6 })
	st := m.Status()
	if len(st.Refused) != 2 || st.Refused[0].Key == st.Refused[1].Key {
		t.Fatalf("refused: %+v", st.Refused)
	}
	n := startsOf(starts)
	for _, x := range []*dto.NodeChain{a, b} {
		err := m.Apply(ctx, x)
		if RolledBack(err) == nil || !strings.Contains(err.Error(), "not tried again") {
			t.Fatalf("a refused block was tried again: %v", err)
		}
	}
	if startsOf(starts) != n {
		t.Fatal("a refused block was started")
	}
	// The file is a list.
	var onDisk []refusedRecord
	raw, _ := os.ReadFile(filepath.Join(filepath.Dir(cfg), "chain.refused"))
	if json.Unmarshal(raw, &onDisk) != nil || len(onDisk) != 2 {
		t.Fatalf("file: %s", raw)
	}

	// Retry one: that one is tried (and fails again), the other stays refused.
	if got := m.Retry(st.Refused[0].Key); got != 1 {
		t.Fatalf("cleared %d", got)
	}
	if got := m.Retry("nope"); got != 0 {
		t.Fatalf("an unknown key cleared %d", got)
	}
	if len(m.Status().Refused) != 1 {
		t.Fatalf("refused after one retry: %+v", m.Status().Refused)
	}
	var first *dto.NodeChain
	if st.Refused[0].Key == shaHex(blockKey(a)) {
		first = a
	} else {
		first = b
	}
	err := m.Apply(ctx, first)
	if err == nil || strings.Contains(err.Error(), "not tried again") {
		t.Fatalf("the retried block was not tried: %v", err)
	}
	if got := m.Retry("all"); got != 2 {
		t.Fatalf("retry all cleared %d", got)
	}
	if m.Status().Refused != nil {
		t.Fatalf("refused after all: %+v", m.Status().Refused)
	}
	if _, serr := os.Stat(filepath.Join(filepath.Dir(cfg), "chain.refused")); serr == nil {
		t.Fatal("the file outlived retry all")
	}
}

func TestOnlyTheLastRefusedBlocksAreKept(t *testing.T) {
	m := rollbackAgent(t, "/bin/true", filepath.Join(t.TempDir(), "chain", "config.json"), func(int) bool { return true })
	for i := 0; i < dto.ChainRefusedMax+3; i++ {
		m.saveRefused([]byte{byte(i)}, []byte("p"), dto.ChainRollback{Reason: "r", At: time.Now().UTC().Format(time.RFC3339)})
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.refused) != dto.ChainRefusedMax || m.refused[0].Key != shaHex([]byte{3}) {
		t.Fatalf("kept %d, first %s", len(m.refused), m.refused[0].Key)
	}
}

// A 25.1 file holds one bare record.
func TestAnOldSingleRecordRefusedFileIsRead(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m := rollbackAgent(t, "/bin/true", cfg, func(int) bool { return true })
	_ = os.MkdirAll(filepath.Dir(cfg), 0o755)
	_ = os.WriteFile(filepath.Join(filepath.Dir(cfg), "chain.refused"),
		[]byte(`{"key":"abc","prev":"def","reason":"r","at":"2026-12-01T00:00:00Z"}`), 0o600)
	m.mu.Lock()
	m.held = true
	m.mu.Unlock()
	if r := m.Status().Refused; len(r) != 1 || r[0].Key != "abc" {
		t.Fatalf("refused: %+v", r)
	}
}
