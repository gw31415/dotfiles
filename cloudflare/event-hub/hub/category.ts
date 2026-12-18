// 評価専用。能力や担当の選択には使わない。発行者の明示がなければ題名だけを分類する。
const rules: Record<string,RegExp>={
  review:/レビュー|査読|\breview\b/i,
  rebase:/リベース|競合解消|\brebase\b/i,
  debugging:/バグ|不具合|障害復旧|\b(debug|bugfix|fix)\b/i,
  refactor:/リファクタ|性能改善|\brefactor/i,
  testing:/テスト|\btests?\b/i,
  design:/設計|\bdesign\b/i,
  research:/調査|比較|分析|\bresearch\b/i,
  operations:/デプロイ|インフラ|運用|\b(deploy|infra|CI)\b/i,
  implementation:/実装|機能追加|\bimplement/i,
  writing:/文書|執筆|翻訳|\b(docs|translate)\b/i,
}
export const categories=[...Object.keys(rules),"other"]
export function category(title:string,provided:unknown,review:boolean){
  if(provided!==undefined){
    if(typeof provided!=="string"||!categories.includes(provided)) throw Error("invalid category")
    return provided
  }
  if(review)return "review"
  return Object.entries(rules).find(([,rx])=>rx.test(title))?.[0]??"other"
}
