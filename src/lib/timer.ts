/**
 * 타이머 핵심 로직 (화면과 무관한 순수 함수만 모아둔 파일)
 *
 * 설계 요점: "이벤트 소싱"
 *  - 저장하는 것은 사용자의 입력 이벤트 목록(start / tap / skip / jump / back / pause / resume / end)과 그 시각(Date.now)뿐이다.
 *  - 현재 문제 번호, 각 문제 상태, 구간 로그는 이벤트를 처음부터 다시 재생(replay)해서 계산한다.
 *  - [이전 문제]도 이벤트를 지우지 않고 'back' 이벤트를 더한다. 그래서 이미 푼 문제의 시간은 사라지지 않는다.
 *  - 시간은 모두 절대 시각의 차이로 계산하므로, 앱이 백그라운드에 있거나 화면이 꺼져도 오차가 없다.
 *
 * 문제 번호는 내부에서 0부터 센다(0 = 1번 문제). 화면에 보여줄 때만 +1 한다.
 */

/** timer: 숫자가 올라가는 스톱워치 / clock: 시작 시각부터 흐르는 시험장 벽시계 */
export type ExamMode = 'timer' | 'clock'

/** 연속 탭 무시 간격. 폰으로 써 보면서 여기 숫자만 바꿔 최적값을 찾는다. */
export const DEFAULT_DEBOUNCE_MS = 500

/** 문항 수 미정 시험에서 [다음] 뒤 이 시간 안에 종료하면, 그 [다음]이 만든 빈 문제는 지운다 */
export const PHANTOM_MS = 5000

/** [이전 문제]로 떠날 때 이보다 짧게 본 문제는 지나친 것으로 보고, 그 시간을 도착한 문제에 넣는다 */
export const GLANCE_MS = 3000

export interface ExamConfig {
  name: string
  /** 시작 문항 번호. 예: 21번부터 풀면 21 (화면에 보이는 번호만 바뀌고, 내부는 0부터) */
  firstQuestion: number
  /** 문항 수 = 끝 문항 - 시작 문항 + 1. 0 이면 문항 수 미정 */
  questionCount: number
  mode: ExamMode
  /** 타이머식 제한시간(분) */
  limitMinutes: number
  /** 시계식 'HH:MM' 형식. 예: '08:40' */
  startClock: string
  endClock: string
  /** 문제당 목표 시간(초). 0 이면 자동(제한시간 ÷ 문항 수) */
  targetSeconds: number
  /** 이 시간(ms) 안에 들어온 두 번째 탭은 무시 */
  debounceMs: number
}

export type ExamEvent =
  | { type: 'start'; t: number }
  | { type: 'tap'; t: number }
  | { type: 'skip'; t: number }
  | { type: 'jump'; to: number; t: number }
  /** [이전 문제]: 바로 전에 보던 문제로 돌아간다. 이미 기록된 시간과 완료 표시는 그대로 둔다 */
  /** walk: 돌아온 뒤 [다음]이 번호 순서대로 가는 새 규칙. 이 표시가 없는 예전 기록은 예전 규칙으로 재생한다 */
  | { type: 'back'; t: number; walk?: true }
  /** reason: 'continue' = 끝난 시험을 다시 열면서 생긴 일시정지 (버튼 문구를 "이어서 풀기"로) */
  | { type: 'pause'; t: number; reason?: 'continue' }
  | { type: 'resume'; t: number }
  | { type: 'end'; t: number }

export type QuestionStatus = 'todo' | 'done' | 'held'

/** 한 문제(또는 검토 시간)를 보고 있던 연속된 시간 */
export interface Segment {
  order: number
  /** 문제 번호(0부터). null 이면 모든 문제를 끝낸 뒤의 '검토 시간' */
  q: number | null
  start: number
  end: number
}

export interface ExamState {
  /** 지금 보고 있는 문제. null 이면 검토 중(모두 완료) */
  current: number | null
  statuses: QuestionStatus[]
  /** 끝난 구간들 (순서대로) */
  segments: Segment[]
  /** 지금 진행 중인 구간의 시작 시각 */
  openSince: number | null
  startedAt: number | null
  endedAt: number | null
  /** 마지막 문제를 넘겨서 보류 문제로 자동 이동했을 때 띄울 작은 표시 */
  notice: { kind: 'held'; q: number } | null
  /** 일시정지한 시각. null 이면 진행 중 */
  pausedAt: number | null
  /** 지금까지 일시정지했던 시간의 합 (ms) */
  pausedMs: number
  /** 지금 일시정지가 이어풀기로 생긴 것인지 */
  pausedForContinue: boolean
  /** 문항 수를 정하지 않은 시험 (설정 없이 바로 시작). 넘길 때마다 문제가 하나씩 늘어난다 */
  open: boolean
  /** 지나온 문제들 (마지막이 바로 전에 보던 문제). [이전 문제]가 하나씩 꺼내 쓴다 */
  trail: number[]
  /** 지금 문제에 [이전 문제]로 왔는지. 이때 건너뛰면 완료였던 문제도 보류로 바꾼다 */
  cameBack: boolean
  /** [이전 문제]를 누르기 시작한 문제. 여기에 다시 닿을 때까지 [다음]·[건너뛰기]는 바로 다음 번호로 간다 */
  walkUntil: number | null
}

// ---------------------------------------------------------------------------
// 시각 계산
// ---------------------------------------------------------------------------

/** 'HH:MM' → 자정부터의 분 */
export function parseClock(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!m) return NaN
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return NaN
  return h * 60 + min
}

/**
 * 제한시간(ms).
 * - 타이머식: limitMinutes
 * - 시계식: 종료 − 시작. 종료가 시작보다 이르면 자정을 넘긴 것으로 본다.
 */
export function limitMs(config: Pick<ExamConfig, 'mode' | 'limitMinutes' | 'startClock' | 'endClock'>): number {
  if (config.mode === 'timer') {
    return config.limitMinutes > 0 ? config.limitMinutes * 60_000 : NaN
  }
  const s = parseClock(config.startClock)
  const e = parseClock(config.endClock)
  if (Number.isNaN(s) || Number.isNaN(e)) return NaN
  let diff = e - s
  if (diff <= 0) diff += 24 * 60
  return diff * 60_000
}
/** 추천 목표 시간 = 제한시간 ÷ 문항 수 */
export function recommendedTargetMs(
  config: Pick<ExamConfig, 'mode' | 'limitMinutes' | 'startClock' | 'endClock' | 'questionCount'>,
): number {
  return config.questionCount > 0 ? limitMs(config) / config.questionCount : NaN
}

/** 문제당 목표 시간. 직접 설정했으면 그 값, 아니면 추천값 */
export function targetMs(config: ExamConfig): number {
  return config.targetSeconds > 0 ? config.targetSeconds * 1000 : recommendedTargetMs(config)
}

// ---------------------------------------------------------------------------
// 재생(replay)
// ---------------------------------------------------------------------------

/**
 * questionCount 가 0 이면 "문항 수 미정" 시험.
 * - [다음]을 누를 때마다 다음 번호가 새로 생긴다 (끝이 없으므로 보류 문제로 되돌아가지 않음)
 * - 보류 문제는 문항표로 직접 찾아간다
 */
export function initialState(questionCount: number): ExamState {
  return {
    open: questionCount <= 0,
    trail: [],
    cameBack: false,
    walkUntil: null,
    pausedAt: null,
    pausedMs: 0,
    pausedForContinue: false,
    current: null,
    statuses: Array.from({ length: questionCount }, () => 'todo' as QuestionStatus),
    segments: [],
    openSince: null,
    startedAt: null,
    endedAt: null,
    notice: null,
  }
}

/**
 * 다음에 볼 문제를 고른다.
 * 1) 현재 문제 뒤쪽에서 아직 완료되지 않은 첫 문제
 * 2) 없으면(마지막을 넘겼으면) 앞에서부터 완료되지 않은(보류) 첫 문제 → wrapped = true
 * 3) 그것도 없으면 null (모두 완료 → 검토 시간)
 */
export function nextTarget(
  statuses: QuestionStatus[],
  from: number,
): { q: number | null; wrapped: boolean } {
  for (let i = from + 1; i < statuses.length; i++) {
    if (statuses[i] !== 'done') return { q: i, wrapped: false }
  }
  for (let i = 0; i <= from && i < statuses.length; i++) {
    if (statuses[i] !== 'done') return { q: i, wrapped: true }
  }
  return { q: null, wrapped: false }
}

function closeSegment(s: ExamState, t: number): void {
  if (s.openSince === null) return
  // 길이 0인 구간(예: 마지막 탭과 같은 순간에 종료)은 기록하지 않는다
  if (t > s.openSince) s.segments.push({ order: s.segments.length, q: s.current, start: s.openSince, end: t })
  s.openSince = t
}

function moveTo(s: ExamState, from: number): void {
  // [이전 문제]로 돌아온 상태: 이미 푼 문제도 건너뛰지 않고 번호 순서대로 간다
  if (s.walkUntil !== null && from < s.walkUntil && from + 1 < s.statuses.length) {
    s.current = from + 1
    s.notice = null
    if (s.current >= s.walkUntil) s.walkUntil = null
    return
  }
  s.walkUntil = null
  if (s.open) {
    // 뒤쪽에 아직 안 끝낸 문제가 있으면 거기로, 없으면 새 문제를 하나 만든다
    let q = s.statuses.findIndex((st, i) => i > from && st !== 'done')
    if (q === -1) {
      s.statuses.push('todo')
      q = s.statuses.length - 1
    }
    s.current = q
    s.notice = null
    return
  }
  const { q, wrapped } = nextTarget(s.statuses, from)
  s.current = q
  s.notice = q !== null && wrapped ? { kind: 'held', q } : null
}

/** 문제를 떠나 앞으로 갔을 때, [이전 문제]로 돌아올 수 있게 떠난 문제를 적어 둔다 */
function leaveTrail(s: ExamState, from: number | null): void {
  if (from !== null && from !== s.current) s.trail.push(from)
  s.cameBack = false
}

/** 이벤트 하나를 적용한 새 상태를 돌려준다. (원본은 바꾸지 않음) */
export function applyEvent(prev: ExamState, e: ExamEvent): ExamState {
  const s: ExamState = {
    ...prev,
    statuses: prev.statuses.slice(),
    segments: prev.segments.slice(),
    trail: prev.trail.slice(),
  }
  if (s.endedAt !== null) return s // 종료 후 이벤트는 무시

  switch (e.type) {
    case 'start': {
      if (s.startedAt !== null) return s
      s.startedAt = e.t
      s.openSince = e.t
      if (s.open) s.statuses.push('todo')
      s.current = s.statuses.length > 0 ? 0 : null
      s.notice = null
      return s
    }
    case 'tap': {
      if (s.startedAt === null || s.current === null || s.pausedAt !== null) return s
      const cur = s.current
      // 돌아왔다가 이미 푼 문제를 잠깐 지나치는 중이면 그 시간은 도착한 문제에 넣는다 ([이전 문제]와 같은 규칙)
      const passing =
        s.walkUntil !== null && s.statuses[cur] === 'done' && s.openSince !== null && e.t - s.openSince < GLANCE_MS
      if (!passing) closeSegment(s, e.t)
      s.statuses[cur] = 'done'
      moveTo(s, cur)
      leaveTrail(s, cur)
      return s
    }
    case 'skip': {
      if (s.startedAt === null || s.current === null || s.pausedAt !== null) return s
      closeSegment(s, e.t)
      const cur = s.current
      // 완료한 문제는 그대로 두되, 잘못 눌러 [이전 문제]로 돌아온 경우는 보류로 바꿀 수 있게 한다
      if (s.statuses[cur] !== 'done' || s.cameBack) s.statuses[cur] = 'held'
      moveTo(s, cur)
      leaveTrail(s, cur)
      return s
    }
    case 'jump': {
      if (s.startedAt === null || s.pausedAt !== null) return s
      if (e.to < 0 || e.to >= s.statuses.length || e.to === s.current) return s
      closeSegment(s, e.t)
      if (s.current !== null && s.statuses[s.current] !== 'done') {
        s.statuses[s.current] = 'held'
      }
      const from = s.current
      s.current = e.to
      s.walkUntil = null
      s.notice = null
      leaveTrail(s, from)
      return s
    }
    case 'back': {
      const to = s.trail[s.trail.length - 1]
      if (s.startedAt === null || s.pausedAt !== null || to === undefined) return s
      s.trail.pop()
      if (e.walk) s.walkUntil = Math.max(s.walkUntil ?? 0, s.current ?? s.statuses.length)
      // 잠깐 지나친 문제면 구간을 닫지 않는다 → 그 시간은 도착한 문제에 들어간다
      if (s.openSince !== null && e.t - s.openSince >= GLANCE_MS) {
        closeSegment(s, e.t)
        if (s.current !== null && s.statuses[s.current] !== 'done') s.statuses[s.current] = 'held'
      }
      s.current = to
      s.cameBack = true
      s.notice = null
      return s
    }
    case 'pause': {
      // 지금 구간을 닫고, 다시 시작할 때까지 어떤 문제에도 시간을 더하지 않는다
      if (s.startedAt === null || s.pausedAt !== null) return s
      closeSegment(s, e.t)
      s.openSince = null
      s.pausedAt = e.t
      s.pausedForContinue = e.reason === 'continue'
      return s
    }
    case 'resume': {
      if (s.pausedAt === null) return s
      s.pausedMs += e.t - s.pausedAt
      s.pausedAt = null
      s.pausedForContinue = false
      s.openSince = e.t // 멈췄던 그 문제에서 새 구간 시작
      return s
    }
    case 'end': {
      if (s.startedAt === null) return s
      // 일시정지 중에 종료하면 그 시간도 일시정지로 센다
      if (s.pausedAt !== null) {
        s.pausedMs += e.t - s.pausedAt
        s.pausedAt = null
      }
      // 문항 수 미정 시험: 마지막 문제를 풀고 [다음]을 누른 뒤 곧바로 종료하면, 그 [다음]이 만든 빈 문제가 남는다.
      // 그 문제에 머문 시간이 아주 짧으면(종료 확인창 누르는 정도) 실제로 푼 문제가 아니므로 지우고 검토 시간으로 친다.
      const last = s.current
      if (
        s.open &&
        last !== null &&
        last === s.statuses.length - 1 &&
        last > 0 &&
        s.statuses[last] === 'todo' &&
        !s.segments.some((g) => g.q === last) &&
        s.openSince !== null &&
        e.t - s.openSince < PHANTOM_MS
      ) {
        s.statuses.pop()
        s.current = null
      }
      closeSegment(s, e.t)
      // 종료 = 지금 보던 문제까지 끝낸 것. [다음] 없이 종료해도 그 문제를 완료로 치고 종료 시점까지의 시간을 넣는다.
      // (시간이 0인 문제 — 예: [다음]과 같은 순간에 종료 — 는 손대지 않는다)
      const cur = s.current
      if (cur !== null && s.statuses[cur] !== 'done' && s.segments.some((g) => g.q === cur)) {
        s.statuses[cur] = 'done'
      }
      // 문항 수 미정 시험: [다음]이 만들었지만 풀지 않고 [이전 문제]로 떠난 빈 문제도 지운다
      while (
        s.open &&
        s.statuses.length - 1 > (s.current ?? 0) &&
        s.statuses[s.statuses.length - 1] === 'todo' &&
        !s.segments.some((g) => g.q === s.statuses.length - 1)
      ) {
        s.statuses.pop()
      }
      s.openSince = null
      s.endedAt = e.t
      s.notice = null
      return s
    }
  }
}

export function replay(questionCount: number, events: readonly ExamEvent[]): ExamState {
  return events.reduce(applyEvent, initialState(questionCount))
}

// ---------------------------------------------------------------------------
// 입력 처리 (무시할 입력 거르기)
// ---------------------------------------------------------------------------

/**
 * 새 이벤트를 받아들일지 판단해서, 받아들이면 새 이벤트 목록을, 무시하면 null 을 돌려준다.
 * - 종료된 시험, 시작 전 입력, 검토 중의 탭/건너뛰기, 같은 문제로의 이동은 무시
 * - 탭: 직전 이벤트로부터 debounceMs 안이면 무시 (연속 탭 방지)
 */
export function tryAppend(
  config: Pick<ExamConfig, 'questionCount' | 'debounceMs'>,
  events: readonly ExamEvent[],
  e: ExamEvent,
): ExamEvent[] | null {
  const state = replay(config.questionCount, events)
  if (state.endedAt !== null) return null
  if (e.type === 'start') return state.startedAt === null ? [...events, e] : null
  if (state.startedAt === null) return null

  if (e.type === 'pause' && state.pausedAt !== null) return null
  if (e.type === 'resume' && state.pausedAt === null) return null
  // 일시정지 중에는 [계속]과 [종료]만 받는다
  if (state.pausedAt !== null && e.type !== 'resume' && e.type !== 'end') return null
  if (e.type === 'back' && state.trail.length === 0) return null
  if (e.type === 'tap' || e.type === 'skip') {
    if (state.current === null) return null
  }
  if (e.type === 'tap') {
    const last = events[events.length - 1]
    if (last && e.t - last.t < config.debounceMs) return null
  }
  if (e.type === 'jump') {
    // 이동 범위는 지금까지 있는 문제 수 기준 (문항 수 미정 시험은 계속 늘어나므로)
    if (e.to === state.current || e.to < 0 || e.to >= state.statuses.length) return null
  }
  return [...events, e]
}

/** 화면에 보여줄 경과 시간 = 지금 − 시작 − 일시정지했던 시간 (일시정지 중이면 멈춘 시각 기준) */
export function elapsedMs(state: ExamState, now: number): number {
  if (state.startedAt === null) return 0
  const until = state.endedAt ?? state.pausedAt ?? now
  return Math.max(0, until - state.startedAt - state.pausedMs)
}

/**
 * 지금 문제를 푼 시간 (예전에 보다가 돌아온 문제면 그때 시간도 합친다 → 복기 표의 소요와 같은 값).
 * 일시정지 중이면 멈춘 값 그대로, 검토 중(지금 문제 없음)이면 null.
 */
export function currentQuestionMs(state: ExamState, now: number): number | null {
  if (state.current === null) return null
  const before = state.segments.reduce((a, g) => (g.q === state.current ? a + g.end - g.start : a), 0)
  return before + (state.openSince === null ? 0 : Math.max(0, now - state.openSince))
}

// ---------------------------------------------------------------------------
// 복기용 요약
// ---------------------------------------------------------------------------

export interface QuestionSummary {
  q: number
  ms: number
  visits: number
  status: QuestionStatus
  /** 완료한 시점 (시작부터 경과 ms). 완료하지 않았으면 null */
  doneAt: number | null
}

export interface ExamSummary {
  totalMs: number
  limitMs: number
  /** 양수면 초과, 음수면 남음 */
  overMs: number
  targetMs: number
  /** 목표 시간을 직접 설정했는지 (false 면 추천값) */
  targetIsCustom: boolean
  /** 본 문제(시간 > 0)들의 평균 */
  avgMs: number
  doneCount: number
  reviewMs: number
  /** 일시정지했던 시간의 합 */
  pausedMs: number
  questions: QuestionSummary[]
  segments: Segment[]
}

export function summarize(config: ExamConfig, events: readonly ExamEvent[], now = Date.now()): ExamSummary {
  let state = replay(config.questionCount, events)
  // 아직 끝나지 않았다면 now 기준으로 마감해서 계산
  if (state.endedAt === null && state.startedAt !== null) {
    state = applyEvent(state, { type: 'end', t: now })
  }
  const questions: QuestionSummary[] = state.statuses.map((status, q) => ({ q, ms: 0, visits: 0, status, doneAt: null as number | null }))
  let reviewMs = 0
  // 구간들은 일시정지를 빼고 실제로 푼 시간만 이어 붙인 것 → 누적하면 "일시정지 뺀 경과 시간"
  let activeMs = 0
  for (const seg of state.segments) {
    const d = seg.end - seg.start
    activeMs += d
    if (seg.q === null) reviewMs += d
    else {
      questions[seg.q].ms += d
      questions[seg.q].visits += 1
      // 완료 시점 = 그 문제의 마지막 구간이 끝난 때 (일시정지 뺀 경과 시간)
      if (questions[seg.q].status === 'done') questions[seg.q].doneAt = activeMs
    }
  }
  // 총 소요 시간에서 일시정지했던 시간은 뺀다
  const totalMs = state.startedAt !== null && state.endedAt !== null ? state.endedAt - state.startedAt - state.pausedMs : 0
  const lim = limitMs(config)
  // 평균은 실제로 본 문제(시간 > 0)만으로 낸다. 다 안 푸는 시험에서 안 본 문제가 0초로 섞이지 않게
  const seen = questions.filter((q) => q.ms > 0)
  const seenMs = seen.reduce((a, b) => a + b.ms, 0)
  return {
    totalMs,
    limitMs: lim,
    overMs: totalMs - lim,
    targetMs: targetMs(config),
    targetIsCustom: config.targetSeconds > 0,
    avgMs: seen.length > 0 ? seenMs / seen.length : 0,
    doneCount: questions.filter((q) => q.status === 'done').length,
    reviewMs,
    pausedMs: state.pausedMs,
    questions,
    segments: state.segments,
  }
}

// ---------------------------------------------------------------------------
// 표시용 포맷
// ---------------------------------------------------------------------------

/** 125000 → '02:05', 3725000 → '1:02:05' */
export function formatDuration(ms: number): string {
  const total = Math.floor(Math.abs(ms) / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

/** 남은 시간 표시. 초과하면 '+03:12' */
export function formatRemaining(remainingMs: number): string {
  return remainingMs >= 0 ? formatDuration(remainingMs) : `+${formatDuration(-remainingMs)}`
}

/** 기록 목록·복기 화면에 쓸 시험 제목 */
export function examTitle(config: Pick<ExamConfig, 'name' | 'questionCount' | 'firstQuestion'>): string {
  if (config.name.trim()) return config.name
  return config.questionCount > 0 ? rangeLabel(config) : '바로 시작'
}

/** 화면에 보이는 문항 번호 (i 는 0부터) */
export const qNo = (config: Pick<ExamConfig, 'firstQuestion'>, i: number) => (config.firstQuestion || 1) + i

/** '21~40번' */
export const rangeLabel = (config: Pick<ExamConfig, 'firstQuestion' | 'questionCount'>) =>
  `${qNo(config, 0)}~${qNo(config, config.questionCount - 1)}번`

/**
 * 끝난 시험을 이어서 풀기.
 * 'end' 이벤트를 "끝낸 시각에 일시정지"로 바꾼다. 바로 시작하지 않고 일시정지 상태로 열리며,
 * 사용자가 [이어서 풀기]를 누르는 순간 'resume' 이 들어간다.
 * → 쉬었던 시간은 어떤 문제에도, 총 소요에도 들어가지 않고, 끝낼 때 보던 문제부터 다시 시작한다.
 */
export function continueAfterEnd(events: readonly ExamEvent[]): ExamEvent[] | null {
  const last = events[events.length - 1]
  if (!last || last.type !== 'end') return null
  return [...events.slice(0, -1), { type: 'pause', t: last.t, reason: 'continue' }]
}
