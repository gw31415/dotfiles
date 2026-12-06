#!/bin/sh
# Pi の作業 (pi:apply・pi:secrets-*) のあいだだけ ssh-agent を立て、引数のコマンドを動かす。
#   Mac: Secure Enclave の鍵を載せる。pyinfra (paramiko) は ~/.ssh/id_ecdsa_sk を直接は使えず、
#        OCI への ssh (pi:secrets-*) もこの鍵で入るため。
#   それ以外 (OCI): 使い捨ての鍵を載せる。Pi 本体は Tailscale SSH で鍵を見ないが、paramiko は
#        鍵が 1 つも無いと認証を試さないため。
set -eu
eval "$(ssh-agent -s)" >/dev/null
trap 'ssh-agent -k >/dev/null' EXIT
if [ "$(uname)" = Darwin ]; then
	/usr/bin/ssh-add -q -S /usr/lib/ssh-keychain.dylib ~/.ssh/id_ecdsa_sk
else
	tmp=$(mktemp -d)
	ssh-keygen -q -t ed25519 -N '' -C pi-apply -f "$tmp/key"
	ssh-add -q "$tmp/key"
	rm -rf "$tmp"
fi
"$@"
