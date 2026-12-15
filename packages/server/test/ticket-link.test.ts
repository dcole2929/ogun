import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { ticketLink } from '../src/ticket-link.ts'

/**
 * The bug this exists for, written as the row that produced it.
 *
 * A revision's run page linked to
 * `linear.app/heirchive/issue/Heirchive/heirchive-api#473` — a Linear issue whose
 * identifier is a GitHub pull request. Both call sites built the Linear form
 * unconditionally, which is right for one of the two kinds of source there are.
 *
 * It survived because of how it fails: the link resolves to Linear's "no such issue",
 * which reads as a ticket somebody deleted rather than as an address built wrong.
 */
test('a pull request links to the pull request, not to a ticket that never existed', () => {
  assert.equal(
    ticketLink({ kind: 'github', externalKey: 'Heirchive/heirchive-api#473', workspace: 'heirchive' }),
    'https://github.com/Heirchive/heirchive-api/pull/473',
  )
})

test('a linear ticket still links to its workspace', () => {
  assert.equal(
    ticketLink({ kind: 'linear', externalKey: 'HEI-151', workspace: 'heirchive' }),
    'https://linear.app/heirchive/issue/HEI-151',
  )
})

/**
 * A Linear address needs a workspace, which comes from a grant the project may not have.
 * No anchor is the honest degradation — the identifier still renders beside it, which is
 * what a reader needs in order to go looking.
 */
test('a linear ticket with no grant gets no link rather than a broken one', () => {
  assert.equal(ticketLink({ kind: 'linear', externalKey: 'HEI-151' }), null)
})

/**
 * A github key is `owner/repo#number` and this is parsing somebody else's string. Each
 * of these would otherwise produce a URL that is syntactically fine and goes nowhere,
 * which is the failure being fixed rather than a new one.
 */
test('a github key that is not owner/repo#number gets no link', () => {
  for (const key of ['not-a-pr', 'owner/repo#abc', '#473', 'owner/repo#', '']) {
    assert.equal(ticketLink({ kind: 'github', externalKey: key }), null, key)
  }
})

/**
 * The reason this takes a kind rather than sniffing the key: a third source arrives with
 * no link rather than a wrong one, and nothing here has to guess what its identifiers
 * look like.
 */
test('a source kind this build does not know gets no link', () => {
  assert.equal(ticketLink({ kind: 'jira', externalKey: 'ABC-1', workspace: 'x' }), null)
})
