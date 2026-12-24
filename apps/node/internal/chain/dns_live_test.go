package chain

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

// The real sing-box (SINGBOX_BIN) on the DNS section withChainDNS adds, its
// three servers swapped for fake ones on loopback (the tags and the rules are
// the agent's own).

type dnsMode int

const (
	dnsAnswers dnsMode = iota // A 10.9.9.9, AAAA empty
	dnsNXDomain
	dnsSilent
)

// fakeDNS answers every query according to mode and counts them.
func fakeDNS(t *testing.T, mode dnsMode) (port int, asked func() int) {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	var mu sync.Mutex
	n := 0
	go func() {
		buf := make([]byte, 1500)
		for {
			size, addr, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			mu.Lock()
			n++
			mu.Unlock()
			if mode == dnsSilent || size < 17 {
				continue
			}
			// The question ends after the name's zero label, type and class.
			end := 12
			for end < size && buf[end] != 0 {
				end += int(buf[end]) + 1
			}
			end += 5
			if end > size {
				continue
			}
			qtype := binary.BigEndian.Uint16(buf[end-4:])
			reply := append([]byte{buf[0], buf[1], 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0}, buf[12:end]...)
			if mode == dnsNXDomain {
				reply[3] = 0x83
			} else if qtype == 1 {
				reply[7] = 1
				reply = append(reply, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 9, 9, 9)
			}
			_, _ = pc.WriteTo(reply, addr)
		}
	}()
	return pc.LocalAddr().(*net.UDPAddr).Port, func() int { mu.Lock(); defer mu.Unlock(); return n }
}

// fakeLink is a SOCKS5 server that accepts any CONNECT and says its own name.
func fakeLink(t *testing.T, name string) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				buf := make([]byte, 262)
				if _, err := io.ReadFull(c, buf[:2]); err != nil {
					return
				}
				if _, err := io.ReadFull(c, buf[:buf[1]]); err != nil {
					return
				}
				_, _ = c.Write([]byte{5, 0})
				if _, err := io.ReadFull(c, buf[:5]); err != nil {
					return
				}
				// The address: 4 bytes (IPv4) or length and name, then the port.
				rest := 5
				if buf[3] == 3 {
					rest = int(buf[4]) + 2
				}
				if _, err := io.ReadFull(c, buf[:rest]); err != nil {
					return
				}
				_, _ = c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
				// The client's byte is read before the close: a close with it
				// unread would reset the connection.
				if _, err := io.ReadFull(c, buf[:1]); err != nil {
					return
				}
				_, _ = c.Write([]byte(name))
			}()
		}
	}()
	return l.Addr().(*net.TCPAddr).Port
}

// reached CONNECTs to host through the proxy and returns what the far end said.
func reached(proxyPort int, host string) (string, error) {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", proxyPort), 2*time.Second)
	if err != nil {
		return "", err
	}
	defer c.Close()
	// Above two silent servers in a row (10 s each).
	_ = c.SetDeadline(time.Now().Add(40 * time.Second))
	req := append([]byte{5, 1, 0, 5, 1, 0, 3, byte(len(host))}, host...)
	if _, err := c.Write(append(req, 0, 80)); err != nil {
		return "", err
	}
	buf := make([]byte, 12)
	if _, err := io.ReadFull(c, buf); err != nil {
		return "", err
	}
	if buf[3] != 0 {
		return "", fmt.Errorf("socks reply %d", buf[3])
	}
	// The client's first bytes: an outbound dials when there is something to send.
	if _, err := c.Write([]byte("x")); err != nil {
		return "", err
	}
	body, err := io.ReadAll(c)
	if err == nil && len(body) == 0 {
		err = io.ErrUnexpectedEOF
	}
	return string(body), err
}

func TestTheRealEnginePassesOverAResolverThatAnswersNXDomainOrNothing(t *testing.T) {
	singBoxBin(t)
	cases := []struct {
		name  string
		modes [3]dnsMode // host, 1, 2
		want  string     // the outbound reached, "" for a closed connection
	}{
		{"the host answers", [3]dnsMode{dnsAnswers, dnsAnswers, dnsAnswers}, "by-address"},
		{"the host says NXDOMAIN", [3]dnsMode{dnsNXDomain, dnsAnswers, dnsAnswers}, "by-address"},
		{"the host and the first say NXDOMAIN", [3]dnsMode{dnsNXDomain, dnsNXDomain, dnsAnswers}, "by-address"},
		// Nobody has an address: the resolve is still fatal, as before.
		{"all say NXDOMAIN", [3]dnsMode{dnsNXDomain, dnsNXDomain, dnsNXDomain}, ""},
		// A silent server costs the DNS timeout (10 s), then is passed over too.
		{"the host is silent", [3]dnsMode{dnsSilent, dnsAnswers, dnsAnswers}, "by-address"},
		{"the first is silent behind an NXDOMAIN host", [3]dnsMode{dnsNXDomain, dnsSilent, dnsAnswers}, "by-address"},
		{"the host and the first are silent", [3]dnsMode{dnsSilent, dnsSilent, dnsAnswers}, "by-address"},
		{"the host answers, the others are silent", [3]dnsMode{dnsAnswers, dnsSilent, dnsSilent}, "by-address"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			in, link, byAddr := freePort(t), fakeLink(t, "link"), fakeLink(t, "by-address")
			panel := fmt.Sprintf(`{"log":{"level":"debug","timestamp":true},
			 "inbounds":[{"type":"socks","tag":"in","listen":"127.0.0.1","listen_port":%d}],
			 "outbounds":[
			  {"type":"socks","tag":"link","server":"127.0.0.1","server_port":%d},
			  {"type":"socks","tag":"by-address","server":"127.0.0.1","server_port":%d}],
			 "route":{"rules":[{"action":"resolve"},{"ip_cidr":["10.9.0.0/16"],"outbound":"by-address"}],"final":"link"}}`,
				in, link, byAddr)

			var doc map[string]any
			if err := json.Unmarshal(withChainDNS([]byte(panel)), &doc); err != nil {
				t.Fatal(err)
			}
			servers := doc["dns"].(map[string]any)["servers"].([]any)
			var asked [3]func() int
			for i, s := range servers {
				port, n := fakeDNS(t, tc.modes[i])
				asked[i] = n
				srv := s.(map[string]any)
				srv["type"], srv["server"], srv["server_port"] = "udp", "127.0.0.1", port
			}
			cfg, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			out := runSingBox(t, string(cfg), in)

			// Twice: what a second connection to the same name costs.
			for i := 1; i <= 2; i++ {
				start := time.Now()
				got, err := reached(in, "rr3---sn-test.googlevideo.example")
				took := time.Since(start)
				t.Logf("%s #%d reached=%q err=%v after %s, queries so far host=%d first=%d second=%d",
					tc.name, i, got, err, took.Round(time.Millisecond), asked[0](), asked[1](), asked[2]())
				if got != tc.want {
					t.Errorf("reached %q, want %q\n%s", got, tc.want, out.String())
				}
			}
		})
	}
}
