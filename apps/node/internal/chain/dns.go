package chain

// 29.2: the chain's DNS.
//
// The chain config the panel renders resolves names (`{"action":"resolve"}`, so
// that the geoip rules of an entry have addresses to look at) and carries no
// `dns` section, so the host resolver answers. In sing-box a failed resolve is
// fatal: the rule is not skipped, the connection is closed (route.go returns it
// as fatalErr, there is no option to carry on). The host resolver of a real
// entry (REG.RU, production, 12.2026) answers NXDOMAIN for part of the
// googlevideo.com names, so those connections were cut on the entry although
// the exit would have resolved them: "dns: lookup failed ... NXDOMAIN" and
// "router: lookup ..." in chain.log.
//
// The remedy, measured on sing-box 1.13.14: several servers under rules that
// take an answer only when it holds an address (`ip_accept_any`). A server that
// answers NXDOMAIN or nothing is passed over and the next one is asked; the
// last one is `final`. The host resolver stays first, so nothing changes where
// it answers: same addresses, same latency.
//
// Added by the agent, not the panel: the block stays what the panel renders
// (and what refusals and `unchanged` compare), only the file the engine reads
// has the section. A config that resolves nothing (exits, transits, entries
// without IP rules) or brings its own `dns` is written byte for byte.
//
// A chain an earlier agent started runs on the file without the section and is
// adopted as it is (see adoptCandidate): it gets the section at its next start.

import (
	"bytes"
	"encoding/json"
	"io"
)

const (
	chainDNSHost = `{"type":"local","tag":"chain-dns-host"}`
	chainDNS     = `{"servers":[` + chainDNSHost + `,` +
		`{"type":"udp","tag":"chain-dns-1","server":"1.1.1.1"},` +
		`{"type":"udp","tag":"chain-dns-2","server":"8.8.8.8"}],` +
		`"rules":[{"ip_accept_any":true,"server":"chain-dns-host"},{"ip_accept_any":true,"server":"chain-dns-1"}],` +
		`"final":"chain-dns-2"}`
	// chainDomainResolver keeps the names sing-box resolves to dial (a leg or a
	// direct destination given by name) on the host resolver, as without the
	// section.
	chainDomainResolver = `{"server":"chain-dns-host"}`
)

// withChainDNS is the config as the engine is given it: with the chain's DNS
// when a route rule resolves and there is no `dns` section, else cfg itself.
// Anything it cannot read is left to `sing-box check` to refuse.
func withChainDNS(cfg []byte) []byte {
	dec := json.NewDecoder(bytes.NewReader(cfg))
	dec.UseNumber()
	var doc map[string]any
	if dec.Decode(&doc) != nil {
		return cfg
	}
	if _, err := dec.Token(); err != io.EOF {
		return cfg
	}
	if _, has := doc["dns"]; has {
		return cfg
	}
	route, ok := doc["route"].(map[string]any)
	if !ok || !resolves(route["rules"]) {
		return cfg
	}
	doc["dns"] = json.RawMessage(chainDNS)
	if _, has := route["default_domain_resolver"]; !has {
		route["default_domain_resolver"] = json.RawMessage(chainDomainResolver)
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if enc.Encode(doc) != nil {
		return cfg
	}
	return bytes.TrimSuffix(out.Bytes(), []byte("\n"))
}

// resolves says whether any of the rules, the sub-rules of logical ones
// included, has the action "resolve".
func resolves(rules any) bool {
	list, _ := rules.([]any)
	for _, r := range list {
		rule, ok := r.(map[string]any)
		if ok && (rule["action"] == "resolve" || resolves(rule["rules"])) {
			return true
		}
	}
	return false
}
