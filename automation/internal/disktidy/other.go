//go:build !linux

package disktidy

import (
	"fmt"
	"io"
)

func Run(_ []string, _ io.Reader, _, stderr io.Writer) int {
	fmt.Fprintln(stderr, "dotops disk-tidy: Linux (OCI) だけ")
	return 2
}
