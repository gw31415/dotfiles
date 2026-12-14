# nix-darwin: root 権限のシステム設定・フォント・Tailscale を管理。
# user-level (symlink / shell / 開発ツール / host package / defaults / LaunchAgent) は
# mise bootstrap (config.macos.toml) が正。
{ pkgs, ... }:
let
  env = import ./env.nix;
in
{
  ########################################
  # Requires for nix-darwin to work
  ########################################
  system.stateVersion = 4;
  system.primaryUser = env.username;
  nixpkgs.hostPlatform = "aarch64-darwin";
  # mise の nix: パッケージも flake.lock の nixpkgs を参照する。
  nixpkgs.flake.setFlakeRegistry = true;

  # REQUIRED: To keep-enabled experimental features after installation, since nix is managed by nix-darwin.
  nix.settings = {
    experimental-features = "nix-command flakes";
    trusted-users = [
      "root"
      "${env.username}"
    ];
  };

  # REQUIRED: Because this dotfiles is intended for a nix-darwin multi-user environment.
  nix.package = pkgs.nix;

  ########################################
  # Fonts (Nix 管理に残す)
  ########################################
  fonts.packages = with pkgs; [
    hackgen-nf-font
    ipaexfont
    noto-fonts-cjk-sans
    noto-fonts-cjk-serif
    source-han-sans
    source-han-serif
    twemoji-color-font
  ];

  ########################################
  # Tailscale (system daemon + CLI + MagicDNS resolver)
  ########################################
  # 初回のみ `sudo tailscale up` で認証が必要。
  services.tailscale.enable = true;

  ########################################
  # sudo の Touch ID (root 権限の /etc/pam.d)
  ########################################
  security.pam.services.sudo_local = {
    enable = true;
    reattach = true;
    touchIdAuth = true;
    watchIdAuth = true;
  };

  ########################################
  # 画面共有 (Screen Sharing)
  ########################################
  # iPhone / iPad の Marionette 等のクライアントから接続するため、純正
  # デーモン com.apple.screensharing を有効にする。plist は Apple 純正が
  # /System/Library/LaunchDaemons に持っているので、launchd.daemons
  # (自前 plist を書く仕組み) ではなく activation で有効化だけを行う。
  # darwin-rebuild switch は sudo (Touch ID) で root 実行されるため、
  # 管理者認証が要るこの設定は mise bootstrap ではなくこちらに置く。
  system.activationScripts.screensharing.text = ''
    /bin/launchctl enable system/com.apple.screensharing
    /bin/launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.screensharing.plist 2>/dev/null || true
  '';

  ########################################
  # System activation
  ########################################
  system.activationScripts.extraActivation.text = ''
    # 以前は Spotlight の index を止めていたが、mas がインストール済みアプリの判別に
    # index を使うため有効に戻す (止めたままだと bootstrap のたびに再導入を試みる)。
    /usr/bin/mdutil -a -i on

    # macOS の更新はダウンロードだけ先に済ませる (適用は手で)。
    softwareupdate --all --download --background
  '';
}
