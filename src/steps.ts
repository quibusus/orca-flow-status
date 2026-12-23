// The steps file a repository keeps at its root. No I/O. The file comes from the repository, so
// it is only ever data: nothing in it is run.

export const STEPS_FILE = '.orca-flow.json'
const MAX_STEPS = 30
const MAX_NAME = 80

export type StepDef = {
  name: string
  /** Skill or slash command names; `code-review` also matches `plugin:code-review`. */
  skills: string[]
  /** Starts of shell commands, such as `gh pr create`. */
  commands: string[]
  /** Subagent types, such as `react-reviewer`. */
  agents: string[]
  recheckAfterChanges: boolean
}

export type StepsFile = { steps: StepDef[] }

const KEYS = ['name', 'skills', 'commands', 'agents', 'recheckAfterChanges']

export function isManual(step: StepDef): boolean {
  return step.skills.length + step.commands.length + step.agents.length === 0
}

function strings(value: unknown, where: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new Error(`${where} must be a list of non-empty strings`)
  }
  return value.map((v: string) => v.trim())
}

/** Throws an Error whose message tells the person what to fix. */
export function parseSteps(text: string): StepsFile {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`not valid JSON (${(error as Error).message})`)
  }
  const list = (raw as { steps?: unknown } | null)?.steps
  if (!Array.isArray(list)) throw new Error('needs a "steps" list')
  if (list.length > MAX_STEPS) throw new Error(`at most ${MAX_STEPS} steps`)
  const names = new Set<string>()
  const steps = list.map((item: unknown, i): StepDef => {
    const where = `step ${i + 1}`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`${where} must be an object`)
    }
    const step = item as Record<string, unknown>
    // A typo such as "skill" would otherwise turn a detected step into a manual one.
    const unknown = Object.keys(step).find((key) => !KEYS.includes(key))
    if (unknown) throw new Error(`${where} has an unknown field "${unknown}"`)
    const name = typeof step.name === 'string' ? step.name.trim() : ''
    if (!name || name.length > MAX_NAME) throw new Error(`${where} needs a "name" of 1 to ${MAX_NAME} characters`)
    if (names.has(name)) throw new Error(`two steps are called "${name}"`)
    names.add(name)
    if (step.recheckAfterChanges !== undefined && typeof step.recheckAfterChanges !== 'boolean') {
      throw new Error(`${where}: "recheckAfterChanges" must be true or false`)
    }
    return {
      name,
      skills: strings(step.skills, `${where}: "skills"`),
      commands: strings(step.commands, `${where}: "commands"`),
      agents: strings(step.agents, `${where}: "agents"`),
      recheckAfterChanges: step.recheckAfterChanges === true
    }
  })
  return { steps }
}
