import { onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue'
import { agentTeamRuns, type TeamRunEvent } from './useAgentOps'
import { groupTeamRuns, teamRunsSettled, teamRunStalled } from '@/utils/teamRunLog'

/**
 * 团队运行日志订阅（轨迹树成员叶子的数据源）。
 * 链路图里 `team_dispatch` 节点只带 `run_id`，成员进度在 `.pi/teams/<id>.jsonl`：
 * 调度在后台跑，日志逐行追加，不轮询就永远停在「已派出」。
 * 口径：
 * · 按 teamId 去重拉取——同一团队被多个节点/轮次引用只轮一份；
 * · 引用到的 run **全部收口**（run_end / run_aborted / plan-only）即停轮；
 * 新 dispatch 出现（refs 变化）自动重启；
 * · 日志里读不到某 run 的行 ≠ 已结束：连续 MISS_CAP 次仍缺行就停轮并
 * 让渲染层显示等待注记——缺行可能是日志丢了，不能无限轮询；
 * · 页面隐藏时跳过本轮请求（与 AgentLanes 的 4s 轮询同惯例）；
 * · IPC reject 保留旧数据：一次网络抖动不该把已显示的成员叶子清空；
 * · 组件作用域销毁即停表，不留定时器。
 */

const POLL_MS = 4_000
const MISS_CAP = 60

export function useTeamRunFeed(
  refs: ComputedRef<Array<{ teamId: string; runId: string }>>,
): Ref<Record<string, TeamRunEvent[]>> {
  const rows = ref<Record<string, TeamRunEvent[]>>({})
  const misses = new Map<string, number>()
  let timer: ReturnType<typeof setInterval> | undefined

  const stop = () => {
    if (timer) clearInterval(timer)
    timer = undefined
  }

  /** 该团队被引用的 run 是否全部收口（缺行按 miss 计数，超上限视为终结）。 */
  const settled = (teamId: string): boolean => {
    const list = rows.value[teamId]
    const wanted = refs.value.filter((r) => r.teamId === teamId).map((r) => r.runId)
    if (!wanted.length) return true
    if (!list || !list.length) return (misses.get(teamId) ?? 0) >= MISS_CAP
    const runs = groupTeamRuns(list)
    return wanted.every((id) => {
      const run = runs.find((x) => x.runId === id)
      if (!run) return (misses.get(teamId) ?? 0) >= MISS_CAP
      // 口径与 ChatView teamLive / 派遣卡统一走 teamRunsSettled：
      // closed（run_end/aborted）之外，尾行偶缺但成员全落定也算收口——
      // 只看 closed 会对无尾行的完整运行无限轮询（每 4s 敲死盘）。
      // 僵死另判：内核退出带走后台 dispatch 时日志停在半截，停轮但结局显坏。
      return teamRunsSettled(run) || teamRunStalled(run, Date.now())
    })
  }

  const tick = async () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    const wanted = [...new Set(refs.value.map((r) => r.teamId))].filter((t) => !settled(t))
    if (!wanted.length) {
      stop()
      return
    }
    await Promise.all(
      wanted.map(async (teamId) => {
        try {
          const list = await agentTeamRuns(teamId)
          rows.value = { ...rows.value, [teamId]: Array.isArray(list) ? list : [] }
          const got = Array.isArray(list) && list.length > 0
          misses.set(teamId, got ? 0 : (misses.get(teamId) ?? 0) + 1)
        } catch {
          /* 保留旧行，miss 不加分：抖动不算缺行 */
        }
      }),
    )
    if ([...new Set(refs.value.map((r) => r.teamId))].every(settled)) stop()
  }

  const ensure = () => {
    misses.clear()
    if (!refs.value.length) {
      stop()
      return
    }
    void tick()
    if (!timer) timer = setInterval(() => void tick(), POLL_MS)
  }

  watch(
    () => refs.value.map((r) => `${r.teamId}:${r.runId}`).join('|'),
    ensure,
    { immediate: true },
  )

  onScopeDispose(stop)
  return rows
}
