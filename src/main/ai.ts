// AI on the user's own CLI login.
//
// The invocation shape is lifted from overgit's src/main/cli.ts, which took
// it from overcli's reviewer.ts — the documented one-shot, prompt-on-stdin
// forms. That code is already right; only the prompts here are new.
//
// The deal this makes is the point of the feature: no API key, no
// subscription, no account. If you have `claude` installed and logged in,
// overdb uses it. If you don't, the AI surface hides rather than nagging.

import { spawn } from 'node:child_process';

export type AiTool = 'claude' | 'codex' | 'gemini';
export const AI_TOOLS: AiTool[] = ['claude', 'codex', 'gemini'];

/// The tool name is the program main runs, and it arrives over IPC. Only
/// the three names above are ever spawned.
export function isAiTool(tool: unknown): tool is AiTool {
  return typeof tool === 'string' && (AI_TOOLS as string[]).includes(tool);
}

/// Why a model name cannot be passed to a CLI, or null when it can.
///
/// The name comes from Settings, which the window writes. It is passed as
/// one `--model=<name>` token, so it cannot become a flag of its own — but
/// a name that starts with `-`, or carries whitespace or control
/// characters, is not a model name either, and is refused rather than
/// handed to a parser to guess at.
export function modelProblem(model: string): string | null {
  if (!model) return null;
  if (model.length > 200) return 'That model name is too long.';
  if (model.startsWith('-')) return 'A model name cannot start with "-".';
  if (/[\s\x00-\x1f\x7f]/.test(model)) return 'A model name cannot contain spaces or control characters.';
  return null;
}

/// Long enough for a real answer over a wide schema, short enough that a
/// wedged CLI doesn't leave the panel spinning forever.
const TIMEOUT_MS = 90_000;

export function probe(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, ['--version'], { env: process.env });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

export async function detectTools(): Promise<Record<AiTool, boolean>> {
  const [claude, codex, gemini] = await Promise.all(AI_TOOLS.map((t) => probe(t)));
  return { claude, codex, gemini };
}

/// Every one of the three CLIs takes a model flag, which is what makes a
/// "fast tier" possible without a second provider: the same login, a cheaper
/// model, for the things that fire often. Only claude ships a stable short
/// alias, so the others default to empty (the CLI's own default) and are
/// overridable in Settings rather than guessed at — a wrong model name is a
/// hard error, and a broken default would be worse than no fast tier.
export const DEFAULT_FAST_MODELS: Record<AiTool, string> = {
  claude: 'haiku',
  codex: '',
  gemini: '',
};

/// One token, `--model=<name>`, which all three CLIs accept: a separate
/// value argument is one a parser can be talked into reading as a flag.
/// Callers check `modelProblem` first.
function modelFlag(model: string): string[] {
  return model ? [`--model=${model}`] : [];
}

/// Everything after the tool's name, for a one-shot answer.
///
/// A one-shot is a prompt in and text out, and it must be nothing more:
/// the prompt carries schema, and sometimes a statement and an error the
/// user pasted, and a model with tools could act on any of it — read the
/// repo's .env, run a shell, call a database MCP server. So each CLI runs
/// with every tool it lets us take away taken away:
///
///   claude -p -   : print mode, prompt from stdin. `--tools=` is no tools
///                   at all, `--strict-mcp-config` with no config is no MCP
///                   servers, and dontAsk refuses anything that would ask.
///   codex exec -  : non-interactive exec; --skip-git-repo-check lets it
///                   run from any cwd, which matters because overdb has no
///                   repo of its own to sit in. The read-only sandbox stops
///                   its shell writing or reaching the network, and the
///                   `mcp_servers` override drops the user's MCP servers.
///   gemini -p -   : same shape as claude. The default approval mode, said
///                   out loud so a user's settings cannot raise it: run
///                   non-interactively, gemini leaves out every tool that
///                   would ask for confirmation, which is its shell, edit
///                   and write tools. Not `plan`, which older gemini
///                   versions do not have and refuse to start with.
///
/// `src/main/aiOneShot.test.ts` fails if any of these goes missing.
export function oneShotArgs(tool: AiTool, model: string): string[] {
  switch (tool) {
    case 'claude':
      return ['-p', '-', '--tools=', '--strict-mcp-config', '--permission-mode=dontAsk', '--no-session-persistence', ...modelFlag(model)];
    case 'gemini':
      return ['-p', '-', '--approval-mode=default', ...modelFlag(model)];
    case 'codex':
      return ['exec', '--skip-git-repo-check', '--sandbox=read-only', '-c', 'mcp_servers={}', ...modelFlag(model), '-'];
  }
}

/// codex interleaves its own section headers with the answer; keep only the
/// `codex` section, falling back to the raw text if the shape changes.
function extractCodexBody(raw: string): string {
  if (!raw) return '';
  const parts: string[] = [];
  let inCodex = false;
  for (const line of raw.split('\n')) {
    const m = line.match(/^\[[^\]]+\]\s*([a-z_]+)\s*$/);
    if (m) {
      inCodex = m[1] === 'codex';
      continue;
    }
    if (inCodex) parts.push(line);
  }
  return parts.join('\n').trim() || raw.trim();
}

export interface AiResult {
  ok: boolean;
  output: string;
  error?: string;
  tool: AiTool;
}

export function runOneShot(
  tool: AiTool,
  prompt: string,
  opts: { model?: string; timeoutMs?: number } = {},
): Promise<AiResult> {
  // Both arrive from the window (the tool directly, the model through
  // Settings). Checked here, before anything is spawned, so every caller
  // gets the check whether or not it remembered to make it.
  if (!isAiTool(tool)) return Promise.resolve({ ok: false, output: '', error: 'Unknown AI tool.', tool });
  const bad = modelProblem(opts.model ?? '');
  if (bad) return Promise.resolve({ ok: false, output: '', error: bad, tool });
  return new Promise((resolve) => {
    const child = spawn(tool, oneShotArgs(tool, opts.model ?? ''), { env: process.env });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (r: AiResult) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      const seconds = Math.round((opts.timeoutMs ?? TIMEOUT_MS) / 1000);
      done({ ok: false, output: stdout, error: `${tool} took longer than ${seconds}s — aborted.`, tool });
    }, opts.timeoutMs ?? TIMEOUT_MS);

    child.stdout.on('data', (b) => (stdout += b.toString('utf-8')));
    child.stderr.on('data', (b) => (stderr += b.toString('utf-8')));
    child.on('error', () =>
      done({ ok: false, output: '', error: `${tool} is not installed or not on PATH.`, tool }),
    );
    child.on('close', (code) => {
      clearTimeout(timer);
      const body = tool === 'codex' ? extractCodexBody(stdout) : stdout.trim();
      if (code === 0 && body) done({ ok: true, output: body, tool });
      else done({ ok: false, output: body, error: stderr.trim() || `${tool} exited with ${code}`, tool });
    });

    // The CLI can exit on a bad --model before it drains stdin. Unlistened,
    // that EPIPE is an uncaught exception in the Electron main process.
    child.stdin.on('error', () => undefined);
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/// Pull fenced SQL out of a prose answer, so the Insert button has something
/// exact to put in the editor rather than the model's whole reply.
export function extractSql(markdown: string): string | null {
  const fenced = /```(?:sql)?\s*\n([\s\S]*?)```/gi;
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fenced.exec(markdown))) blocks.push(m[1].trim());
  const best = blocks.filter(Boolean).sort((a, b) => b.length - a.length)[0];
  return best ?? null;
}

// ---- reading a repo, read-only ------------------------------------------
//
// The seed flow is the one place a model looks at more than a prompt: to
// seed data the app will actually accept it has to know what the schema
// cannot say — which strings a status column holds, what a JSON column
// looks like, which rules live only in code. So it runs inside the linked
// repo with file tools.
//
// Only claude, because only claude can be held to read-only file tools with
// no shell. That matters more than it sounds: a repo usually holds a `.env`
// with the database's own credentials, and an agent with a shell could
// connect to the database directly and walk straight past the write gate.
// codex's read-only sandbox still runs shell commands, and gemini's approval
// mode is not a tool list — so both stay schema-only in this flow.
//
// What the arguments below guarantee, each on its own:
//   --tools            the only tools that exist are Read, Grep and Glob
//   --restricted       code-running tools gone, file tools confined to the
//                      repo, the user's and the repo's settings ignored
//   --strict-mcp-config  no MCP servers, so no database MCP either
//   --disallowedTools  Read denied on dotenv files (Grep and Glob honour it)
//   --permission-mode dontAsk  anything that would prompt is refused
// `src/main/seedNeverExecutes.test.ts` fails if any of these goes missing.

/// The only tools the investigation may use.
export const INVESTIGATE_TOOLS = ['Read', 'Grep', 'Glob'] as const;

/// Files the investigation may not read, as gitignore-style names. The same
/// set src/main/repoScan.ts never opens — dotenv files, keys and keystores,
/// anything called secret(s) or credentials — plus the credential files
/// other tools keep in a home directory, which a monorepo or a dotfiles
/// checkout sometimes carries.
export const SECRET_FILES = [
  '.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore',
  'secret*', 'credentials*', 'id_rsa*', 'id_ed25519*', '.npmrc', '.pgpass', '.netrc',
] as const;
/// Directories whose every file is off limits.
export const SECRET_DIRS = ['secrets', '.aws', '.ssh'] as const;

/// `Read(...)` deny rules for one root: `./` for the working directory, or
/// an absolute path, which claude's rule syntax spells with a leading `/`.
function denyUnder(root: string): string[] {
  return [
    ...SECRET_FILES.flatMap((f) => [`Read(${root}/${f})`, `Read(${root}/**/${f})`]),
    ...SECRET_DIRS.flatMap((d) => [`Read(${root}/${d}/**)`, `Read(${root}/**/${d}/**)`]),
  ];
}

/// Everything after `claude`. `=` forms throughout: the variadic options
/// would otherwise swallow the arguments after them.
/// `addDirs`: more repos claude may read besides the working directory —
/// with their secrets denied the same way, by absolute path.
export function investigateArgs(model: string, addDirs: readonly string[] = []): string[] {
  const deny = denyUnder('.');
  for (const d of addDirs) deny.push(...denyUnder(`/${d}`));
  return [
    '-p',
    '-',
    '--output-format=stream-json',
    '--verbose',
    `--tools=${INVESTIGATE_TOOLS.join(',')}`,
    '--restricted',
    '--strict-mcp-config',
    `--disallowedTools=${deny.join(',')}`,
    ...addDirs.flatMap((d) => ['--add-dir', d]),
    '--permission-mode=dontAsk',
    '--no-session-persistence',
    ...modelFlag(model),
  ];
}

export interface InvestigationStep {
  kind: 'read' | 'grep' | 'glob' | 'note';
  text: string;
}

/// One line of stream-json, reduced to what the log shows: which file was
/// read, what was searched for. Never a file's contents.
export function stepsFromStreamLine(line: string, cwd: string): InvestigationStep[] {
  let event: { type?: string; message?: { content?: unknown } };
  try {
    event = JSON.parse(line);
  } catch {
    return [];
  }
  if (event.type !== 'assistant' || !Array.isArray(event.message?.content)) return [];
  const rel = (p: unknown) => {
    const s = typeof p === 'string' ? p : '';
    return s.startsWith(`${cwd}/`) ? s.slice(cwd.length + 1) : s;
  };
  const steps: InvestigationStep[] = [];
  for (const part of event.message!.content as Array<Record<string, unknown>>) {
    if (part.type !== 'tool_use') continue;
    const input = (part.input ?? {}) as Record<string, unknown>;
    if (part.name === 'Read') steps.push({ kind: 'read', text: rel(input.file_path) });
    else if (part.name === 'Grep') {
      const where = input.path ? ` in ${rel(input.path)}` : input.glob ? ` in ${String(input.glob)}` : '';
      steps.push({ kind: 'grep', text: `"${String(input.pattern ?? '')}"${where}` });
    } else if (part.name === 'Glob') steps.push({ kind: 'glob', text: String(input.pattern ?? '') });
  }
  return steps;
}

/// The final answer out of a stream-json transcript: the `result` event.
export function resultFromStream(stdout: string): { ok: boolean; text: string } | null {
  const lines = stdout.split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const event = JSON.parse(lines[i]) as { type?: string; result?: unknown; is_error?: boolean };
      if (event.type === 'result') {
        return { ok: !event.is_error, text: typeof event.result === 'string' ? event.result : '' };
      }
    } catch {
      /* a partial line */
    }
  }
  return null;
}

export interface Investigation {
  result: Promise<AiResult>;
  cancel(): void;
}

export function runInvestigation(
  prompt: string,
  opts: { cwd: string; addDirs?: readonly string[]; model?: string; timeoutMs?: number; onStep: (step: InvestigationStep) => void },
): Investigation {
  const bad = modelProblem(opts.model ?? '');
  if (bad) {
    return { result: Promise.resolve({ ok: false, output: '', error: bad, tool: 'claude' }), cancel: () => undefined };
  }
  const child = spawn('claude', investigateArgs(opts.model ?? '', opts.addDirs ?? []), { cwd: opts.cwd, env: process.env });
  let stdout = '';
  let stderr = '';
  let pending = '';
  let settled = false;
  let resolveResult: (r: AiResult) => void = () => undefined;
  const result = new Promise<AiResult>((resolve) => (resolveResult = resolve));
  const done = (r: AiResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolveResult(r);
  };
  const kill = () => {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  };

  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const timer = setTimeout(() => {
    kill();
    done({ ok: false, output: '', error: `claude took longer than ${Math.round(timeoutMs / 60_000)} minutes — aborted.`, tool: 'claude' });
  }, timeoutMs);

  child.stdout.on('data', (b) => {
    const chunk = b.toString('utf-8');
    stdout += chunk;
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) for (const step of stepsFromStreamLine(line, opts.cwd)) opts.onStep(step);
  });
  child.stderr.on('data', (b) => (stderr += b.toString('utf-8')));
  child.on('error', () => done({ ok: false, output: '', error: 'claude is not installed or not on PATH.', tool: 'claude' }));
  child.on('close', (code) => {
    const final = resultFromStream(stdout);
    if (code === 0 && final?.ok && final.text) done({ ok: true, output: final.text, tool: 'claude' });
    else {
      // An older claude without one of the flags above fails here, and says
      // which: better an error naming `--restricted` than a quieter
      // investigation with a shell in it.
      done({
        ok: false,
        output: final?.text ?? '',
        error: stderr.trim() || final?.text || `claude exited with ${code}`,
        tool: 'claude',
      });
    }
  });
  child.stdin.on('error', () => undefined);
  child.stdin.write(prompt);
  child.stdin.end();

  return {
    result,
    cancel() {
      kill();
      done({ ok: false, output: '', error: 'Stopped.', tool: 'claude' });
    },
  };
}
