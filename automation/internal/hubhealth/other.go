//go:build !linux

package hubhealth

import (
	"fmt"
	"io"
)

func Run(_ []string, _ io.Reader, _, stderr io.Writer) int {
	fmt.Fprintln(stderr, "dotops event-hub-health: Linux (OCI) だけ")
	return 2
}
