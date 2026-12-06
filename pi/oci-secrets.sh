# pi:secrets-* が . で読む。oci <secrets.mjs の引数...> で OCI の cloudflare/machine-secrets を動かす
# (OCI で実行したときはその場で、ほかのマシンからは ssh で)。
if [ "$(hostname)" = oci-ama-private-work ]; then
	oci() {
		(cd "$HOME/.config/mise/cloudflare/machine-secrets" &&
			{ test -d node_modules || mise exec -- npm ci --no-audit --no-fund --loglevel=error >&2; } &&
			mise exec -- node secrets.mjs "$@")
	}
else
	oci() { /usr/bin/ssh ubuntu@oci-ama-private-work "cd ~/.config/mise/cloudflare/machine-secrets && begin; test -d node_modules; or /usr/local/bin/mise exec -- npm ci --no-audit --no-fund --loglevel=error >&2; end && /usr/local/bin/mise exec -- node secrets.mjs $*"; }
fi
