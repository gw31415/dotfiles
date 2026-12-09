/-
  Mac のスリープの仕組みに漏れが無いことの証明 (Lean 4、標準ライブラリだけ)。

  定理 1 `work_never_sleeps`: rex_exec で走らせた作業 (コマンドと、それが残した `&`・nohup の
    プロセス) が 1 つでも生きている間、Mac は寝ていない。
  定理 2 `request_detects_sleep`: 寝ている Mac に来たリクエストは、起こしてから走るか、何も走らせずに
    エラーで返るかのどちらかで、寝ていることに気づかないまま走る・黙って消えることは無い。

  モデルと実装の対応、証明の外に置いた前提は README.md。
-/

namespace SleepGuard

/-! ## 定理 1: 作業が動いている間はスリープしない -/

/-- rex_exec のスクリプト (`execScript`) の段階。 -/
inductive Phase where
  | fresh     -- まだ印を出していない
  | reported  -- OSC 7501 state=working:id=relay-… を出した。確認待ち
  | running   -- 確認を見て、コマンドを走らせている
  | draining  -- コマンドは終わった。残したプロセスが終わるのを待っている
  | finished  -- 終わった (sh が exit した。Rex は記録を消す)
  deriving DecidableEq

/-- 端末 1 つ (rex_exec の呼び出し 1 回) の状態。 -/
structure Term where
  phase : Phase
  /-- Rex がこの端末の記録 relay-… を working として持っているか。 -/
  record : Bool
  /-- 生きている作業のプロセスの数 (コマンドと、同じプロセスグループか端末に残ったもの)。 -/
  work  : Nat

/-- 全体の状態。端末は任意の型 ι で名前を付ける (いくつ同時に走ってもよい)。 -/
structure St (ι : Type) where
  term   : ι → Term
  /-- rex-dopa-monitor が知っている、各記録が working かどうか。 -/
  view   : ι → Bool
  /-- ack ファイルに載っている id。 -/
  ack    : ι → Bool
  /-- monitor が dopa のセッションを持っている (SleepDisabled)。 -/
  held   : Bool
  asleep : Bool

def upd {ι : Type} [DecidableEq ι] (f : ι → α) (i : ι) (v : α) : ι → α :=
  fun j => if j = i then v else f j

/-- 起こりうる 1 歩。前提 (Mac が寝ている間は Mac の上の何も進まない) により、
    wake 以外はどれも起きているときだけ起こる。 -/
inductive Step {ι : Type} [DecidableEq ι] : St ι → St ι → Prop where
  /-- スクリプトの最初の printf。Rex が記録を working にする。 -/
  | report (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .fresh) :
      Step s { s with term := upd s.term i { s.term i with phase := .reported, record := true } }
  /-- monitor が記録 i についての知らせ (イベントか読み直し) を処理する。
      「working でない」と知るのは、記録が本当に消えたときか、まだ ack を出していないときだけ
      (知らせは記録ごとに順に届き、読み直しは鍵を握ったまま今の状態を読むので、
      ack を出した後で、まだある記録を「無い」とは知らない)。
      「working だ」と知るのは、その記録が一度は出されたときだけ (古い知らせはありうる)。 -/
  | observe (s : St ι) (i : ι) (v : Bool) (h₀ : ¬ s.asleep)
      (h₁ : v = false → (s.term i).record = false ∨ s.ack i = false)
      (h₂ : v = true → (s.term i).phase ≠ .fresh) :
      Step s { s with view := upd s.view i v }
  /-- monitor の apply。working と知っている記録が 1 つでもあれば必ず持つ
      (ほかの理由、LINGER やラベルで持つのは自由)。ack は持っているときだけ、知っている id を載せる。 -/
  | apply (s : St ι) (h : Bool) (h₀ : ¬ s.asleep) (h₁ : (∃ i, s.view i = true) → h = true) :
      Step s { s with held := h, ack := fun i => s.view i && h }
  /-- 確認を見た: ack に自分の id がある。コマンドが走り始める。 -/
  | gate (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .reported)
      (h₂ : s.ack i = true) :
      Step s { s with term := upd s.term i { s.term i with phase := .running, work := 1 } }
  /-- 10 秒で確認が見えない: 何も走らせずに exit 125。 -/
  | gateFail (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .reported) :
      Step s { s with term := upd s.term i { s.term i with phase := .finished, record := false } }
  /-- 生きている作業のプロセスが、子を残す (`&`・nohup)。 -/
  | spawn (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).work > 0) :
      Step s { s with term := upd s.term i { s.term i with work := (s.term i).work + 1 } }
  /-- 作業のプロセスが 1 つ終わる。 -/
  | exitProc (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).work > 0) :
      Step s { s with term := upd s.term i { s.term i with work := (s.term i).work - 1 } }
  /-- コマンド本体が終わり、印 (marker) を出して残りを待つ段階に入る。 -/
  | mainDone (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .running) :
      Step s { s with term := upd s.term i { s.term i with phase := .draining } }
  /-- 残りが 0 と数えた: idle を出して exit する。Rex は記録を消す。 -/
  | finish (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .draining)
      (h₂ : (s.term i).work = 0) :
      Step s { s with term := upd s.term i { s.term i with phase := .finished, record := false } }
  /-- Mac が寝る。前提: dopa を持っている間はどんなスリープも起きない。 -/
  | sleep (s : St ι) (h₁ : s.held = false) : Step s { s with asleep := true }
  | wake (s : St ι) : Step s { s with asleep := false }

def init {ι : Type} (asleep : Bool) : St ι :=
  { term := fun _ => { phase := .fresh, record := false, work := 0 },
    view := fun _ => false, ack := fun _ => false, held := false, asleep := asleep }

inductive Reachable {ι : Type} [DecidableEq ι] : St ι → Prop where
  | init (a : Bool) : Reachable (init a)
  | step {s t : St ι} : Reachable s → Step s t → Reachable t

/-- 走っている (コマンドか、残りを待っている)。 -/
def Live (t : Term) : Prop := t.phase = .running ∨ t.phase = .draining

/-- 不変条件。 -/
structure Inv {ι : Type} (s : St ι) : Prop where
  /-- まだ印を出していない端末について、monitor は何も知らず、ack も無い。 -/
  fresh     : ∀ i, (s.term i).phase = .fresh →
                (s.term i).record = false ∧ s.view i = false ∧ s.ack i = false
  /-- 印を出してから exit するまで、Rex は記録を持っている。 -/
  recLive   : ∀ i, ((s.term i).phase = .reported ∨ Live (s.term i)) → (s.term i).record = true
  /-- ack に載っているなら monitor は dopa を持っている。 -/
  ackHeld   : ∀ i, s.ack i = true → s.held = true
  /-- ack を出した記録がまだあるなら、monitor はそれを working と知っている。 -/
  ackView   : ∀ i, s.ack i = true → (s.term i).record = true → s.view i = true
  /-- 走っているスクリプトには ack がある。 -/
  liveAck   : ∀ i, Live (s.term i) → s.ack i = true
  /-- 作業のプロセスがあるのは、走っているときだけ。 -/
  workLive  : ∀ i, (s.term i).work > 0 → Live (s.term i)
  /-- 寝ているなら dopa は持っていない。 -/
  sleepFree : s.asleep = true → s.held = false

theorem inv_init {ι : Type} (a : Bool) : Inv (init (ι := ι) a) := by
  constructor <;> intros <;> simp_all [init, Live]

@[simp] theorem upd_same {ι : Type} [DecidableEq ι] (f : ι → α) (i : ι) (v : α) : upd f i v i = v := by
  simp [upd]

@[simp] theorem upd_other {ι : Type} [DecidableEq ι] (f : ι → α) {i j : ι} (v : α) (h : j ≠ i) :
    upd f i v j = f j := by
  simp [upd, h]

theorem inv_step {ι : Type} [DecidableEq ι] {s t : St ι} (hs : Inv s) (st : Step s t) : Inv t := by
  obtain ⟨hF, hR, hAH, hAV, hLA, hWL, hSF⟩ := hs
  cases st with
  | report i h₀ h₁ =>
    have hf := hF i h₁
    have hw : (s.term i).work = 0 := by
      cases h : (s.term i).work with
      | zero => rfl
      | succ n => have := hWL i (by omega); simp_all [Live]
    refine ⟨?_, ?_, hAH, ?_, ?_, ?_, hSF⟩ <;> intro j <;>
      by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | observe i v h₀ h₁ h₂ =>
    refine ⟨?_, hR, hAH, ?_, hLA, hWL, hSF⟩ <;> intro j <;> by_cases e : j = i <;> (try subst e)
    · intro hp; have := hF j hp; cases v <;> simp_all
    · simp_all [upd]
    · intro ha hr; cases v <;> simp_all
    · simp_all [upd]
  | apply h h₀ h₁ =>
    refine ⟨?_, hR, ?_, ?_, ?_, hWL, ?_⟩
    · intro j hp; have := hF j hp; simp_all
    · intro j hj; simp at hj; exact hj.2
    · intro j hj _; simp at hj; exact hj.1
    · intro j hl
      have ha := hLA j hl
      have hv := hAV j ha (hR j (Or.inr hl))
      simp [hv, h₁ ⟨j, hv⟩]
    · intro ha; simp_all
  | gate i h₀ h₁ h₂ =>
    have hr := hR i (Or.inl h₁)
    refine ⟨?_, ?_, hAH, ?_, ?_, ?_, hSF⟩ <;> intro j <;>
      by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | gateFail i h₀ h₁ =>
    have hw : (s.term i).work = 0 := by
      cases h : (s.term i).work with
      | zero => rfl
      | succ n => have := hWL i (by omega); simp_all [Live]
    refine ⟨?_, ?_, hAH, ?_, ?_, ?_, hSF⟩ <;> intro j <;>
      by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | spawn i h₀ h₁ =>
    have hl := hWL i h₁
    have hv := hAV i (hLA i hl) (hR i (Or.inr hl))
    refine ⟨?_, ?_, hAH, ?_, ?_, ?_, hSF⟩ <;> intro j <;>
      by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | exitProc i h₀ h₁ =>
    have hl := hWL i h₁
    have hv := hAV i (hLA i hl) (hR i (Or.inr hl))
    refine ⟨?_, ?_, hAH, ?_, ?_, ?_, hSF⟩ <;> intro j <;>
      by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | mainDone i h₀ h₁ =>
    refine ⟨?_, ?_, hAH, ?_, ?_, ?_, hSF⟩ <;> intro j <;>
      by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | finish i h₀ h₁ h₂ =>
    refine ⟨?_, ?_, hAH, ?_, ?_, ?_, hSF⟩ <;> intro j <;>
      by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | sleep h₁ =>
    refine ⟨hF, hR, ?_, hAV, hLA, hWL, ?_⟩
    · intro j hj; have := hAH j hj; simp_all
    · intro _; exact h₁
  | wake =>
    exact ⟨hF, hR, hAH, hAV, hLA, hWL, by simp⟩

theorem inv_reachable {ι : Type} [DecidableEq ι] {s : St ι} (h : Reachable s) : Inv s := by
  induction h with
  | init a => exact inv_init a
  | step _ st ih => exact inv_step ih st

/-- 定理 1: 作業のプロセスが 1 つでも生きている間、Mac は寝ていない (しかも dopa が効いている)。 -/
theorem work_never_sleeps {ι : Type} [DecidableEq ι] {s : St ι} (h : Reachable s) (i : ι)
    (hw : (s.term i).work > 0) : s.asleep = false ∧ s.held = true := by
  have hs := inv_reachable h
  have hheld := hs.ackHeld i (hs.liveAck i (hs.workLive i hw))
  refine ⟨?_, hheld⟩
  cases ha : s.asleep
  · rfl
  · have := hs.sleepFree ha; simp_all

/-! ### 確認だけを SleepDisabled=1 で見ていたら漏れていた (3f0fffc の設計)

前の設計では、ゲートが「dopa が効いている (held)」だけを見ていた。monitor がほかの理由
(LINGER や claude- のセッション) で持っているときにゲートを通り、その後 monitor が
自分の記録を知る前に手放すと、作業中に寝られる。その道筋を具体的に作って示す。 -/

inductive StepOld {ι : Type} [DecidableEq ι] : St ι → St ι → Prop where
  | new {s t : St ι} : Step s t → StepOld s t
  | gateOld (s : St ι) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .reported)
      (h₂ : s.held = true) :
      StepOld s { s with term := upd s.term i { s.term i with phase := .running, work := 1 } }

inductive ReachableOld {ι : Type} [DecidableEq ι] : St ι → Prop where
  | init (a : Bool) : ReachableOld (init a)
  | step {s t : St ι} : ReachableOld s → StepOld s t → ReachableOld t

theorem old_gate_leaks : ∃ s : St Unit, ReachableOld s ∧ (s.term ()).work > 0 ∧ s.asleep = true := by
  let s0 : St Unit := init false
  let s1 : St Unit := { s0 with term := upd s0.term () { s0.term () with phase := .reported, record := true } }
  -- monitor はまだ記録を知らないが、ほかの理由 (LINGER) で持っている
  let s2 : St Unit := { s1 with held := true, ack := fun i => s1.view i && true }
  let s3 : St Unit := { s2 with term := upd s2.term () { s2.term () with phase := .running, work := 1 } }
  -- LINGER が切れて手放す (知っている working の記録は無い)
  let s4 : St Unit := { s3 with held := false, ack := fun i => s3.view i && false }
  let s5 : St Unit := { s4 with asleep := true }
  refine ⟨s5, ?_, by simp [s5, s4, s3, upd], rfl⟩
  have r1 : ReachableOld s1 := .step (.init false) (.new (.report s0 () (by simp [s0, init]) (by simp [s0, init])))
  have r2 : ReachableOld s2 := .step r1 (.new (.apply s1 true (by simp [s1, s0, init]) (by simp)))
  have r3 : ReachableOld s3 := .step r2 (.gateOld s2 () (by simp [s2, s1, s0, init]) (by simp [s2, s1, upd]) rfl)
  have r4 : ReachableOld s4 :=
    .step r3 (.new (.apply s3 false (by simp [s3, s2, s1, s0, init]) (by simp [s3, s2, s1, s0, init])))
  exact .step r4 (.new (.sleep s4 rfl))

/-! ## 定理 2: スリープ中に来たリクエストは必ず検知される

`awaken` (config/tailnet-relay/wake.go) のモデル。probe は `rex whoami` (6 秒で打ち切り)、
wake は iwd-homectl の wake-mac。待つ間の probe の結果を、有限の列 `later` で与える
(45 秒を 2 秒おきなので、実装では高々 23 回。列が有限であること自体が「いつか必ず答えが出る」)。 -/

inductive Outcome where
  /-- 最初の probe に答えた: そのまま走らせる。 -/
  | ranAwake
  /-- 答えなかったので起こし、起きたのを見てから走らせる。 -/
  | ranAfterWake
  /-- 何も走らせずにエラーを返す (起こす命令が失敗したか、時間内に起きなかった)。 -/
  | refused
  deriving DecidableEq

/-- `ensureAwake` → `awaken` の判断。 -/
def handle (first : Bool) (wakeOk : Bool) (later : List Bool) : Outcome :=
  if first then .ranAwake
  else if !wakeOk then .refused
  else if later.any id then .ranAfterWake
  else .refused

/-- 前提: 寝ている Mac は probe に答えない (tailnet から消えるので接続が時間切れになる)。 -/
def SleepingDoesNotAnswer (asleep first : Bool) : Prop := asleep = true → first = false

/-- 定理 2: リクエストが来たとき Mac が寝ていたら、結果は「起こしてから走った」か
    「何も走らせずにエラー」のどちらか。寝ていることに気づかずに走らせることは無い。 -/
theorem request_detects_sleep (asleep first wakeOk : Bool) (later : List Bool)
    (hp : SleepingDoesNotAnswer asleep first) (ha : asleep = true) :
    handle first wakeOk later = .ranAfterWake ∨ handle first wakeOk later = .refused := by
  have := hp ha
  subst this
  unfold handle
  cases wakeOk <;> simp
  exact Classical.em _

/-- 走らせるのは、probe に答えた後だけ (最初か、起こした後の probe のどれか)。 -/
theorem runs_only_after_answer (first wakeOk : Bool) (later : List Bool)
    (h : handle first wakeOk later ≠ .refused) : first = true ∨ (wakeOk = true ∧ later.any id = true) := by
  unfold handle at h
  cases first <;> cases wakeOk <;> simp_all

/-- 起こす命令を送るのは、最初の probe に答えなかったときだけ。 -/
theorem wakes_only_when_silent (first wakeOk : Bool) (later : List Bool)
    (h : handle first wakeOk later = .ranAfterWake) : first = false ∧ wakeOk = true := by
  unfold handle at h
  cases first <;> cases wakeOk <;> simp_all

end SleepGuard
