#!/bin/sh
# mekiki が Rust workspace のリポジトリ名を crate 名と誤認したときだけ、実在する組で検査し直す。
# これは GitHub の出どころの検査。パッケージの導入や hook の結果には干渉しない。
set -eu
[ "$#" -eq 1 ] || { echo 'usage: verify-workspace.sh owner/repo' >&2; exit 2; }
repo=$1
case "$repo" in
  gw31415/rsplug.nvim) crate=rsplug ;;
  *) echo '対象のリポジトリと crate の組が未登録です' >&2; exit 2 ;;
esac

auto=$(mekiki verify --repo "$repo" --json)
identity=$(gh api --hostname github.com "repos/$repo" --jq '{full_name,owner:.owner.login,html_url,archived,disabled,visibility,private,fork}')
github=$(mekiki verify --repo "$repo" --ecosystem github --json)
registry=$(mekiki verify --repo "$repo" --package "$crate" --ecosystem crates --json)

# 検査不能を成功と見なさない。新たな項目・警告が増えたときも停止して内容を表示する。
jq -en --arg repo "$repo" --arg crate "$crate" --argjson auto "$auto" \
    --argjson identity "$identity" --argjson github "$github" --argjson registry "$registry" '
  def complete:
    .resolved_repo == $repo and
    ([.checks[].name] | sort) == ([
      "existence", "typosquatting", "package_status", "archive_status", "repository_backlink",
      "slopsquatting", "known_vulnerabilities", "openssf_scorecard", "license", "install_hooks",
      "prompt_injection"
    ] | sort);
  def missing_metadata:
    (.name == "openssf_scorecard" and .detail == "scorecard data unavailable") or
    (.name == "known_vulnerabilities" and .detail == "dependency advisory data unavailable");
  def inferred_check:
    if .name == "existence" then .status == "Fail"
    elif .status == "Pass" then true
    elif .status == "Warn" then
      missing_metadata or
      (.name == "package_status" and .detail == "package status unavailable") or
      (.name == "repository_backlink" and .detail == ("registry metadata has no GitHub link for resolved repo " + $repo)) or
      (.name == "slopsquatting" and .detail == "package creation date unavailable") or
      (.name == "install_hooks" and .detail == "skipped: target does not exist or data unavailable")
    else false end;
  def checked($target; $eco):
    complete and .target == $target and .ecosystem == $eco and .risk_flags == [] and
    ((.status == "Pass" and .recommended_action == "install") or
     (.status == "Warn" and .recommended_action == "review_warnings")) and
    all(.checks[]; .status == "Pass" or
        (.status == "Warn" and missing_metadata and ($eco == "github" or .name == "openssf_scorecard")));
  if ($identity == {full_name:$repo,owner:"gw31415",html_url:("https://github.com/" + $repo),
                   archived:false,disabled:false,visibility:"public",private:false,fork:false}) and
     ($auto | complete and .target == $repo and .ecosystem == "crates" and .status == "Fail" and
        .recommended_action == "reject" and
        (.risk_flags | sort) == ["no_registry_repo_link","target_missing"] and
        all(.checks[]; inferred_check)) and
     ($github | checked($repo; "github")) and
     ($registry | checked($crate; "crates") and
        any(.checks[]; .name == "repository_backlink" and .detail == ("registry links to " + $repo)))
  then {scope:"GitHub source", repo:$repo, crate:$crate, github:$github, registry:$registry}
  else error({message:"検査の不一致または情報不足",auto:$auto,github:$github,registry:$registry}|tostring)
  end'
