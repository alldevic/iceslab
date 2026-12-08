package chain

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The real sing-box (SINGBOX_BIN), a chain-like config: socks inbounds, legs to
// closed ports, a urltest group, clash_api on loopback. Skipped without it.

func singBoxBin(t *testing.T) string {
	t.Helper()
	bin := os.Getenv("SINGBOX_BIN")
	if bin == "" {
		t.Skip("SINGBOX_BIN is not set")
	}
	return bin
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// closedPort is a loopback port nothing listens on.
func closedPort(t *testing.T) int { return freePort(t) }

type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *lockedBuf) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

// runSingBox starts the engine on cfg, returns its output and waits until port
// accepts connections.
func runSingBox(t *testing.T, cfg string, waitPort int) *lockedBuf {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(singBoxBin(t), "check", "-c", path).CombinedOutput(); err != nil {
		t.Fatalf("sing-box check: %v\n%s", err, out)
	}
	out := &lockedBuf{}
	cmd := exec.Command(singBoxBin(t), "run", "-c", path)
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", waitPort), 200*time.Millisecond); err == nil {
			c.Close()
			return out
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("sing-box did not listen on %d:\n%s", waitPort, out.String())
	return nil
}

// socksGet makes one no-auth SOCKS5 CONNECT to host:port and a plain HTTP GET
// over it; the error is whatever went wrong, the caller wants the engine's log.
func socksGet(proxyPort int, host string, port int) error {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", proxyPort), 2*time.Second)
	if err != nil {
		return err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write([]byte{5, 1, 0}); err != nil {
		return err
	}
	buf := make([]byte, 262)
	if _, err := io.ReadFull(c, buf[:2]); err != nil {
		return err
	}
	req := append([]byte{5, 1, 0, 3, byte(len(host))}, host...)
	req = append(req, byte(port>>8), byte(port))
	if _, err := c.Write(req); err != nil {
		return err
	}
	if _, err := io.ReadFull(c, buf[:10]); err != nil {
		return err
	}
	if buf[1] != 0 {
		return fmt.Errorf("socks reply %d", buf[1])
	}
	_, err = c.Write([]byte("GET / HTTP/1.0\r\nHost: " + host + "\r\n\r\n"))
	if err != nil {
		return err
	}
	_, err = io.ReadAll(c)
	return err
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestTheRealEngineLogsAFailedDialWithTheOutboundTag(t *testing.T) {
	singBoxBin(t)
	inA, inB, inG := freePort(t), freePort(t), freePort(t)
	dead1, dead2, dead3 := closedPort(t), closedPort(t), closedPort(t)
	cfg := fmt.Sprintf(`{"log":{"level":"warn","timestamp":true},
	 "inbounds":[
	  {"type":"socks","tag":"in-a","listen":"127.0.0.1","listen_port":%d},
	  {"type":"socks","tag":"in-b","listen":"127.0.0.1","listen_port":%d},
	  {"type":"socks","tag":"in-g","listen":"127.0.0.1","listen_port":%d}],
	 "outbounds":[
	  {"type":"socks","tag":"leg-d1-0","server":"127.0.0.1","server_port":%d},
	  {"type":"vless","tag":"leg-d1-1","server":"127.0.0.1","server_port":%d,"uuid":"6ba85179-e7d2-4c5e-9b5a-0d6a3d6b4a11"},
	  {"type":"socks","tag":"leg-d2-0","server":"127.0.0.1","server_port":%d},
	  {"type":"urltest","tag":"out-d2","outbounds":["leg-d2-0"],"url":"http://127.0.0.1:1/","interval":"1m"}],
	 "route":{"rules":[
	  {"inbound":"in-a","outbound":"leg-d1-0"},
	  {"inbound":"in-b","outbound":"leg-d1-1"},
	  {"inbound":"in-g","outbound":"out-d2"}]}}`, inA, inB, inG, dead1, dead2, dead3)
	out := runSingBox(t, cfg, inG)
	for _, p := range []int{inA, inB, inG} {
		_ = socksGet(p, "example.com", 80)
	}
	waitFor(t, "three failed-dial lines", func() bool {
		return strings.Count(out.String(), "using outbound/") >= 3
	})
	if dump := os.Getenv("LINKSTATS_DUMP"); dump != "" {
		_ = os.WriteFile(dump, []byte(out.String()), 0o644)
	}

	s := newLinkStats(nil)
	for _, l := range strings.Split(out.String(), "\n") {
		s.observe(l)
	}
	got := s.ring.counts()
	for _, tag := range []string{"leg-d1-0", "leg-d1-1", "out-d2"} {
		if got[tag] != 1 {
			t.Errorf("tag %s counted %d times, want 1 (a dial is one count)\n%s", tag, got[tag], out.String())
		}
	}
	if len(got) != 3 {
		t.Errorf("counted %v\n%s", got, out.String())
	}
}

func TestTheRealEnginesClashAPIIsPolledForProbesAndTheSelectedMember(t *testing.T) {
	singBoxBin(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	in, api, dead := freePort(t), freePort(t), closedPort(t)
	secret := "live-secret"
	cfg := fmt.Sprintf(`{"log":{"level":"warn"},
	 "experimental":{"clash_api":{"external_controller":"127.0.0.1:%d","secret":%q}},
	 "inbounds":[{"type":"socks","tag":"in-g","listen":"127.0.0.1","listen_port":%d}],
	 "outbounds":[
	  {"type":"direct","tag":"up"},
	  {"type":"socks","tag":"dead","server":"127.0.0.1","server_port":%d},
	  {"type":"urltest","tag":"out-g","outbounds":["dead","up"],"url":%q,"interval":"1s","tolerance":50}],
	 "route":{"final":"out-g"}}`, api, secret, in, dead, target.URL+"/")
	runSingBox(t, cfg, in)

	spec, ok := parseClashSpec([]byte(cfg))
	if !ok || spec.interval != time.Second || spec.secret != secret {
		t.Fatalf("spec %+v %v", spec, ok)
	}
	s := newLinkStats(nil)
	hc := &http.Client{Timeout: 2 * time.Second}
	// urltest probes while it is used: keep it touched.
	touch := func() {
		host, port, _ := net.SplitHostPort(strings.TrimPrefix(target.URL, "http://"))
		var p int
		fmt.Sscanf(port, "%d", &p)
		_ = socksGet(in, host, p)
	}
	waitFor(t, "a probe of up and a counted failure of dead", func() bool {
		touch()
		if err := s.poll(context.Background(), hc, spec); err != nil {
			return false
		}
		rows := s.snapshot()
		up, d := rowOf(rows, "up"), rowOf(rows, "dead")
		return up.ConsecutiveFails != nil && d.ConsecutiveFails != nil && *d.ConsecutiveFails >= 1
	})
	rows := s.snapshot()
	g, up, d := rowOf(rows, "out-g"), rowOf(rows, "up"), rowOf(rows, "dead")
	if g.Now != "up" || up.Selected == nil || !*up.Selected || *d.Selected {
		t.Errorf("selected: group %+v up %+v dead %+v", g, up, d)
	}
	if up.Group != "out-g" || d.Group != "out-g" || d.LastDelayMs != nil {
		t.Errorf("rows: up %+v dead %+v", up, d)
	}
	// A wrong secret is refused by the real thing too.
	bad := spec
	bad.secret = "wrong"
	if err := s.poll(context.Background(), hc, bad); err == nil {
		t.Error("the engine accepted a wrong bearer")
	}
}
