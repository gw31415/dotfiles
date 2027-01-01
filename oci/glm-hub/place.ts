// 作業場所。依頼ごとに 1 つのフォルダを作り、開いたリポジトリをその下の worktree にする。
// 作業の段階は専用の枝 <glm|gpt>/<依頼の番号の先頭8桁> で、止まっても同じ場所・同じ枝から続ける。
// 調べる段階と確かめる段階は枝を作らず、終わったら変更を捨てる。push はしない。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Artifact, Config, Task } from "./lib.ts";

const run = promisify(execFile);
export interface Place { repo: string; dir: string; repoDir: string; branch?: string }
export interface Change { repo: string; branch: string; commits: number; commit?: string; diffstat?: string; note?: string }

export async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 16 << 20 });
  return stdout.trim();
}
const ok = (p: Promise<unknown>) => p.then(() => true, () => false);

const REPO = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
export const branchOf = (cfg: Config, taskId: string) => `${cfg.target}/${taskId.slice(5, 13)}`;
export const folderOf = (cfg: Config, t: Task) => path.join(cfg.workDir, t.kind === "work" ? t.taskId : `${t.taskId}-${t.stage}`);

export async function prepare(cfg: Config, t: Task, repo: string): Promise<Place> {
  if (!REPO.test(repo) || repo.includes("..") || repo.split("/").some((x) => x === "." || x.startsWith("-"))) throw new Error("invalid repo");
  const dir = path.join(folderOf(cfg, t), ...repo.split("/")), repoDir = path.join(cfg.repos, ...repo.split("/"));
  await fs.mkdir(path.dirname(dir), { recursive: true });
  if (!existsSync(repoDir)) {
    await fs.mkdir(path.dirname(repoDir), { recursive: true });
    await run("gh", ["repo", "clone", repo, repoDir], { maxBuffer: 16 << 20 });
  }
  await git(repoDir, "worktree", "prune");
  await git(repoDir, "fetch", "--quiet", "origin");
  await git(repoDir, "remote", "set-head", "origin", "--auto");
  const made = t.progress?.artifacts?.find((a) => a.repo === repo)?.commit;
  const have = (commit: string) => ok(git(repoDir, "cat-file", "-e", commit + "^{commit}"));
  if (made && !await have(made)) await ok(git(repoDir, "fetch", "--quiet", "origin", made));
  if (t.kind !== "work") {
    if (made && !await have(made)) throw new Error(`成果物のコミット ${made} が見つからない`);
    if (existsSync(dir)) await git(repoDir, "worktree", "remove", "--force", dir);
    await git(repoDir, "worktree", "add", "--quiet", "--detach", dir, made ?? "origin/HEAD");
    return { repo, dir, repoDir };
  }
  const branch = branchOf(cfg, t.taskId);
  if (existsSync(dir)) {
    if (await git(dir, "branch", "--show-current") !== branch) throw new Error("作業場所の枝が違う");
  } else if (await ok(git(repoDir, "show-ref", "--verify", "--quiet", "refs/heads/" + branch))) {
    await git(repoDir, "worktree", "add", "--quiet", dir, branch);
    // 別の受け手がこの枝の先へ進めていれば、そこまで進める。
    if (made && await have(made)) await ok(git(dir, "merge", "--quiet", "--ff-only", made));
  } else {
    // 別の担当が途中まで作ったコミットがあれば、そこから続ける。
    await git(repoDir, "worktree", "add", "--quiet", "-b", branch, dir, made && await have(made) ? made : "origin/HEAD");
  }
  return { repo, dir, repoDir, branch };
}

const WIP = "途中: ";
/** 残った変更を専用の枝にコミットする。途中のものは題で分かるようにし、終わったときに 1 つにまとめる (途中で紛れた物を履歴に残さない)。 */
export async function commit(p: Place, title: string, done: boolean) {
  if (await git(p.dir, "branch", "--show-current") !== p.branch) throw new Error("branch changed");
  if (done) {
    let first = "";
    for (const line of (await git(p.dir, "log", "--first-parent", "--format=%H %s", "origin/HEAD..HEAD")).split("\n")) {
      if (line.slice(41, 41 + WIP.length) !== WIP) break;
      first = line.slice(0, 40);
    }
    if (first) await git(p.dir, "reset", "--quiet", "--soft", first + "^");
  }
  if (!await git(p.dir, "status", "--porcelain")) return;
  await git(p.dir, "add", "-A");
  await git(p.dir, "commit", "--quiet", "-m", (done ? "" : WIP) + title);
}

/** 実際の変更を数え、作業フォルダを片付ける。数は git から取り、モデルの言い分は使わない。 */
export async function measure(p: Place): Promise<Change> {
  const branch = p.branch!;
  const commits = Number(await git(p.repoDir, "rev-list", "--count", `origin/HEAD..${branch}`));
  const change: Change = { repo: p.repo, branch, commits };
  if (commits) {
    change.commit = await git(p.repoDir, "rev-parse", branch);
    change.diffstat = (await git(p.repoDir, "diff", "--shortstat", `origin/HEAD...${branch}`)).slice(0, 200);
  }
  if (await git(p.dir, "status", "--porcelain")) return { ...change, note: `コミットしていない変更が残っている (${p.dir} に置いたまま)` };
  // submodule のある worktree は --force でないと外せない。変更が無いのは上で見た。
  await git(p.repoDir, "worktree", "remove", "--force", p.dir);
  if (!commits) await git(p.repoDir, "branch", "-D", branch);
  return change;
}

export async function discard(p: Place) {
  await git(p.repoDir, "worktree", "remove", "--force", p.dir);
}

/** 読み取り専用のもの (Go のモジュールなど) が混ざっていても消す。 */
export async function wipe(dir: string) {
  await run("chmod", ["-R", "u+w", dir]).catch(() => {});
  await fs.rm(dir, { recursive: true, force: true });
}

/**
 * 依頼のフォルダを片付ける。リポジトリを開いた依頼の成果は枝にあるので、外に置いた作業用の物ごと消す。
 * 取り出せなかった変更が残っているときと、リポジトリを開かなかった依頼の物は置いておく。
 */
export async function tidy(cfg: Config, t: Task, places: Place[]) {
  const root = folderOf(cfg, t);
  if (places.length && places.every((p) => !existsSync(p.dir))) await wipe(root);
  else await ok(run("find", [root, "-depth", "-type", "d", "-empty", "-delete"])); // 制限付きの実行が残す空のフォルダ (.aws など) も消す
}

export const artifactsOf = (changes: Change[]): Artifact[] =>
  changes.filter((c) => c.commit).map((c) => ({ repo: c.repo, branch: c.branch, commit: c.commit! })).slice(0, 12);

// ---- 直近に push のあったリポジトリ ----

export interface Pushed { nameWithOwner: string; pushedAt: string }
/** since より後に push のあったものを、古い順に。 */
export function pushedSince(repos: Pushed[], since: number): Pushed[] {
  return repos.filter((r) => Date.parse(r.pushedAt) > since).sort((a, b) => a.pushedAt.localeCompare(b.pushedAt));
}
/**
 * gh のログインの持ち主のリポジトリ (フォークと archived は除く) のうち、直近 hours 時間に push のあったもの。
 * contributors は GitHub のログイン (bot は除く。取れなければ null)。コミットの名義は同じ人でも揺れるので使わない。
 */
export async function recentRepos(hours: number, now = Date.now()): Promise<(Pushed & { contributors: string[] | null })[]> {
  if (!Number.isFinite(hours) || hours <= 0 || hours > 31 * 24) throw new Error("hours は 1 から 744 まで");
  const { stdout } = await run("gh", ["repo", "list", "--source", "--no-archived", "--limit", "1000", "--json", "nameWithOwner,pushedAt"], { maxBuffer: 16 << 20 });
  return Promise.all(pushedSince(JSON.parse(stdout) as Pushed[], now - hours * 3_600_000).map(async (r) => {
    const contributors = await run("gh", ["api", `repos/${r.nameWithOwner}/contributors?per_page=100`, "--jq", '[.[] | select(.type == "User") | .login]'])
      .then(({ stdout }) => JSON.parse(stdout) as string[]).catch(() => null);
    return { ...r, contributors };
  }));
}
