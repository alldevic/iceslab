package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// 23.6: `--upgrade` replaces the agent binary and restarts the agent, and
// touches nothing else: not /etc/iceslab-node, not the unit, not the firewall,
// not the cores. The cascade chain, which no longer dies with the agent, is not
// stopped by it either. Run for real: the whole installer in bash with every
// /etc/ and /usr/local/ path moved under a temp root, root faked, and git, go,
// systemctl, pgrep and the rest stubbed to note their calls.
//
// ⚠ Reads files outside the package: `go test -count=1` locally. Needs bash.

type upgradeRun struct {
	out, calls string
	root       string
	err        error
}

type upgradeOpts struct {
	noInstall bool
	args      []string
	// chainRunning: pgrep finds a chain process; chainPidFile: it was started
	// by an agent that records it (a 23.6 one).
	chainRunning, chainPidFile bool
}

func runUpgrade(t *testing.T, o upgradeOpts) upgradeRun {
	t.Helper()
	bash := needBash(t)
	root := t.TempDir()
	machine := filepath.Join(root, "machine")
	for _, d := range []string{"etc/iceslab-node/chain", "etc/iceslab-node/tls", "usr/local/bin", "opt/iceslab-node/.git", "opt/iceslab-node/apps/node", "var/run"} {
		if err := os.MkdirAll(filepath.Join(machine, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]string{
		"etc/os-release": "ID=debian\nPRETTY_NAME=\"Debian test\"\n",
	}
	if !o.noInstall {
		files["etc/iceslab-node/env"] = "NODE_PAYLOAD=secret-payload\nNODE_PORT=1337\nSSH_PORT=22\n"
		files["etc/iceslab-node/tls/node.crt"] = "CERT"
		files["etc/iceslab-node/chain/config.json"] = `{"log":{}}`
		files["etc/iceslab-node/inbounds.json"] = `{"stored":"push"}`
		files["etc/iceslab-node/firewall-rules"] = "443/tcp\n"
		files["usr/local/bin/iceslab-node"] = "OLDBIN"
	}
	if o.chainPidFile {
		files["etc/iceslab-node/chain/chain.pid"] = "pid=4242\nstart=1\nsha=x\n"
	}
	for f, body := range files {
		if err := os.WriteFile(filepath.Join(machine, f), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	calls := filepath.Join(root, "calls")
	note := `echo "$(basename "$0") $*" >>'` + calls + "'\n"
	pgrep := "exit 1\n"
	if o.chainRunning {
		pgrep = note + `case "$*" in *"run -c"*) echo 4242 ;; *) exit 1 ;; esac` + "\n"
	}
	bin := stubs(t, map[string]string{
		"systemctl": note + `case "$1" in is-active) exit 0 ;; is-failed) exit 1 ;; esac` + "\n",
		"apt-get":   note, "dpkg": note, "ufw": note, "flock": "exit 0\n",
		"curl": note, "git": note + `case "$*" in *"describe"*) exit 1 ;; *"diff"*) exit 0 ;; esac` + "\n",
		"go": note + `case "$1" in version) echo "go version go1.27.9 linux/amd64" ;;
  build) while [ $# -gt 0 ]; do [ "$1" = -o ] && { echo NEWBIN >"$2"; }; shift; done ;; esac` + "\n",
		"pgrep": pgrep, "pkill": note, "sleep": "exit 0\n", "ln": "exit 0\n",
	})
	src, err := os.ReadFile(installerPath)
	if err != nil {
		t.Fatal(err)
	}
	prog := isolated(string(src), machine)
	prog = strings.ReplaceAll(prog, "/var/run/iceslab-node-install.lock", filepath.Join(machine, "var/run/lock"))
	prog = strings.Replace(prog, "[[ $EUID -eq 0 ]] || fail", "true || fail", 1)
	script := filepath.Join(root, "installer.sh")
	if err := os.WriteFile(script, []byte(prog), 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bash, append([]string{script}, o.args...)...)
	cmd.Env = []string{"PATH=" + bin + ":/usr/bin:/bin", "ICESLAB_HANDOVER=off", "ICESLAB_NODE_REF=v9.9.9",
		"ICESLAB_NODE_DIR=" + filepath.Join(machine, "opt/iceslab-node")}
	out, err := cmd.CombinedOutput()
	c, _ := os.ReadFile(calls)
	return upgradeRun{out: string(out), calls: string(c), root: machine, err: err}
}

func (r upgradeRun) read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(r.root, rel))
	if err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
	return string(b)
}

func TestUpgradeReplacesTheAgentAndKeepsEverythingUnderEtcIceslabNode(t *testing.T) {
	r := runUpgrade(t, upgradeOpts{args: []string{"--upgrade"}, chainRunning: true, chainPidFile: true})
	if r.err != nil {
		t.Fatalf("--upgrade failed: %v\n%s", r.err, r.out)
	}
	if got := strings.TrimSpace(r.read(t, "usr/local/bin/iceslab-node")); got != "NEWBIN" {
		t.Errorf("the agent binary was not replaced: %q", got)
	}
	if _, err := os.Stat(filepath.Join(r.root, "usr/local/bin/iceslab-node.new")); err == nil {
		t.Error("the build's temp file was left behind")
	}
	for f, want := range map[string]string{
		"etc/iceslab-node/env":               "NODE_PAYLOAD=secret-payload\nNODE_PORT=1337\nSSH_PORT=22\n",
		"etc/iceslab-node/tls/node.crt":      "CERT",
		"etc/iceslab-node/chain/config.json": `{"log":{}}`,
		"etc/iceslab-node/inbounds.json":     `{"stored":"push"}`,
		"etc/iceslab-node/firewall-rules":    "443/tcp\n",
	} {
		if got := r.read(t, f); got != want {
			t.Errorf("%s changed: %q", f, got)
		}
	}
	// Only the agent is restarted: no stop, disable, enable or daemon-reload, no
	// firewall, no package work, no unit rewritten.
	if !strings.Contains(r.calls, "systemctl restart iceslab-node.service") {
		t.Errorf("the agent was not restarted:\n%s", r.calls)
	}
	for _, bad := range []string{"systemctl stop", "systemctl disable", "systemctl enable", "systemctl daemon-reload",
		"systemctl restart hysteria", "systemctl restart xray", "ufw ", "apt-get ", "pkill "} {
		if strings.Contains(r.calls, bad) {
			t.Errorf("--upgrade did %q:\n%s", bad, r.calls)
		}
	}
	if _, err := os.Stat(filepath.Join(r.root, "etc/systemd/system/iceslab-node.service")); err == nil {
		t.Error("--upgrade wrote the unit")
	}
	if !strings.Contains(r.out, "the cascade chain kept running") {
		t.Errorf("no word about the chain:\n%s", r.out)
	}
	if strings.Contains(r.out, "ONCE") {
		t.Errorf("a chain with a pid file is not a first upgrade:\n%s", r.out)
	}
}

func TestUpgradeFromAnAgentWithoutAPidFileSaysTheChainRestartsOnce(t *testing.T) {
	r := runUpgrade(t, upgradeOpts{args: []string{"--upgrade"}, chainRunning: true})
	if r.err != nil {
		t.Fatalf("%v\n%s", r.err, r.out)
	}
	if !strings.Contains(r.out, "ONCE") {
		t.Errorf("the one-time chain restart is not announced:\n%s", r.out)
	}
}

func TestUpgradeWithoutAnInstallRefusesAndChangesNothing(t *testing.T) {
	r := runUpgrade(t, upgradeOpts{args: []string{"--upgrade"}, noInstall: true})
	if r.err == nil || !strings.Contains(r.out, "no installed agent") {
		t.Fatalf("an upgrade with nothing to upgrade went on: %v\n%s", r.err, r.out)
	}
	if strings.Contains(r.calls, "go build") || strings.Contains(r.calls, "go build") {
		t.Errorf("built before refusing:\n%s", r.calls)
	}
	if _, err := os.Stat(filepath.Join(r.root, "usr/local/bin/iceslab-node")); err == nil {
		t.Error("an agent appeared on a machine with none")
	}
}

func TestUpgradeRefusesTheFlagsOfOtherOperations(t *testing.T) {
	for _, args := range [][]string{
		{"--upgrade", "--reset"},
		{"--upgrade", "--uninstall"},
		{"--upgrade", "--payload", "x"},
		{"--upgrade", "--panel-url", "https://p.example", "--bootstrap", "t"},
	} {
		r := runInstallerArgs(t, nil, args...)
		if r.err == nil || !strings.Contains(r.out, "--upgrade") {
			t.Errorf("%v was accepted:\n%s", args, r.out)
		}
		if strings.Contains(r.calls, "curl") {
			t.Errorf("%v spent a token:\n%s", args, r.calls)
		}
	}
}

// The unit says what a stop of the agent kills, and the wipe stops the chain.
func TestTheUnitKeepsTheDefaultKillModeAndResetStopsTheChain(t *testing.T) {
	src := readInstaller(t)
	i := strings.Index(src, "cat > \"$UNIT\" <<EOF")
	j := strings.Index(src[i:], "\nEOF\n")
	unit := src[i : i+j]
	if !strings.Contains(unit, "\nKillMode=control-group\n") || strings.Contains("\n"+unit, "\nKillMode=process") {
		t.Errorf("the unit's KillMode:\n%s", unit)
	}
	if !strings.Contains(unit, "\nRestart=always\n") || !strings.Contains(unit, "RestartPreventExitStatus=42") {
		t.Errorf("the unit lost its restart policy:\n%s", unit)
	}
	wipe := installerFunc(t, "do_uninstall")
	if !strings.Contains(wipe, "stop_chain") || strings.Index(wipe, "stop_chain") > strings.Index(wipe, "rm -rf /etc/iceslab-node") {
		t.Errorf("do_uninstall must stop the chain before it removes /etc/iceslab-node:\n%s", wipe)
	}
}
