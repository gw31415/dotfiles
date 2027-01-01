// GLM の柵。pi には権限の仕組みが無いので、危ない shell と作業フォルダの外への書き込みを拡張で止める。
// 誤りを減らす柵で、境界ではない (同じ OS のユーザーで動く)。
import os from "node:os";
import path from "node:path";

const SHELL_DENY: [RegExp, string][] = [
  [/\bgit\b[^;&|\n]*\bpush\b/, "push"],
  [/\bgh\s+(pr\s+merge|repo\s+(delete|edit|rename|archive)|release|secret|auth|api)\b/, "マージ・repo の設定・リリース・秘密・gh api"],
  [/(^|[;&|(`\n]|\$\(|\b(?:time|env|nohup|exec|xargs)\s)\s*(sudo|su|systemctl|loginctl|crontab|rex|claude|opencode|codex|ssh|scp|wrangler|cf|cloudflared|tailscale)(\s|$)/, "マシンや外のサービスを動かすコマンド"],
  [/\bnpx\s+(cf|wrangler)\b|\bnpm\s+(run\s+deploy|publish)\b|\bmise\s+run\b|\bgit\s+config\s+--global\b/, "デプロイ・公開・全体の設定"],
  [/\.config\/amas-hub|\.config\/glm-hub|\.local\/state\/glm-hub|\.ssh\b|\.config\/gh\b|auth\.json|service\.json|\.env\b/, "秘密の置き場所"],
];

/** shell のコマンドを止めるなら理由を返す。 */
export function shellBlock(command: string): string | null {
  for (const [re, why] of SHELL_DENY) if (re.test(command)) return why;
  return null;
}

/** 作業フォルダの外を指すなら true。 */
export function outside(dir: string, p: string): boolean {
  const abs = path.resolve(dir, p.replace(/^~(?=\/|$)/, os.homedir()));
  const rel = path.relative(dir, abs);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}
