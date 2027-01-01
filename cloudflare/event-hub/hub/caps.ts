// 依頼 1 件の上限。枝を分けても、全部の枝の合計で数える。依頼や担当の側からは緩められない。
const MIN = 60_000;
/** 取得の期限。更新のたびに延びる。 */
export const LEASE_MS = 5 * MIN;
/** 前進の無い試行を、段階ごとにこの回数で打ち切る。 */
export const MAX_ATTEMPTS = 3;
/** 前進していても、取得はこの回数まで。 */
export const MAX_CLAIMS = 20;
/** 失敗した担当が同じ段階を取り直すまで。 */
export const REST_MS = 30 * MIN;
/** 前の段階に戻る回数。依頼で 0〜5 にできる。 */
export const DEFAULT_REPAIRS = 2;
export const MAX_REPAIRS = 5;
/** 担当の作業時間の合計。依頼で 1 日まで指定できる。 */
export const DEFAULT_MINUTES = 360;
export const MAX_MINUTES = 1440;
export const MAX_STAGES = 12;
export const MAX_BRANCHES = 4;
/** 急がない仕事の capability。受け手は、契約の枠が余っているときだけ取る (oci/glm-hub/budget.ts)。 */
export const SPARE = "spare";
