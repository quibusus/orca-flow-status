import { homedir } from 'node:os'
import { resolve } from 'node:path'

// Turns the lines of a Claude Code session file into the few events the flow needs. No I/O.

/** `dir`: where it ran; null when the line does not say, as after `cd $DIR`. */
export type ShellCommand = { text: string; dir: string | null }

export type FlowEvent = { at: number; branch: string } & (
  /** `text` is empty when it asks for nothing, as `yes` or `/compact` do. */
  | { kind: 'prompt'; text: string; state: 'pending' | 'answered' | 'stopped' }
  | { kind: 'skill'; name: string; callId?: string }
  | { kind: 'command'; commands: ShellCommand[]; callId?: string }
  | { kind: 'agent'; type: string; callId?: string }
  /** The session created a pull request; `repo` is `owner/name`. */
  | { kind: 'pr'; repo: string; url: string }
  | { kind: 'plan'; plan: string; wrote: boolean }
  | { kind: 'task'; plan: string | null; task: string; state: 'started' | 'done'; callId?: string }
)

export type Session = {
  events: FlowEvent[]
  /** Tool calls that failed or were refused: they prove nothing. */
  failed: Set<string>
  /** Tool calls that have answered. */
  answered: Set<string>
  branches: Set<string>
  lastAt: number
  /** The agent is in the middle of a turn, as far as the file says. */
  open: boolean
  /** The plan the session last touched; its task events belong to it. */
  plan: string | null
  openWork: { at: number; branch: string; items: string[] } | null
  /**
   * Skills typed as `/code-review` that Claude Code runs itself, by call id: when the result came,
   * null while there is none. No tool call shows them.
   */
  typed: Map<string, number | null>
  /** Calls that create a pull request and have not answered. */
  creating: Set<string>
  /** Of those typed, the ones running in the background, by the id of their agent. */
  background: Map<string, string>
}

export function newSession(): Session {
  return {
    events: [],
    failed: new Set(),
    answered: new Set(),
    branches: new Set(),
    lastAt: 0,
    open: false,
    plan: null,
    openWork: null,
    typed: new Map(),
    creating: new Set(),
    background: new Map()
  }
}

const MAX_TITLE = 140
const clip = (text: string): string => (text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1).trimEnd()}\u2026` : text)

/** Words that only agree with what the agent proposed. */
const AGREES = /\b(?:yes|yeah|yep|ok|okay|sure|no|go|ahead|approved?|proceed|continue|good|all|aha|thanks?|thank|you|please|do|it|done|we.re|great|perfect|nice)\b/gi

/** One line that names a request; empty for an answer such as `yes` or `1a, 2 ok`. */
export function requestTitle(prompt: string): string {
  const text = prompt
    .replace(/<\/?pasted_content[^>]*>|\[Image #\d+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[\s#]+/, '')
    .replace(/^(?:yes|yeah|ok|okay)[,.]\s+/i, '')
    .trim()
  if (/^\/(?:compact|clear)\b/.test(text)) return ''
  return /\p{L}{2,}/u.test(text.replace(AGREES, '')) ? clip(text) : ''
}

const OPEN_HEADING = /^[\W\d]*(?:still (?:open|to do|needed|left)|left to do|open items|remaining (?:work|steps|tasks))\b/i
const MAX_OPEN = 10

/** The items under a heading such as "Still open"; null when the text has no such list. */
export function openItems(text: string): string[] | null {
  let items: string[] | null = null
  let reading = false
  for (const line of text.split('\n')) {
    const item = /^ ?(?:\d+[.)]|[-*])\s+(.+)/.exec(line)?.[1]
    if (reading && item) items?.push(firstSentence(item))
    else if (OPEN_HEADING.test(line) && line.length < 120) {
      items = []
      reading = true
    } else if (line.trim() && !/^\s/.test(line)) reading = false
  }
  return items?.length ? items.slice(0, MAX_OPEN) : null
}

function firstSentence(markdown: string): string {
  const text = markdown.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '').trim()
  return clip(/^.{15,}?[.?!](?=\s+\p{Lu})/u.exec(text)?.[0].replace(/\.$/, '') ?? text.replace(/\.$/, ''))
}

/** Every request so far that waits for an answer got one, or never will. */
function settle(session: Session, state: 'answered' | 'stopped'): void {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events[i]
    if (event.kind !== 'prompt') continue
    if (event.state !== 'pending') return
    event.state = state
  }
}

/** A plan, named by its path from the root of its repository: `docs/plans/x.md`. */
const PLAN = /\bdocs\/(?:[\w-]+\/)*plans\/[\w./-]+\.md/g
/** Changes files in place, as scripts that tick a plan do. */
const REWRITES = /\bsed -i|\bperl -\w*i|\.write_text\(|open\([^)]*,\s*["']w|writeFile/
/** `git commit -m "MQTT Task 10: ..."`: the word in front tells which plan, when there are several. */
const COMMIT = /\bgit\b[^\n]*?\bcommit\b[^\n]*?\s-\w*m\s*["'](?:([\w-]+) )?Task (\d+(?:\.\d+)?)\b/g
const TASK_SCRIPT = /task-(start|done|brief)["']?\s+(?:-C\s+\S+\s+)?\S+\s+["']?(\d+(?:\.\d+)?)/g
/** Ledger lines as the superpowers execution skills write them. */
const LEDGER = /\bTask (\d+(?:\.\d+)?): (complete|dispatched|implement|review|fix round|re-review|started|in progress)/gi
const LEDGER_DIR = /\.superpowers\/sdd\/([\w.-]+)/
const planSlug = (plan: string): string => plan.replace(/^.*\//, '').replace(/\.md$/, '')
/** The whole prompt is a command; `/meili/ works now` is not one. */
const TYPED = /^\s*\/([a-z][\w-]*(?::[\w-]+)?)(?=\s|$)/i
const SLASH = /<command-name>\/?([^<\s]+)<\/command-name>/

/** The commands in a shell line, without heredoc bodies or `FOO=bar` in front. */
export function shellCommands(command: string, cwd: string | null = null): ShellCommand[] {
  let dir = cwd
  const bare = command.replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|\)|$)/g, '$3')
  const found: ShellCommand[] = []
  // `(cd core; x)` moves only what is inside the brackets.
  const outer: (string | null)[] = []
  for (const part of bare.split(/&&|\|\||[;|\n]|(?<![>&])&(?![>&\d])/)) {
    let text = part.trim()
    for (; /^[({]\s*/.test(text); text = text.replace(/^[({]\s*/, '')) if (text[0] === '(') outer.push(dir)
    const opened = text.split('(').length
    const closes = Math.min(Math.max(text.split(')').length - opened, 0), outer.length)
    if (closes) text = text.replace(/[\s)]+$/, '')
    text = text.replace(/^(?:\w+=(?!["']?\$\()\S*\s+)+/, '').slice(0, 200)
    const cd = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(text)
    if (cd) dir = changeDir(dir, cd[1] ?? cd[2] ?? cd[3])
    if (text) found.push({ text, dir })
    for (let i = 0; i < closes; i++) dir = outer.pop() ?? null
  }
  return found
}

function changeDir(from: string | null, to: string): string | null {
  if (/[$`]/.test(to) || to === '-') return null
  const target = to.replace(/^~(?=\/|$)/, homedir())
  if (target.startsWith('/')) return resolve(target)
  return from === null ? null : resolve(from, target)
}

type Block = {
  type?: string
  text?: string
  id?: string
  name?: string
  input?: Record<string, unknown>
  tool_use_id?: string
  is_error?: boolean
  content?: string | Block[]
}
type Line = {
  type?: string
  subtype?: string
  content?: string
  timestamp?: string
  gitBranch?: string
  cwd?: string
  isMeta?: boolean
  isSidechain?: boolean
  isCompactSummary?: boolean
  isApiErrorMessage?: boolean
  attachment?: { type?: string; prompt?: string | Block[]; commandMode?: string; origin?: { kind?: string } | null }
  origin?: { kind?: string } | null
  message?: { content?: string | Block[]; stop_reason?: string | null }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const textOf = (content: string | Block[] | undefined): string =>
  typeof content === 'string' ? content : (content ?? []).map((b) => str(b?.text)).join('\n')

export function addLine(session: Session, text: string): void {
  // Most of a session file is neither: skip the cost of parsing it.
  if (!/"type":"(?:user|assistant|queued_command)"|"subtype":"local_command"/.test(text)) return
  let line: Line
  try {
    line = JSON.parse(text) as Line
  } catch {
    return
  }
  if (!line || line.isSidechain) return
  const at = Date.parse(line.timestamp ?? '')
  if (!Number.isFinite(at)) return
  const branch = line.gitBranch ?? ''
  if (line.type === 'attachment') {
    // What the person typed while the agent was working.
    const { type, prompt, commandMode, origin } = line.attachment ?? {}
    if (type === 'queued_command' && commandMode === 'prompt' && (!origin?.kind || origin.kind === 'human')) {
      session.events.push({ kind: 'prompt', text: requestTitle(textOf(prompt)), state: 'pending', at, branch })
    }
    return
  }
  if (line.type === 'system' && line.subtype === 'local_command') {
    session.lastAt = Math.max(session.lastAt, at)
    endTyped(session, str(line.content), at)
    return
  }
  if (line.type !== 'user' && line.type !== 'assistant') return
  if (branch) session.branches.add(branch)
  session.lastAt = Math.max(session.lastAt, at)
  const content = line.message?.content
  if (line.type === 'user') addUser(session, line, content, at, branch)
  else {
    // The agent itself took up what was typed: it is a turn like any other.
    const typed = waiting(session)
    if (typed) session.typed.delete(typed)
    const stop = line.message?.stop_reason
    session.open = stop !== 'end_turn' && stop !== 'stop_sequence'
    if (!session.open) {
      settle(session, line.isApiErrorMessage ? 'stopped' : 'answered')
      const items = openItems(textOf(content))
      if (items) session.openWork = { at, branch, items }
    }
    if (Array.isArray(content)) {
      for (const block of content) if (block?.type === 'tool_use') addToolCall(session, block, at, branch, line.cwd ?? null)
    }
  }
}

/** The typed command that has no result yet and is not in the background. */
function waiting(session: Session): string | undefined {
  const background = new Set(session.background.values())
  return [...session.typed].findLast(([id, end]) => end === null && !background.has(id))?.[0]
}

const FAILED = /^\s*(?:error|failed|cancell?ed|interrupted|unknown)\b/i

function endTyped(session: Session, output: string, at: number): void {
  const typed = waiting(session)
  if (!typed) return
  const agent = /<forked-skill-launch>\{"agentId":"([\w-]+)"/.exec(output)?.[1]
  session.open = false
  settle(session, 'answered')
  if (agent) {
    session.background.set(agent, typed)
    return
  }
  const result = output.replace(/<\/?local-command-std(?:out|err)>/g, '')
  session.typed.set(typed, at)
  if (!result.trim() || FAILED.test(result)) session.failed.add(typed)
}

function endBackground(session: Session, notification: string, at: number): void {
  const typed = session.background.get(/<task-id>([^<]+)<\/task-id>/.exec(notification)?.[1] ?? '')
  const status = /<status>([^<]+)<\/status>/.exec(notification)?.[1]
  if (!typed || !status || session.typed.get(typed) !== null) return
  session.typed.set(typed, at)
  if (status !== 'completed') session.failed.add(typed)
}

/** `gh pr create` prints the address on a line of its own; a script may print it in a sentence. */
function createdPull(output: string): string | null {
  const alone = output.match(/^https:\/\/\S+\/pull\/\d+$/gm)
  if (alone) return alone[alone.length - 1]
  const all = new Set(output.match(/https:\/\/[\w./-]+\/pull\/\d+/g))
  return all.size === 1 ? [...all][0] : null
}

function addUser(session: Session, line: Line, content: string | Block[] | undefined, at: number, branch: string): void {
  if (Array.isArray(content)) {
    let results = false
    for (const block of content) {
      if (block?.type !== 'tool_result' || !block.tool_use_id) continue
      results = true
      session.answered.add(block.tool_use_id)
      if (block.is_error) session.failed.add(block.tool_use_id)
      else if (session.creating.has(block.tool_use_id)) {
        const url = createdPull(textOf(block.content))
        if (url) session.events.push({ kind: 'pr', repo: url.split('/').slice(3, 5).join('/'), url, at, branch })
      }
      session.creating.delete(block.tool_use_id)
    }
    if (results) {
      session.open = true
      return
    }
  }
  // A summary of the conversation so far is not the person speaking.
  if (line.isMeta || line.isCompactSummary) return
  const text = textOf(content)
  if (text.startsWith('<task-notification')) endBackground(session, text, at)
  if (text.startsWith('[Request interrupted')) {
    const typed = waiting(session)
    if (typed) session.failed.add(typed)
    session.open = false
    settle(session, 'stopped')
    return
  }
  const slash = text.startsWith('<command-') ? SLASH.exec(text) : null
  if (text.startsWith('<local-command')) {
    // Claude Code answered `/compact` or `/model` itself: nothing was asked of the agent.
    const last = session.events.findLast((e) => e.kind === 'prompt')
    if (last?.kind === 'prompt' && (!last.text || last.text.startsWith('/')) && last.state === 'pending') {
      last.text = ''
      last.state = 'answered'
    }
    return
  }
  const fromPerson = !line.origin?.kind || line.origin.kind === 'human'
  if (fromPerson && !text.startsWith('<task-notification')) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? ''
    const title = slash ? requestTitle(`/${slash[1]} ${args}`) : requestTitle(text)
    session.events.push({ kind: 'prompt', text: title, state: 'pending', at, branch })
    const name = slash ? undefined : TYPED.exec(text)?.[1]
    if (name) {
      const callId = `typed-${session.events.length}`
      session.typed.set(callId, null)
      session.events.push({ kind: 'skill', name, callId, at, branch })
    }
  }
  if (slash) {
    session.events.push({ kind: 'skill', name: slash[1], at, branch })
    // `/model` and the like never get an answer; the next line says whether a turn began.
    return
  }
  session.open = true
}

function addToolCall(session: Session, block: Block, at: number, branch: string, cwd: string | null): void {
  const input = block.input ?? {}
  const callId = block.id
  const base = { at, branch, callId }
  if (block.name === 'Skill') {
    session.events.push({ kind: 'skill', name: str(input.skill), ...base })
    return
  }
  if (block.name === 'Agent' || block.name === 'Task') {
    const described = /^(?:Implement|Execute|Build)\b.*?\bTask (\d+(?:\.\d+)?)\b/i.exec(str(input.description))
    session.events.push({ kind: 'agent', type: str(input.subagent_type), ...base })
    if (described) {
      session.events.push({ kind: 'task', plan: session.plan, task: described[1], state: 'started', ...base })
    }
    return
  }
  const path = str(input.file_path)
  const command = block.name === 'Bash' ? str(input.command) : ''
  if (!path && !command) return
  for (const match of (path || command).matchAll(PLAN)) {
    const plan = match[0]
    session.plan = plan
    const wrote = path
      ? block.name !== 'Read'
      : REWRITES.test(command) || />\s*["']?\S*$/.test(command.slice(0, match.index))
    session.events.push({ kind: 'plan', plan, wrote, at, branch })
  }
  if (command) {
    const commands = shellCommands(command, cwd)
    session.events.push({ kind: 'command', commands, ...base })
    if (callId && commands.some(({ text }) => /^(?:\w+=)?["']?(?:\$\()?\s*gh pr create\b/.test(text))) session.creating.add(callId)
    for (const [, verb, task] of command.matchAll(TASK_SCRIPT)) {
      const state = verb === 'done' ? 'done' : 'started'
      session.events.push({ kind: 'task', plan: session.plan, task, state, ...base })
    }
    for (const [, word, task] of command.matchAll(COMMIT)) {
      const named = word?.toLowerCase()
      const own = named
        ? session.events.findLast((e) => e.kind === 'plan' && planSlug(e.plan).toLowerCase().split('-').includes(named))
        : undefined
      const plan = own?.kind === 'plan' ? own.plan : session.plan
      session.events.push({ kind: 'task', plan, task, state: 'started', ...base })
    }
  }
  const writesLedger =
    (command && /progress/.test(command) && />|\btee\b|\bsed\b/.test(command)) ||
    (path.endsWith('progress.md') && block.name !== 'Read')
  if (writesLedger) {
    // The folder of a ledger is named after its plan: surer than the plan last mentioned.
    const folder = LEDGER_DIR.exec(path || command)?.[1]
    const owner = session.events.findLast((e) => e.kind === 'plan' && planSlug(e.plan) === folder)
    if (owner?.kind === 'plan') session.plan = owner.plan
    const written = command || str(input.content) || str(input.new_string)
    for (const entry of ledgerEntries(written)) {
      // No callId: a later command in the same line may fail after the ledger was written.
      session.events.push({ kind: 'task', plan: session.plan, ...entry, at, branch })
    }
  }
}

export function ledgerEntries(text: string): { task: string; state: 'started' | 'done' }[] {
  return [...text.matchAll(LEDGER)].map(([, task, word]) => ({
    task,
    state: word.toLowerCase() === 'complete' ? ('done' as const) : ('started' as const)
  }))
}
