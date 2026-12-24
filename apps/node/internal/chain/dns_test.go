package chain

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/icecompany-tech/iceslab/apps/node/internal/atomicfile"
)

// 29.2: the chain's DNS section.

const resolveConfig = `{"log":{"level":"warn"},"inbounds":[],"outbounds":[{"type":"direct","tag":"direct"}],` +
	`"route":{"rules":[{"inbound":["in-tproxy"],"action":"resolve"},{"ip_is_private":true,"outbound":"direct"}],"final":"direct"}}`

type dnsDoc struct {
	DNS   json.RawMessage `json:"dns"`
	Route struct {
		Resolver json.RawMessage `json:"default_domain_resolver"`
	} `json:"route"`
}

func dnsOf(t *testing.T, cfg []byte) dnsDoc {
	t.Helper()
	var d dnsDoc
	if err := json.Unmarshal(cfg, &d); err != nil {
		t.Fatalf("%v: %s", err, cfg)
	}
	return d
}

func sameJSON(a json.RawMessage, b string) bool { return canonSHA(a) == canonSHA([]byte(b)) }

func TestAConfigThatResolvesGetsTheChainsDNS(t *testing.T) {
	logical := `{"route":{"rules":[{"type":"logical","mode":"or","rules":[{"network":"tcp"},` +
		`{"type":"logical","mode":"and","rules":[{"action":"resolve"}]}],"outbound":"direct"}]}}`
	for name, cfg := range map[string]string{"a rule": resolveConfig, "nested in logical rules": logical} {
		got := withChainDNS([]byte(cfg))
		d := dnsOf(t, got)
		if !sameJSON(d.DNS, chainDNS) || !sameJSON(d.Route.Resolver, chainDomainResolver) {
			t.Errorf("%s: %s", name, got)
		}
		if again := withChainDNS(got); !bytes.Equal(again, got) {
			t.Errorf("%s: not idempotent: %s", name, again)
		}
	}
}

func TestOtherConfigsAreThePanelsByteForByte(t *testing.T) {
	for name, cfg := range map[string]string{
		"resolves nothing": goldenConfig,
		"no route":         `{ "inbounds": [] }`,
		"its own dns":      `{"dns":{"servers":[{"type":"local","tag":"own"}]}, "route":{"rules":[{"action":"resolve"}]}}`,
		"not JSON":         `{"route":`,
		"trailing garbage": `{"route":{"rules":[{"action":"resolve"}]}} x`,
	} {
		if got := withChainDNS([]byte(cfg)); string(got) != cfg {
			t.Errorf("%s: rewritten: %s", name, got)
		}
	}
}

func TestThePanelsDomainResolverAndTextAreKept(t *testing.T) {
	cfg := `{"route":{"default_domain_resolver":{"server":"x"},"rules":[{"action":"resolve"}]},"n":12345678901234567890,"s":"<a&b>"}`
	got := withChainDNS([]byte(cfg))
	if d := dnsOf(t, got); !sameJSON(d.Route.Resolver, `{"server":"x"}`) {
		t.Errorf("resolver replaced: %s", got)
	}
	for _, keep := range []string{"12345678901234567890", "<a&b>"} {
		if !bytes.Contains(got, []byte(keep)) {
			t.Errorf("%q lost: %s", keep, got)
		}
	}
}

func TestTheCheckAndTheFileCarryTheChainsDNS(t *testing.T) {
	var checked []byte
	dir := t.TempDir()
	path := filepath.Join(dir, "chain", "config.json")
	m := New(Config{
		BinaryPath: fakeEngine(t, "exec sleep 60"), ConfigPath: path, Logger: quiet(),
		Run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
			if args[0] == "check" {
				checked, _ = os.ReadFile(args[len(args)-1])
			}
			return nil, nil
		},
	})
	defer func() { _ = m.stop("test over") }()
	if err := m.Apply(context.Background(), block(resolveConfig)); err != nil {
		t.Fatal(err)
	}
	file, _ := os.ReadFile(path)
	want := withChainDNS([]byte(resolveConfig))
	if !bytes.Equal(file, want) || !bytes.Equal(checked, want) {
		t.Fatalf("file %s\nchecked %s", file, checked)
	}
	// The block itself stays the panel's.
	if got := string(m.Accepted().Config); got != resolveConfig {
		t.Fatalf("the accepted block was changed: %s", got)
	}
}

// oldAgentChain leaves a running chain as an agent before 29.2 did: the panel's
// bytes in the file and their sha in the pid record.
func oldAgentChain(t *testing.T) (s survivor, pid int) {
	t.Helper()
	s = newSurvivor(t)
	life, stopAgent := context.WithCancel(context.Background())
	if err := s.agent(life).Apply(context.Background(), block(resolveConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid = s.pid(t)
	stopAgent()
	start, _ := procStart(pid)
	rec := pidRecord{PID: pid, Start: start, SHA: canonSHA([]byte(resolveConfig)), Config: s.cfg}
	if err := atomicfile.Write(filepath.Join(filepath.Dir(s.cfg), "chain.pid"), rec.encode(), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.cfg, []byte(resolveConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	return s, pid
}

func (s survivor) file(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(s.cfg)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestAChainStartedWithoutTheDNSSectionIsAdoptedAsItIs(t *testing.T) {
	s, pid := oldAgentChain(t)
	m := s.agent(context.Background())
	defer func() { _ = m.stop("test over") }()
	for range 2 {
		if err := m.Apply(context.Background(), block(resolveConfig)); err != nil {
			t.Fatal(err)
		}
	}
	if !m.isAdopted() || s.pid(t) != pid || s.startCount() != 1 {
		t.Fatalf("restarted: adopted=%v pid=%d (was %d) starts=%d", m.isAdopted(), s.pid(t), pid, s.startCount())
	}
	if got := s.file(t); got != resolveConfig {
		t.Fatalf("the file was rewritten: %s", got)
	}

	// Its next start, the respawn after it dies, has the section.
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	s.waitStarts(t, 2)
	if got := s.file(t); got != string(withChainDNS([]byte(resolveConfig))) {
		t.Fatalf("the respawn has no chain DNS: %s", got)
	}
}

func TestAChainStartedWithTheDNSSectionIsAdopted(t *testing.T) {
	s := newSurvivor(t)
	life, stopAgent := context.WithCancel(context.Background())
	if err := s.agent(life).Apply(context.Background(), block(resolveConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 1)
	pid, before := s.pid(t), s.file(t)
	stopAgent()
	m := s.agent(context.Background())
	defer func() { _ = m.stop("test over") }()
	if err := m.Apply(context.Background(), block(resolveConfig)); err != nil {
		t.Fatal(err)
	}
	if !m.isAdopted() || s.pid(t) != pid || s.startCount() != 1 || s.file(t) != before {
		t.Fatalf("not adopted as it is: adopted=%v starts=%d", m.isAdopted(), s.startCount())
	}
}

func TestAFreshStartAddsTheDNSSectionToAnOldAgentsFile(t *testing.T) {
	s, pid := oldAgentChain(t)
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	waitDead(t, pid)
	m := s.agent(context.Background())
	defer func() { _ = m.stop("test over") }()
	if err := m.Apply(context.Background(), block(resolveConfig)); err != nil {
		t.Fatal(err)
	}
	s.waitStarts(t, 2)
	if got := s.file(t); got != string(withChainDNS([]byte(resolveConfig))) {
		t.Fatalf("no chain DNS after a fresh start: %s", got)
	}
}
