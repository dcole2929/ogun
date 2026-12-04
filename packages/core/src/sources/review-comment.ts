import { SEVERITIES, type Citation, type FindingsDocument, type RawFinding } from '../findings.ts'
import { REVIEW_MARKER } from './change-request.ts'

/**
 * A review, as the comment that goes on the pull request.
 *
 * ### Why this renders a findings document rather than accepting prose
 *
 * The obvious shape is "let the agent write the comment" — it is a reviewer, prose is what
 * it produces, and markdown is what GitHub wants. It is the wrong shape for the reason
 * §4.10 gives about every other reviewer in this fleet: the CLI owns the format, the skill
 * never free-hands it, and what the agent writes goes through `ogun findings write`. The
 * consequences of reusing that here are the whole argument:
 *
 *  - **One rubric, not two.** `skills/adversarial-review` already defines what a finding
 *    is, what severity means, and that every finding cites a real path and line. A pull
 *    request reviewer writing free prose would be a second rubric, drifting, and the
 *    severity words would stop meaning the same thing in the two places a person compares
 *    them.
 *  - **The grounding check still applies.** A citation that does not exist in the tree
 *    fails the host-side check and the run's findings are discarded — so a reviewer that
 *    invented a line number cannot post a comment about it.
 *  - **The review is in the database as well as on GitHub.** The same document reaches the
 *    inbox, the coverage ledger and the run page. A comment is an *output*; the findings
 *    are the *record*, and ADR-0004's line runs between them.
 *  - **The footer cannot be forgotten.** The bound's last word (see below) is rendered
 *    here, deterministically. An agent asked to remember to mention that it is out of
 *    rounds will sometimes not, and the one sentence that stops a reviewer looking broken
 *    is not a sentence to leave to a model.
 *
 * Pure, and in core, so the whole of what a reviewer says on a pull request can be
 * asserted in a unit test with no GitHub, no credential and no runner.
 */

/**
 * A `@` that GitHub will not turn into a notification.
 *
 * `@types/node` in a finding body is ordinary in a TypeScript project and would ping
 * whoever owns the `types` account. The body is agent prose about somebody else's code, so
 * it is exactly the text most likely to contain one.
 *
 * A zero-width space after the `@`, rather than wrapping the token in backticks. Backticks
 * were the first attempt and they are wrong twice over: `@types/node` is usually *already*
 * inside a code span in a well-written finding, and wrapping it again closes that span and
 * mangles the line; and a mention inside a fenced block is already inert, so the backtick
 * version has to know whether it is inside one, which means parsing markdown.
 *
 * The rendered line looks identical. Nothing else is escaped: a comment is not a pull
 * request body, so `Closes #12` in one does not close anything, and `#12` linking to issue
 * 12 is a convenience rather than a hazard.
 */
const defuseMentions = (text: string): string => text.replace(/@(?=[A-Za-z0-9])/g, '@​')

/**
 * Control characters out, for the reason `publish.ts`'s `clean` gives: a runtime's output
 * reaches a document more often than you would think, and ANSI escapes render as rubbish
 * in a browser. Newlines survive, because a finding body is paragraphs.
 */
const clean = (raw: string): string =>
  defuseMentions(raw.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ''))

/** `path:42`, or `path:42-57`, or just `path`. What a reader clicks on. */
const citation = (c: Citation): string => {
  const span = c.line === undefined ? '' : c.endLine === undefined ? `:${c.line}` : `:${c.line}-${c.endLine}`
  return `\`${clean(c.path)}${span}\``
}

/**
 * Worst first, and by severity rather than in the order the agent wrote them.
 *
 * A reviewer that found one `critical` among six `info`s has said one thing, and a reader
 * who has to scroll to find it has been handed the same problem the adversarial-review
 * skill calls flooding the inbox. `SEVERITIES` is already ordered, so this reuses that
 * order instead of restating it — the two must not be able to disagree about whether
 * `high` outranks `medium`.
 */
const bySeverity = (a: RawFinding, b: RawFinding): number =>
  SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)

/** `2 high, 1 low` — the line somebody reads instead of the whole comment. */
const tally = (findings: RawFinding[]): string =>
  SEVERITIES.filter((s) => findings.some((f) => f.severity === s))
    .map((s) => `${findings.filter((f) => f.severity === s).length} ${s}`)
    .join(', ')

export function reviewComment(input: {
  /** What the agent wrote, already through the schema. */
  document: FindingsDocument
  /** Which round this is, 1-based. */
  round: number
  /** The bound. */
  max: number
  /**
   * The worker that produced this, so a person reading the thread knows which of their
   * reviewers is talking. Three reviewers on one pull request is a configuration somebody
   * will write, and "Ogun said" is not enough to tell them apart.
   */
  workerName: string
  /** For the footer, so a review can be traced back to the run that wrote it. */
  runId: string
  /**
   * Which model read the diff, and on which harness.
   *
   * In the footer because it is the weight of the opinion above it. "An agent found
   * nothing" and "opus found nothing" are different evidence, and the whole point of the
   * arrangement — a cheap model writing, a strong one reviewing — is invisible on the
   * thread unless the thread says so. A reader deciding whether to act on a review of
   * their own code is weighing exactly this.
   *
   * It matters more here than on the pull request body, because a review is the comment
   * another *model* may act on: a revision reading this is reading an instruction, and
   * the authority behind it is a fact about the author, not the prose.
   *
   * Optional for `bodyFor`'s reason: a run whose model resolved to nothing is real, and
   * no line is honest where a guess would not be.
   */
  model?: string
  runtime?: string
}): string {
  const findings = [...input.document.findings].sort(bySeverity)
  const notes = input.document.notes?.trim()

  /**
   * **The bound's last word, and it is attached to the last review rather than posted on
   * its own.**
   *
   * The question the design has to answer is whether a reviewer that has run out of rounds
   * says so or goes quiet, and "go quiet" is not acceptable — a reviewer that stops without
   * a word is indistinguishable from a reviewer whose credential expired, and the whole
   * reason this is a worker rather than a lens is that its failures are supposed to be
   * visible.
   *
   * But a separate "I am going quiet now" comment is the wrong way to say it, three times
   * over. It costs a round of its own. It is itself a new comment, which `loopGuard` now
   * lets through as an instruction, so the reviser would wake up and try to act on a
   * message that asks for nothing — the loop given one more turn by the very thing meant to
   * end it. And it arrives *after* the last review, when the reader has already moved on.
   *
   * So the warning rides on the last review Ogun posts: it arrives while somebody can still
   * do something about it, it costs nothing, and it cannot loop because there is no extra
   * comment. After that the source refuses, and the refusal is recorded on `source_polls`
   * with `admitsReview`'s sentence — which is where every other "why did nothing happen"
   * already lives.
   */
  const footer =
    input.round >= input.max
      ? [
          '',
          '---',
          '',
          `**This is the last review Ogun will post here.** Its bound is ${input.max} ` +
            'review round(s) per pull request, and this was the last of them — further ' +
            'pushes will not be reviewed, and the poll will say so rather than going ' +
            'quiet. The bound exists because a reviewer and a reviser answering each ' +
            'other have no natural stopping point: every push is genuinely new code, so ' +
            '"review it again" is defensible forever.',
        ]
      : []

  return [
    `**Review by \`${clean(input.workerName)}\` — round ${input.round} of ${input.max}.** ` +
      (findings.length === 0
        ? 'Nothing found. That is a result, not a silence: this round looked and had ' +
          'nothing to say.'
        : `${findings.length} finding(s): ${tally(findings)}.`),
    ...(findings.length === 0
      ? []
      : [
          '',
          'Nobody has read this. It is one agent\'s opinion about this diff, and the',
          'severities are its own.',
        ]),
    ...findings.flatMap((f) => [
      '',
      `### ${f.severity} — ${clean(f.title)}`,
      '',
      f.citations.map(citation).join(' · '),
      '',
      clean(f.body).trim(),
    ]),
    ...(notes ? ['', '---', '', clean(notes)] : []),
    ...footer,
    '',
    input.model
      ? `<sub>run ${input.runId} · reviewed by <code>${clean(input.model)}</code>` +
        `${input.runtime ? ` on <code>${clean(input.runtime)}</code>` : ''}</sub>`
      : `<sub>run ${input.runId}</sub>`,
    '',
    /**
     * Last, and this is the line that makes the comment an instruction to whatever revises
     * next — see `REVIEW_MARKER`. It is the only place in the tree that writes it: a second
     * writer would be a second Ogun voice claiming to be a review, which is the distinction
     * the marker exists to keep exact.
     */
    REVIEW_MARKER,
  ].join('\n')
}
