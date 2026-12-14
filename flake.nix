{
  description = "dotfiles and configurations for ama";

  inputs = {
    # INFO: nix-darwin-26.05 のリリースチェックが nixpkgs-YY.MM-darwin を要求するためこちらを採用
    #       (nixos-26.05 だと darwinSystem の eval が弾かれる)。
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";

    nix-darwin = {
      url = "github:LnL7/nix-darwin/nix-darwin-26.05";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  # NOTE: user-level の管理 (symlink / shell / 開発ツール) は mise が正。
  #       Nix は macOS の root 権限の設定・フォント・Nix にしか配布の無いツールだけを持つ。
  outputs =
    { nixpkgs, nix-darwin, ... }:
    let
      env = import ./nix/env.nix;
      pkgs = import nixpkgs {
        system = "aarch64-darwin";
        config.allowUnfree = true;
      };
    in
    {
      darwinConfigurations.${env.hostname} = nix-darwin.lib.darwinSystem {
        modules = [
          ({ ... }: import ./nix/darwin.nix { inherit pkgs; })
        ];
      };
    };
}
