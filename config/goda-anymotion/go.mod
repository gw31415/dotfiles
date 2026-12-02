module goda-anymotion-config

go 1.27.4

require (
	github.com/Shougo/goda.vim v0.15.0
	github.com/gw31415/goda-anymotion.vim v0.0.0-20261201133319-3556edb5d3e1
	github.com/gw31415/kasane/go v0.0.0-20261201101715-9571e38f0d13
	kanarule v0.0.0
)

// files/kana-rule.conf のパーサー (dotfiles 内の共通モジュール)
replace kanarule => ../kanarule
