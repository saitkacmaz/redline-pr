import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_LABEL } from '../../shared/types.js';
import { run } from '../exec.js';
import { agyStream, type AgyResult } from './agy-stream.js';
import { cliStatus, loginCheck, parseJsonText, splitFlags, tail, type StreamHandlers } from './steps.js';
import type { AgentProvider, AgentRun, RunRequest, SpecRequest } from './types.js';

/**
 * The prompt goes over stdin as one stream-json message: `-p` only takes the prompt as an
 * argument, and a diff is far too long for a command line (Windows caps it near 32 KB).
 */
export function agyInput(text: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: text } })}\n`;
}

/**
 * The spec writer's permissions, for this session only (never saved): read the repo, and
 * nothing else. No shell (even `git status` rewrites .git/index), no file writes, no MCP
 * servers, no web. Headless agy denies anything that would need a prompt, and these deny
 * rules win over the user's own allow rules.
 */
export function specSettings(repoRoot: string): string {
  return JSON.stringify({
    permissions: {
      allow: [`read_file(${repoRoot})`],
      deny: ['command(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'],
    },
  });
}

/**
 * Why a run that reports SUCCESS still failed: headless agy ends the turn, with no answer,
 * when it turns down an action it would have had to ask about.
 */
export function stoppedEarly(result: AgyResult | undefined): string | undefined {
  if (!result || result.response?.trim() || result.structured_output != null) return undefined;
  const denied = [...new Set((result.denied_actions ?? []).map((d) => d.display_name || d.action).filter(Boolean))];
  return denied.length ? `Antigravity stopped when it wasn't allowed to use ${denied.join(', ')}.` : undefined;
}

/** One actionable sentence for a failed `agy` run. */
export function describeAgyFailure(res: { code: number; stderr: string; timedOut: boolean }, result: AgyResult | undefined, timeoutMs: number): string {
  if (res.timedOut) {
    return `agy did not finish within ${timeoutMs / 60000} minutes. A very large diff is the usual cause; try a closer --base.`;
  }
  const detail = result?.error?.trim() || stoppedEarly(result) || tail(res.stderr) || `exit code ${res.code}`;
  const hint = /sign ?in|log ?in|auth|unauthenticated|401|credential/i.test(detail) ? ' Run `agy` once and sign in, then retry.' : '';
  return `agy could not generate the spec: ${detail}${hint}`;
}

const succeeded = (res: { code: number }, result: AgyResult | undefined): boolean =>
  res.code === 0 && result !== undefined && result.status === 'SUCCESS' && !result.error && !stoppedEarly(result);

/**
 * A denied command ends a headless turn, so the spec writer is told up front that it has
 * no shell, rather than finding out and stopping with no answer.
 */
const NO_SHELL = 'Shell commands are turned off in this session. Read and search the repository with your file tools only.';

/** No --mode by default: agy's own default, as if the user ran `agy` in the repo. */
function syncFlags(): string[] {
  const raw = process.env.REDLINE_AGY_FLAGS;
  if (raw === undefined) return [];
  return splitFlags(raw, 'REDLINE_AGY_FLAGS');
}

/** Google's Antigravity CLI, through `agy` print mode and the user's existing Antigravity sign-in. */
export const agyProvider: AgentProvider = {
  name: 'agy',
  label: AGENT_LABEL.agy,

  // agy has no login-status command; `agy models` asks the server and fails when signed out.
  status: () => cliStatus('agy', () => loginCheck('agy', ['models'])),

  unavailable: (status) =>
    status.installed
      ? 'Antigravity CLI is not signed in. Run "agy" once to sign in, and try again.'
      : 'Antigravity CLI is not installed. Install the agy CLI, run "agy" once to sign in, and try again.',

  /**
   * Read-only permissions (see `specSettings`), from an empty temp dir with the repo added
   * via --add-dir, so agy's startup never runs in the repo. Slash commands and skills are
   * off. agy has no flag to skip saving the conversation; it keeps it in its own data
   * folder, never in the repo.
   */
  async generateSpec(req: SpecRequest, handlers: StreamHandlers): Promise<unknown> {
    const args = [
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--json-schema',
      JSON.stringify(req.schema),
      '--add-dir',
      req.repoRoot,
      '--settings',
      specSettings(req.repoRoot),
      '--disable-slash-commands',
      ...(req.model ? ['--model', req.model] : []),
    ];
    const scratch = await mkdtemp(join(tmpdir(), 'redline-pr-'));
    const cleanup = () => rmSync(scratch, { recursive: true, force: true });
    process.once('exit', cleanup); // Ctrl-C mid-generation exits before `finally` runs.
    const stream = agyStream(req.repoRoot, handlers);
    const res = await run('agy', args, {
      cwd: scratch,
      input: agyInput(`${req.system}\n\n${NO_SHELL}\n\n---\n\n${req.prompt}`),
      timeoutMs: req.timeoutMs,
      onStdout: (chunk) => stream.push(chunk),
      ...(req.signal ? { signal: req.signal } : {}),
    }).finally(() => {
      process.off('exit', cleanup);
      cleanup();
    });
    if (req.signal?.aborted) throw new Error('Stopped.');

    const result = stream.result();
    if (!succeeded(res, result)) throw new Error(describeAgyFailure(res, result, req.timeoutMs));
    if (result?.structured_output !== undefined && result.structured_output !== null) return result.structured_output;
    const text = result?.response?.trim();
    if (!text) throw new Error(describeAgyFailure(res, { ...result, error: 'Antigravity finished without an answer.' }, req.timeoutMs));
    try {
      return parseJsonText(text);
    } catch {
      throw new Error('agy returned an answer that is not JSON. Is your agy CLI current enough for --json-schema?');
    }
  },

  /**
   * In the repo, in agy's own default mode with the user's settings, like typing `agy`
   * there: it edits files and runs the commands its safety checks allow, and headless agy
   * turns down anything it would have had to ask about. The conversation is saved for
   * `agy --conversation`.
   */
  async executeSync(req: RunRequest, handlers: StreamHandlers): Promise<AgentRun> {
    const stream = agyStream(req.cwd, handlers);
    const res = await run(
      'agy',
      ['--output-format', 'stream-json', '--input-format', 'stream-json', ...syncFlags(), ...(req.model ? ['--model', req.model] : [])],
      { cwd: req.cwd, input: agyInput(req.prompt), timeoutMs: req.timeoutMs, onStdout: (chunk) => stream.push(chunk) },
    );
    const result = stream.result();
    const ok = succeeded(res, result);
    const output = [result?.response?.trim() ?? '', ok ? '' : res.stderr.trim()].filter(Boolean).join('\n\n');
    const error = ok ? undefined : result?.error?.trim() || stoppedEarly(result) || res.stderr.trim().split('\n').at(-1) || undefined;
    const sessionId = stream.conversationId();
    return { exitCode: res.code, ok, timedOut: res.timedOut, output, ...(error ? { error } : {}), ...(sessionId ? { sessionId } : {}) };
  },

  resumeCommand: (sessionId) => `agy --conversation ${sessionId}`,
};
