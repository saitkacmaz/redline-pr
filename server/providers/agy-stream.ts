import { z } from 'zod';
import { clip, underRoot, type StreamHandlers } from './steps.js';

/*
 * `agy --output-format stream-json` prints one event per line:
 *   init {conversation_id} · step_update {step_index, state, step_type, tool_name, tool_info, text_delta}
 *   result {status, response, structured_output, error, finished_reason}
 * A step is ACTIVE, then DONE or ERROR. Text arrives as `text_delta`s on agent_response steps.
 */

const ToolInfoSchema = z.looseObject({
  name: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  error: z.looseObject({ message: z.string().optional() }).optional(),
});

const StepSchema = z.looseObject({
  step_index: z.number().optional(),
  state: z.string().optional(),
  step_type: z.string().optional(),
  tool_name: z.string().optional(),
  tool_info: ToolInfoSchema.optional(),
  text_delta: z.string().optional(),
});

export const AgyResultSchema = z.looseObject({
  conversation_id: z.string().optional(),
  status: z.string().optional(),
  response: z.string().optional(),
  structured_output: z.unknown().optional(),
  error: z.string().optional(),
  finished_reason: z.string().optional(),
  /** Actions headless agy turned down; one can end the turn on the spot, with no answer. */
  denied_actions: z.array(z.looseObject({ action: z.string().optional(), display_name: z.string().optional() })).optional(),
});
export type AgyResult = z.infer<typeof AgyResultSchema>;

const EventSchema = z.looseObject({
  event: z.string(),
  conversation_id: z.string().optional(),
  step_update: z.unknown().optional(),
  result: z.unknown().optional(),
});

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** One honest sentence fragment for an Antigravity tool call, with paths relative to the repo. */
export function describeAgyTool(name: string, params: Record<string, unknown>, root?: string): string {
  const pick = (...keys: string[]): string => keys.map((k) => str(params[k])).find(Boolean) ?? '';
  const path = (): string => {
    const p = pick('Path', 'AbsolutePath', 'TargetFile', 'File', 'DirectoryPath', 'SearchPath');
    return p ? underRoot(p, root) : 'a file';
  };
  switch (name) {
    case 'read_file':
    case 'view_file':
      return `Reading ${path()}`;
    case 'list_dir':
      return `Listing ${path()}`;
    case 'write_file':
    case 'write_to_file':
      return `Writing ${path()}`;
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'sed_file':
    case 'notebook_edit':
      return `Editing ${path()}`;
    case 'run_command':
      return `Running ${clip(pick('CommandLine', 'Command') || 'a command')}`;
    case 'grep_search':
      return `Searching for ${clip(pick('Query', 'Pattern'), 48)}`;
    case 'find_by_name':
      return `Listing ${clip(pick('Pattern', 'Query') || 'files', 48)}`;
    case 'search_web':
    case 'read_url_content':
      return 'Searching the web';
    case 'invoke_subagent':
    case 'browser_subagent':
      return 'Delegating a subtask';
    default:
      return `Using ${name}`;
  }
}

/**
 * Turns `agy --output-format stream-json` stdout into steps and log lines. Feed it chunks
 * as they arrive; `result()` is the final result event, if one came.
 */
export function agyStream(root: string | undefined, handlers: StreamHandlers) {
  let buffer = '';
  let final: AgyResult | undefined;
  let conversation: string | undefined;
  // The text of the agent_response step being streamed, logged whole when it ends.
  let text = '';
  let lastText = '';

  const flushText = (): void => {
    const t = text.trim();
    text = '';
    if (t) {
      lastText = t;
      handlers.onLog?.(t);
    }
  };

  const handle = (line: string): void => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      handlers.onLog?.(line);
      return;
    }
    const event = EventSchema.safeParse(raw);
    if (!event.success) return;
    conversation ??= event.data.conversation_id;
    if (event.data.event === 'result') {
      flushText();
      final = AgyResultSchema.parse(event.data.result ?? {});
      conversation ??= final.conversation_id;
      const notes = final.response?.trim();
      if (final.structured_output === undefined && notes && notes !== lastText) handlers.onLog?.(notes);
      return;
    }
    if (event.data.event !== 'step_update') return;
    const step = StepSchema.safeParse(event.data.step_update);
    if (!step.success) return;
    const s = step.data;
    if (s.step_type === 'agent_response') {
      text += s.text_delta ?? '';
      if (s.state === 'DONE') flushText();
      return;
    }
    if (s.step_type !== 'tool' || !s.tool_name) return;
    // Each tool step arrives ACTIVE and again DONE or ERROR; the step is the ACTIVE one.
    if (s.state === 'ACTIVE') handlers.onStep?.(describeAgyTool(s.tool_name, s.tool_info?.parameters ?? {}, root));
    else if (s.state === 'ERROR') handlers.onLog?.(`  failed: ${clip(s.tool_info?.error?.message ?? 'tool error', 160)}`);
  };

  return {
    push(chunk: string): void {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) handle(line);
      }
    },
    /** The Antigravity conversation this run was saved as, for `agy --conversation`. */
    conversationId(): string | undefined {
      return conversation;
    },
    result(): AgyResult | undefined {
      if (buffer.trim()) {
        handle(buffer.trim());
        buffer = '';
      }
      flushText();
      return final;
    },
  };
}
