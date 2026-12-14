package dispatch

import (
	"bytes"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestDispatchKeepsArgumentBoundariesAndExitStatus(t *testing.T) {
	var out, errOut bytes.Buffer
	in := strings.NewReader("fixture")
	want := []string{"value with spaces", "--like-a-flag", "${HOME}"}
	commands := map[string]Command{"fixture": func(args []string, gotIn io.Reader, stdout, stderr io.Writer) int {
		if !reflect.DeepEqual(args, want) || gotIn != in || stdout != &out || stderr != &errOut {
			t.Fatalf("changed argv or streams: %q", args)
		}
		return 17
	}}
	if got := Run(append([]string{"fixture"}, want...), in, &out, &errOut, commands); got != 17 {
		t.Fatalf("exit = %d", got)
	}
}

func TestUnknownSubcommandNeverInvokesHandler(t *testing.T) {
	var out, errOut bytes.Buffer
	commands := map[string]Command{"fixture": func([]string, io.Reader, io.Writer, io.Writer) int {
		t.Fatal("dispatched unknown command")
		return 0
	}}
	if got := Run([]string{"fixture; echo unexpected"}, strings.NewReader(""), &out, &errOut, commands); got != 2 || out.Len() != 0 {
		t.Fatalf("exit=%d stdout=%q", got, &out)
	}
	if !strings.Contains(errOut.String(), "unknown subcommand") {
		t.Fatal(errOut.String())
	}
}
