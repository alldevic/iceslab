package chain

// 27.3: a restart that starts the block the rollback went back to (not adopted)
// must not make the refused block forgotten.

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAFreshStartOfThePrevBlockKeepsTheRefusal(t *testing.T) {
	bin, starts := badEngine(t)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m1 := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	ctx := context.Background()
	good, bad := block(goldenConfig), badBlock("1")
	if err := m1.Apply(ctx, good); err != nil {
		t.Fatal(err)
	}
	if RolledBack(m1.Apply(ctx, bad)) == nil {
		t.Fatal("no rollback")
	}
	// The old process is not adoptable: the chain is started from scratch.
	_ = os.Remove(filepath.Join(filepath.Dir(cfg), "chain.pid"))
	m2 := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	if err := m2.Apply(ctx, good); err != nil {
		t.Fatal(err)
	}
	if m2.adoptedLive {
		t.Fatal("the chain was adopted, the test is not about a fresh start")
	}
	if len(m2.Status().Refused) != 1 || m2.Status().RolledBack == nil {
		t.Fatalf("after the fresh start: %+v", m2.Status())
	}
	n := startsOf(starts)
	err := m2.Apply(ctx, bad)
	if err == nil || !strings.Contains(err.Error(), "not tried again") || startsOf(starts) != n {
		t.Fatalf("the refused block was tried again: %v", err)
	}
	// Pushing the running block does not lift it either; retry does.
	if err := m2.Apply(ctx, good); err != nil {
		t.Fatal(err)
	}
	if len(m2.Status().Refused) != 1 {
		t.Fatalf("a push of the running block lifted the refusal: %+v", m2.Status().Refused)
	}
	if m2.Retry("all") != 1 || m2.Status().Refused != nil {
		t.Fatalf("retry: %+v", m2.Status().Refused)
	}
}

func TestARefusalOfABlockThatLaterComesUpIsDropped(t *testing.T) {
	bin, _ := badEngine(t)
	cfg := filepath.Join(t.TempDir(), "chain", "config.json")
	m := rollbackAgent(t, bin, cfg, func(int) bool { return true })
	ctx := context.Background()
	if err := m.Apply(ctx, block(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	b := badBlock("1")
	if RolledBack(m.Apply(ctx, b)) == nil {
		t.Fatal("no rollback")
	}
	m.forgetRollbackFor(b) // b came up (the engine stub cannot show it)
	if m.Status().Refused != nil || m.Status().RolledBack != nil {
		t.Fatalf("kept: %+v", m.Status())
	}
}
