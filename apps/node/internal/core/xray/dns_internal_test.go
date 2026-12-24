package xray

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

// 22.7: the core's own DNS client is tagged, and a node with a policy, or a
// cascade entry, sends its queries out directly, right under the management
// rule.

func blockAllPolicy() []dto.NodePolicyRule {
	return []dto.NodePolicyRule{
		{Match: dto.NodePolicyMatch{IP: []string{"0.0.0.0/0", "::/0"}}, Action: dto.NodePolicyAction{Kind: dto.PolicyActionBlock}},
	}
}

func renderedDoc(t *testing.T, policy []dto.NodePolicyRule, cascade *CascadeFragments) map[string]any {
	t.Helper()
	blob, err := renderMultiConfig([]InboundConfig{plainIn("socks", 1080)}, []xrayClient{alice}, cascade, 10085, policy, nil)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(blob, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestDnsInternalTagAndRuleOnAPolicyNode(t *testing.T) {
	doc := renderedDoc(t, blockAllPolicy(), nil)
	if got := doc["dns"].(map[string]any)["tag"]; got != "dns-internal" {
		t.Fatalf("dns.tag = %v, want dns-internal", got)
	}
	rules := doc["routing"].(map[string]any)["rules"].([]any)
	first, second := rules[0].(map[string]any), rules[1].(map[string]any)
	if first["outboundTag"] != "api" || first["inboundTag"].([]any)[0] != "api-in" {
		t.Fatalf("rule 0 is not the api-in rule: %v", first)
	}
	if second["outboundTag"] != "direct" || fmt.Sprint(second["inboundTag"]) != "[dns-internal]" || second["type"] != "field" {
		t.Fatalf("rule 1 is not the dns-internal -> direct rule: %v", second)
	}
	var hasDirect bool
	for _, o := range doc["outbounds"].([]any) {
		if m := o.(map[string]any); m["tag"] == "direct" && m["protocol"] == "freedom" {
			hasDirect = true
		}
	}
	if !hasDirect {
		t.Fatal("no freedom outbound tagged direct to take the rule")
	}
}

func TestDnsInternalAbsentWithoutPolicy(t *testing.T) {
	for _, policy := range [][]dto.NodePolicyRule{nil, {}} {
		doc := renderedDoc(t, policy, nil)
		if _, ok := doc["dns"].(map[string]any)["tag"]; ok {
			t.Fatal("dns.tag present on a node with no policy")
		}
		if strings.Contains(fmt.Sprint(doc["routing"]), "dns-internal") {
			t.Fatal("dns-internal rule present on a node with no policy")
		}
	}
}

const entryTerminalRule = `{"type":"field","network":"tcp,udp","outboundTag":"blocked"}`

// cascadeWith is a hop with one link-out and the given routing rules.
func cascadeWith(rules ...string) *CascadeFragments {
	c := &CascadeFragments{
		Outbounds: []json.RawMessage{json.RawMessage(`{"protocol":"freedom","tag":"cascade-link-out-d1-0"}`)},
	}
	for _, r := range rules {
		c.RoutingRules = append(c.RoutingRules, json.RawMessage(r))
	}
	return c
}

// ruleIndex is the place of the first rule match accepts, -1 when none does.
func ruleIndex(doc map[string]any, match func(map[string]any) bool) int {
	for i, r := range doc["routing"].(map[string]any)["rules"].([]any) {
		if match(r.(map[string]any)) {
			return i
		}
	}
	return -1
}

func assertDnsInternalPresent(t *testing.T, doc map[string]any) int {
	t.Helper()
	if got := doc["dns"].(map[string]any)["tag"]; got != "dns-internal" {
		t.Fatalf("dns.tag = %v, want dns-internal", got)
	}
	at := ruleIndex(doc, func(r map[string]any) bool {
		return fmt.Sprint(r["inboundTag"]) == "[dns-internal]" && r["outboundTag"] == "direct"
	})
	if at != 1 {
		t.Fatalf("the dns-internal -> direct rule is at %d, want 1 (under api-in)", at)
	}
	return at
}

func assertDnsInternalAbsent(t *testing.T, doc map[string]any) {
	t.Helper()
	if _, ok := doc["dns"].(map[string]any)["tag"]; ok {
		t.Fatal("dns.tag present")
	}
	if strings.Contains(fmt.Sprint(doc["routing"]), "dns-internal") {
		t.Fatal("dns-internal rule present")
	}
}

func TestDnsInternalOnACascadeEntry(t *testing.T) {
	cascade := cascadeWith(
		`{"type":"field","vlessRoute":"1","outboundTag":"cascade-link-out-d1-0"}`,
		entryTerminalRule,
	)
	for name, policy := range map[string][]dto.NodePolicyRule{"no policy": nil, "policy": blockAllPolicy()} {
		t.Run(name, func(t *testing.T) {
			doc := renderedDoc(t, policy, cascade)
			at := assertDnsInternalPresent(t, doc)
			terminal := ruleIndex(doc, func(r map[string]any) bool {
				return r["network"] == "tcp,udp" && r["outboundTag"] == "blocked" && r["ip"] == nil
			})
			if terminal <= at {
				t.Fatalf("terminal at %d, dns-internal at %d: the rule must be above it", terminal, at)
			}
		})
	}
}

func TestDnsInternalOnACascadeTransitAndExit(t *testing.T) {
	// No terminal: link-in straight into the next hop or out.
	cascade := cascadeWith(`{"type":"field","inboundTag":["cascade-link-in"],"outboundTag":"cascade-link-out-d1-0"}`)
	assertDnsInternalAbsent(t, renderedDoc(t, nil, cascade))
	assertDnsInternalPresent(t, renderedDoc(t, blockAllPolicy(), cascade))
}

func TestCascadeEntryTerminal(t *testing.T) {
	for _, tc := range []struct {
		rule string
		want bool
	}{
		{entryTerminalRule, true},
		{`{"network":["tcp","udp"],"outboundTag":"blocked"}`, true},
		{`{"network":"UDP,TCP","outboundTag":"blocked"}`, true},
		{`{"network":"udp","outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","outboundTag":"direct"}`, false},
		{`{"network":"tcp,udp","balancerTag":"auto"}`, false},
		{`{"outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","inboundTag":["x"],"outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","domain":["a.test"],"outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","ip":["10.0.0.0/8"],"outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","user":["a"],"outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","vlessRoute":"257","outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","port":443,"outboundTag":"blocked"}`, false},
		{`{"network":"tcp,udp","protocol":["bittorrent"],"outboundTag":"blocked"}`, false},
		{`not json`, false},
	} {
		if got := cascadeEntryTerminal(cascadeWith(tc.rule)); got != tc.want {
			t.Errorf("cascadeEntryTerminal(%s) = %v, want %v", tc.rule, got, tc.want)
		}
	}
	if cascadeEntryTerminal(nil) {
		t.Error("cascadeEntryTerminal(nil) = true")
	}
}

// fakeDNS answers every A question with 127.0.0.1 and AAAA with nothing.
func fakeDNS(t *testing.T) int {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	go func() {
		buf := make([]byte, 512)
		for {
			n, addr, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if n < 12 {
				continue
			}
			i := 12
			for i < n && buf[i] != 0 {
				i += int(buf[i]) + 1
			}
			end := i + 5 // root label, type, class
			if end > n {
				continue
			}
			qtype := int(buf[i+1])<<8 | int(buf[i+2])
			resp := append([]byte{}, buf[:end]...)
			resp[2], resp[3] = 0x81, 0x80
			resp[6], resp[7] = 0, 0
			resp[8], resp[9], resp[10], resp[11] = 0, 0, 0, 0
			if qtype == 1 {
				resp[7] = 1
				resp = append(resp, 0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1)
			}
			_, _ = pc.WriteTo(resp, addr)
		}
	}()
	return pc.LocalAddr().(*net.UDPAddr).Port
}

// liveTarget is an HTTP server on the loopback and the port it listens on.
func liveTarget(t *testing.T) int {
	t.Helper()
	target, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "reached")
	})}
	go func() { _ = srv.Serve(target) }()
	t.Cleanup(func() { _ = srv.Close() })
	return target.Addr().(*net.TCPAddr).Port
}

// liveGetByName renders a socks node, points its DNS at a resolver on the
// loopback, runs the core and asks for the target by name through it. Without
// withRule the dns tag and the rule under api-in are taken out of the render.
func liveGetByName(t *testing.T, bin string, policy []dto.NodePolicyRule, cascade *CascadeFragments,
	targetPort, dnsPort int, withRule bool) (time.Duration, error) {
	t.Helper()
	const name = "iceslab-dns.test"
	socksPort, apiPort := freePort(t), freePort(t)
	in := plainIn("socks", socksPort)
	in.ListenHost = "127.0.0.1"
	blob, err := renderMultiConfig([]InboundConfig{in}, []xrayClient{alice}, cascade, apiPort, policy,
		&dto.DnsCfg{Servers: []dto.DnsServer{{Address: "127.0.0.1"}}})
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(blob, &doc); err != nil {
		t.Fatal(err)
	}
	d := doc["dns"].(map[string]any)
	d["servers"] = []any{map[string]any{"address": "127.0.0.1", "port": dnsPort}}
	d["queryStrategy"] = "UseIPv4"
	if !withRule {
		delete(d, "tag")
		r := doc["routing"].(map[string]any)
		rules := r["rules"].([]any)
		r["rules"] = append(rules[:1], rules[2:]...)
	}
	blob, _ = json.Marshal(doc)
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, blob, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "run", "-c", path)
	var logs strings.Builder
	cmd.Stdout, cmd.Stderr = &logs, &logs
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	if !waitListening(fmt.Sprintf("127.0.0.1:%d", socksPort), 5*time.Second) {
		t.Fatalf("xray did not listen:\n%s", logs.String())
	}
	proxy := &url.URL{Scheme: "socks5", User: url.UserPassword(alice.Login, alice.ID), Host: fmt.Sprintf("127.0.0.1:%d", socksPort)}
	client := &http.Client{Timeout: 8 * time.Second, Transport: &http.Transport{Proxy: http.ProxyURL(proxy)}}
	start := time.Now()
	resp, err := client.Get(fmt.Sprintf("http://%s:%d/", name, targetPort))
	took := time.Since(start)
	if err != nil {
		return took, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if string(body) != "reached" {
		return took, fmt.Errorf("answer %q", body)
	}
	return took, nil
}

// Live: the node's policy lets the target through and ends in a catch-all
// block. The name is answered by a resolver on the loopback, which the
// catch-all blocks too unless the core's own lookups go out directly. Without
// the rule the name never resolves (each server waits out its timeout); with
// it the request is answered at once.
func TestLiveACatchAllBlockDoesNotTakeTheCoresOwnDnsLookups(t *testing.T) {
	bin := os.Getenv("XRAY_BIN")
	if bin == "" {
		t.Skip("XRAY_BIN not set: the core is not asked here")
	}
	targetPort, dnsPort := liveTarget(t), fakeDNS(t)
	policy := []dto.NodePolicyRule{
		{Match: dto.NodePolicyMatch{IP: []string{"127.0.0.1/32"}, Port: fmt.Sprint(targetPort)}, Action: dto.NodePolicyAction{Kind: dto.PolicyActionDirect}},
		{Match: dto.NodePolicyMatch{IP: []string{"0.0.0.0/0", "::/0"}}, Action: dto.NodePolicyAction{Kind: dto.PolicyActionBlock}},
	}
	run := func(withRule bool) (time.Duration, error) {
		return liveGetByName(t, bin, policy, nil, targetPort, dnsPort, withRule)
	}
	if took, err := run(true); err != nil || took > 2*time.Second {
		t.Fatalf("as rendered: took %v, err %v, want an answer within 2 s", took, err)
	} else {
		t.Logf("as rendered: %v", took)
	}
	if took, err := run(false); err == nil && took < 2*time.Second {
		t.Fatalf("without the rule the name resolved in %v: the test does not show the defect", took)
	} else {
		t.Logf("without the rule: %v, err %v", took, err)
	}
}

// Live: a cascade entry with no policy. A rule by address lets the target out
// (the name has to be resolved to match it, as with geoip:ru) and the terminal
// refusal is last, which the resolver on the loopback falls into unless the
// core's own lookups go out directly.
func TestLiveACascadeEntryTerminalDoesNotTakeTheCoresOwnDnsLookups(t *testing.T) {
	bin := os.Getenv("XRAY_BIN")
	if bin == "" {
		t.Skip("XRAY_BIN not set: the core is not asked here")
	}
	targetPort, dnsPort := liveTarget(t), fakeDNS(t)
	cascade := cascadeWith(
		fmt.Sprintf(`{"type":"field","ip":["127.0.0.1/32"],"port":"%d","outboundTag":"direct"}`, targetPort),
		entryTerminalRule,
	)
	run := func(withRule bool) (time.Duration, error) {
		return liveGetByName(t, bin, nil, cascade, targetPort, dnsPort, withRule)
	}
	if took, err := run(true); err != nil || took > 2*time.Second {
		t.Fatalf("as rendered: took %v, err %v, want an answer within 2 s", took, err)
	} else {
		t.Logf("as rendered: %v", took)
	}
	if took, err := run(false); err == nil && took < 2*time.Second {
		t.Fatalf("without the rule the name resolved in %v: the test does not show the defect", took)
	} else {
		t.Logf("without the rule: %v, err %v", took, err)
	}
}
