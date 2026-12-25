module goda-kasane-config

go 1.27.4

require (
	github.com/Shougo/goda.vim v0.15.0
	github.com/gw31415/goda-kasane.vim v0.0.0-20261225074743-f4baa572e964
	github.com/gw31415/kasane/go v0.0.0-20261225071214-920913322e1c
	kanarule v0.0.0
)

// files/kana-rule.conf のパーサー (dotfiles 内の共通モジュール)
replace kanarule => ../kanarule
