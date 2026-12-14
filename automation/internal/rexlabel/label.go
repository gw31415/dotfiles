// Package rexlabel は取りこぼしを調べる候補を絞る。作成者の証明には使わない。
package rexlabel

import (
	"regexp"
	"strings"
)

var generated = regexp.MustCompile("^(rei-[a-z0-9]{4}-[a-z0-9]+(-[a-z0-9]+)*|rex-exec-[0-9a-f]{16})$")

func Managed(label string) bool {
	if strings.HasPrefix(label, "claude-") {
		return true
	}
	if !generated.MatchString(label) {
		return false
	}
	// rei-blog-review のような手作業の名前を巻き込まない。
	return !strings.HasPrefix(label, "rei-") || strings.ContainsAny(label[4:8], "0123456789")
}
