module goda-skk-config

go 1.27.4

require (
	github.com/Shougo/goda-skk.vim v0.23.0
	github.com/gw31415/neoskkd v0.0.0-20261205114547-ff457e9531ec
	kanarule v0.0.0
)

require (
	github.com/Shougo/goda.vim v0.14.2 // indirect
	github.com/fsnotify/fsnotify v1.10.1 // indirect
	golang.org/x/sys v0.13.0 // indirect
	golang.org/x/text v0.44.0 // indirect
)

// files/kana-rule.conf のパーサー (dotfiles 内の共通モジュール)
replace kanarule => ../kanarule

tool github.com/gw31415/neoskkd/cmd/neoskkd
