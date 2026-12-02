import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { projectConfigSchema, type ProjectConfig } from './project.ts'
import { retiredSourceKeys, usesLegacyShape } from './source.ts'
import { skillAgentConfigSchema, type SkillAgentConfig } from './skill.ts'

export const expandHome = (p: string): string =>
  p.startsWith('~/') ? join(homedir(), p.slice(2)) : p

const exists = async (p: string): Promise<boolean> => {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

export const hashContent = (...parts: string[]): string =>
  createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16)

export type LoadedProject = {
  root: string
  configPath: string
  config: ProjectConfig
  /** Hash of the raw config text — what worker.versionHash is derived from. */
  configHash: string
  /**
   * Sources still written as a top-level `team:` beside a `filter:` block.
   *
   * Computed off the raw yaml, because by the time the schema has run they are
   * indistinguishable: `sourceSchema` lifts the old shape into `conditions` so that an
   * un-migrated source keeps polling rather than becoming a row `pollSources` silently
   * skips. The translation is the right default and it is also why nobody would ever
   * find out — so the names come back here, and `ogun project sync` says them at the one
   * moment somebody is looking at this file.
   */
  legacySources: string[]
  /**
   * Keys a source still writes that this build no longer reads, as `<source>: <sentence>`.
   *
   * Computed off the raw yaml for the same reason `legacySources` is, and it is the same
   * kindness with the same cost: `sourceSchema` strips a retired key so the source keeps
   * polling, which means nothing would ever tell anybody the line is dead. See
   * `retiredSourceKeys`.
   */
  retiredSourceKeys: string[]
}

/** Reads .ogun/config.yaml fresh. Config is never cached: an edit takes effect on the
 *  next trigger tick with no restart (§4.2). */
export async function loadProjectConfig(root: string): Promise<LoadedProject> {
  const configPath = join(root, '.ogun', 'config.yaml')
  const text = await readFile(configPath, 'utf8')
  const raw = parseYaml(text) as { sources?: Record<string, unknown> } | null
  const config = projectConfigSchema.parse(raw)
  const legacySources = Object.entries(raw?.sources ?? {})
    .filter(([, source]) => usesLegacyShape(source))
    .map(([name]) => name)
  const retired = Object.entries(raw?.sources ?? {}).flatMap(([name, source]) =>
    retiredSourceKeys(source).map((message) => `${name}: ${message}`),
  )
  return {
    root,
    configPath,
    config,
    configHash: hashContent(text),
    legacySources,
    retiredSourceKeys: retired,
  }
}

/**
 * Where a skill came from, in increasing precedence.
 *
 *   builtin — ships with Ogun. Universal disciplines, available in every repo.
 *   machine — ~/.ogun/skills on this box. Yours, and does not travel to another runner.
 *   project — in the repo being reviewed. Most skills are this: what "security review"
 *             means is a property of the codebase, not of the tool.
 */
/**
 * One hash over a whole skill set, order-independent.
 *
 * Written when a project is indexed and recomputed when checking for drift, so it has to
 * be the same function in both places — two implementations of "what did we index" is
 * how the check ends up disagreeing with the thing it checks.
 */
export const hashSkillSet = (skills: Array<{ name: string; versionHash: string }>): string =>
  hashContent(
    ...[...skills].sort((a, b) => a.name.localeCompare(b.name)).map((s) => `${s.name}:${s.versionHash}`),
  )

export type SkillOrigin = 'builtin' | 'machine' | 'project'

export type DiscoveredSkill = {
  name: string
  /** Absolute on this machine. Only the repo-relative form is ever persisted. */
  dir: string
  /** Relative to the project root when the skill lives in the repo. */
  sourcePath: string
  origin: SkillOrigin
  versionHash: string
  agentConfig: SkillAgentConfig
  frontmatter: { name?: string; description?: string }
  /** The SKILL.md text. Shipped to the control plane so a UI can show it. */
  body: string
  /** Files under references/, repo-relative. Where a shared procedure lives (§4.8). */
  referencePaths: string[]
}

/**
 * Discovery order, increasing precedence (§4.8):
 *
 *   builtin   ships with Ogun — universal disciplines
 *   machine   ~/.ogun/skills/
 *   project   <repo>/.agents/skills/, .claude/skills/, .codex/skills/
 *
 * A later directory wins on name collision, so a repo can specialise a built-in skill
 * by defining its own with the same name. `.agents/skills/` is where `ogun skill new`
 * writes; the other two are what an interactive Claude or Codex session picks up, and
 * are read so a repo that already has skills does not have to move them.
 */
export async function discoverSkills(
  projectRoot: string,
  builtinRoots: string[] = [],
): Promise<DiscoveredSkill[]> {
  const sources: Array<{ dir: string; origin: SkillOrigin; base: string }> = [
    // Increasing precedence. A repo may override a built-in of the same name, which is
    // the point: `security-review` means something different in a payments service than
    // in a static site, and the repo is where that difference belongs.
    ...builtinRoots.map((dir) => ({ dir, origin: 'builtin' as const, base: dir })),
    { dir: expandHome('~/.ogun/skills'), origin: 'machine' as const, base: expandHome('~/.ogun/skills') },
    { dir: join(projectRoot, '.agents', 'skills'), origin: 'project' as const, base: projectRoot },
    { dir: join(projectRoot, '.claude', 'skills'), origin: 'project' as const, base: projectRoot },
    { dir: join(projectRoot, '.codex', 'skills'), origin: 'project' as const, base: projectRoot },
  ]

  const byName = new Map<string, DiscoveredSkill>()
  for (const source of sources) {
    if (!(await exists(source.dir))) continue
    for (const entry of await readdir(source.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(source.dir, entry.name)
      const skillMd = join(dir, 'SKILL.md')
      if (!(await exists(skillMd))) continue

      const md = await readFile(skillMd, 'utf8')
      const agentConfig = await readAgentConfig(dir)
      // Repo-relative for a project skill; absolute otherwise, since a builtin or a
      // machine-local skill has no repo to be relative to.
      const sourcePath = source.origin === 'project' ? dir.slice(source.base.length + 1) : dir
      const references = await listReferences(dir, sourcePath)
      byName.set(entry.name, {
        name: entry.name,
        dir,
        sourcePath,
        origin: source.origin,
        versionHash: hashContent(md, JSON.stringify(agentConfig), references.join(',')),
        agentConfig,
        frontmatter: parseFrontmatter(md),
        body: md,
        referencePaths: references,
      })
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Only one level deep — a skill's references are a flat set of documents, and walking
 *  arbitrarily deep would sweep up whatever else someone parked in the directory. */
async function listReferences(skillDir: string, sourcePath: string): Promise<string[]> {
  const dir = join(skillDir, 'references')
  if (!(await exists(dir))) return []
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((e) => e.isFile())
    .map((e) => `${sourcePath}/references/${e.name}`)
    .sort()
}

async function readAgentConfig(skillDir: string): Promise<SkillAgentConfig> {
  const agentsDir = join(skillDir, 'agents')
  if (await exists(agentsDir)) {
    const files = (await readdir(agentsDir)).filter(
      (f) => f.endsWith('.yaml') || f.endsWith('.yml'),
    )
    // ogun.yaml wins if present, otherwise first alphabetically — matches how other
    // tools keep one file per consuming agent in the same directory.
    const pick = files.find((f) => f.startsWith('ogun.')) ?? files.sort()[0]
    if (pick) {
      const text = await readFile(join(agentsDir, pick), 'utf8')
      return skillAgentConfigSchema.parse(parseYaml(text) ?? {})
    }
  }
  return skillAgentConfigSchema.parse({})
}

/** Minimal frontmatter reader — a full YAML parse of arbitrary SKILL.md frontmatter
 *  would fail on the ones that put unquoted colons in a description. */
function parseFrontmatter(md: string): { name?: string; description?: string } {
  if (!md.startsWith('---')) return {}
  const end = md.indexOf('\n---', 3)
  if (end === -1) return {}
  const out: { name?: string; description?: string } = {}
  for (const line of md.slice(4, end).split('\n')) {
    const m = /^(name|description):\s*(.*)$/.exec(line)
    if (!m) continue
    const value = (m[2] ?? '').trim().replace(/^['"]|['"]$/g, '')
    if (m[1] === 'name') out.name = value
    else out.description = value
  }
  return out
}
