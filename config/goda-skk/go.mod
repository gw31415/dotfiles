module goda-skk-config

go 1.27.4

require (
	github.com/Shougo/goda-skk.vim v0.0.0-20261201202322-3c832652970c
	kanarule v0.0.0
)

require (
	github.com/Shougo/goda.vim v0.14.2 // indirect
	golang.org/x/text v0.44.0 // indirect
)

// files/kana-rule.conf のパーサー (dotfiles 内の共通モジュール)
replace kanarule => ../kanarule
