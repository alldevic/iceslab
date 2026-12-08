package chain

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/icecompany-tech/iceslab/apps/node/internal/dto"
)

// The real sing-box (SINGBOX_BIN): a selector group on a dead primary and a
// live backup; the controller moves it with PUT /proxies and /proxies agrees.
func TestTheRealEngineSelectorIsMovedToTheHealthyMember(t *testing.T) {
	singBoxBin(t)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer target.Close()
	in, api, dead := freePort(t), freePort(t), closedPort(t)
	secret := "live-secret"
	cfg := fmt.Sprintf(`{"log":{"level":"warn"},
	 "experimental":{"clash_api":{"external_controller":"127.0.0.1:%d","secret":%q}},
	 "inbounds":[{"type":"socks","tag":"in-g","listen":"127.0.0.1","listen_port":%d}],
	 "outbounds":[
	  {"type":"socks","tag":"out-d1-0","server":"127.0.0.1","server_port":%d},
	  {"type":"direct","tag":"out-d1-1-b1"},
	  {"type":"selector","tag":"out-d1","outbounds":["out-d1-0","out-d1-1-b1"],"default":"out-d1-0","interrupt_exist_connections":true}],
	 "route":{"final":"out-d1"}}`, api, secret, in, dead)
	runSingBox(t, cfg, in)

	fo := newFailover([]byte(cfg), &dto.ChainFailover{ReturnAfterSec: 180, ProbeURL: target.URL + "/", ProbeIntervalSec: 1, ProbeTimeoutMs: 2000},
		newDialRing(nil), nil, slog.Default(), nil)
	if fo == nil {
		t.Fatal("no controller")
	}
	selected := func() string {
		sel, err := fo.selected(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return sel["out-d1"]
	}
	// runSingBox waits for the socks inbound only: under load the clash_api
	// listener can come up a moment later, so wait for it to answer first.
	waitFor(t, "clash_api to answer", func() bool {
		_, err := fo.selected(context.Background())
		return err == nil
	})
	if got := selected(); got != "out-d1-0" {
		t.Fatalf("default is %q", got)
	}
	waitFor(t, "the controller to move the group", func() bool {
		if err := fo.tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		return selected() == "out-d1-1-b1"
	})
	// What the engine itself reports, not what the controller believes.
	req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/proxies/out-d1", api), nil)
	req.Header.Set("Authorization", "Bearer "+secret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var p struct{ Now string }
	_ = json.NewDecoder(resp.Body).Decode(&p)
	if p.Now != "out-d1-1-b1" {
		t.Errorf("/proxies/out-d1 now = %q", p.Now)
	}
	rows := rowsByTag(fo)
	// 24.2: the group left on the first failed probe of a member that never
	// answered one, which is "unknown" (not yet "down", not "up").
	if h := rows["out-d1-0"].Health; h != "unknown" {
		t.Errorf("dead member health %q", h)
	}
	if h := rows["out-d1-1-b1"].Health; h != "up" || rows["out-d1"].Failover == nil || !*rows["out-d1"].Failover {
		t.Errorf("rows %+v", rows)
	}
}
