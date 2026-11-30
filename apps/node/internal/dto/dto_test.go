package dto

import (
	"encoding/json"
	"testing"
)

// NativeEngine answers "which core renders this protocol" for every inbound the
// panel pushes without pinning one, which is most of them: the field was added
// with engine-choice and older bindings carry nothing.
//
// The dispatcher matches an inbound to an adapter by BOTH Name()==protocol AND
// Engine()==resolved engine, so a wrong answer here does not fail loudly - no
// adapter matches, the inbound is counted as skipped, and the protocol simply
// never comes up on that node while the panel still lists it as enabled.
//
// The table names every ProtocolName constant. mtproto and mieru have no
// constant in this package (their adapters own the name), so they are spelled
// out: they take the default branch, and an answer other than their own name
// would strand them the same way.
func TestNativeEngine(t *testing.T) {
	for _, tc := range []struct {
		proto ProtocolName
		want  EngineName
		why   string
	}{
		// Shadowsocks has no core of its own here: it is rendered by xray.
		{ProtocolShadowsocks, EngineXray, "shadowsocks is served by xray-core, not by a shadowsocks binary"},
		// sing-box-only protocols. No native core exists to fall back to.
		{ProtocolTuic, EngineSingbox, "tuic exists only on the sing-box engine"},
		{ProtocolAnytls, EngineSingbox, "anytls exists only on the sing-box engine"},
		{ProtocolShadowtls, EngineSingbox, "shadowtls exists only on the sing-box engine"},
		// Protocols whose native core carries the protocol's own name.
		{ProtocolXray, EngineXray, ""},
		{ProtocolHysteria, EngineHysteria, ""},
		{ProtocolAmneziaWG, EngineAmneziawg, ""},
		{ProtocolNaive, EngineName("naive"), ""},
		{ProtocolName("mtproto"), EngineName("mtproto"), ""},
		{ProtocolName("mieru"), EngineName("mieru"), ""},
	} {
		if got := NativeEngine(tc.proto); got != tc.want {
			msg := tc.why
			if msg == "" {
				msg = "a protocol with a native core of the same name"
			}
			t.Errorf("NativeEngine(%q) = %q, want %q: %s", tc.proto, got, tc.want, msg)
		}
	}
}

// An inbound created before engine-choice carries no engine at all, and one
// created after may pin a core the protocol is not native to. Resolving those
// two the same way would either strand every old binding or ignore every
// deliberate choice.
func TestResolvedEnginePrefersThePinOverTheDefault(t *testing.T) {
	legacy := InboundDto{Protocol: ProtocolShadowsocks}
	if got := legacy.ResolvedEngine(); got != EngineXray {
		t.Errorf("an inbound with no engine resolved to %q, want the protocol's native core %q", got, EngineXray)
	}
	pinned := InboundDto{Protocol: ProtocolShadowsocks, Engine: EngineSingbox}
	if got := pinned.ResolvedEngine(); got != EngineSingbox {
		t.Errorf("an inbound pinned to %q resolved to %q: the operator's choice was ignored", EngineSingbox, got)
	}
}

func TestSingboxUserCorePayload(t *testing.T) {
	socks := &ChainUserCoreSocks{Port: 26000, Username: "u", Password: "p"}
	frag := json.RawMessage(`{"outbounds":[]}`)
	tp := &ChainUserCoreTProxy{Port: 1, Mark: 2}
	for _, tc := range []struct {
		name string
		core ChainUserCore
		ok   bool
	}{
		{"tuic", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolTuic, Socks: socks}, true},
		{"anytls", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolAnytls, Socks: socks}, true},
		{"shadowtls", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolShadowtls, Socks: socks}, true},
		{"shadowsocks", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolShadowsocks, Socks: socks}, true},
		{"no socks", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolTuic}, false},
		{"no protocol", ChainUserCore{Engine: EngineSingbox, Socks: socks}, false},
		{"protocol that is no entry", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolXray, Socks: socks}, false},
		{"fragments", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolTuic, Socks: socks, Fragments: frag}, false},
		{"tproxy", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolTuic, Socks: socks, TProxy: tp}, false},
		{"tproxy3", ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolTuic, Socks: socks, TProxy3: tp}, false},
	} {
		got, err := tc.core.Payload()
		if (err == nil) != tc.ok {
			t.Errorf("%s: err=%v, want ok=%v", tc.name, err, tc.ok)
		}
		if tc.ok && string(got) != `{"port":26000,"username":"u","password":"p"}` {
			t.Errorf("%s: payload %s", tc.name, got)
		}
	}
}

// Milestone 18.12: the IPv6 flag of the TPROXY hand-off. Absent it, the payload
// is the bytes of before; an agent that does not know the key reads the rest.
func TestAmneziawgHandoffCarriesTheIPv6FlagOnlyWhenSet(t *testing.T) {
	uc := ChainUserCore{Engine: EngineAmneziawg, TProxy: &ChainUserCoreTProxy{Port: 25000, Mark: 66000}}
	plain, err := uc.Payload()
	if err != nil {
		t.Fatal(err)
	}
	if string(plain) != `{"port":25000,"mark":66000}` {
		t.Errorf("payload without the flag changed: %s", plain)
	}
	uc6 := ChainUserCore{
		Engine:  EngineAmneziawg,
		TProxy:  &ChainUserCoreTProxy{Port: 25000, Mark: 66000, IPv6: true},
		TProxy3: &ChainUserCoreTProxy{Port: 25000, Mark: 66001, IPv6: true},
	}
	with, err := uc6.Payload()
	if err != nil {
		t.Fatal(err)
	}
	if string(with) != `{"port":25000,"mark":66000,"ipv6":true,"tproxy3":{"port":25000,"mark":66001,"ipv6":true}}` {
		t.Errorf("payload with the flag: %s", with)
	}
	// An agent of 18.11 reads the same bytes into the shape it had.
	var old struct {
		Port    int    `json:"port"`
		Mark    uint32 `json:"mark"`
		TProxy3 *struct {
			Port int    `json:"port"`
			Mark uint32 `json:"mark"`
		} `json:"tproxy3"`
	}
	if err := json.Unmarshal(with, &old); err != nil || old.Port != 25000 || old.Mark != 66000 || old.TProxy3 == nil || old.TProxy3.Mark != 66001 {
		t.Errorf("an agent that does not know the flag read %+v, %v", old, err)
	}
}

// 21.1: plain WireGuard is handed the 1.x TPROXY form and no other, and a
// sing-box instance of hysteria is a hand-off addressee.
func TestWireguardAndSingboxHysteriaHandoffsHaveTheirShapes(t *testing.T) {
	tp := &ChainUserCoreTProxy{Port: 25000, Mark: 0x1ca6c, IPv6: true}
	raw, err := (&ChainUserCore{Engine: EngineWireguard, TProxy: tp}).Payload()
	if err != nil || string(raw) != `{"port":25000,"mark":117356,"ipv6":true}` {
		t.Errorf("wireguard: %s, %v", raw, err)
	}
	for name, u := range map[string]ChainUserCore{
		"no tproxy":   {Engine: EngineWireguard},
		"3.1 form":    {Engine: EngineWireguard, TProxy: tp, TProxy3: tp},
		"socks":       {Engine: EngineWireguard, TProxy: tp, Socks: &ChainUserCoreSocks{Port: 1}},
		"3.1 alone":   {Engine: EngineWireguard, TProxy3: tp},
		"fragments":   {Engine: EngineWireguard, TProxy: tp, Fragments: []byte(`{}`)},
		"awg no form": {Engine: EngineAmneziawg},
	} {
		if _, err := u.Payload(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	socks := &ChainUserCoreSocks{Port: 26000, Username: "u", Password: "p"}
	if _, err := (&ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolHysteria, Socks: socks}).Payload(); err != nil {
		t.Errorf("singbox hysteria: %v", err)
	}
	if _, err := (&ChainUserCore{Engine: EngineSingbox, Protocol: ProtocolName("vless"), Socks: socks}).Payload(); err == nil {
		t.Error("singbox vless accepted")
	}
	if IsSingboxEntryProtocol(ProtocolHysteria) || !IsSingboxHandoffProtocol(ProtocolHysteria) || !IsSingboxHandoffProtocol(ProtocolTuic) {
		t.Error("entry and hand-off protocol sets drifted")
	}
}

func TestHandoffsIsTheListOrTheOneUserCore(t *testing.T) {
	one := &ChainUserCore{Engine: EngineXray}
	if h := (&NodeChain{UserCore: one}).Handoffs(); len(h) != 1 || h[0] != one {
		t.Errorf("one: %v", h)
	}
	list := []ChainUserCore{{Engine: EngineXray}, {Engine: EngineHysteria}}
	if h := (&NodeChain{UserCore: &list[0], UserCores: list}).Handoffs(); len(h) != 2 || h[1].Engine != EngineHysteria {
		t.Errorf("list: %v", h)
	}
	if h := (&NodeChain{}).Handoffs(); len(h) != 0 {
		t.Errorf("none: %v", h)
	}
	var nilBlock *NodeChain
	if len(nilBlock.Handoffs()) != 0 {
		t.Error("nil block")
	}
}
