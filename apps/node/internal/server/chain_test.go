package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/icecompany-tech/iceslab/apps/node/internal/chain"
	"github.com/icecompany-tech/iceslab/apps/node/internal/core"
	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
	"github.com/icecompany-tech/iceslab/apps/node/internal/payload"
)

/*
The chain as its own process, seen from the agent's edges.

The package that runs it has its own tests. What is checked HERE is the two
decisions the server makes around it, both of which are about a fleet that is
half updated:

  - for one transitional release the panel sends the chain block AND the old
    cascade fragments, so an agent too old to know the first keeps working off
    the second. An agent that knows it must ignore them, or two processes draw
    one chain and fight over the link port;
  - the healthcheck has to be able to say "no chain here", "the chain runs" and
    "the chain is down" as three different things. Reading the first as the
    third would have turned the whole fleet red the day the field shipped.
*/

// cascadeCore records what the cascade receiver was handed, which is the only
// way to tell "ignored" from "delivered" from outside.
type cascadeCore struct {
	fakeCore
	got      []json.RawMessage
	reserved []dto.ReservedPortDto
}

func (c *cascadeCore) ApplyCascade(fragments json.RawMessage) error {
	c.got = append(c.got, fragments)
	return nil
}

func (c *cascadeCore) ReservedPorts() []core.ReservedPort {
	out := make([]core.ReservedPort, 0, len(c.reserved))
	for _, r := range c.reserved {
		out = append(out, core.ReservedPort{Owner: r.Owner, Port: r.Port})
	}
	return out
}

func chainManager(t *testing.T, logger *slog.Logger) *chain.Manager {
	t.Helper()
	dir := t.TempDir()
	return chain.New(chain.Config{
		BinaryPath: filepath.Join(dir, "sing-box"),
		ConfigPath: filepath.Join(dir, "chain", "config.json"),
		Logger:     logger,
		// The engine accepts everything here: what this file is about is the
		// server's behaviour once a block took, not the check.
		Run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
			if len(args) > 0 && args[0] == "version" {
				return []byte("sing-box version 1.13.14\n"), nil
			}
			return nil, nil
		},
	})
}

// The handover drawing the chain block carries for the user's core: the same
// cascade, ending in a loopback socks outbound instead of a leg.
const handoverFragments = `{"outbounds":[{"tag":"cascade-link-out-chain-d1","protocol":"socks"}]}`

func chainBlock() *dto.NodeChain {
	return &dto.NodeChain{
		Engine:        "singbox",
		Config:        json.RawMessage(`{"log":{"level":"warn"},"outbounds":[{"type":"direct","tag":"direct"}]}`),
		Socks:         []dto.ChainSocks{{Tag: 0, Port: 26000}, {Tag: 1, Port: 26001}},
		SocksPassword: "chain-socks-fixture-password-0000",
		UserCore: &dto.ChainUserCore{
			Engine:    "xray",
			Fragments: json.RawMessage(handoverFragments),
		},
	}
}

func serverWithChain(t *testing.T, logs *strings.Builder, adapters ...core.CoreAdapter) (*Server, *chain.Manager) {
	t.Helper()
	var logger *slog.Logger
	if logs != nil {
		logger = slog.New(slog.NewTextHandler(logs, nil))
	} else {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	// One logger for both: the ignore line is written by the manager and the
	// push alarms by the server, and a test that reads only one of the two
	// would miss half the story.
	m := chainManager(t, logger)
	s, err := New(Config{
		Logger:   logger,
		Payload:  &payload.Payload{},
		Adapters: adapters,
		Chain:    m,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return s, m
}

func TestAChainInForceMakesTheCascadeFragmentsIgnored(t *testing.T) {
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	var logs strings.Builder
	s, _ := serverWithChain(t, &logs, xray)

	s.applyPush(context.Background(), dto.ApplyInboundsRequest{
		Chain: chainBlock(),
		Cascade: &dto.NodeCascade{
			Engine:    "xray",
			Fragments: json.RawMessage(`{"outbounds":[{"tag":"cascade-link-out-d1-0"}]}`),
		},
	})

	if len(xray.got) != 1 {
		t.Fatalf("the cascade receiver was called %d times, want once", len(xray.got))
	}
	// The CHAIN's drawing, not the one in `cascade`. The old block is still on
	// the wire for agents that cannot see `chain` at all, and applying it here
	// would put two processes on one chain; dropping it and handing the core
	// nothing would be worse still, because an entry with no cascade routing
	// does not fail, it sends users out of the entry country.
	if string(xray.got[0]) != handoverFragments {
		t.Fatalf("the core did not get the handover drawing: %s", xray.got[0])
	}
	// The line an incident review starts from, verbatim.
	if !strings.Contains(logs.String(), "chain block present, xray cascade fragments ignored") {
		t.Fatalf("the ignore line was not written:\n%s", logs.String())
	}
	// And NOT the older alarm about a cascade nobody drew: here that is the
	// intended state, and shouting about it teaches an operator to ignore the
	// one line that matters.
	if strings.Contains(logs.String(), "the chain is NOT applied") {
		t.Fatalf("the fail-closed alarm fired on a cascade the chain process is drawing:\n%s", logs.String())
	}
}

func TestWithoutAChainTheFragmentsStillReachTheCore(t *testing.T) {
	// The other half of the transitional release, and the half a rollback
	// depends on: a push with no chain block puts the node straight back on
	// drawing the cascade in its core, with nobody logging in to the box.
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	s, _ := serverWithChain(t, nil, xray)

	fragments := json.RawMessage(`{"outbounds":[{"tag":"cascade-link-out-d1-0"}]}`)
	s.applyPush(context.Background(), dto.ApplyInboundsRequest{
		Chain:   chainBlock(),
		Cascade: &dto.NodeCascade{Engine: "xray", Fragments: fragments},
	})
	s.applyPush(context.Background(), dto.ApplyInboundsRequest{
		Cascade: &dto.NodeCascade{Engine: "xray", Fragments: fragments},
	})

	if len(xray.got) != 2 {
		t.Fatalf("the cascade receiver was called %d times, want twice", len(xray.got))
	}
	if string(xray.got[0]) != handoverFragments {
		t.Fatalf("with the chain in force the core did not get the handover drawing: %s", xray.got[0])
	}
	if string(xray.got[1]) != string(fragments) {
		t.Fatalf("after the chain was withdrawn the core did not get the legacy fragments back: %s", xray.got[1])
	}
}

func TestATransitGetsNoDrawingAndNoAlarm(t *testing.T) {
	// A transit and an exit have no user core to hand over from: their whole
	// chain lives in the process. The core receives nil, and that is correct
	// rather than a failure, so the "nobody draws the cascade" alarm must stay
	// quiet. It fires on what there WAS to deliver, not on which block arrived.
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	var logs strings.Builder
	s, _ := serverWithChain(t, &logs, xray)

	block := chainBlock()
	block.UserCore = nil
	s.applyPush(context.Background(), dto.ApplyInboundsRequest{
		Chain:   block,
		Cascade: &dto.NodeCascade{Engine: "xray", Fragments: json.RawMessage(`{"outbounds":[]}`)},
	})

	if len(xray.got) != 1 || xray.got[0] != nil {
		t.Fatalf("a transit's core was handed a drawing: %+v", xray.got)
	}
	if strings.Contains(logs.String(), "the chain is NOT applied") {
		t.Fatalf("the fail-closed alarm fired on a transit that has nothing to draw:\n%s", logs.String())
	}
}

// A hysteria entry, phase 6: the user core is told where to hand its users to,
// and only the hysteria core is told it.
func hysteriaEntryBlock() *dto.NodeChain {
	block := chainBlock()
	block.UserCore = &dto.ChainUserCore{
		Engine: "hysteria",
		Socks:  &dto.ChainUserCoreSocks{Port: 26000, Username: "chain", Password: "chain-socks-fixture-password-0000"},
	}
	return block
}

func TestAHysteriaEntryHandsTheSocksToHysteriaAndNobodyElse(t *testing.T) {
	// A node can run xray AND hysteria. The cascade's entry names ONE engine,
	// and the other core must be told "not you" (nil) rather than handed a
	// payload meant for someone else: a standalone profile on the same node is
	// not part of the cascade and must not be pulled into it.
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	hy := &cascadeCore{fakeCore: fakeCore{name: "hysteria", engine: "hysteria", running: true}}
	var logs strings.Builder
	s, _ := serverWithChain(t, &logs, xray, hy)

	s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: hysteriaEntryBlock()})

	if len(hy.got) != 1 || len(xray.got) != 1 {
		t.Fatalf("each receiver is called once per push: hysteria %d, xray %d", len(hy.got), len(xray.got))
	}
	var got dto.ChainUserCoreSocks
	if err := json.Unmarshal(hy.got[0], &got); err != nil {
		t.Fatalf("hysteria was not handed the socks hand-off: %s (%v)", hy.got[0], err)
	}
	if got.Port != 26000 || got.Username != "chain" || got.Password == "" {
		t.Fatalf("hysteria got the wrong hand-off: %+v", got)
	}
	if xray.got[0] != nil {
		t.Fatalf("xray was handed a payload meant for hysteria: %s", xray.got[0])
	}
	if strings.Contains(logs.String(), "the chain is NOT applied") {
		t.Fatalf("the alarm fired on a hand-off that was delivered:\n%s", logs.String())
	}
}

func TestAUserCoreThatDoesNotMatchItsEngineReachesNobody(t *testing.T) {
	/*
		The dangerous half of the union. A hysteria block with no socks, handed on
		as "nothing", would make the hysteria core drop its hand-off and render no
		outbounds: every user of that entry would leave from the ENTRY country, with
		a working connection and nothing in any log but this one. So a mismatched
		block reaches no core at all, not even as nil, and every core stays on what
		it last applied.
	*/
	cases := map[string]*dto.ChainUserCore{
		"hysteria without socks": {Engine: "hysteria"},
		"hysteria with fragments": {
			Engine:    "hysteria",
			Socks:     &dto.ChainUserCoreSocks{Port: 26000, Username: "chain", Password: "pw"},
			Fragments: json.RawMessage(handoverFragments),
		},
		"xray without fragments": {Engine: "xray"},
		"xray with socks": {
			Engine:    "xray",
			Fragments: json.RawMessage(handoverFragments),
			Socks:     &dto.ChainUserCoreSocks{Port: 26000, Username: "chain", Password: "pw"},
		},
		"an engine that draws no user core": {Engine: "singbox", Fragments: json.RawMessage(handoverFragments)},
		"hysteria with tproxy": {
			Engine: "hysteria",
			Socks:  &dto.ChainUserCoreSocks{Port: 26000, Username: "chain", Password: "pw"},
			TProxy: &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51820},
		},
		"xray with tproxy": {
			Engine:    "xray",
			Fragments: json.RawMessage(handoverFragments),
			TProxy:    &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51820},
		},
		"amneziawg without tproxy": {Engine: "amneziawg"},
		"xray with a 3.1 tproxy": {
			Engine:    "xray",
			Fragments: json.RawMessage(`{"outbounds":[]}`),
			TProxy3:   &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51830},
		},
		"amneziawg with socks": {
			Engine: "amneziawg",
			TProxy: &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51820},
			Socks:  &dto.ChainUserCoreSocks{Port: 26000, Username: "chain", Password: "pw"},
		},
		"amneziawg with fragments": {
			Engine:    "amneziawg",
			TProxy:    &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51820},
			Fragments: json.RawMessage(handoverFragments),
		},
	}
	for name, uc := range cases {
		t.Run(name, func(t *testing.T) {
			xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
			hy := &cascadeCore{fakeCore: fakeCore{name: "hysteria", engine: "hysteria", running: true}}
			var logs strings.Builder
			s, _ := serverWithChain(t, &logs, xray, hy)

			block := chainBlock()
			block.UserCore = uc
			s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: block})

			if len(hy.got) != 0 || len(xray.got) != 0 {
				t.Fatalf("a refused block still reached a core: hysteria %v, xray %v", hy.got, xray.got)
			}
			if !strings.Contains(logs.String(), "chain userCore refused") {
				t.Fatalf("the refusal was silent:\n%s", logs.String())
			}
		})
	}
}

// t07-wire: the awg adapter takes the hand-off, and only it. The tproxy half
// reaches the core whose engine is amneziawg, verbatim; xray is told "not
// you".
func TestAnAmneziawgHandOffReachesTheAwgCoreAlone(t *testing.T) {
	awg := &cascadeCore{fakeCore: fakeCore{name: "amneziawg", engine: "amneziawg", running: true}}
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	var logs strings.Builder
	s, _ := serverWithChain(t, &logs, awg, xray)

	block := chainBlock()
	block.UserCore = &dto.ChainUserCore{
		Engine: "amneziawg",
		TProxy: &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51820},
	}
	s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: block})

	if len(awg.got) != 1 || string(awg.got[0]) != `{"port":25000,"mark":117356}` {
		t.Fatalf("the awg core got %q", awg.got)
	}
	if len(xray.got) != 1 || xray.got[0] != nil {
		t.Fatalf("xray was handed the awg hand-off: %v", xray.got)
	}
	if strings.Contains(logs.String(), "the chain is NOT applied") {
		t.Fatalf("a hand-off the awg core took raised the alarm:\n%s", logs.String())
	}
}

// t07-6b: the 3.1 interface's hand-off rides beside the 1.x one, and an entry
// that serves 3.1 alone hands over that one alone.
func TestAnAmneziawgHandOffCarriesBothInterfaces(t *testing.T) {
	for name, c := range map[string]struct {
		uc   *dto.ChainUserCore
		want string
	}{
		"both": {&dto.ChainUserCore{Engine: "amneziawg",
			TProxy:  &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51820},
			TProxy3: &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51830}},
			`{"port":25000,"mark":117356,"tproxy3":{"port":25000,"mark":117366}}`},
		"3.1 alone": {&dto.ChainUserCore{Engine: "amneziawg",
			TProxy3: &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51830}},
			`{"tproxy3":{"port":25000,"mark":117366}}`},
	} {
		awg := &cascadeCore{fakeCore: fakeCore{name: "amneziawg", engine: "amneziawg", running: true}}
		var logs strings.Builder
		s, _ := serverWithChain(t, &logs, awg)
		block := chainBlock()
		block.UserCore = c.uc
		s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: block})
		if len(awg.got) != 1 || string(awg.got[0]) != c.want {
			t.Errorf("%s: the awg core got %q, want %s\n%s", name, awg.got, c.want, logs.String())
		}
	}
}

// And a node whose awg core cannot take one (an adapter that is not a
// CascadeReceiver) lands on the same alarm as any drawing without a taker, not
// on "applied".
func TestAnAmneziawgHandOffNobodyTakesIsLoud(t *testing.T) {
	awg := &fakeCore{name: "amneziawg", engine: "amneziawg", running: true}
	xray := &cascadeCore{fakeCore: fakeCore{name: "vless", engine: "xray", running: true}}
	var logs strings.Builder
	s, _ := serverWithChain(t, &logs, awg, xray)

	block := chainBlock()
	block.UserCore = &dto.ChainUserCore{
		Engine: "amneziawg",
		TProxy: &dto.ChainUserCoreTProxy{Port: 25000, Mark: 65536 + 51820},
	}
	s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: block})

	if strings.Contains(logs.String(), "chain userCore refused") {
		t.Fatalf("a well-formed amneziawg block was refused as malformed:\n%s", logs.String())
	}
	if !strings.Contains(logs.String(), "the chain is NOT applied") {
		t.Fatalf("an awg hand-off no core draws went by without the alarm:\n%s", logs.String())
	}
	if len(xray.got) != 1 || xray.got[0] != nil {
		t.Fatalf("xray was handed the awg hand-off: %v", xray.got)
	}
}

// An inbound for an engine that is not installed goes where it went before the
// stand-in existed: "no adapter", persisted, not applied, and not counted as a
// failure of the push. The stand-in only REPORTS the engine; it never takes an
// inbound, or the push would start refusing configs it used to keep.
func TestAnInboundForAnAbsentEngineIsNotTakenByTheStandIn(t *testing.T) {
	var logs strings.Builder
	s, _ := serverWithChain(t, &logs, core.NewAbsent("tuic", "singbox"))

	applied, failed, _ := s.applyPush(context.Background(), dto.ApplyInboundsRequest{
		Inbounds: []dto.InboundDto{{ID: "ib-1", Protocol: "tuic", Port: 8443, Config: json.RawMessage(`{}`)}},
	})
	if applied != 0 || failed != 0 {
		t.Fatalf("applied=%d failed=%d, want 0/0 as with no adapter at all", applied, failed)
	}
	if !strings.Contains(logs.String(), "no adapter for protocol/engine") {
		t.Fatalf("the inbound did not take the no-adapter path:\n%s", logs.String())
	}
}

func TestADrawingNobodyTakesIsStillLoud(t *testing.T) {
	// The other side of the same condition: the chain handed over a drawing for
	// a core this node does not run. That is the case the alarm exists for, and
	// moving the fragments into the chain block must not have silenced it.
	other := &cascadeCore{fakeCore: fakeCore{name: "tuic", engine: "singbox", running: true}}
	var logs strings.Builder
	s, _ := serverWithChain(t, &logs, other)

	s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: chainBlock()})

	if !strings.Contains(logs.String(), "the chain is NOT applied") {
		t.Fatalf("no core draws the handover and nothing was said:\n%s", logs.String())
	}
}

func TestHealthSaysNothingAboutAChainThisNodeDoesNotRun(t *testing.T) {
	// ⚠ The rule that keeps a fleet green on the day this shipped: absence is
	// "no chain here", never "chain down". Asserted on the WIRE, because a
	// decoder cannot tell an absent key from a zero value.
	s, _ := serverWithChain(t, nil, &fakeCore{name: "vless", engine: "xray", running: true})
	rec := httptest.NewRecorder()
	s.handleHealth(rec, httptest.NewRequest("GET", "/healthz", nil))

	if strings.Contains(rec.Body.String(), `"chain"`) {
		t.Fatalf("a node with no chain still carries a chain field: %s", rec.Body.String())
	}
	var out dto.HealthcheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Status != "ok" {
		t.Fatalf("a node with no chain is %q, want ok", out.Status)
	}
}

func TestHealthReportsTheChainAndTheLoopbackPortsItHolds(t *testing.T) {
	xray := &cascadeCore{
		fakeCore: fakeCore{name: "vless", engine: "xray", running: true},
		reserved: []dto.ReservedPortDto{{Owner: "xray-api", Port: 10085}},
	}
	s, _ := serverWithChain(t, nil, xray)
	s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: chainBlock()})

	rec := httptest.NewRecorder()
	s.handleHealth(rec, httptest.NewRequest("GET", "/healthz", nil))
	var out dto.HealthcheckResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}

	if out.Chain == nil {
		t.Fatal("a node holding a chain reports none")
	}
	// The binary in these tests does not exist, so the process could not start:
	// held and not running is exactly the state the panel has to be able to see,
	// and it degrades the node because something it asked for is not happening.
	if out.Chain.Running {
		t.Fatal("the chain reports running with no binary to run")
	}
	if out.Chain.Error == "" {
		t.Fatal("the chain is down and says nothing about why")
	}
	if out.Status != "degraded" {
		t.Fatalf("a node whose chain is down is %q, want degraded", out.Status)
	}

	// The loopback ports come inside the chain's own block.
	got := map[int]string{}
	for _, p := range out.Chain.ReservedPorts {
		got[p.Port] = p.Owner
		if p.Transport != "tcp" {
			t.Fatalf("socks port %d is reported as %q, want tcp", p.Port, p.Transport)
		}
	}
	if got[26000] != chain.PortOwner || got[26001] != chain.PortOwner {
		t.Fatalf("the chain's loopback ports are not in its block: %+v", out.Chain.ReservedPorts)
	}

	// ⚠ And NOT in a core's list. They were there for one afternoon, which said
	// "xray holds 26000" about a port the chain holds and made the answer
	// depend on which cores the node runs. Asserted on the core's own entries:
	// the xray-api socket must survive and nothing else may appear beside it.
	if len(out.Cores) != 1 || out.Cores[0].ReservedPorts == nil {
		t.Fatalf("no reserved ports on the core: %+v", out.Cores)
	}
	for _, p := range *out.Cores[0].ReservedPorts {
		if p.Owner == chain.PortOwner {
			t.Fatalf("a chain port is reported as the core's: %+v", p)
		}
	}
	if len(*out.Cores[0].ReservedPorts) != 1 || (*out.Cores[0].ReservedPorts)[0].Port != 10085 {
		t.Fatalf("the core's own reserved ports changed: %+v", *out.Cores[0].ReservedPorts)
	}
}

func TestChainPortsAreNotInTheCoresRawJson(t *testing.T) {
	// The same rule read off the WIRE rather than the decoded struct, because
	// the mistake this guards was a placement mistake and a decoder hides
	// placement: it would fill the same field whichever list the entry came in.
	xray := &cascadeCore{
		fakeCore: fakeCore{name: "vless", engine: "xray", running: true},
		reserved: []dto.ReservedPortDto{{Owner: "xray-api", Port: 10085}},
	}
	s, _ := serverWithChain(t, nil, xray)
	s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: chainBlock()})
	rec := httptest.NewRecorder()
	s.handleHealth(rec, httptest.NewRequest("GET", "/healthz", nil))

	body := rec.Body.String()
	coresPart := body[strings.Index(body, `"cores"`):strings.Index(body, `"chain"`)]
	if strings.Contains(coresPart, chain.PortOwner) {
		t.Fatalf("chain-socks appears inside cores:\n%s", coresPart)
	}
	if !strings.Contains(body[strings.Index(body, `"chain"`):], chain.PortOwner) {
		t.Fatalf("chain-socks does not appear inside the chain block:\n%s", body)
	}
}

/*
21.1: a cascade entry that serves several protocols is handed several hand-offs,
one per core (NodeChain.userCores). The addressee is the engine, and for sing-box
the instance's protocol; a broken one closes only its own core.
*/

// serverWithRunningChain is serverWithChain over a chain process that starts, so
// a push counts as failed only for what the hand-offs themselves say.
func serverWithRunningChain(t *testing.T, logs *strings.Builder, adapters ...core.CoreAdapter) *Server {
	t.Helper()
	var logger *slog.Logger
	if logs != nil {
		logger = slog.New(slog.NewTextHandler(logs, nil))
	} else {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	s, err := New(Config{Logger: logger, Payload: &payload.Payload{}, Adapters: adapters, Chain: pickyChain(t)})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return s
}

func entryCore(name, engine string) *closableEntryCore {
	return &closableEntryCore{cascadeCore: cascadeCore{fakeCore: fakeCore{name: name, engine: engine, running: true}}}
}

func listBlock(cores ...dto.ChainUserCore) *dto.NodeChain {
	b := chainBlock()
	b.UserCore = &cores[0]
	if len(cores) > 1 {
		b.UserCores = cores
	}
	return b
}

var (
	listSocks  = &dto.ChainUserCoreSocks{Port: 26000, Username: "chain", Password: "chain-socks-fixture-password-0000"}
	listTProxy = &dto.ChainUserCoreTProxy{Port: 25000, Mark: 0x10000 + 51820}
)

func TestAMixedListGivesEveryCoreItsOwnHandoff(t *testing.T) {
	xray := entryCore("vless", "xray")
	tuic := entryCore("tuic", "singbox")
	sbHy := entryCore("hysteria", "singbox")
	nativeHy := entryCore("hysteria", "hysteria")
	awg := entryCore("amneziawg", "amneziawg")
	wg := entryCore("wireguard", "wireguard")
	var logs strings.Builder
	s := serverWithRunningChain(t, &logs, xray, tuic, sbHy, nativeHy, awg, wg)

	_, failed, reasons := s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: listBlock(
		dto.ChainUserCore{Engine: "xray", Fragments: json.RawMessage(handoverFragments)},
		dto.ChainUserCore{Engine: "singbox", Protocol: "tuic", Socks: listSocks},
		dto.ChainUserCore{Engine: "hysteria", Socks: listSocks},
		dto.ChainUserCore{Engine: "singbox", Protocol: "hysteria", Socks: listSocks},
		dto.ChainUserCore{Engine: "amneziawg", TProxy: listTProxy},
		dto.ChainUserCore{Engine: "wireguard", TProxy: &dto.ChainUserCoreTProxy{Port: 25000, Mark: 0x10000 + 51821}},
	)})
	if failed != 0 {
		t.Fatalf("failed %d: %v", failed, reasons)
	}
	socks := `{"port":26000,"username":"chain","password":"chain-socks-fixture-password-0000"}`
	want := map[string]string{
		"xray":     handoverFragments,
		"tuic":     socks,
		"sbHy":     socks,
		"nativeHy": socks,
		"awg":      `{"port":25000,"mark":` + strconv.Itoa(0x10000+51820) + `}`,
		"wg":       `{"port":25000,"mark":` + strconv.Itoa(0x10000+51821) + `}`,
	}
	for name, c := range map[string]*closableEntryCore{"xray": xray, "tuic": tuic, "sbHy": sbHy, "nativeHy": nativeHy, "awg": awg, "wg": wg} {
		if len(c.got) != 1 || string(c.got[0]) != want[name] {
			t.Errorf("%s got %q, want %s", name, c.got, want[name])
		}
		if len(c.closes) != 0 {
			t.Errorf("%s was closed: %v", name, c.closes)
		}
	}
	if strings.Contains(logs.String(), "no core on this node draws the cascade") {
		t.Errorf("the alarm fired though every core took its hand-off:\n%s", logs.String())
	}
}

func TestAnEmptyListFallsBackToTheOneUserCore(t *testing.T) {
	tuic := entryCore("tuic", "singbox")
	other := entryCore("anytls", "singbox")
	s := serverWithRunningChain(t, nil, tuic, other)
	b := singboxBlock("tuic", singboxSocks)
	b.UserCores = nil
	if _, failed, reasons := s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: b}); failed != 0 {
		t.Fatalf("failed %d: %v", failed, reasons)
	}
	if len(tuic.got) != 1 || len(tuic.got[0]) == 0 || len(other.got) != 1 || len(other.got[0]) != 0 {
		t.Errorf("tuic %q, anytls %q", tuic.got, other.got)
	}
}

// A hand-off that does not add up closes its own core and nothing else: the
// others still take theirs.
func TestABrokenHandoffInTheListClosesOnlyItsOwnCore(t *testing.T) {
	tuic := entryCore("tuic", "singbox")
	hy := entryCore("hysteria", "hysteria")
	awg := entryCore("amneziawg", "amneziawg")
	s := serverWithRunningChain(t, nil, tuic, hy, awg)

	_, failed, reasons := s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: listBlock(
		dto.ChainUserCore{Engine: "singbox", Protocol: "tuic", Socks: listSocks},
		dto.ChainUserCore{Engine: "hysteria"}, // no socks: refused
		dto.ChainUserCore{Engine: "amneziawg", TProxy: listTProxy},
	)})
	if failed != 1 || !hasReason(reasons, "no socks hand-off") {
		t.Fatalf("failed %d, reasons %v", failed, reasons)
	}
	if len(hy.closes) != 1 || len(hy.got) != 0 {
		t.Errorf("the broken core: closes %v, told %d times", hy.closes, len(hy.got))
	}
	for name, c := range map[string]*closableEntryCore{"tuic": tuic, "awg": awg} {
		if len(c.got) != 1 || len(c.got[0]) == 0 || len(c.closes) != 0 {
			t.Errorf("%s: got %q, closes %v", name, c.got, c.closes)
		}
	}
}

// Two hand-offs for one core: which it is to take is not a guess, so the whole
// list is refused, every core keeps what it had, and the entries it names close.
func TestTwoHandoffsForOneCoreRefuseTheWholeList(t *testing.T) {
	for name, pair := range map[string][2]dto.ChainUserCore{
		"engine":   {{Engine: "hysteria", Socks: listSocks}, {Engine: "hysteria", Socks: listSocks}},
		"instance": {{Engine: "singbox", Protocol: "tuic", Socks: listSocks}, {Engine: "singbox", Protocol: "tuic", Socks: listSocks}},
	} {
		t.Run(name, func(t *testing.T) {
			tuic := entryCore("tuic", "singbox")
			hy := entryCore("hysteria", "hysteria")
			awg := entryCore("amneziawg", "amneziawg")
			s := serverWithRunningChain(t, nil, tuic, hy, awg)
			b := listBlock(pair[0], pair[1], dto.ChainUserCore{Engine: "amneziawg", TProxy: listTProxy})
			_, failed, reasons := s.applyPush(context.Background(), dto.ApplyInboundsRequest{Chain: b})
			if failed != 1 || !hasReason(reasons, "two hand-offs for the core") {
				t.Fatalf("failed %d, reasons %v", failed, reasons)
			}
			for n, c := range map[string]*closableEntryCore{"tuic": tuic, "hy": hy, "awg": awg} {
				if len(c.got) != 0 {
					t.Errorf("%s was told %q though the list was refused", n, c.got)
				}
			}
			// Every core the list names is closed once (a core that holds a
			// hand-off keeps it; one with none must not fall back to direct).
			if len(awg.closes) != 1 {
				t.Errorf("amneziawg closes: %v", awg.closes)
			}
			if len(tuic.closes)+len(hy.closes) != 1 {
				t.Errorf("closes: tuic %v, hysteria %v", tuic.closes, hy.closes)
			}
		})
	}
}

// 21.1: the agent says its cores take their own hand-off, so the panel may give
// one entry several.
func TestACoreThatCanBeAnEntryReportsChainHandoff(t *testing.T) {
	yes := healthBody(t, &cascadeCore{fakeCore: fakeCore{name: "tuic", engine: "singbox", running: true}})
	if !strings.Contains(yes, `"chainHandoff":true`) {
		t.Errorf("the fact is missing: %s", yes)
	}
	if no := healthBody(t, &fakeCore{name: "mtproto", running: true}); strings.Contains(no, `"chainHandoff"`) {
		t.Errorf("a core with no hand-off reports it: %s", no)
	}
}
