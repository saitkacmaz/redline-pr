import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agyStream, describeAgyTool } from '../server/providers/agy-stream.js';
import { agyInput, describeAgyFailure, specSettings, stoppedEarly } from '../server/providers/agy.js';

const line = (event: unknown): string => `${JSON.stringify(event)}\n`;
const step = (s: Record<string, unknown>) => line({ event: 'step_update', step_update: { conversation_id: 'c-1', ...s } });

test('agy tool calls read as honest steps, with paths relative to the repo', () => {
  const root = '/work/repo';
  assert.equal(describeAgyTool('read_file', { Path: '/work/repo/src/app.js' }, root), 'Reading src/app.js');
  assert.equal(describeAgyTool('view_file', { AbsolutePath: '/work/repo/a.md' }, root), 'Reading a.md');
  assert.equal(describeAgyTool('replace_file_content', { TargetFile: '/work/repo/db.py' }, root), 'Editing db.py');
  assert.equal(describeAgyTool('write_to_file', { TargetFile: '/work/repo/new.ts' }, root), 'Writing new.ts');
  assert.equal(describeAgyTool('run_command', { CommandLine: 'npm test' }, root), 'Running npm test');
  assert.equal(describeAgyTool('grep_search', { Query: 'handler' }, root), 'Searching for handler');
  assert.equal(describeAgyTool('list_dir', { DirectoryPath: '/work/repo/src' }, root), 'Listing src');
  assert.equal(describeAgyTool('generate_image', {}, root), 'Using generate_image');
});

test('the agy stream gives steps, whole messages, failures, the conversation and the result', () => {
  const steps: string[] = [];
  const logs: string[] = [];
  const stream = agyStream('/r', { onStep: (s) => steps.push(s), onLog: (l) => logs.push(l) });
  const tool = { name: 'read_file', parameters: { Path: '/r/m.py' } };
  const denied = { name: 'run_command', parameters: { CommandLine: 'ls' }, error: { message: 'permission check failed for command "ls"' } };
  const all = [
    line({ event: 'init', conversation_id: 'c-1', init: { cwd: '/tmp/x' } }),
    step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'I will read ' }),
    step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'm.py.' }),
    step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: tool }),
    step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: tool }),
    step({ step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: denied }),
    step({ step_index: 3, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: denied }),
    line({ event: 'result', result: { conversation_id: 'c-1', status: 'SUCCESS', response: '{"a":1}', structured_output: { a: 1 } } }),
  ].join('');
  // Split mid-line, the way chunks arrive.
  stream.push(all.slice(0, 101));
  stream.push(all.slice(101));
  const result = stream.result();
  assert.deepEqual(steps, ['Reading m.py', 'Running ls']);
  assert.deepEqual(logs, ['I will read m.py.', '  failed: permission check failed for command "ls"']);
  assert.equal(stream.conversationId(), 'c-1');
  assert.deepEqual(result?.structured_output, { a: 1 });
  assert.equal(result?.status, 'SUCCESS');
});

test('the prompt is one stream-json message, and the spec writer may only read the repo', () => {
  const text = 'line one\n"quoted"\nline three';
  assert.deepEqual(JSON.parse(agyInput(text)), { event: 'user', message: { content: text } });
  assert.ok(agyInput(text).endsWith('}\n') && agyInput(text).split('\n').length === 2, 'exactly one line');
  const settings = JSON.parse(specSettings('/work/repo')) as { permissions: { allow: string[]; deny: string[] } };
  assert.deepEqual(settings.permissions.allow, ['read_file(/work/repo)']);
  assert.deepEqual(settings.permissions.deny, ['command(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)']);
});

test('a failed agy run is one sentence, with a sign-in hint when that is the cause', () => {
  const res = { code: 3, stderr: 'AGY_ERROR something\nlast line', timedOut: false };
  assert.equal(describeAgyFailure(res, { error: 'model overloaded' }, 60_000), 'agy could not generate the spec: model overloaded');
  assert.equal(describeAgyFailure(res, undefined, 60_000), 'agy could not generate the spec: AGY_ERROR something\nlast line');
  assert.match(describeAgyFailure(res, { error: 'UNAUTHENTICATED (401)' }, 60_000), /Run `agy` once and sign in, then retry\.$/);
  assert.match(describeAgyFailure({ ...res, timedOut: true }, undefined, 20 * 60_000), /did not finish within 20 minutes/);
});

test('a SUCCESS with no answer after a denied action is a failure that says what was denied', () => {
  const denied = { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] };
  assert.equal(stoppedEarly(denied), "Antigravity stopped when it wasn't allowed to use Bash.");
  assert.equal(stoppedEarly({ ...denied, response: 'Done: edited a.js' }), undefined, 'it answered anyway');
  assert.equal(stoppedEarly({ ...denied, structured_output: { a: 1 } }), undefined);
  assert.equal(stoppedEarly({ status: 'SUCCESS', response: '' }), undefined, 'nothing denied: not this failure');
  const res = { code: 0, stderr: '', timedOut: false };
  assert.equal(describeAgyFailure(res, denied, 60_000), "agy could not generate the spec: Antigravity stopped when it wasn't allowed to use Bash.");
});
