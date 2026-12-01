export interface CodeAnchor {
  file: string;
  startLine: number;
  endLine: number;
  hunk: string; // raw unified diff hunk for inline peek
}

export interface ThreadReply {
  author: string;
  body: string;
}

/** An open review thread (or a PR-level comment): the opening comment plus its replies. */
export interface MarginComment {
  id: string;
  author: string;
  body: string;
  file?: string;
  line?: number;
  /** Later messages in the same thread, oldest first. */
  replies?: ThreadReply[];
  /** Replies GitHub has but that weren't fetched (very long threads). */
  omittedReplies?: number;
  /** The PR author wrote the last message: the thread is waiting on the reviewer. */
  replied?: boolean;
  clauseId: string; // maps to SpecClause.id
  replyDraft?: string;
  status: 'open' | 'resolved' | 'pushed_back';
}

/** A review thread left out of the margin and the prompt because GitHub marks it resolved or outdated. */
export interface HiddenThread {
  id: string;
  author: string;
  body: string;
  file?: string;
  reason: 'resolved' | 'outdated';
  replyCount: number;
}

export interface SpecClause {
  id: string;
  originalText: string;
  currentText: string; // mutated when user edits
  anchors: CodeAnchor[];
  riskFlag?: string; // optional 3-5 word subtle callout e.g. "silent error swallow"
}

export interface SpecSection {
  id: string;
  title: string; // e.g. "File Ingestion Flow"
  clauses: SpecClause[];
}

export interface SpecDocument {
  /** Identifies this loaded spec. Edits made against a different (older) spec are refused. */
  id: string;
  prTitle: string;
  prNumber?: number;
  branch: string;
  baseBranch: string;
  sections: SpecSection[];
  comments: MarginComment[];
  /** Resolved and outdated threads: counted and inspectable, never in the margin or the prompt. */
  hiddenThreads?: HiddenThread[];
  /** Commit Mode: the commits (and uncommitted work) this spec reads, instead of a branch diff. */
  selection?: CommitSelection;
}

/** Commit Mode's pick: commits on the default branch (full SHAs, oldest first) and/or the working tree. */
export interface CommitSelection {
  commits: string[];
  workingTree: boolean;
}

/* ---- API contract (server <-> web) ---- */

/** The local coding-agent CLIs redline can drive. */
export const AGENT_NAMES = ['claude', 'codex', 'agy'] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
/** The product, for sentences. */
export const AGENT_LABEL: Record<AgentName, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
/** For the Run button and the switch: "Run with Claude". */
export const AGENT_SHORT: Record<AgentName, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };

/** Whether an agent CLI can run here: on PATH, and logged in with its own login. */
export interface ProviderStatus {
  installed: boolean;
  loggedIn: boolean;
}
export type ProviderStatuses = Record<AgentName, ProviderStatus>;

export interface SessionInfo {
  /** Repository root, with the home directory shortened to ~. */
  repo: string;
  /** The branch checked out in the repo (as of the last load). */
  branch: string;
  demo: boolean;
  dryRun: boolean;
  /** The model the launch agent was asked for, or its CLI's default. */
  model: string;
  /** Out-of-repo directory where plans, exports, and caches are written. */
  artifactDir: string;
  /** Picked at launch: writes the spec, and is the primary Run button. */
  activeAgent: AgentName;
  /** Each agent CLI's install and login state (as of launch, or the last Refresh). */
  providers: ProviderStatuses;
  /** On the default branch with no PR: the title picks commits instead of pull requests. */
  commitMode: boolean;
}

/** A file in the reviewed diff, with its line counts. */
export interface ChangedFile {
  path: string;
  additions: number;
  deletions: number;
}

/** What the server has loaded right now. */
export type SpecView =
  | { status: 'loading'; label: string }
  | {
      status: 'ready';
      doc: SpecDocument;
      /** Every reviewed file in the diff, for the Files list. */
      files: ChangedFile[];
      canPostReplies: boolean;
      /** Why Run with Claude Code is unavailable for this spec, if it is. */
      runBlocked?: string;
      /** The last Run for this spec. After a real, successful one the spec is stale until re-analyzed. */
      result?: SyncResult;
    }
  | {
      status: 'empty';
      message: string;
      /** What to do next, in one sentence. */
      hint: string;
      /** GitHub works here, so the PR list is worth offering. */
      offerPrs: boolean;
    }
  | { status: 'error'; message: string };

export interface SpecResponse {
  session: SessionInfo;
  view: SpecView;
}

/** What to load: the current branch's PR (or its local diff), a specific PR, or the local diff. */
export type LoadTarget =
  | { kind: 'auto' }
  | { kind: 'local' }
  | { kind: 'pr'; number: number }
  | { kind: 'current' }
  | ({ kind: 'commits' } & CommitSelection);

export interface PrListItem {
  number: number;
  title: string;
  author: string;
  headRefName: string;
  /** This PR's branch is what's checked out, so Claude Code can apply edits to it. */
  checkedOut: boolean;
}

export interface PrListResponse {
  prs: PrListItem[];
  branch: string;
  /** What's loaded now. */
  current: { kind: 'pr'; number: number } | { kind: 'local' } | null;
  /** Why the list is empty or incomplete, in one sentence. */
  note?: string;
}

/** A recent commit on the default branch, for the Commit Mode switcher. */
export interface CommitListItem {
  sha: string;
  subject: string;
  /** Committer time, in seconds since the epoch. */
  time: number;
}

export interface CommitListResponse {
  branch: string;
  /** The last commits on the branch (first parents only), newest first. */
  commits: CommitListItem[];
  /** Uncommitted changes to tracked files, or null when the working tree matches HEAD. */
  workingTree: { files: number } | null;
  /** What the loaded spec reads, if one is loaded. */
  current: CommitSelection | null;
}

/* ---- Live progress (Server-Sent Events on /api/events) ---- */

export interface Activity {
  id: number;
  kind: 'spec' | 'sync';
  state: 'running' | 'done' | 'error';
  /** The real current step, e.g. "Editing src/ingest.py". */
  step: string;
  startedAt: number;
  endedAt?: number;
}

export type ServerEvent =
  | { type: 'activity'; activity: Activity }
  | { type: 'log'; id: number; line: string }
  /** The loaded spec changed; refetch /api/spec. */
  | { type: 'view' };

/** One edited sentence in the surgical spec.diff. */
export interface SpecDiffEntry {
  clauseId: string;
  sectionTitle: string;
  before: string;
  after: string;
  anchors: CodeAnchor[];
  comments: MarginComment[];
}

/** A teammate comment the user chose to answer instead of changing code. */
export interface PushBack {
  comment: MarginComment;
  clauseText: string;
}

export interface ReplyDraft {
  commentId: string;
  author: string;
  commentBody: string;
  body: string;
}

export interface SyncPlan {
  entries: SpecDiffEntry[];
  pushBacks: PushBack[];
  replies: ReplyDraft[];
  targetFiles: string[];
  specDiff: string; // plain-text spec.diff
  prompt: string; // exact prompt that would be piped to `claude -p` or `codex exec`
  markdown: string; // redline-sync.md export
}

export type SyncMode = 'run' | 'export';

export interface SyncRequest {
  doc: SpecDocument;
  mode: SyncMode;
  /** Which agent runs it; the launch agent when omitted. */
  agent?: AgentName;
}

/** Post the user's written replies. Separate from running code changes, and never automatic. */
export interface PostRepliesRequest {
  doc: SpecDocument;
  commentIds: string[];
}

export interface PostedReply {
  commentId: string;
  ok: boolean;
  error?: string;
}

/** What the agent changed in the working tree during a run. */
export interface WorkingTreeChange {
  /** Paths whose contents changed (tracked) or that appeared (untracked). */
  files: string[];
  /** Unified diff of the changed tracked files against HEAD. */
  diff: string;
}

export interface SyncResult {
  mode: SyncMode;
  /** What actually happened, in one sentence. */
  summary: string;
  ok: boolean;
  writtenFile?: string;
  /** The agent that ran, when one did. */
  agent?: {
    name: AgentName;
    exitCode: number;
    output: string;
    /** The saved session id. */
    sessionId?: string;
    /** Continues that session in a terminal: `cd <repo> && claude --resume <id>` (or `codex resume <id>`). */
    resume?: string;
  };
  changes?: WorkingTreeChange;
  elapsedMs?: number;
}

export interface ApiError {
  error: string;
}
