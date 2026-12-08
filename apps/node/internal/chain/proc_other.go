//go:build !linux

package chain

// The agent ships on Linux only. Elsewhere there is nothing to adopt: no
// process is ever found alive, so every start is a fresh one.

func procStart(int) (uint64, bool)     { return 0, false }
func procCmdline(int) ([]string, bool) { return nil, false }
func procExe(int) (string, bool)       { return "", false }
func procList() []int                  { return nil }
func signalGroup(int, bool)            {}
