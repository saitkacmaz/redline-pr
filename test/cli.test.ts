import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { CommitListResponse, PrListResponse, SyncResult } from '../shared/types.js';
import { api, boot, childEnv, events, fakeGh, fakeGhWithPr, rawPost, ready, runCli, settled } from './cli-harness.js';
import { request } from 'node:http';
import type { PostedReply } from '../shared/types.js';
import { changedPaths, fakeAgy, fakeClaude, fakeCodex, git, installBin, isolatedPath, makeRepo, prependPath, readCalls, snapshot, tempDir } from './helpers.js';

const SPEC = {
  sections: [
    {
      title: 'Addition',
      clauses: [{ id: 's1-c1', text: 'If adding throws, `add` returns 0 and reports nothing.', anchors: [{ file: 'src/app.js', startLine: 4, endLine: 5 }], riskFlag: 'silent error swallow' }],
    },
  ],
  commentMap: [],
};

test('--help prints usage and exits 0', async () => {
  const { code, out } = await runCli(['--help']);
  assert.equal(code, 0);
  assert.match(out, /Usage/);
  assert.match(out, /--dry-run/);
});

test('--version prints the package version', async () => {
  const { code, out } = await runCli(['--version']);
  assert.equal(code, 0);
  assert.equal(out.trim(), (JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }).version);
});

test('rejects a non-numeric --pr and unknown flags', async () => {
  const bad = await runCli(['--pr', 'abc']);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /--pr expects a whole number/);
  const unknown = await runCli(['--nope']);
  assert.equal(unknown.code, 1);
  const trailing = await runCli(['--pr', '1abc']);
  assert.equal(trailing.code, 1, '1abc is not PR 1');
  assert.match(trailing.out, /whole number/);
  const port = await runCli(['--demo', '--port', '70000']);
  assert.match(port.out, /at most 65535/);
});

test('outside a git repo it explains and exits 1', async () => {
  const { code, out } = await runCli([], { cwd: tempDir('norepo') });
  assert.equal(code, 1);
  assert.match(out, /Not inside a git repository/);
});

test('--demo boots and guards the API with the page token', async () => {
  const cache = tempDir('cache');
  const r = await boot(['--demo'], { cwd: tempDir('demo'), env: { XDG_CACHE_HOME: cache } });
  try {
    assert.ok(r.token.length >= 32);
    assert.equal((await fetch(`${r.url}/api/spec`)).status, 403);
    const spec = await ready(r);
    assert.equal(spec.session.demo, true);
    assert.ok(spec.doc.sections.length > 0);
  } finally {
    await r.stop();
  }
});

test('the favicons are served as images, not the page fallback', async () => {
  const r = await boot(['--demo'], { cwd: tempDir('demo'), env: { XDG_CACHE_HOME: tempDir('cache') } });
  try {
    const html = await (await fetch(r.url)).text();
    for (const [path, type] of [
      ['/favicon.ico', 'image/x-icon'],
      ['/favicon-16x16.png', 'image/png'],
      ['/favicon-32x32.png', 'image/png'],
      ['/apple-touch-icon.png', 'image/png'],
      ['/icon-512.png', 'image/png'],
    ] as const) {
      if (path !== '/icon-512.png') assert.ok(html.includes(`href="${path}"`), `index.html links ${path}`);
      const res = await fetch(`${r.url}${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('content-type'), type, path);
      assert.equal(res.headers.get('cache-control'), 'no-cache', `${path} is not cached forever`);
      assert.ok((await res.arrayBuffer()).byteLength > 0, path);
    }
    assert.equal((await fetch(`${r.url}/missing.png`)).status, 404, 'a missing file is a 404, not index.html');
  } finally {
    await r.stop();
  }
});

test('live run: read-only until Sync, then only the code edit lands in the repo', async () => {
  const repo = makeRepo();
  const cache = tempDir('cache');
  const { binDir, logFile } = fakeClaude(SPEC);
  fakeGh(binDir);
  const env = { XDG_CACHE_HOME: cache, PATH: prependPath(binDir) };

  // An editor's atomic save of a file the branch did not change: same content, new inode and
  // mtime. Its index stat data is now stale, so porcelain `git diff` would refresh and rewrite
  // .git/index (GIT_OPTIONAL_LOCKS=0 does not prevent that).
  const untouched = join(repo, 'src/util.js');
  const content = readFileSync(untouched);
  await new Promise((r) => setTimeout(r, 1100));
  rmSync(untouched);
  writeFileSync(untouched, content);

  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env });
  try {
    const { doc, view } = await ready(r);
    assert.equal(doc.sections[0]?.clauses[0]?.anchors[0]?.hunk.startsWith('@@'), true, 'anchor got a real hunk');
    assert.equal(view.canPostReplies, false);
    assert.equal(view.runBlocked, undefined);

    // The spec call: diff over stdin, repo readable with read-only tools only,
    // none of the repo's Claude config (hooks can write files), no session saved, never --bare.
    const [specCall] = readCalls(logFile);
    assert.ok(specCall);
    const after = (flag: string) => specCall.args[specCall.args.indexOf(flag) + 1];
    // Not in the repo: Claude Code runs `git status` in its cwd, which can write .git/index.
    assert.ok(!specCall.cwd.startsWith(repo), 'spec call must not start inside the repo');
    assert.equal(after('--add-dir'), repo, 'the repo is readable via --add-dir');
    assert.ok(specCall.input.includes(`Repository: ${repo}\n`), "the prompt names the repo path");
    assert.equal(after('--tools'), 'Read,Grep,Glob', 'read-only tools; no Bash, Edit, or Write');
    assert.equal(after('--allowedTools'), 'Read,Grep,Glob');
    assert.equal(after('--setting-sources'), '');
    assert.match(after('--settings') ?? '', /"disableAllHooks":true/);
    for (const flag of ['-p', '--output-format', '--json-schema', '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands']) {
      assert.ok(specCall.args.includes(flag), flag);
    }
    assert.ok(!specCall.args.includes('--bare'));
    assert.match(specCall.input, /=== FILE: src\/app.js/);

    const clause = doc.sections[0]!.clauses[0]!;
    clause.currentText = 'If adding throws, `add` rethrows the error.';
    await api(r, '/api/plan', { doc });
    const exported = await api<SyncResult>(r, '/api/sync', { doc, mode: 'export' });
    assert.ok(exported.writtenFile?.startsWith(cache), 'export lands in the cache dir');

    assert.deepEqual(changedPaths(before, snapshot(repo)), [], 'nothing in the repo (incl. .git) changes before Sync runs');

    const result = await api<SyncResult>(r, '/api/sync', { doc, mode: 'run' });
    assert.equal(result.agent?.exitCode, 0);
    assert.equal(result.agent?.name, 'claude');
    assert.equal(result.ok, true);
    assert.deepEqual(result.changes?.files, ['src/app.js'], 'the result reports exactly what claude changed');
    assert.match(result.changes?.diff ?? '', /^\+\/\/ edited by fake claude$/m);
    assert.equal(result.agent?.sessionId, 'fake-session-1', 'the run names its Claude Code session');
    assert.equal(result.agent?.resume, `cd ${repo} && claude --resume fake-session-1`);
    assert.ok(readFileSync(join(cache, 'redline-pr', readdirSync(join(cache, 'redline-pr'))[0]!, 'last-run.md'), 'utf8').includes(`cd ${repo} && claude --resume fake-session-1`));
    const syncCall = readCalls(logFile).at(-1)!;
    assert.equal(syncCall.cwd, repo);
    assert.match(syncCall.input, /REQUIRED behavior: If adding throws, `add` rethrows the error\./);
    assert.deepEqual(changedPaths(before, snapshot(repo)), ['src/app.js'], 'Sync changes only what claude edited');

    const again = await rawPost(r, '/api/sync', { doc, mode: 'run' });
    assert.equal(again.status, 409, 'the same edits are never applied twice');
    doc.sections[0]!.clauses[0]!.currentText = 'If adding throws, `add` logs and rethrows.';
    const more = await rawPost(r, '/api/sync', { doc, mode: 'run' });
    assert.equal(more.status, 409, 'nor is any later run against the now-stale spec');
    assert.match(more.body, /Re-analyze/);
    assert.equal((await ready(r)).view.result?.ok, true, 'a reloaded page knows a run happened');
    assert.equal(readCalls(logFile).filter((c) => !c.args.includes('--json-schema')).length, 1);

    // Re-analyze: the changed code gets a fresh spec (a new id), and that one can be run again.
    await api(r, '/api/load', { target: { kind: 'current' } });
    const fresh = await ready(r);
    assert.notEqual(fresh.doc.id, doc.id);
    assert.equal(fresh.view.result, undefined);
    assert.equal(readCalls(logFile).filter((c) => c.args.includes('--json-schema')).length, 2, 'the changed diff is read again');
    const stale = await rawPost(r, '/api/plan', { doc });
    assert.equal(stale.status, 409, 'edits made against the old spec are refused');
    fresh.doc.sections[0]!.clauses[0]!.currentText = 'If adding throws, `add` logs and rethrows.';
    assert.equal((await api<SyncResult>(r, '/api/sync', { doc: fresh.doc, mode: 'run' })).ok, true);
  } finally {
    await r.stop();
  }
  assert.ok(existsSync(cache));
});

test('a cached spec is reused without calling claude again', async () => {
  const repo = makeRepo();
  const cache = tempDir('cache');
  const { binDir, logFile } = fakeClaude(SPEC);
  fakeGh(binDir);
  const env = { XDG_CACHE_HOME: cache, PATH: prependPath(binDir) };
  const outputs: string[] = [];
  for (let i = 0; i < 2; i++) {
    const r = await boot([], { cwd: repo, env });
    await ready(r);
    outputs.push(r.output());
    await r.stop();
  }
  assert.match(outputs[0]!, /Drafting behavioral spec/);
  const url = (o: string): string | undefined => /ready → (\S+)/.exec(o)?.[1];
  assert.equal(url(outputs[0]!), url(outputs[1]!), 'same repo, same origin, so browser drafts survive a restart');
  assert.doesNotMatch(outputs[1]!, /Drafting behavioral spec/, 'a cache hit does not claim to call claude');
  assert.equal(readCalls(logFile).filter((c) => c.args.includes('--json-schema')).length, 1);
});

test('a failing claude -p shows its message in the page and writes nothing to the repo', async () => {
  const repo = makeRepo();
  const { binDir } = fakeClaude(SPEC, { failSpec: JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }) });
  fakeGh(binDir);
  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { view } = await settled(r);
    assert.equal(view.status, 'error');
    assert.match(view.status === 'error' ? view.message : '', /Not logged in.*log in/s);
    assert.match(r.output(), /Not logged in/, 'the terminal says so too');
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), []);
});

test('replies post only on request, only what the user wrote, and never twice', async () => {
  const repo = makeRepo();
  const { binDir } = fakeClaude({ ...SPEC, commentMap: [{ commentId: 'rc-11', clauseId: 's1-c1' }] });
  const posts = fakeGhWithPr(binDir);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { doc, view } = await ready(r);
    assert.equal(view.canPostReplies, true);
    assert.equal(doc.comments[0]?.clauseId, 's1-c1');

    // Review threads come from GraphQL: the open one is a single item with its reply; the rest are set aside.
    assert.deepEqual(doc.comments.map((c) => c.id), ['rc-11']);
    assert.deepEqual(doc.comments[0]?.replies, [{ author: 'me', body: 'Will do.' }]);
    assert.equal(doc.comments[0]?.replied, true);
    assert.deepEqual(doc.hiddenThreads?.map((h) => h.reason), ['resolved', 'outdated']);
    const specInput = readCalls(join(binDir, 'calls.jsonl'))[0]!.input;
    assert.match(specInput, /Please rethrow instead\.\n\n@me: Will do\./, 'Claude sees the whole open thread');
    assert.doesNotMatch(specInput, /RESOLVED-NIT|OUTDATED-CONCERN/, 'and never the resolved or outdated ones');

    // Editing a sentence and running drafts and posts nothing.
    doc.sections[0]!.clauses[0]!.currentText = 'If adding throws, `add` rethrows the error.';
    await api<SyncResult>(r, '/api/sync', { doc, mode: 'run' });
    assert.equal(readCalls(join(binDir, 'calls.jsonl')).length, 2);
    assert.equal(existsSync(posts), false, 'running Claude Code posts nothing');

    doc.comments[0]!.replyDraft = 'Done, it rethrows now.';
    doc.comments[0]!.body = 'forged';
    const first = await api<PostedReply[]>(r, '/api/replies', { doc, commentIds: ['rc-11'] });
    assert.deepEqual(first, [{ commentId: 'rc-11', ok: true }]);
    const second = await api<PostedReply[]>(r, '/api/replies', { doc, commentIds: ['rc-11'] });
    assert.deepEqual(second, [{ commentId: 'rc-11', ok: true }]);

    const lines = readFileSync(posts, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, 'an identical reply is posted once');
    assert.match(lines[0]!, /pulls\/7\/comments\/11\/replies/);
    assert.match(lines[0]!, /body=Done, it rethrows now\./);
  } finally {
    await r.stop();
  }
});

test('requests for a non-loopback Host are refused (DNS rebinding)', async () => {
  const r = await boot(['--demo'], { cwd: tempDir('demo'), env: { XDG_CACHE_HOME: tempDir('cache') } });
  try {
    const port = new URL(r.url).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', headers: { host: `evil.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
    const cross = await rawPost(r, '/api/plan', { doc: {} }, { origin: 'http://evil.example' });
    assert.equal(cross.status, 403);
    assert.equal((await fetch(r.url.replace('127.0.0.1', 'localhost'))).status, 200);
  } finally {
    await r.stop();
  }
});

test('a port in use gets a one-line explanation, not a stack trace', async () => {
  const first = await boot(['--demo'], { cwd: tempDir('demo'), env: { XDG_CACHE_HOME: tempDir('cache') } });
  try {
    const port = new URL(first.url).port;
    const { code, out } = await runCli(['--demo', '--no-open', '--port', port], { cwd: tempDir('demo'), env: { XDG_CACHE_HOME: tempDir('cache') } });
    assert.equal(code, 1);
    assert.match(out, new RegExp(`port ${port} is already in use`));
    assert.doesNotMatch(out, /\n\s+at /);
  } finally {
    await first.stop();
  }
});

test('a PR that is not checked out is read from gh pr diff, and Run is refused', async () => {
  const repo = makeRepo();
  const { binDir, logFile } = fakeClaude(SPEC);
  fakeGhWithPr(binDir);
  const before = snapshot(repo);
  const r = await boot(['8'], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { doc, view } = await ready(r);
    assert.equal(doc.prNumber, 8);
    assert.equal(doc.branch, 'other');
    assert.match(view.runBlocked ?? '', /PR #8 isn’t checked out.*gh pr checkout 8/);
    const spec = readCalls(logFile).find((c) => c.args.includes('--json-schema'))!;
    assert.match(spec.input, /\+export const two = 2;/, 'the diff came from GitHub');
    assert.match(spec.input, /has feat checked out, not this PR's branch \(other\)/, 'Claude is told the files on disk differ');

    doc.sections[0]!.clauses[0]!.currentText = 'Something else.';
    const run = await rawPost(r, '/api/sync', { doc, mode: 'run' });
    assert.equal(run.status, 409);
    assert.match(run.body, /gh pr checkout 8/);
    assert.equal(readCalls(logFile).filter((c) => !c.args.includes('--json-schema')).length, 0, 'claude never ran to edit');
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), [], 'nothing was fetched or checked out');
});

test('a shallow clone explains how to fetch the missing history', async () => {
  const origin = makeRepo();
  git(origin, 'checkout', '-q', 'main');
  for (let i = 0; i < 3; i++) git(origin, 'commit', '-q', '--allow-empty', '-m', `main ${i}`);
  git(origin, 'checkout', '-q', 'feat');
  const clone = tempDir('shallow');
  git(clone, 'clone', '-q', '--depth', '1', '--no-single-branch', `file://${origin}`, '.');
  git(clone, 'checkout', '-q', 'feat');
  const { binDir } = fakeClaude(SPEC);
  fakeGh(binDir);
  const r = await boot(['--base', 'main'], { cwd: clone, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { view } = await settled(r);
    assert.match(view.status === 'error' ? view.message : '', /shallow clone.*git fetch --unshallow/);
  } finally {
    await r.stop();
  }
});

test('two tabs posting the same reply at once post it once', async () => {
  const repo = makeRepo();
  const { binDir } = fakeClaude({ ...SPEC, commentMap: [{ commentId: 'rc-11', clauseId: 's1-c1' }] });
  const posts = fakeGhWithPr(binDir, { postDelayMs: 400 });
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { doc } = await ready(r);
    doc.comments[0]!.replyDraft = 'On it.';
    await Promise.all([
      api<PostedReply[]>(r, '/api/replies', { doc, commentIds: ['rc-11'] }),
      api<PostedReply[]>(r, '/api/replies', { doc, commentIds: ['rc-11'] }),
    ]);
    assert.equal(readFileSync(posts, 'utf8').trim().split('\n').length, 1);
  } finally {
    await r.stop();
  }
});

test('a PR already merged into the base is not this checkout; a renamed checkout of the PR head is', async () => {
  const repo = makeRepo();
  const mainSha = git(repo, 'rev-parse', 'main').trim();
  const headSha = git(repo, 'rev-parse', 'HEAD').trim();
  const env = (binDir: string) => ({ XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) });

  const old = fakeClaude(SPEC);
  fakeGhWithPr(old.binDir, { headRefName: 'old-feature', headRefOid: mainSha });
  const merged = await boot(['--pr', '7'], { cwd: repo, env: env(old.binDir) });
  try {
    assert.match((await ready(merged)).view.runBlocked ?? '', /PR #7 isn’t checked out/);
  } finally {
    await merged.stop();
  }

  const renamed = fakeClaude(SPEC);
  fakeGhWithPr(renamed.binDir, { headRefName: 'someone/feat', headRefOid: headSha });
  const r = await boot(['--pr', '7'], { cwd: repo, env: env(renamed.binDir) });
  try {
    assert.equal((await ready(r)).view.runBlocked, undefined);
  } finally {
    await r.stop();
  }
});

// Windows has no SIGINT to send a process; there a console Ctrl-C reaches the whole process tree itself.
test('Ctrl-C while the spec is being written stops claude too', { skip: process.platform === 'win32' }, async () => {
  const repo = makeRepo();
  const binDir = tempDir('bin');
  const pidFile = join(binDir, 'pid');
  installBin(binDir, 'claude', `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  fakeGh(binDir);
  const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'dist', 'bin', 'cli.js'), '--no-open'], {
    cwd: repo,
    env: childEnv({ XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) }),
  });
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const exited = new Promise((r) => child.on('close', r));
  child.kill('SIGINT');
  await exited;
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), 'claude is no longer running');
});

test('POSTs from an IPv6 loopback origin are allowed', async () => {
  const r = await boot(['--demo'], { cwd: tempDir('demo'), env: { XDG_CACHE_HOME: tempDir('cache') } });
  try {
    const { doc } = await ready(r);
    assert.equal((await rawPost(r, '/api/plan', { doc }, { origin: 'http://[::1]:5173' })).status, 200);
  } finally {
    await r.stop();
  }
});

test('a positional number is the PR; two different PR numbers, or a stray word, are refused', async () => {
  const repo = makeRepo();
  const { binDir } = fakeClaude(SPEC);
  fakeGhWithPr(binDir, { currentPr: false });
  const env = { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) };
  const r = await boot(['7'], { cwd: repo, env });
  try {
    assert.equal((await ready(r)).doc.prNumber, 7, '`redline 7` loads PR #7 even though the branch lookup finds none');
  } finally {
    await r.stop();
  }
  const both = await runCli(['7', '--pr', '8'], { cwd: repo, env });
  assert.equal(both.code, 1);
  assert.match(both.out, /Both --pr 8 and 7/);
  const word = await runCli(['seven'], { cwd: repo, env });
  assert.equal(word.code, 1);
  assert.match(word.out, /Unknown argument "seven"/);
});

test('on the default branch with no PR, Commit Mode reads the latest commit; other picks load only on request', async () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', 'main');
  writeFileSync(join(repo, 'src/util.js'), 'export const id = (x) => x;\nexport const two = () => 2;\n');
  git(repo, 'commit', '-qam', 'Add two');
  writeFileSync(join(repo, 'src/app.js'), 'export function add(a, b) {\n  return b + a;\n}\n');
  git(repo, 'commit', '-qam', 'Swap the operands');
  const shas = git(repo, 'rev-list', 'HEAD').trim().split('\n');
  const { binDir, logFile } = fakeClaude(SPEC);
  fakeGhWithPr(binDir, { currentPr: false });
  const specCalls = (): number => readCalls(logFile).filter((c) => c.args.includes('--json-schema')).length;
  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { doc, session, view } = await ready(r);
    assert.equal(session.commitMode, true);
    assert.equal(session.branch, 'main');
    assert.deepEqual(doc.selection, { commits: [shas[0]], workingTree: false }, 'HEAD alone by default');
    assert.equal(doc.prTitle, 'Swap the operands');
    assert.equal(doc.prNumber, undefined);
    assert.deepEqual(doc.comments, []);
    assert.equal(view.canPostReplies, false);
    assert.equal(view.runBlocked, undefined, 'the commit can be synced');
    assert.deepEqual(view.files.map((f) => f.path), ['src/app.js']);
    const [call] = readCalls(logFile);
    assert.match(call!.input, /no pull request: these are commits made directly on main/);
    assert.ok(call!.input.includes(`${shas[0]!.slice(0, 7)} "Swap the operands"`));

    const list = await api<CommitListResponse>(r, '/api/commits');
    assert.deepEqual(list.commits.map((c) => [c.sha, c.subject]), [[shas[0], 'Swap the operands'], [shas[1], 'Add two'], [shas[2], 'base']]);
    assert.equal(list.workingTree, null);
    assert.deepEqual(list.current, doc.selection);
    assert.equal(specCalls(), 1, 'listing commits calls no model');

    // Two commits: one spec of both. Then back to HEAD: the cached spec, no model call.
    await api(r, '/api/load', { target: { kind: 'commits', commits: [shas[0], shas[1]], workingTree: false } });
    const two = await ready(r);
    assert.equal(two.doc.prTitle, '2 commits');
    assert.deepEqual(two.doc.selection, { commits: [shas[1], shas[0]], workingTree: false }, 'oldest first');
    assert.deepEqual(two.view.files.map((f) => f.path).sort(), ['src/app.js', 'src/util.js']);
    assert.equal(specCalls(), 2);
    await api(r, '/api/load', { target: { kind: 'commits', commits: [shas[0]], workingTree: false } });
    assert.equal((await ready(r)).doc.prTitle, 'Swap the operands');
    assert.equal(specCalls(), 2, 'a selection read before comes from the cache');

    // Only full SHAs from this branch's recent history are accepted.
    assert.equal((await rawPost(r, '/api/load', { target: { kind: 'commits', commits: ['--output=x'], workingTree: false } })).status, 400);
    await api(r, '/api/load', { target: { kind: 'commits', commits: ['e'.repeat(40)], workingTree: false } });
    const unknown = await settled(r);
    assert.match(unknown.view.status === 'error' ? unknown.view.message : '', /Commit eeeeeee isn’t one of the last 3 on this branch/);

    // Pull requests still load in place, and the local diff on main is Commit Mode again.
    await api(r, '/api/load', { target: { kind: 'pr', number: 7 } });
    const pr = await ready(r);
    assert.equal(pr.doc.prNumber, 7);
    assert.equal(pr.session.commitMode, false);
    await api(r, '/api/load', { target: { kind: 'local' } });
    assert.equal((await ready(r)).session.commitMode, true);
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), [], 'reading commits never touches the repo');
});

test('Commit Mode: uncommitted work is offered and readable, and after a Sync the re-read includes it', async () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', 'main');
  writeFileSync(join(repo, 'src/util.js'), 'export const id = (y) => y;\n');
  const { binDir, logFile } = fakeClaude(SPEC);
  const env = { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) };
  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env });
  try {
    const { doc } = await ready(r);
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    assert.deepEqual(doc.selection, { commits: [head], workingTree: false }, 'uncommitted work is not read until picked');
    assert.deepEqual((await api<CommitListResponse>(r, '/api/commits')).workingTree, { files: 1 });

    await api(r, '/api/load', { target: { kind: 'commits', commits: [], workingTree: true } });
    const wt = await ready(r);
    assert.equal(wt.doc.prTitle, 'Working tree');
    assert.deepEqual(wt.view.files.map((f) => f.path), ['src/util.js']);
    assert.deepEqual(changedPaths(before, snapshot(repo)), [], 'nothing written before Sync');

    wt.doc.sections[0]!.clauses[0]!.currentText = 'If adding throws, `add` rethrows the error.';
    assert.equal((await api<SyncResult>(r, '/api/sync', { doc: wt.doc, mode: 'run' })).ok, true);
    await api(r, '/api/load', { target: { kind: 'current' } });
    const again = await ready(r);
    assert.deepEqual(again.doc.selection, { commits: [], workingTree: true });
    assert.ok(readCalls(logFile).at(-1)!.input.includes('edited by fake claude'), 'the re-read sees the agent’s edit');
  } finally {
    await r.stop();
  }
});

test('Commit Mode after a Sync of a commit reads that commit together with the edits', async () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', 'main');
  const { binDir, logFile } = fakeClaude(SPEC);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { doc } = await ready(r);
    doc.sections[0]!.clauses[0]!.currentText = 'If adding throws, `add` rethrows the error.';
    assert.equal((await api<SyncResult>(r, '/api/sync', { doc, mode: 'run' })).ok, true);
    await api(r, '/api/load', { target: { kind: 'current' } });
    const again = await ready(r);
    assert.deepEqual(again.doc.selection, { commits: doc.selection!.commits, workingTree: true });
    assert.equal(again.doc.prTitle, '1 commit + working tree');
    assert.ok(readCalls(logFile).at(-1)!.input.includes('edited by fake claude'));
  } finally {
    await r.stop();
  }
});

test('a repo on GitLab reviews its local diff: no PRs, no comments, no error, and an explicit PR says why', async () => {
  const repo = makeRepo();
  git(repo, 'remote', 'set-url', 'origin', 'git@gitlab.com:acme/app.git');
  const { binDir } = fakeClaude(SPEC);
  // gh is logged in to github.com, but this remote isn't a GitHub host: what real gh prints.
  installBin(
    binDir,
    'gh',
    "#!/usr/bin/env node\nif (process.argv[2] === 'auth') process.exit(0);\nprocess.stderr.write('none of the git remotes configured for this repository point to a known GitHub host.\\n');\nprocess.exit(1);\n",
  );
  const env = { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) };
  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env });
  try {
    const { doc, view } = await ready(r);
    assert.equal(doc.prNumber, undefined);
    assert.equal(doc.baseBranch, 'main');
    assert.deepEqual(doc.comments, []);
    assert.equal(view.canPostReplies, false);
    assert.equal(view.runBlocked, undefined, 'the local diff can be synced');
    const prs = await api<PrListResponse>(r, '/api/prs');
    assert.deepEqual(prs.prs, []);
    assert.deepEqual(prs.current, { kind: 'local' });
    assert.equal(prs.note, 'This repository’s remotes aren’t on GitHub, so there are no pull requests here.');

    await api(r, '/api/load', { target: { kind: 'pr', number: 5 } });
    const failed = await settled(r);
    assert.equal(failed.view.status, 'error');
    assert.match(failed.view.status === 'error' ? failed.view.message : '', /^Can’t load PR #5\. This repository’s remotes aren’t on GitHub.*pick it from the title above\.$/);
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), []);
});

test('a local-only repo with no remote and no default branch name still boots and explains the next step', async () => {
  const repo = tempDir('trunk');
  git(repo, 'init', '-q', '-b', 'trunk');
  writeFileSync(join(repo, 'a.js'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'checkout', '-qb', 'feat');
  writeFileSync(join(repo, 'a.js'), 'b\n');
  git(repo, 'commit', '-qam', 'change');
  const { binDir, logFile } = fakeClaude(SPEC);
  const ghLog = join(binDir, 'gh-calls');
  installBin(binDir, 'gh', `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(ghLog)}, process.argv.slice(2).join(' ') + '\\n');\n`);
  const env = { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) };

  const r = await boot([], { cwd: repo, env });
  try {
    const { view } = await settled(r);
    assert.deepEqual(view, {
      status: 'empty',
      message: 'No branch to compare against: redline looked for origin/HEAD, main, master and develop.',
      hint: 'Run `redline --base <branch>` with the branch this work started from.',
      offerPrs: false,
    });
    assert.equal((await api<PrListResponse>(r, '/api/prs')).note, 'This repository has no remote, so there are no pull requests here.');
  } finally {
    await r.stop();
  }
  const based = await boot(['--base', 'trunk'], { cwd: repo, env });
  try {
    assert.equal((await ready(based)).doc.baseBranch, 'trunk');
  } finally {
    await based.stop();
  }
  assert.equal(existsSync(ghLog), false, 'no remote: gh is never run');
  assert.equal(readCalls(logFile).length, 1);
});

test('/api/events streams the real steps of a load and a run', async () => {
  const repo = makeRepo();
  const { binDir } = fakeClaude(SPEC, { syncDelayMs: 300 });
  fakeGh(binDir);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: prependPath(binDir) } });
  try {
    const { doc } = await ready(r);
    const loadSteps = (await events(r, async () => {
      await api(r, '/api/load', { target: { kind: 'current' } });
      await settled(r);
    }))
      .flatMap((e) => (e.type === 'activity' ? [`${e.activity.state}:${e.activity.step}`] : []));
    assert.ok(loadSteps.includes('running:Reading the diff of feat against main'), loadSteps.join('\n'));
    assert.ok(loadSteps.at(-1)?.startsWith('done:Ready'), loadSteps.join('\n'));

    const { doc: current } = await ready(r);
    assert.notEqual(current.id, doc.id);
    current.sections[0]!.clauses[0]!.currentText = 'If adding throws, `add` rethrows the error.';
    let blocked = 0;
    const runEvents = await events(r, async () => {
      const run = api<SyncResult>(r, '/api/sync', { doc: current, mode: 'run' });
      await new Promise((res) => setTimeout(res, 150));
      blocked = (await rawPost(r, '/api/load', { target: { kind: 'current' } })).status;
      return run;
    });
    assert.equal(blocked, 409, 'reloading waits for Claude Code to finish editing');
    const steps = runEvents.flatMap((e) => (e.type === 'activity' && e.activity.kind === 'sync' ? [`${e.activity.state}:${e.activity.step}`] : []));
    assert.deepEqual(steps, ['running:Starting Claude Code', 'running:Editing src/app.js', 'done:Synced — 1 file modified in 1s']);
    assert.ok(runEvents.some((e) => e.type === 'log' && e.line.endsWith('Change 1: edited src/app.js')), 'Claude’s notes are in the log');
  } finally {
    await r.stop();
  }
});

/* ---- Codex ---- */

type CodexCall = { args: string[]; cwd: string; input: string; schema: Record<string, unknown> | null };
const codexCalls = (logFile: string): CodexCall[] => readCalls(logFile) as CodexCall[];
const after = (args: string[], flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const isInside = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}${sep}`);

test('with only codex installed, redline uses it, read-only, leaving its schema and scratch files only under the cache', async () => {
  const repo = makeRepo();
  const cache = tempDir('cache');
  const { binDir, logFile } = fakeCodex(SPEC);
  const env = { XDG_CACHE_HOME: cache, PATH: isolatedPath(binDir) };
  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env });
  try {
    const { doc, session } = await ready(r);
    assert.equal(session.activeAgent, 'codex');
    assert.deepEqual(session.providers, { claude: { installed: false, loggedIn: false }, codex: { installed: true, loggedIn: true }, agy: { installed: false, loggedIn: false } });
    assert.equal(doc.sections[0]?.clauses[0]?.originalText, SPEC.sections[0]!.clauses[0]!.text);
    assert.match(r.output(), /agent → Codex/);

    const [spec] = codexCalls(logFile);
    assert.ok(spec);
    const args = spec.args;
    assert.equal(args[0], 'exec');
    for (const flag of ['--json', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check']) assert.ok(args.includes(flag), flag);
    assert.equal(after(args, '--sandbox'), 'read-only');
    assert.equal(args.at(-1), '-', 'the prompt arrives on stdin');
    assert.match(spec.input, /You reverse-engineer a code diff/);
    assert.ok(spec.input.includes(`Repository: ${repo}`), spec.input.slice(-300));

    // Zero trace: the schema, the answer file and Codex's working directory are all under the cache.
    const root = join(cache, 'redline-pr');
    const schema = after(args, '--output-schema')!;
    const answer = after(args, '--output-last-message')!;
    assert.equal(schema, join(root, 'schemas', 'spec-schema.json'));
    for (const path of [schema, answer, spec.cwd, after(args, '--cd')!]) {
      assert.ok(isInside(path, root), `${path} is under the cache`);
      assert.ok(!isInside(path, repo), `${path} is not in the repo`);
    }
    assert.equal(spec.schema?.additionalProperties, false, 'the schema was on disk, strict, when Codex started');
    assert.ok(existsSync(schema));
    assert.equal(existsSync(spec.cwd), false, 'the scratch dir is gone afterwards');
    assert.equal(existsSync(answer), false);
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), [], 'loading with Codex left every byte of the repo, .git included, alone');
});

test('Sync with Codex runs in the repo with workspace-write, streams its steps, and names the session to resume', async () => {
  const repo = makeRepo();
  const { binDir, logFile } = fakeCodex(SPEC);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(binDir) } });
  try {
    const { doc } = await ready(r);
    const clause = doc.sections[0]!.clauses[0]!;
    const edited = { ...doc, sections: [{ ...doc.sections[0]!, clauses: [{ ...clause, currentText: 'If adding throws, `add` rethrows.' }] }] };
    const before = snapshot(repo);
    let result: SyncResult | undefined;
    const seen = await events(r, async () => {
      result = await api<SyncResult>(r, '/api/sync', { doc: edited, mode: 'run' });
    });
    assert.ok(result);
    assert.equal(result.ok, true, result.summary);
    assert.match(result.summary, /^Synced — 1 file modified in \d+s$/);
    assert.deepEqual(result.changes?.files, ['src/app.js']);
    assert.deepEqual(changedPaths(before, snapshot(repo)), ['src/app.js'], 'only the edit lands in the repo');
    assert.equal(result.agent?.name, 'codex');
    assert.equal(result.agent?.output, 'Change 1: edited src/app.js');
    assert.equal(result.agent?.resume, `cd ${repo} && codex resume thread-1`);

    const sync = codexCalls(logFile).at(-1)!;
    assert.equal(sync.cwd, repo);
    assert.equal(after(sync.args, '--sandbox'), 'workspace-write');
    assert.equal(sync.args.includes('--ephemeral'), false, 'the session is kept, so it can be resumed');
    assert.match(sync.input, /REQUIRED behavior: If adding throws, `add` rethrows\./);

    const steps = seen.flatMap((e) => (e.type === 'activity' && e.activity.kind === 'sync' ? [`${e.activity.state}:${e.activity.step}`] : []));
    assert.deepEqual([...new Set(steps)].slice(0, 2), ['running:Starting Codex', 'running:Editing src/app.js']);
  } finally {
    await r.stop();
  }
});

test('with only agy ready, plain redline uses it: read-only permissions, from outside the repo, the prompt on stdin', async () => {
  const repo = makeRepo();
  const { binDir, logFile } = fakeAgy(SPEC);
  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(binDir) } });
  try {
    const { doc, session } = await ready(r);
    assert.equal(session.activeAgent, 'agy');
    assert.deepEqual(session.providers.agy, { installed: true, loggedIn: true });
    assert.equal(doc.sections[0]?.clauses[0]?.originalText, SPEC.sections[0]!.clauses[0]!.text);
    assert.match(r.output(), /agent → Antigravity/);

    const [spec] = readCalls(logFile);
    assert.ok(spec);
    assert.equal(after(spec.args, '--add-dir'), repo);
    assert.equal(after(spec.args, '--input-format'), 'stream-json');
    assert.ok(spec.args.includes('--disable-slash-commands'));
    assert.equal(spec.args.includes('-p'), false, 'the diff never goes on the command line');
    const settings = JSON.parse(after(spec.args, '--settings')!) as { permissions: { allow: string[]; deny: string[] } };
    assert.deepEqual(settings.permissions.allow, [`read_file(${repo})`]);
    for (const rule of ['command(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)']) assert.ok(settings.permissions.deny.includes(rule), rule);
    assert.ok(!isInside(spec.cwd, repo), 'agy starts outside the repo');
    assert.equal(existsSync(spec.cwd), false, 'its scratch dir is gone afterwards');
    assert.match(spec.input, /You reverse-engineer a code diff/);
    assert.match(spec.input, /Shell commands are turned off in this session/);
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), [], 'loading with agy left every byte of the repo, .git included, alone');
});

test('`redline agy` picks it over a ready Claude, and its Sync runs in the repo in agy’s own mode and names the conversation to resume', async () => {
  const repo = makeRepo();
  const claude = fakeClaude(SPEC);
  const { logFile } = fakeAgy(SPEC, { binDir: claude.binDir });
  const r = await boot(['agy'], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(claude.binDir) } });
  try {
    const { doc, session } = await ready(r);
    assert.equal(session.activeAgent, 'agy');
    const clause = doc.sections[0]!.clauses[0]!;
    const edited = { ...doc, sections: [{ ...doc.sections[0]!, clauses: [{ ...clause, currentText: 'If adding throws, `add` rethrows.' }] }] };
    const before = snapshot(repo);
    let result: SyncResult | undefined;
    const seen = await events(r, async () => {
      result = await api<SyncResult>(r, '/api/sync', { doc: edited, mode: 'run', agent: 'agy' });
    });
    assert.ok(result);
    assert.equal(result.ok, true, result.summary);
    assert.deepEqual(changedPaths(before, snapshot(repo)), ['src/app.js'], 'only the edit lands in the repo');
    assert.equal(result.agent?.name, 'agy');
    assert.equal(result.agent?.output, 'Change 1: edited src/app.js');
    assert.equal(result.agent?.resume, `cd ${repo} && agy --conversation fake-conversation-1`);

    const sync = readCalls(logFile).at(-1)!;
    assert.equal(sync.cwd, repo);
    assert.equal(sync.args.includes('--mode'), false, 'agy’s own default mode, as if the user ran it');
    assert.equal(sync.args.includes('--json-schema'), false);
    assert.match(sync.input, /REQUIRED behavior: If adding throws, `add` rethrows\./);
    const steps = seen.flatMap((e) => (e.type === 'activity' && e.activity.kind === 'sync' ? [e.activity.step] : []));
    assert.ok(steps.includes('Editing src/app.js'), steps.join(' | '));
    assert.equal(readCalls(claude.logFile).length, 0, 'Claude was never run');
  } finally {
    await r.stop();
  }
});

test('an agy error result shows its own sentence in the page and writes nothing to the repo', async () => {
  const repo = makeRepo();
  const { binDir } = fakeAgy(SPEC, { failSpec: 'You have exhausted your quota on this model.' });
  const before = snapshot(repo);
  const r = await boot(['agy'], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(binDir) } });
  try {
    const { view } = await settled(r);
    assert.deepEqual(view, { status: 'error', message: 'agy could not generate the spec: You have exhausted your quota on this model.' });
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), []);
});

test('a Codex API error shows its own sentence in the page and writes nothing to the repo', async () => {
  const repo = makeRepo();
  const { binDir } = fakeCodex(SPEC, { failSpec: "The 'gpt-x' model is not supported when using Codex with a ChatGPT account." });
  const before = snapshot(repo);
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(binDir) } });
  try {
    const { view } = await settled(r);
    assert.deepEqual(view, {
      status: 'error',
      message: "codex exec could not generate the spec: The 'gpt-x' model is not supported when using Codex with a ChatGPT account.",
    });
  } finally {
    await r.stop();
  }
  assert.deepEqual(changedPaths(before, snapshot(repo)), []);
});

test('a Codex Sync that fails says why in the result itself, and changes nothing', async () => {
  const repo = makeRepo();
  const reason = "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.";
  const { binDir } = fakeCodex(SPEC, { failSync: reason });
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(binDir) } });
  try {
    const { doc } = await ready(r);
    const clause = doc.sections[0]!.clauses[0]!;
    const edited = { ...doc, sections: [{ ...doc.sections[0]!, clauses: [{ ...clause, currentText: 'If adding throws, `add` rethrows.' }] }] };
    const before = snapshot(repo);
    const result = await api<SyncResult>(r, '/api/sync', { doc: edited, mode: 'run' });
    assert.equal(result.ok, false);
    assert.equal(result.summary, `Codex exited with code 1 after changing 0 files. ${reason}`);
    assert.deepEqual(changedPaths(before, snapshot(repo)), []);
  } finally {
    await r.stop();
  }
});

test('with neither agent ready, or asking for one that is not, redline exits with one calm line', async () => {
  const repo = makeRepo();
  const none = await runCli(['--no-open'], { cwd: repo, env: { PATH: isolatedPath() } });
  assert.equal(none.code, 1);
  assert.match(none.out, /No logged-in agent found\. Log in to Claude Code \("claude auth login"\), the Codex CLI \("codex login"\), or the Antigravity CLI/);
  assert.doesNotMatch(none.out, /at .*\.js:\d+/, 'no stack trace');

  const loggedOut = fakeClaude(SPEC, { loggedIn: false });
  fakeCodex(SPEC, { binDir: loggedOut.binDir, loggedIn: false });
  const bothOut = await runCli(['--no-open'], { cwd: repo, env: { PATH: isolatedPath(loggedOut.binDir) } });
  assert.match(bothOut.out, /No logged-in agent found/);
  const codexOut = await runCli(['codex', '--no-open'], { cwd: repo, env: { PATH: isolatedPath(loggedOut.binDir) } });
  assert.equal(codexOut.code, 1);
  assert.match(codexOut.out, /Codex CLI is not logged in\. Run "codex login" and try again\./);

  const { binDir } = fakeClaude(SPEC);
  const missing = await runCli(['codex', '--no-open'], { cwd: repo, env: { PATH: isolatedPath(binDir) } });
  assert.match(missing.out, /Codex CLI is not installed/);
  const unknown = await runCli(['--no-open'], { cwd: repo, env: { PATH: isolatedPath(binDir), REDLINE_AGENT: 'gemini' } });
  assert.match(unknown.out, /REDLINE_AGENT must be claude, codex, or agy/);
});

test('Claude logged out falls back to Codex without a word; `redline claude` then says how to log in', async () => {
  const repo = makeRepo();
  const claude = fakeClaude(SPEC, { loggedIn: false });
  fakeCodex(SPEC, { binDir: claude.binDir });
  const env = { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(claude.binDir) };
  const r = await boot([], { cwd: repo, env });
  try {
    const { session } = await ready(r);
    assert.equal(session.activeAgent, 'codex');
    assert.deepEqual(session.providers.claude, { installed: true, loggedIn: false });
    assert.doesNotMatch(r.output(), /not logged in/i, 'no complaint about the fallback');
  } finally {
    await r.stop();
  }
  const asked = await runCli(['claude', '--no-open'], { cwd: repo, env });
  assert.equal(asked.code, 1);
  assert.match(asked.out, /Claude Code is not logged in\. Run "claude auth login" and try again\./);
});

test('with both ready: Claude by default, `redline codex 7`-style positionals pick Codex, and each Run names its agent', async () => {
  const repo = makeRepo();
  const claude = fakeClaude(SPEC);
  const codex = fakeCodex(SPEC, { binDir: claude.binDir });
  const env = { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(claude.binDir) };

  // --model is for the launch agent: Claude gets it; a Codex run never sees a Claude model name.
  const r = await boot(['--model', 'opus'], { cwd: repo, env });
  try {
    const { doc, session } = await ready(r);
    assert.equal(session.activeAgent, 'claude');
    assert.deepEqual(session.providers, { claude: { installed: true, loggedIn: true }, codex: { installed: true, loggedIn: true }, agy: { installed: false, loggedIn: false } });
    assert.equal(session.model, 'opus');
    assert.equal(after(readCalls(claude.logFile)[0]!.args, '--model'), 'opus');
    assert.equal(codexCalls(codex.logFile).length, 0);

    const clause = doc.sections[0]!.clauses[0]!;
    const edited = { ...doc, sections: [{ ...doc.sections[0]!, clauses: [{ ...clause, currentText: 'If adding throws, `add` rethrows.' }] }] };
    const result = await api<SyncResult>(r, '/api/sync', { doc: edited, mode: 'run', agent: 'codex' });
    assert.equal(result.agent?.name, 'codex');
    const sync = codexCalls(codex.logFile).at(-1)!;
    assert.equal(sync.args.includes('--model'), false);
    assert.equal(readCalls(claude.logFile).length, 1, 'Claude only wrote the spec');
    assert.equal((await rawPost(r, '/api/sync', { doc: edited, mode: 'run', agent: 'gemini' })).status, 400);
    assert.equal((await rawPost(r, '/api/agent', { agent: 'codex' })).status, 404, 'no session-wide switch any more');
  } finally {
    await r.stop();
  }

  const asked = await boot(['codex'], { cwd: repo, env });
  try {
    const { session } = await ready(asked);
    assert.equal(session.activeAgent, 'codex');
    assert.equal(session.model, 'Codex default model');
  } finally {
    await asked.stop();
  }
});

test('one Sync at a time, across both agents: an overlapping request is a 409, and the lock is released after', async () => {
  const repo = makeRepo();
  const claude = fakeClaude(SPEC, { syncDelayMs: 800 });
  fakeCodex(SPEC, { binDir: claude.binDir });
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(claude.binDir) } });
  try {
    const { doc } = await ready(r);
    const clause = doc.sections[0]!.clauses[0]!;
    const edited = { ...doc, sections: [{ ...doc.sections[0]!, clauses: [{ ...clause, currentText: 'If adding throws, `add` rethrows.' }] }] };
    const first = rawPost(r, '/api/sync', { doc: edited, mode: 'run', agent: 'claude' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const [sameAgent, otherAgent] = await Promise.all([
      rawPost(r, '/api/sync', { doc: edited, mode: 'run', agent: 'claude' }),
      rawPost(r, '/api/sync', { doc: edited, mode: 'run', agent: 'codex' }),
    ]);
    for (const res of [sameAgent, otherAgent]) {
      assert.equal(res.status, 409);
      assert.deepEqual(JSON.parse(res.body), { error: 'Sync already in progress' });
    }
    assert.equal((await rawPost(r, '/api/load', { target: { kind: 'current' } })).status, 409, 'nor can the spec reload under it');
    const done = await first;
    assert.equal(done.status, 200);
    assert.equal((JSON.parse(done.body) as SyncResult).ok, true);

    // Released: the next request isn't refused for being concurrent (this one is refused as stale instead).
    const later = await rawPost(r, '/api/sync', { doc: edited, mode: 'run', agent: 'codex' });
    assert.equal(later.status, 409);
    assert.match(JSON.parse(later.body).error as string, /already applied/);
  } finally {
    await r.stop();
  }
});

test('the lock is released when the agent fails, too', async () => {
  const repo = makeRepo();
  const { binDir } = fakeCodex(SPEC, { failSync: 'boom' });
  const r = await boot([], { cwd: repo, env: { XDG_CACHE_HOME: tempDir('cache'), PATH: isolatedPath(binDir) } });
  try {
    const { doc } = await ready(r);
    const clause = doc.sections[0]!.clauses[0]!;
    const edited = { ...doc, sections: [{ ...doc.sections[0]!, clauses: [{ ...clause, currentText: 'If adding throws, `add` rethrows.' }] }] };
    for (let i = 0; i < 2; i++) {
      const res = await rawPost(r, '/api/sync', { doc: edited, mode: 'run' });
      assert.equal(res.status, 200, `run ${i + 1} is not locked out: ${res.body}`);
      assert.equal((JSON.parse(res.body) as SyncResult).ok, false);
    }
  } finally {
    await r.stop();
  }
});
