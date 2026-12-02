import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import teamsExtension, { drainSteer, parseMemberOutput, parsePlanJson } from '../src-tauri/extensions/agent-teams'
import roleInjectExtension from '../src-tauri/extensions/role-inject'

/**
 * 团队定义与调度前的防线：真实读写 `<PI_CODING_AGENT_DIR>/.pi/teams`。
 * 这里不跑成员子进程（无 pi），只验证创建校验、悬空引用拦截、记录口径。
 */
const dirs: string[] = []
const tools = new Map<string, (id: string, args: unknown) => Promise<any>>()
const commands = new Map<string, (arg: string, ctx: any) => Promise<any>>()

function boot() {
  tools.clear()
  commands.clear()
  teamsExtension({
    registerTool: (def: { name: string; execute: (id: string, args: unknown) => Promise<any> }) => {
      tools.set(def.name, def.execute)
    },
    registerCommand: (
      name: string,
      def: { handler: (arg: string, ctx: any) => Promise<any> },
    ) => {
      commands.set(name, def.handler)
    },
    setActiveTools: () => {},
  })
}

function call(name: string, args: unknown) {
  return tools.get(name)!('t', args)
}

let prevDir: string | undefined

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-teams-'))
  dirs.push(base)
  prevDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = base
  boot()
})

afterEach(() => {
  if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = prevDir
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function writeExpert(id: string, name: string) {
  const dir = path.join(process.env.PI_CODING_AGENT_DIR!, 'experts')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.draft.json`),
    JSON.stringify({ definition: { name, role: '审查' } }),
  )
}

describe('团队创建校验', () => {
  it('空名 / 空成员 / 牵头人不在成员里都拦下', async () => {
    expect((await call('team_create', { name: '', members: ['a'] })).content).toContain('name')
    expect((await call('team_create', { name: 'T', members: [] })).content).toContain('至少 1')
    expect(
      (await call('team_create', { name: 'T', members: ['a'], lead: 'b' })).content,
    ).toContain('lead')
  })

  it('成员去重，默认牵头第一位，失败策略默认 stop', async () => {
    const res = await call('team_create', { name: 'T', members: ['e:a', 'e:a', 'e:b'] })
    expect(res.details.members).toEqual(['e:a', 'e:b'])
    expect(res.details.lead).toBe('e:a')
    expect(res.details.on_failure).toBe('stop')
    expect(fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR!, '.pi', 'teams'))).toBe(true)
  })
})

describe('调度前防线', () => {
  it('/team dispatch 命令走同一条真实调度路径', async () => {
    writeExpert('alive', '在岗专家')
    const created = await call('team_create', { name: '召唤测试队', members: ['e:alive'] })
    const notes: string[] = []
    await commands.get('team')!(`dispatch ${created.details.id} 做点事`, {
      ui: { notify: (msg: string) => notes.push(msg) },
    })
    expect(notes[0]).toContain('召唤测试队')
  })

  it('团队不存在时返回可用团队 id', async () => {
    const res = await call('team_dispatch', { team_id: 'nope', task: 'x' })
    expect(res.content).toContain('不存在')
    expect(res.details.available).toEqual([])
  })

  it('成员引用已删除专家：拒绝调度并列出缺失 id', async () => {
    writeExpert('alive', '在岗专家')
    const created = await call('team_create', { name: 'T', members: ['e:alive', 'e:gone'] })
    const res = await call('team_dispatch', { team_id: created.details.id, task: 'x' })
    expect(res.content).toContain('已不存在')
    expect(res.content).toContain('gone')
    expect(res.details.dangling).toEqual(['gone'])
  })

  it('黑板文件不会被当成团队', async () => {
    const dir = path.join(process.env.PI_CODING_AGENT_DIR!, '.pi', 'teams')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'abc-blackboard.json'), JSON.stringify([{ member: 'e:a' }]))
    const res = await call('team_status', { team_id: 'abc' })
    expect(res.details.available).toEqual([])
  })

  it('已删除团队（<id>.deleted.json）不再可调度，运行日志仍保留', async () => {
    const created = await call('team_create', { name: '旧队', members: ['s:写手'] })
    const id = created.details.id
    const dir = path.join(process.env.PI_CODING_AGENT_DIR!, '.pi', 'teams')
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{"type":"run_end"}\n')
    fs.renameSync(path.join(dir, `${id}.json`), path.join(dir, `${id}.deleted.json`))

    const status = await call('team_status', { team_id: id })
    expect(status.details.available).toEqual([])
    expect(status.content).toContain('不存在')
    // 软删除只动定义；历史日志留在原地，Rust 侧 agent_team_runs 仍可按 id 读取。
    expect(fs.existsSync(path.join(dir, `${id}.jsonl`))).toBe(true)
  })

  it('调度次数按 run_end 统计，不数日志行', async () => {
    const created = await call('team_create', { name: 'T', members: ['s:写手'] })
    const log = path.join(process.env.PI_CODING_AGENT_DIR!, '.pi', 'teams', `${created.details.id}.jsonl`)
    fs.writeFileSync(
      log,
      [
        { runId: 'r1', type: 'member_start', member: 's:写手' },
        { runId: 'r1', type: 'member_end', member: 's:写手', ok: true },
        { runId: 'r1', type: 'run_end' },
        { runId: 'r2', type: 'member_start', member: 's:写手' },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    )
    const res = await call('team_status', { team_id: created.details.id })
    expect(res.details.dispatches).toBe(1)
    expect(res.content).toContain('调度次数：1')
  })
})

describe('team_dispatch 后台派发', () => {
  it('真实执行时立即返回运行号，成员在后台跑完', async () => {
    if (process.platform === 'win32') return
    const base = process.env.PI_CODING_AGENT_DIR!
    const bin = path.join(base, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    const exe = path.join(bin, 'pi')
    fs.writeFileSync(
      exe,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1; exit 0; fi\ncat >/dev/null\nsleep 2\necho \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\'\n',
      { mode: 0o755 },
    )
    const oldPath = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ''}`
    try {
      writeExpert('alive', '在岗专家')
      const created = await call('team_create', { name: '后台队', members: ['e:alive'] })
      const started = Date.now()
      const res = await call('team_dispatch', { team_id: created.details.id, task: '做点事' })
      // 阈值 5s：这里只防「把整条轮询等待搬进 execute」。真正的异步判据是
      // 下面的 not.toContain('run_end')——假 pi sleep 2s，同步等也要 2.2s，
      // 3s 阈值在并行负载下被 spawn×2（hasPi 探测 + 成员子进程）顶穿过
      // （2026-11-26 实测 3041ms flaky）。
      expect(Date.now() - started).toBeLessThan(5000)
      expect(res.details.async).toBe(true)
      expect(res.details.run_id).toBeTruthy()
      const log = path.join(base, '.pi', 'teams', `${created.details.id}.jsonl`)
      expect(fs.readFileSync(log, 'utf8')).toContain('"type":"run_start"')
      expect(fs.readFileSync(log, 'utf8')).not.toContain('"type":"run_end"')
      for (let i = 0; i < 150 && !fs.readFileSync(log, 'utf8').includes('"type":"run_end"'); i++) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(fs.readFileSync(log, 'utf8')).toContain('"type":"run_end"')
    } finally {
      process.env.PATH = oldPath
    }
  })
})

describe('team_dispatch 缺参与幂等', () => {
  it('模型只给 task 时，单团队自动兜底（不再缺参失败→重试风暴）', async () => {
    writeExpert('alive', '在岗专家')
    await call('team_create', { name: '唯一队', members: ['e:alive'] })
    const res = await call('team_dispatch', { task: '做点事' })
    // 关键是 execute 跑到了（派出成功），而不是被内核 required 拦下报失败。
    expect(res.content).toContain('已派出团队')
    expect(res.details.run_id).toBeTruthy()
  })

  it('同一团队同一任务短窗口内只派一次，重复返回原运行号', async () => {
    writeExpert('alive', '在岗专家')
    const created = await call('team_create', { name: '幂等队', members: ['e:alive'] })
    const first = await call('team_dispatch', { team_id: created.details.id, task: '同一件事' })
    const again = await call('team_dispatch', { team_id: created.details.id, task: '同一件事' })
    expect(again.details.duplicate).toBe(true)
    expect(again.details.run_id).toBe(first.details.run_id)
    expect(again.content).toContain('未重复派出')
  })
})

describe('团队插话（steer 边界注入）', () => {
  it('drain 只认本次 runId：别次运行的残留不吃，通配行（无 runId）吃', () => {
    const dir = path.join(process.env.PI_CODING_AGENT_DIR!, '.pi', 'teams')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'crew-x.steer')
    fs.writeFileSync(
      file,
      [
        { runId: 'other-run', text: '上一次的残留' },
        { runId: 'live-1', text: '本次修正' },
        { text: '通配修正' },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n{"runId":"live-1","tex',
    )
    const got = drainSteer('crew-x', 'live-1')
    expect(got).toEqual(['本次修正', '通配修正'])
    // drain 即清空：同一条修正不会被下一个成员吃第二遍
    expect(fs.existsSync(file)).toBe(false)
    expect(drainSteer('crew-x', 'live-1')).toEqual([])
  })

  it('真实链路：插话在下一个成员开工时拼进提示词，并落 steer 事件行', async () => {
    if (process.platform === 'win32') return
    const base = process.env.PI_CODING_AGENT_DIR!
    const dumpDir = path.join(base, 'dumps')
    fs.mkdirSync(dumpDir, { recursive: true })
    const bin = path.join(base, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    // 假 pi：把 stdin 全文落盘成独立文件，再正常收口。每次调用 pid 不同 → 一份提示词一个文件。
    fs.writeFileSync(
      path.join(bin, 'pi'),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1; exit 0; fi
cat > "$PI_DUMP_DIR/in-$$"
sleep 1
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"产出甲"}]}}'
`,
      { mode: 0o755 },
    )
    const oldPath = process.env.PATH
    const oldDump = process.env.PI_DUMP_DIR
    process.env.PI_DUMP_DIR = dumpDir
    process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ''}`
    try {
      writeExpert('alive', '在岗专家')
      writeExpert('alive2', '在岗专家二')
      const created = await call('team_create', {
        name: '插话队',
        members: ['e:alive', 'e:alive2'],
        strategy: 'sequential',
      })
      const id = created.details.id
      const res = await call('team_dispatch', { team_id: id, task: '分两段做点事' })
      const runId = res.details.run_id as string
      // 抢在第一个成员开工前落修正：牵头拆解子进程正在跑（拆解不 drain），
      // 第一个 runOne 才是注入点——这是「边界生效」的确定写法。
      fs.writeFileSync(
        path.join(base, '.pi', 'teams', `${id}.steer`),
        JSON.stringify({ runId, text: '改成只做只读检查，不要动代码', at: Date.now() }) + '\n',
      )
      const log = path.join(base, '.pi', 'teams', `${id}.jsonl`)
      for (let i = 0; i < 400 && !fs.readFileSync(log, 'utf8').includes('"type":"run_end"'); i++) {
        await new Promise((r) => setTimeout(r, 20))
      }
      const logText = fs.readFileSync(log, 'utf8')
      expect(logText).toContain('"type":"run_end"')
      // 修正进了日志：谁拿到、拿了什么，可追溯
      expect(logText).toContain('"type":"steer"')
      expect(logText).toContain('改成只做只读检查，不要动代码')
      const dumps = fs
        .readdirSync(dumpDir)
        .map((f) => fs.readFileSync(path.join(dumpDir, f), 'utf8'))
      // 恰好一名成员拿到，且拿到的那份是成员提示词（不是牵头拆解的）
      const withSteer = dumps.filter((d) => d.includes('用户中途修正'))
      expect(withSteer).toHaveLength(1)
      expect(withSteer[0]).toContain('成员「')
      expect(withSteer[0]).toContain('改成只做只读检查，不要动代码')
      // 收口清残留：下一次运行不会被这条旧修正误伤
      expect(fs.existsSync(path.join(base, '.pi', 'teams', `${id}.steer`))).toBe(false)
    } finally {
      process.env.PATH = oldPath
      if (oldDump === undefined) delete process.env.PI_DUMP_DIR
      else process.env.PI_DUMP_DIR = oldDump
    }
  })
})

describe('队长提示词', () => {
  it('代码小队队长拿到本仓真调度入口', () => {
    const base = process.env.PI_CODING_AGENT_DIR!
    const roleDir = path.join(base, '.pi', 'roles')
    fs.mkdirSync(roleDir, { recursive: true })
    fs.writeFileSync(
      path.join(roleDir, 'current.md'),
      '<!-- role: code-crew-team-lead | Horizon -->\n你是代码小队队长。\n\n## 团队协作机制（铁律）\n只调度不亲自写。',
    )
    let handler: ((ctx: any) => void) | undefined
    roleInjectExtension({
      on: (name: string, fn: (ctx: any) => void) => {
        if (name === 'before_agent_start') handler = fn
      },
    })
    const ctx = { systemPromptOptions: { appendSystemPrompt: '' } }
    const oldCwd = process.cwd()
    process.chdir(base)
    try {
      handler!(ctx)
    } finally {
      process.chdir(oldCwd)
    }
    expect(ctx.systemPromptOptions.appendSystemPrompt).toContain('team_create')
    expect(ctx.systemPromptOptions.appendSystemPrompt).toContain('team_dispatch')
    expect(ctx.systemPromptOptions.appendSystemPrompt).toContain('没有 Agent 工具')
  })
})

/**
 * 牵头拆解表解析：只认成员键真实的子任务表，宁可空表回退广播也不要半截表。
 */
describe('parsePlanJson · 拆解表解析', () => {
  const allowed = ['e:arch', 'e:dev']
  it('裸数组 / 代码围栏 / 前后夹解释文字都能提出表', () => {
    const bare = parsePlanJson('[{"member":"e:arch","sub_task":"出方案"}]', allowed)
    expect(bare).toEqual([{ member: 'e:arch', sub_task: '出方案' }])
    const fenced = parsePlanJson('```json\n[{"member":"e:dev","sub_task":"写实现"}]\n```', allowed)
    expect(fenced).toEqual([{ member: 'e:dev', sub_task: '写实现' }])
    const chatty = parsePlanJson('我拆好了：\n[{"member":"e:arch","sub_task":"A"},{"member":"e:dev","sub_task":"B"}]\n以上。', allowed)
    expect(chatty.length).toBe(2)
  })

  it('成员写显示名时按 labelOf 反查回成员键', () => {
    const got = parsePlanJson(
      '[{"member":"架构师","sub_task":"出方案"}]',
      allowed,
      (m) => (m === 'e:arch' ? '架构师' : m),
    )
    expect(got).toEqual([{ member: 'e:arch', sub_task: '出方案' }])
  })

  it('假成员键丢弃、重复成员只留第一条、缺字段丢弃', () => {
    const got = parsePlanJson(
      '[{"member":"e:ghost","sub_task":"幽灵任务"},{"member":"e:arch","sub_task":"一"},{"member":"e:arch","sub_task":"二"},{"member":"e:dev"}]',
      allowed,
    )
    expect(got).toEqual([
      { member: 'e:arch', sub_task: '一' },
    ])
  })

  it('非数组 / 不可解析 / 空表都回空数组（调用方据此降级广播）', () => {
    expect(parsePlanJson('让我想想怎么分。', allowed)).toEqual([])
    expect(parsePlanJson('{"member":"e:arch"}', allowed)).toEqual([])
    expect(parsePlanJson('[]', allowed)).toEqual([])
  })
})

describe('牵头拆解与差异化派发（真实子进程）', () => {
  if (process.platform === 'win32') return

  /**
   * 装一个假 pi：plan 分支回预置应答行，成员分支回固定产出。
   *
   * 应答行整行走文件而不是 shell 拼接：`\"` 在 shell 双引号里会被剥掉，
   * 拼出来的 JSON 是坏的（第一版踩坑：拆解永远 degraded，tokens 0）。
   */
  function installFakePi(base: string, planLine: string) {
    const bin = path.join(base, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    const planFile = path.join(bin, 'plan-response.jsonl')
    fs.writeFileSync(planFile, planLine + '\n')
    fs.writeFileSync(
      path.join(bin, 'pi'),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1; exit 0; fi
p=$(cat)
case "$p" in
*"不要调用任何工具"*)
  cat '${planFile}'
  ;;
*)
  printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"成员产出"}],"stopReason":"stop","usage":{"totalTokens":50}}}'
  ;;
esac
`,
      { mode: 0o755 },
    )
    return bin
  }

  /** 组装假 pi 的拆解应答行：正文是 JSON 表（或散文）的单行 json 模式事件。 */
  function planResponseLine(table: unknown): string {
    return JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: typeof table === 'string' ? table : JSON.stringify(table) }],
        stopReason: 'stop',
        usage: { totalTokens: 120 },
      },
    })
  }

  async function waitRunEnd(log: string): Promise<string> {
    for (let i = 0; i < 300 && !fs.readFileSync(log, 'utf8').includes('"type":"run_end"'); i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    return fs.readFileSync(log, 'utf8')
  }

  it('拆解成功：plan 落表，member_start 各带自己的子任务', async () => {
    const base = process.env.PI_CODING_AGENT_DIR!
    writeExpert('arch', '架构师')
    writeExpert('dev', '实现者')
    const created = await call('team_create', {
      name: '拆解队',
      members: ['e:arch', 'e:dev'],
      strategy: 'sequential',
    })
    const oldPath = process.env.PATH
    process.env.PATH = `${installFakePi(
      base,
      planResponseLine([
        { member: 'e:arch', sub_task: '出架构方案' },
        { member: 'e:dev', sub_task: '写实现' },
      ]),
    )}${path.delimiter}${oldPath ?? ''}`
    try {
      await call('team_dispatch', { team_id: created.details.id, task: '做一个轨迹面板' })
      const log = path.join(base, '.pi', 'teams', `${created.details.id}.jsonl`)
      const text = await waitRunEnd(log)
      expect(text).toContain('"type":"plan"')
      expect(text).toContain('出架构方案')
      expect(text).toContain('写实现')
      // 差异化派发：每个成员起跑前都带上了自己的子任务，而不是同文广播。
      const starts = text
        .split('\n')
        .filter((l) => l.includes('"member_start"'))
        .map((l) => JSON.parse(l))
      expect(starts.map((e) => e.sub_task)).toEqual(['出架构方案', '写实现'])
      expect(text).not.toContain('"degraded":true')
    } finally {
      process.env.PATH = oldPath
    }
  })

  it('拆解不可解析：日志明写 degraded，成员回退整任务广播', async () => {
    const base = process.env.PI_CODING_AGENT_DIR!
    writeExpert('arch', '架构师')
    writeExpert('dev', '实现者')
    const created = await call('team_create', {
      name: '降级队',
      members: ['e:arch', 'e:dev'],
      strategy: 'sequential',
    })
    const oldPath = process.env.PATH
    process.env.PATH = `${installFakePi(base, planResponseLine('让我想想这个任务怎么分。'))}${path.delimiter}${oldPath ?? ''}`
    try {
      await call('team_dispatch', { team_id: created.details.id, task: '做个东西' })
      const log = path.join(base, '.pi', 'teams', `${created.details.id}.jsonl`)
      const text = await waitRunEnd(log)
      expect(text).toContain('"type":"plan"')
      expect(text).toContain('"degraded":true')
      const starts = text
        .split('\n')
        .filter((l) => l.includes('"member_start"'))
        .map((l) => JSON.parse(l))
      expect(starts.every((e) => e.sub_task === undefined)).toBe(true)
    } finally {
      process.env.PATH = oldPath
    }
  })

  it('单成员团队不拆解：plan 事件标 skipped，不起规划子进程', async () => {
    const base = process.env.PI_CODING_AGENT_DIR!
    writeExpert('solo', '独行侠')
    const created = await call('team_create', { name: '单军队', members: ['e:solo'] })
    const oldPath = process.env.PATH
    process.env.PATH = `${installFakePi(base, planResponseLine([{ member: 'e:solo', sub_task: '不该被读到' }]))}${path.delimiter}${oldPath ?? ''}`
    try {
      await call('team_dispatch', { team_id: created.details.id, task: '小事' })
      const log = path.join(base, '.pi', 'teams', `${created.details.id}.jsonl`)
      const text = await waitRunEnd(log)
      expect(text).toContain('"skipped":true')
      expect(text).not.toContain('"items"')
    } finally {
      process.env.PATH = oldPath
    }
  })
})

/**
 * Pi json 模式解析：信封形状以 pi 0.87.1 的 docs/json.md 为准。
 * 回归 2026-11-22 生产事故——delta 嵌套在 assistantMessageEvent 里，
 * 扁平 `ev.delta` 全部 miss，成员烧了 45k token 被判「无输出」，
 * stop 策略中断全队。
 */
describe('parseMemberOutput · pi json 事件流', () => {
  it('嵌套 text_delta 累加，text_end 权威替换，message_end 定稿收编', () => {
    const stream = [
      '{"type":"session","version":3,"id":"x","timestamp":"t","cwd":"/p"}',
      '{"type":"agent_start"}',
      '{"type":"message_start","message":{"role":"assistant","content":[],"stopReason":"pending"}}',
      '{"type":"message_update","usage":{"totalTokens":101},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello "}}',
      '{"type":"message_update","usage":{"totalTokens":202},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"wor"}}',
      // text_end 带整块权威 content：替换累计的 delta，不能拼接。
      '{"type":"message_update","usage":{"totalTokens":202},"assistantMessageEvent":{"type":"text_end","contentIndex":0,"content":"Hello world!"}}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hello world!"}],"stopReason":"stop","usage":{"totalTokens":202}}}',
      '{"type":"agent_end","messages":[],"willRetry":false}',
    ].join('\n')
    const parsed = parseMemberOutput(stream)
    expect(parsed.text).toBe('Hello world!')
    expect(parsed.tokens).toBe(202)
    expect(parsed.error).toBeUndefined()
  })

  it('多文本块按 contentIndex 排序拼接，thinking/toolcall 不污染正文', () => {
    const stream = [
      '{"type":"message_update","usage":{"totalTokens":50},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"thinking":"内部推理"}}',
      '{"type":"message_update","usage":{"totalTokens":50},"assistantMessageEvent":{"type":"text_delta","contentIndex":2,"delta":"第二段"}}',
      '{"type":"message_update","usage":{"totalTokens":50},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"第一段"}}',
      '{"type":"message_update","usage":{"totalTokens":50},"assistantMessageEvent":{"type":"toolcall_delta","contentIndex":1,"delta":"{\\"command\\""}}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"内部推理"},{"type":"toolCall","id":"c1","name":"bash","arguments":{}},{"type":"text","text":"第一段"},{"type":"text","text":"第二段"}],"stopReason":"toolUse","usage":{"totalTokens":50}}}',
    ].join('\n')
    const parsed = parseMemberOutput(stream)
    expect(parsed.text).toBe('第一段第二段')
    expect(parsed.tokens).toBe(50)
  })

  it('取消场景：无 message_end 时流式缓冲就是 partial 正文', () => {
    const stream = [
      '{"type":"message_update","usage":{"totalTokens":300},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"已经写了一半"}}',
      '{"type":"message_update","usage":{"totalTokens":300},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"的报告"}}',
    ].join('\n')
    const parsed = parseMemberOutput(stream)
    expect(parsed.text).toBe('已经写了一半的报告')
    expect(parsed.tokens).toBe(300)
  })

  it('错误轮（429）：退出码 0 也要透出 errorMessage，不再误报「无输出」', () => {
    const stream = [
      '{"type":"message_update","usage":{"totalTokens":45191},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"\\n\\n"}}',
      '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"OpenAI API error (429): rate limit","usage":{"totalTokens":0}}}',
    ].join('\n')
    const parsed = parseMemberOutput(stream)
    expect(parsed.error).toContain('429')
    // 占位换行不算正文：text 空 + error 有值 → 调度侧报真因。
    expect(parsed.text).toBe('')
    expect(parsed.tokens).toBe(45191)
  })

  it('user 消息的 message_end 不收编正文，只认 assistant', () => {
    const stream = [
      '{"type":"message_start","message":{"role":"user","content":"任务提示词"}}',
      '{"type":"message_end","message":{"role":"user","content":"任务提示词"}}',
      '{"type":"message_update","usage":{"totalTokens":10},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"真答复"}}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"真答复"}],"stopReason":"stop","usage":{"totalTokens":10}}}',
    ].join('\n')
    const parsed = parseMemberOutput(stream)
    expect(parsed.text).toBe('真答复')
  })

  it('非 JSON 行原样返回（老版本纯文本回落）', () => {
    const parsed = parseMemberOutput('pure text\nsecond line\n')
    expect(parsed.text).toBe('pure text\nsecond line')
    expect(parsed.tokens).toBe(0)
  })
})
