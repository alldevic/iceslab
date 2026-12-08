package chain

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 26.4: a restored block carries the store's re-indented copy of the config
// the file on disk already holds. Same meaning: the file is not rewritten
// (the operator compares its sha across an upgrade); another config is.
func TestFreshStartKeepsTheFileOfTheSameConfig(t *testing.T) {
	dir := t.TempDir()
	seen := filepath.Join(dir, "seen")
	bin := fakeEngine(t, "cat \"$3\" > "+seen+"; exec sleep 60")
	path := filepath.Join(dir, "chain", "config.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(goldenConfig)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, compact.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	var indented bytes.Buffer
	if err := json.Indent(&indented, compact.Bytes(), "", "  "); err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(indented.Bytes(), compact.Bytes()) {
		t.Fatal("the fixture is not re-indented")
	}

	m := New(Config{BinaryPath: bin, ConfigPath: path, Logger: quiet()})
	defer func() { _ = m.stop("test over") }()
	if err := m.Apply(context.Background(), block(indented.String())); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if got, _ := os.ReadFile(path); !bytes.Equal(got, compact.Bytes()) {
		t.Fatalf("the file of the same config was rewritten:\n%s", got)
	}
	if got, _ := os.ReadFile(seen); !bytes.Equal(got, compact.Bytes()) {
		t.Fatalf("the process did not start on the file: %q", got)
	}

	other := block(strings.Replace(goldenConfig, "\"warn\"", "\"error\"", 1))
	if string(other.Config) == goldenConfig {
		t.Skip("fixture has no warn level to change")
	}
	if err := m.Apply(context.Background(), other); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); !bytes.Equal(got, other.Config) {
		t.Fatalf("a changed config was not written:\n%s", got)
	}
}
