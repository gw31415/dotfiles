#!/bin/sh
# mise run pi:secrets-restore から。作り直した Pi に秘密を戻す (pi:apply のあと)。
set -eu
. "$(dirname "$0")/oci-secrets.sh"
ssh ama@raspi-zerow 'sudo test ! -e /home/agent/.config/homectl/homectl.json && sudo test ! -e /home/agent/.local/share/homectl/homekit' || { echo "Pi に既にある (消してからやり直す)" >&2; exit 1; }
oci restore pi_homectl_config - | ssh ama@raspi-zerow 'sudo install -d -o agent -g agent -m 700 /home/agent/.config/homectl && sudo install -o agent -g agent -m 600 /dev/stdin /home/agent/.config/homectl/homectl.json'
oci restore pi_homekit_state - | ssh ama@raspi-zerow 'sudo install -d -o agent -g agent -m 700 /home/agent/.local/share/homectl && sudo tar -C /home/agent/.local/share/homectl -xzf - && sudo chown -R agent:agent /home/agent/.local/share/homectl/homekit'
ssh ama@raspi-zerow 'sudo systemctl restart homectl-homekit@agent'
