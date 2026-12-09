/-
  Mac のスリープの仕組みに漏れが無いことの証明 (Lean 4、標準ライブラリだけ)。

  定理 1 `work_never_sleeps`: ゲートを通って始まった作業 (tailnet-relay の rex_exec のコマンドと、それが
    残した `&`・nohup のプロセス、Claude Code の 1 回の応答) が続いている間、Mac は寝ていない。
  定理 1' `proc_never_sleeps`: rex-dopa-monitor がプロセスの一覧から作業と数えるプロセス (Rex の端末で手で
    走らせたもの、どこの claude の Bash、親が終わって残ったジョブ、Cowork の VM) が生きている間、Mac は寝ていない。
  定理 2 `request_detects_sleep`: 寝ている Mac に来たリクエストは、起こしてから走るか、何も走らせずに
    エラーで返るかのどちらかで、寝ていることに気づかないまま走る・黙って消えることは無い。

  モデルと実装の対応、証明の外に置いた前提は README.md。
-/

namespace SleepGuard

/-! ## 定理 1: 作業が動いている間はスリープしない -/

/-- ゲートのある作業 (rex_exec の `execScript`、Claude Code の応答) の段階。 -/
inductive Phase where
  | fresh     -- まだ印を出していない
  | reported  -- 印を出した (OSC 7501 の working、claude-awake-hook の印)。確認待ち
  | running   -- 確認を見て、走っている
  | draining  -- 本体は終わった。残したプロセスが終わるのを待っている (rex_exec だけ)
  | finished  -- 終わった (印が消えた)
  deriving DecidableEq

/-- ゲートのある作業 1 つの状態。 -/
structure Term where
  phase : Phase
  /-- 印 (Rex の記録 relay-…、claude の印と応答中の記録) が working としてあるか。 -/
  record : Bool
  /-- 生きている作業のプロセスの数 (rex_exec のコマンドと同じプロセスグループか端末に残ったもの、
      Claude Code なら応答そのもの)。 -/
  work  : Nat

/-- 全体の状態。ゲートのある作業は任意の型 ι、見張るプロセスは任意の型 π で名前を付ける。 -/
structure St (ι π : Type) where
  term   : ι → Term
  /-- rex-dopa-monitor が知っている、各印が working かどうか。 -/
  view   : ι → Bool
  /-- ack ファイルに載っている id。 -/
  ack    : ι → Bool
  /-- 見張るプロセスが生きているか (作業と数える種類のもの)。 -/
  alive  : π → Bool
  /-- monitor が最後に読んだ一覧で、そのプロセスを作業と数えたか。 -/
  seen   : π → Bool
  /-- 作業を最後に見てから WORK_LINGER (60 秒) 以内。 -/
  linger : Bool
  /-- 利用者の入力から、macOS のアイドルスリープまでの時間 (1 分) が経っていない。 -/
  input  : Bool
  /-- monitor が dopa のセッションを持っている (SleepDisabled)。 -/
  held   : Bool
  asleep : Bool

def upd {α ι : Type} [DecidableEq ι] (f : ι → α) (i : ι) (v : α) : ι → α :=
  fun j => if j = i then v else f j

/-- 走っている (本体か、残りを待っている)。 -/
def Live (t : Term) : Prop := t.phase = .running ∨ t.phase = .draining

/-- 起こりうる 1 歩。前提 (Mac が寝ている間は Mac の上の何も進まない) により、
    wake 以外はどれも起きているときだけ起こる。monitor の歩みは、状態を変えてから apply して ack を
    書くまでを 1 歩にする (実装ではどれも鍵を握ったまま行う)。 -/
inductive Step {ι π : Type} [DecidableEq ι] [DecidableEq π] : St ι π → St ι π → Prop where
  /-- 印を出す。 -/
  | report (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .fresh) :
      Step s { s with term := upd s.term i { s.term i with phase := .reported, record := true } }
  /-- monitor が印 i についての知らせ (Rex のイベントか読み直し、claude の記録の読み) を処理して apply する。
      「working でない」と知るのは、印が本当に消えたときか、まだ ack を出していないときだけ。
      「working だ」と知るのは、その印が一度は出されたときだけ。
      working と知っていた印が消えたら、WORK_LINGER が始まる (直前の apply で last_work を更新しているので)。
      working と知っている印か作業と数えたプロセスか LINGER があれば必ず持つ (ほかの理由で持つのは自由)。 -/
  | event (s : St ι π) (i : ι) (v l h : Bool) (h₀ : ¬ s.asleep)
      (h₁ : v = false → (s.term i).record = false ∨ s.ack i = false)
      (h₂ : v = true → (s.term i).phase ≠ .fresh)
      (h₃ : s.view i = true → l = true) (h₄ : s.linger = true → l = true)
      (h₅ : ((∃ j, upd s.view i v j = true) ∨ (∃ p, s.seen p = true) ∨ l = true) → h = true) :
      Step s { s with view := upd s.view i v, linger := l, held := h,
                      ack := fun j => upd s.view i v j && h }
  /-- monitor がプロセスの一覧を読み (POLL 2 秒ごと)、作業と数えるものを今生きているものにして apply する。
      作業を見たか、前に見ていたなら LINGER を更新する。 -/
  | scan (s : St ι π) (l h : Bool) (h₀ : ¬ s.asleep)
      (h₁ : (∃ p, s.alive p = true ∨ s.seen p = true) → l = true) (h₂ : s.linger = true → l = true)
      (h₃ : ((∃ j, s.view j = true) ∨ (∃ p, s.alive p = true) ∨ l = true) → h = true) :
      Step s { s with seen := s.alive, linger := l, held := h, ack := fun j => s.view j && h }
  /-- monitor が状態を変えずに apply する (30 秒ごとの tick、claude- の LINGER が切れるなど)。 -/
  | apply (s : St ι π) (h : Bool) (h₀ : ¬ s.asleep)
      (h₁ : ((∃ j, s.view j = true) ∨ (∃ p, s.seen p = true) ∨ s.linger = true) → h = true) :
      Step s { s with held := h, ack := fun j => s.view j && h }
  /-- WORK_LINGER が切れる。前提 (POLL 2 秒 < 60 秒): 切れるのは、生きている作業のプロセスを全部、
      monitor がもう見ているときだけ (見に行くまでの 2 秒の間に生まれたものは、生まれる前の一覧で
      見た作業の子か利用者の入力から来るので、その時は LINGER も入力の猶予も切れていない)。 -/
  | expire (s : St ι π) (h : Bool) (h₀ : ¬ s.asleep)
      (h₁ : ∀ p, s.alive p = true → s.seen p = true)
      (h₂ : ((∃ j, s.view j = true) ∨ (∃ p, s.seen p = true)) → h = true) :
      Step s { s with linger := false, held := h, ack := fun j => s.view j && h }
  /-- 確認を見た: ack に自分の id がある。作業が走り始める。 -/
  | gate (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .reported)
      (h₂ : s.ack i = true) :
      Step s { s with term := upd s.term i { s.term i with phase := .running, work := 1 } }
  /-- 10 秒で確認が見えない: 何も走らせずに止める (rex_exec は exit 125、claude-awake-hook はプロンプトを止める)。 -/
  | gateFail (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .reported) :
      Step s { s with term := upd s.term i { s.term i with phase := .finished, record := false } }
  /-- 生きている作業のプロセスが、子を残す (`&`・nohup)。 -/
  | spawn (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).work > 0) :
      Step s { s with term := upd s.term i { s.term i with work := (s.term i).work + 1 } }
  /-- 作業のプロセスが 1 つ終わる。 -/
  | exitProc (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).work > 0) :
      Step s { s with term := upd s.term i { s.term i with work := (s.term i).work - 1 } }
  /-- 本体が終わり、残りを待つ段階に入る。 -/
  | mainDone (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .running) :
      Step s { s with term := upd s.term i { s.term i with phase := .draining } }
  /-- 残りが 0: 印を消して終わる。 -/
  | finish (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .draining)
      (h₂ : (s.term i).work = 0) :
      Step s { s with term := upd s.term i { s.term i with phase := .finished, record := false } }
  /-- 利用者が Mac の上で作業を始める (Rex の端末でコマンドを打つ、など)。アイドルの時計が戻る。 -/
  | userStart (s : St ι π) (p : π) (h₀ : ¬ s.asleep) :
      Step s { s with alive := upd s.alive p true, input := true }
  /-- 生きている作業のプロセスか、走っているゲートのある作業 (claude の応答が Bash を走らせる、など) が、
      見張るプロセスを生む。 -/
  | procSpawn (s : St ι π) (p : π) (h₀ : ¬ s.asleep)
      (h₁ : (∃ q, s.alive q = true) ∨ (∃ i, Live (s.term i))) :
      Step s { s with alive := upd s.alive p true }
  /-- 見張るプロセスが終わる。 -/
  | procExit (s : St ι π) (p : π) (h₀ : ¬ s.asleep) :
      Step s { s with alive := upd s.alive p false }
  /-- 入力から 1 分経つ。前提 (POLL 2 秒 < 1 分): それまでに monitor は生きている作業を全部見ている。 -/
  | inputExpire (s : St ι π) (h₁ : ∀ p, s.alive p = true → s.seen p = true) :
      Step s { s with input := false }
  /-- Mac が寝る。前提: dopa を持っている間はどんなスリープも起きず、入力から 1 分はアイドルスリープしない。 -/
  | sleep (s : St ι π) (h₁ : s.held = false) (h₂ : s.input = false) : Step s { s with asleep := true }
  | wake (s : St ι π) : Step s { s with asleep := false }

def init {ι π : Type} (asleep : Bool) : St ι π :=
  { term := fun _ => { phase := .fresh, record := false, work := 0 },
    view := fun _ => false, ack := fun _ => false, alive := fun _ => false, seen := fun _ => false,
    linger := false, input := false, held := false, asleep := asleep }

inductive Reachable {ι π : Type} [DecidableEq ι] [DecidableEq π] : St ι π → Prop where
  | init (a : Bool) : Reachable (init a)
  | step {s t : St ι π} : Reachable s → Step s t → Reachable t

/-- 不変条件。 -/
structure Inv {ι π : Type} (s : St ι π) : Prop where
  /-- まだ印を出していない作業について、monitor は何も知らず、ack も無い。 -/
  fresh     : ∀ i, (s.term i).phase = .fresh →
                (s.term i).record = false ∧ s.view i = false ∧ s.ack i = false
  /-- 印を出してから終わるまで、印はある。 -/
  recLive   : ∀ i, ((s.term i).phase = .reported ∨ Live (s.term i)) → (s.term i).record = true
  /-- ack に載っているなら monitor は dopa を持っている。 -/
  ackHeld   : ∀ i, s.ack i = true → s.held = true
  /-- ack に載っているなら monitor はそれを working と知っている。 -/
  ackView   : ∀ i, s.ack i = true → s.view i = true
  /-- 走っている作業には ack がある。 -/
  liveAck   : ∀ i, Live (s.term i) → s.ack i = true
  /-- 作業のプロセスがあるのは、走っているときだけ。 -/
  workLive  : ∀ i, (s.term i).work > 0 → Live (s.term i)
  /-- 作業と数えたプロセスがあれば dopa を持っている。 -/
  seenHeld  : ∀ p, s.seen p = true → s.held = true
  /-- LINGER の間は dopa を持っている。 -/
  lingerHeld : s.linger = true → s.held = true
  /-- monitor がまだ見ていない作業のプロセスがあるなら、入力の猶予か LINGER の中か、ほかに見ている
      作業があるか、ack を出した作業がある。 -/
  unseen    : ∀ p, s.alive p = true → s.seen p = false →
                s.input = true ∨ s.linger = true ∨ (∃ q, s.seen q = true) ∨ (∃ i, s.ack i = true)
  /-- 寝ているなら dopa は持っておらず、入力の猶予も無い。 -/
  sleepFree : s.asleep = true → s.held = false ∧ s.input = false

@[simp] theorem upd_same {α ι : Type} [DecidableEq ι] (f : ι → α) (i : ι) (v : α) : upd f i v i = v := by
  simp [upd]

@[simp] theorem upd_other {α ι : Type} [DecidableEq ι] (f : ι → α) {i j : ι} (v : α) (h : j ≠ i) :
    upd f i v j = f j := by
  simp [upd, h]

theorem inv_init {ι π : Type} (a : Bool) : Inv (init (ι := ι) (π := π) a) := by
  constructor <;> intros <;> simp_all [init, Live]

/-- 作業 (ι) の側だけを変える歩みは、プロセスの側の条件を変えない。 -/
theorem inv_term {ι π : Type} [DecidableEq ι] {s : St ι π} (hs : Inv s) (i : ι) (t : Term)
    (hF : ∀ j, ((upd s.term i t) j).phase = .fresh →
      ((upd s.term i t) j).record = false ∧ s.view j = false ∧ s.ack j = false)
    (hR : ∀ j, (((upd s.term i t) j).phase = .reported ∨ Live ((upd s.term i t) j)) →
      ((upd s.term i t) j).record = true)
    (hL : ∀ j, Live ((upd s.term i t) j) → s.ack j = true)
    (hW : ∀ j, ((upd s.term i t) j).work > 0 → Live ((upd s.term i t) j)) :
    Inv { s with term := upd s.term i t } :=
  ⟨hF, hR, hs.ackHeld, hs.ackView, hL, hW, hs.seenHeld, hs.lingerHeld, hs.unseen, hs.sleepFree⟩

theorem inv_step {ι π : Type} [DecidableEq ι] [DecidableEq π] {s t : St ι π} (hs : Inv s)
    (st : Step s t) : Inv t := by
  have hF := hs.fresh; have hR := hs.recLive; have hAH := hs.ackHeld; have hAV := hs.ackView
  have hLA := hs.liveAck; have hWL := hs.workLive; have hSH := hs.seenHeld
  have hLH := hs.lingerHeld; have hU := hs.unseen; have hSF := hs.sleepFree
  cases st with
  | report i h₀ h₁ =>
    have hf := hF i h₁
    have hw : (s.term i).work = 0 := by
      cases h : (s.term i).work with
      | zero => rfl
      | succ n => have := hWL i (by omega); simp_all [Live]
    apply inv_term hs <;> intro j <;> by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | event i v l h h₀ h₁ h₂ h₃ h₄ h₅ =>
    have hh : ∀ j, upd s.view i v j = true → h = true := fun j hj => h₅ (Or.inl ⟨j, hj⟩)
    refine ⟨?_, hR, ?_, ?_, ?_, hWL, ?_, ?_, ?_, ?_⟩
    · intro j hp; have := hF j hp
      by_cases e : j = i
      · subst e; cases v <;> simp_all
      · simp_all
    · intro j hj; simp at hj; exact hj.2
    · intro j hj; simp at hj; exact hj.1
    · intro j hl
      have ha := hLA j hl
      have hr := hR j (Or.inr hl)
      by_cases e : j = i
      · subst e
        cases v
        · have := h₁ rfl; simp_all
        · simp [hh j (by simp)]
      · have hv := hAV j ha
        have hv' : upd s.view i v j = true := by simp [e, hv]
        simp [hv', hh j hv']
    · intro p hp; exact h₅ (Or.inr (Or.inl ⟨p, hp⟩))
    · intro hl; exact h₅ (Or.inr (Or.inr hl))
    · intro p ha hn
      rcases hU p ha hn with hi | hl | hq | ⟨j, hj⟩
      · exact Or.inl hi
      · exact Or.inr (Or.inl (h₄ hl))
      · exact Or.inr (Or.inr (Or.inl hq))
      · by_cases e : j = i
        · subst e; exact Or.inr (Or.inl (h₃ (hAV j hj)))
        · have hv' : upd s.view i v j = true := by simp [e, hAV j hj]
          exact Or.inr (Or.inr (Or.inr ⟨j, by simp [hv', hh j hv']⟩))
    · intro ha; simp_all
  | scan l h h₀ h₁ h₂ h₃ =>
    refine ⟨?_, hR, ?_, ?_, ?_, hWL, ?_, ?_, ?_, ?_⟩
    · intro j hp; have := hF j hp; simp_all
    · intro j hj; simp at hj; exact hj.2
    · intro j hj; simp at hj; exact hj.1
    · intro j hl
      have hv := hAV j (hLA j hl)
      simp [hv, h₃ (Or.inl ⟨j, hv⟩)]
    · intro p hp; exact h₃ (Or.inr (Or.inl ⟨p, hp⟩))
    · intro hl; exact h₃ (Or.inr (Or.inr hl))
    · intro p ha hn; simp_all
    · intro ha; simp_all
  | apply h h₀ h₁ =>
    refine ⟨?_, hR, ?_, ?_, ?_, hWL, ?_, ?_, ?_, ?_⟩
    · intro j hp; have := hF j hp; simp_all
    · intro j hj; simp at hj; exact hj.2
    · intro j hj; simp at hj; exact hj.1
    · intro j hl
      have hv := hAV j (hLA j hl)
      simp [hv, h₁ (Or.inl ⟨j, hv⟩)]
    · intro p hp; exact h₁ (Or.inr (Or.inl ⟨p, hp⟩))
    · intro hl; exact h₁ (Or.inr (Or.inr hl))
    · intro p ha hn
      rcases hU p ha hn with hi | hl | hq | ⟨j, hj⟩
      · exact Or.inl hi
      · exact Or.inr (Or.inl hl)
      · exact Or.inr (Or.inr (Or.inl hq))
      · have hv := hAV j hj
        exact Or.inr (Or.inr (Or.inr ⟨j, by simp [hv, h₁ (Or.inl ⟨j, hv⟩)]⟩))
    · intro ha; simp_all
  | expire h h₀ h₁ h₂ =>
    refine ⟨?_, hR, ?_, ?_, ?_, hWL, ?_, ?_, ?_, ?_⟩
    · intro j hp; have := hF j hp; simp_all
    · intro j hj; simp at hj; exact hj.2
    · intro j hj; simp at hj; exact hj.1
    · intro j hl
      have hv := hAV j (hLA j hl)
      simp [hv, h₂ (Or.inl ⟨j, hv⟩)]
    · intro p hp; exact h₂ (Or.inr ⟨p, hp⟩)
    · intro hl; simp at hl
    · intro p ha hn; have := h₁ p ha; simp_all
    · intro ha; simp_all
  | gate i h₀ h₁ h₂ =>
    have hr := hR i (Or.inl h₁)
    apply inv_term hs <;> intro j <;> by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | gateFail i h₀ h₁ =>
    have hw : (s.term i).work = 0 := by
      cases h : (s.term i).work with
      | zero => rfl
      | succ n => have := hWL i (by omega); simp_all [Live]
    apply inv_term hs <;> intro j <;> by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | spawn i h₀ h₁ =>
    have hl := hWL i h₁
    have ha := hLA i hl
    apply inv_term hs <;> intro j <;> by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | exitProc i h₀ h₁ =>
    have hl := hWL i h₁
    have ha := hLA i hl
    apply inv_term hs <;> intro j <;> by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | mainDone i h₀ h₁ =>
    apply inv_term hs <;> intro j <;> by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | finish i h₀ h₁ h₂ =>
    apply inv_term hs <;> intro j <;> by_cases e : j = i <;> (try subst e) <;> simp_all [Live]
  | userStart p h₀ =>
    refine ⟨hF, hR, hAH, hAV, hLA, hWL, hSH, hLH, ?_, ?_⟩
    · intro _ _ _; exact Or.inl rfl
    · intro ha; simp_all
  | procSpawn p h₀ h₁ =>
    refine ⟨hF, hR, hAH, hAV, hLA, hWL, hSH, hLH, ?_, hSF⟩
    intro q ha hn
    by_cases e : q = p
    · subst e
      rcases h₁ with ⟨r, hr⟩ | ⟨i, hi⟩
      · cases hsr : s.seen r
        · exact hU r hr hsr
        · exact Or.inr (Or.inr (Or.inl ⟨r, hsr⟩))
      · exact Or.inr (Or.inr (Or.inr ⟨i, hLA i hi⟩))
    · simp [e] at ha; exact hU q ha hn
  | procExit p h₀ =>
    refine ⟨hF, hR, hAH, hAV, hLA, hWL, hSH, hLH, ?_, hSF⟩
    intro q ha hn
    by_cases e : q = p
    · subst e; simp at ha
    · simp [e] at ha; exact hU q ha hn
  | inputExpire h₁ =>
    refine ⟨hF, hR, hAH, hAV, hLA, hWL, hSH, hLH, ?_, ?_⟩
    · intro p ha hn; have := h₁ p ha; simp_all
    · intro ha; exact ⟨(hSF ha).1, rfl⟩
  | sleep h₁ h₂ =>
    refine ⟨hF, hR, ?_, hAV, hLA, hWL, ?_, ?_, hU, ?_⟩
    · intro j hj; have := hAH j hj; simp_all
    · intro p hp; have := hSH p hp; simp_all
    · intro hl; have := hLH hl; simp_all
    · intro _; exact ⟨h₁, h₂⟩
  | wake =>
    exact ⟨hF, hR, hAH, hAV, hLA, hWL, hSH, hLH, hU, by simp⟩

theorem inv_reachable {ι π : Type} [DecidableEq ι] [DecidableEq π] {s : St ι π} (h : Reachable s) :
    Inv s := by
  induction h with
  | init a => exact inv_init a
  | step _ st ih => exact inv_step ih st

/-- 定理 1: ゲートを通った作業のプロセスが 1 つでも生きている間、Mac は寝ていない (しかも dopa が効いている)。 -/
theorem work_never_sleeps {ι π : Type} [DecidableEq ι] [DecidableEq π] {s : St ι π} (h : Reachable s)
    (i : ι) (hw : (s.term i).work > 0) : s.asleep = false ∧ s.held = true := by
  have hs := inv_reachable h
  have hheld := hs.ackHeld i (hs.liveAck i (hs.workLive i hw))
  refine ⟨?_, hheld⟩
  cases ha : s.asleep
  · rfl
  · have := (hs.sleepFree ha).1; simp_all

/-- 定理 1': monitor が作業と数える種類のプロセスが生きている間、Mac は寝ていない。
    monitor がもう見ていれば dopa が効いており、まだなら入力の猶予か dopa のどちらかが効いている。 -/
theorem proc_never_sleeps {ι π : Type} [DecidableEq ι] [DecidableEq π] {s : St ι π} (h : Reachable s)
    (p : π) (ha : s.alive p = true) : s.asleep = false ∧ (s.held = true ∨ s.input = true) := by
  have hs := inv_reachable h
  have hk : s.held = true ∨ s.input = true := by
    cases hsp : s.seen p
    · rcases hs.unseen p ha hsp with hi | hl | ⟨q, hq⟩ | ⟨j, hj⟩
      · exact Or.inr hi
      · exact Or.inl (hs.lingerHeld hl)
      · exact Or.inl (hs.seenHeld q hq)
      · exact Or.inl (hs.ackHeld j hj)
    · exact Or.inl (hs.seenHeld p hsp)
  refine ⟨?_, hk⟩
  cases hz : s.asleep
  · rfl
  · have := hs.sleepFree hz; rcases hk with hk | hk <;> simp_all

/-! ### 確認だけを SleepDisabled=1 で見ていたら漏れていた (3f0fffc の設計)

前の設計では、ゲートが「dopa が効いている (held)」だけを見ていた。monitor がほかの理由
(claude- のセッションの LINGER など) で持っているときにゲートを通り、その後 monitor が
自分の印を知る前に手放すと、作業中に寝られる。その道筋を具体的に作って示す。 -/

inductive StepOld {ι π : Type} [DecidableEq ι] [DecidableEq π] : St ι π → St ι π → Prop where
  | new {s t : St ι π} : Step s t → StepOld s t
  | gateOld (s : St ι π) (i : ι) (h₀ : ¬ s.asleep) (h₁ : (s.term i).phase = .reported)
      (h₂ : s.held = true) :
      StepOld s { s with term := upd s.term i { s.term i with phase := .running, work := 1 } }

inductive ReachableOld {ι π : Type} [DecidableEq ι] [DecidableEq π] : St ι π → Prop where
  | init (a : Bool) : ReachableOld (init a)
  | step {s t : St ι π} : ReachableOld s → StepOld s t → ReachableOld t

theorem old_gate_leaks :
    ∃ s : St Unit Unit, ReachableOld s ∧ (s.term ()).work > 0 ∧ s.asleep = true := by
  let s0 : St Unit Unit := init false
  let s1 : St Unit Unit :=
    { s0 with term := upd s0.term () { s0.term () with phase := .reported, record := true } }
  -- monitor はまだ印を知らないが、ほかの理由 (claude- の LINGER) で持っている
  let s2 : St Unit Unit := { s1 with held := true, ack := fun j => s1.view j && true }
  let s3 : St Unit Unit :=
    { s2 with term := upd s2.term () { s2.term () with phase := .running, work := 1 } }
  -- LINGER が切れて手放す (知っている working の印は無い)
  let s4 : St Unit Unit := { s3 with held := false, ack := fun j => s3.view j && false }
  let s5 : St Unit Unit := { s4 with asleep := true }
  refine ⟨s5, ?_, by simp [s5, s4, s3, upd], rfl⟩
  have r1 : ReachableOld s1 :=
    .step (.init false) (.new (.report s0 () (by simp [s0, init]) (by simp [s0, init])))
  have r2 : ReachableOld s2 := .step r1 (.new (.apply s1 true (by simp [s1, s0, init]) (by simp)))
  have r3 : ReachableOld s3 :=
    .step r2 (.gateOld s2 () (by simp [s2, s1, s0, init]) (by simp [s2, s1, upd]) rfl)
  have r4 : ReachableOld s4 :=
    .step r3 (.new (.apply s3 false (by simp [s3, s2, s1, s0, init]) (by simp [s3, s2, s1, s0, init])))
  exact .step r4 (.new (.sleep s4 rfl (by simp [s4, s3, s2, s1, s0, init])))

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
