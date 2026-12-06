#!/bin/sh
# mise run pi:secrets-save から。Pi の秘密を OCI の Cloudflare Secrets Store に控える。
set -eu
. "$(dirname "$0")/oci-secrets.sh"
ssh ama@raspi-zerow 'sudo cat /home/agent/.config/homectl/homectl.json' | oci save pi_homectl_config -
ssh ama@raspi-zerow 'sudo tar -C /home/agent/.local/share/homectl -czf - homekit' | oci save pi_homekit_state -
