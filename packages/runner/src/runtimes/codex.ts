import type { RunEvent } from '@ogun/core'
import { nextSeq, type RuntimeSpec } from './types.ts'

/**
 * Codex headless is item-lifecycle shaped: a thread containing turns containing items,
 * each with started/completed. A call and its result share one item.id, so correlation
 * is a different key than claude's but no harder.
 */
export const codexRuntime: RuntimeSpec = {
  provider: 'codex',

  start: (ctx) => [
    'exec',
    '--json',
    '--skip-git-repo-check',
    // The authoritative final answer. Codex's --output-schema constrains *every*
    // assistant message, so a harness that parses the first schema-valid line gets a
    // confidently empty result — observed directly during the spike (§4.7).
    '-o',
    ctx.outputFile,
    ...(ctx.model ? ['-m', ctx.model] : []),
    /**
     * Effort, which codex expresses as config rather than a flag: `-c key=value`
     * "overrides a configuration value that would otherwise be loaded from
     * ~/.codex/config.toml", and `model_reasoning_effort` is the key.
     *
     * **The key cannot be verified from the CLI**, which is worth saying precisely
     * because it looks verifiable. Probed against codex-cli 0.148.0: `-c` accepts
     * `model_reasoning_effort=high`, and it accepts `definitely_not_a_real_key=x` and
     * `model_reasoning_effort=bogus-level` just as happily — `codex doctor` reports
     * `config loaded` for all three. Codex validates neither the key nor the value at
     * load, so nothing short of a real session distinguishes a working setting from a
     * typo.
     *
     * The name is codex's documented configuration key. The failure mode if that ever
     * changes is silent: a worker that reports an effort it did not apply. The claude
     * side is not like this — `--effort` is a flag with a closed set and refuses a word
     * outside it — which is why `EFFORT_LEVELS` is validated at the schema rather than
     * trusted to the runtime.
     *
     * No fallback chain here: codex has no `--fallback-model`, and a ChatGPT account
     * resolves to exactly one model anyway, so there is nothing to fall back to. The
     * chain is built per-runtime for this reason.
     */
    ...(ctx.effort ? ['-c', `model_reasoning_effort="${ctx.effort}"`] : []),
    /**
     * Codex ships its own sandbox, and it cannot run inside ours — so the container is
     * the boundary and this bypasses it. §10 recorded that as a guess ("probably right
     * *because* the container is the boundary. Untested under Docker"); it is now tested.
     *
     * `-s read-only` shells out to bubblewrap, which needs an unprivileged user
     * namespace, and the sandbox runs `--cap-drop ALL` with `no-new-privileges`. Every
     * command execution then fails, not merely the writes:
     *
     *     bwrap: No permissions to create a new namespace, likely because the kernel
     *     does not allow non-privileged user namespaces.
     *
     * A reviewer that cannot run `ls` is not a stricter reviewer. Granting the container
     * what bwrap needs would mean handing back the privilege the profile exists to
     * remove, to gain a second copy of a boundary we already have.
     *
     * So the profile is enforced at the *mount* instead (see `container.ts`), which is
     * the one place both runtimes go through — and is why codex having no equivalent of
     * claude's `--disallowedTools` costs nothing.
     */
    '--dangerously-bypass-approvals-and-sandbox',
    ctx.prompt,
  ],

  // Codex resumes with a subcommand, not a flag. This is why RuntimeSpec takes argv
  // builders rather than a `sessionFlag` string (§4.7).
  resume: (ctx, sessionId) => [
    'exec',
    'resume',
    sessionId,
    '--json',
    '--skip-git-repo-check',
    '-o',
    ctx.outputFile,
    '--dangerously-bypass-approvals-and-sandbox',
    ctx.prompt,
  ],

  resultFile: true,
  stdin: 'close',

  parseLine: (line, state) => {
    let d: Record<string, any>
    try {
      d = JSON.parse(line)
    } catch {
      return []
    }
    const ts = new Date().toISOString()
    const out: RunEvent[] = []
    const emit = (type: RunEvent['type'], payload: Record<string, unknown>) =>
      out.push({ type, ts, seq: nextSeq(state), payload })

    switch (d.type) {
      case 'thread.started':
        state.sessionId = d.thread_id
        emit('run.started', { runtime: 'codex', sessionId: d.thread_id })
        break

      case 'item.started': {
        const item = d.item ?? {}
        if (item.type === 'command_execution') {
          state.toolNames.set(item.id, 'command_execution')
          emit('tool.started', {
            callId: item.id,
            name: 'command_execution',
            input: { command: item.command },
          })
        }
        break
      }

      case 'item.completed': {
        const item = d.item ?? {}
        if (item.type === 'agent_message') emit('agent.message', { text: item.text ?? '' })
        else if (item.type === 'reasoning') emit('agent.reasoning', { text: item.text ?? '' })
        else if (item.type === 'command_execution') {
          // A command that finishes fast can complete without ever emitting started.
          if (!state.toolNames.has(item.id)) {
            emit('tool.started', {
              callId: item.id,
              name: 'command_execution',
              input: { command: item.command },
            })
          }
          emit('tool.completed', {
            callId: item.id,
            name: 'command_execution',
            exitCode: item.exit_code ?? undefined,
            isError: typeof item.exit_code === 'number' && item.exit_code !== 0,
            output: item.aggregated_output ?? '',
          })
        }
        break
      }

      case 'turn.completed':
        emit('run.completed', {
          usage: {
            inputTokens: d.usage?.input_tokens,
            outputTokens: d.usage?.output_tokens,
            cacheReadTokens: d.usage?.cached_input_tokens,
            cacheWriteTokens: d.usage?.cache_write_input_tokens,
            // Codex reports no cost at all — another reason budgets count tokens (§4.3).
          },
        })
        break

      case 'turn.failed':
      case 'error':
        emit('run.failed', { error: d.error ?? d.message ?? 'codex reported a failure' })
        break
    }
    return out
  },
}
