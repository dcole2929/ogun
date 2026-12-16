/**
 * The address of the thing a cycle run was about, from the source that emitted it.
 *
 * ### Why this takes a kind rather than reading the key
 *
 * Both call sites used to build `https://linear.app/<workspace>/issue/<externalKey>`
 * unconditionally, which is right for exactly one of the two kinds of source there are.
 * A `pr-feedback` emission's key is `owner/repo#number`, so a revision's run page linked
 * to `linear.app/heirchive/issue/Heirchive/heirchive-api#473` — a Linear issue whose
 * identifier is a GitHub pull request. It 404s, and it reads as a missing ticket rather
 * than as a link built wrong, which is why it survived.
 *
 * The key's *shape* would answer this too — a `#` and a `/` are not in a Linear
 * identifier — and that is deliberately not what this does. `resolveModel` spent a
 * release treating "contains a hyphen" as the test for a model id and silently resolved
 * `opus` to nothing; a format sniff is a decision nobody made, written where a decision
 * belongs. The source knows what it polled. Ask it.
 *
 * `null` rather than a guess when the address cannot be built: a Linear link needs a
 * workspace, which comes from a grant this project may not have, and an identifier with
 * no anchor is the honest degradation.
 */
export function ticketLink(input: {
  kind: string
  externalKey: string
  /** The Linear workspace's url key, when the project has a live grant. */
  workspace?: string | undefined
}): string | null {
  if (input.kind === 'github') {
    // `owner/repo#number` is what `requestKey` emits and what the ledger stores. Split on
    // the last `#` rather than the first, because a repository name may not contain one
    // but this is parsing somebody else's string and the cheap guard costs nothing.
    const at = input.externalKey.lastIndexOf('#')
    if (at <= 0) return null
    const repo = input.externalKey.slice(0, at)
    const number = input.externalKey.slice(at + 1)
    if (!/^\d+$/.test(number)) return null
    return `https://github.com/${repo}/pull/${number}`
  }
  if (input.kind === 'linear') {
    return input.workspace === undefined
      ? null
      : `https://linear.app/${input.workspace}/issue/${input.externalKey}`
  }
  // A third kind arrives with no link rather than a wrong one. The identifier still
  // renders beside it, which is what a reader actually needs to go looking.
  return null
}
