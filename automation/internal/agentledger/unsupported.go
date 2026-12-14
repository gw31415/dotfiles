//go:build !linux

package agentledger

import "io"

func serve(serverArgs) error                      { return rejected("ledger is Linux-only") }
func call(string, string, io.Writer) (int, error) { return 1, rejected("ledger is Linux-only") }
