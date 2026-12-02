// A one-shot answer is a prompt in and text out. The prompt carries schema
// and whatever SQL and error text the user pasted, so a model that could
// act — read a repo's .env, run a shell, call a database MCP server — could
// be steered by that text into doing it. These fail the build if the
// one-shot arguments ever hand a CLI its tools back, if a tool or model
// name from the window can reach `spawn` unchecked, or if the seed
// investigation's deny list loses a kind of secrets file.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => [] as Array<{ cmd: string; args: string[] }>);
vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: string[]) => {
    spawned.push({ cmd, args });
    throw new Error('not in tests');
  },
}));

import { AI_TOOLS, investigateArgs, isAiTool, modelProblem, oneShotArgs, runInvestigation, runOneShot } from './ai';

beforeEach(() => {
  spawned.length = 0;
});

describe('oneShotArgs', () => {
  it('gives claude no tools, no MCP servers, and nothing that would ask', () => {
    const args = oneShotArgs('claude', '');
    expect(args).toContain('--tools=');
    expect(args.filter((a) => a.startsWith('--tools'))).toEqual(['--tools=']);
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--permission-mode=dontAsk');
    expect(args.join(' ')).not.toMatch(/--mcp-config|--allowedTools|--dangerously|bypassPermissions|--add-dir/);
  });

  it('holds codex to its read-only sandbox with no MCP servers', () => {
    const args = oneShotArgs('codex', '');
    expect(args.slice(0, 1)).toEqual(['exec']);
    expect(args).toContain('--sandbox=read-only');
    expect(args.join(' ')).toContain('-c mcp_servers={}');
    expect(args.join(' ')).not.toMatch(/danger|full-auto|workspace-write|bypass/);
    // The prompt is read from stdin, last.
    expect(args[args.length - 1]).toBe('-');
  });

  it('holds gemini to the default approval mode, which drops shell, edit and write when non-interactive', () => {
    const args = oneShotArgs('gemini', '');
    expect(args).toContain('--approval-mode=default');
    // `plan` is not on every gemini version; one that lacks it refuses to start.
    expect(args).not.toContain('--approval-mode=plan');
    expect(args.join(' ')).not.toMatch(/--yolo|-y\b|auto_edit|=yolo/);
  });

  it('passes a model as a single --model= token for every tool', () => {
    for (const tool of AI_TOOLS) {
      const args = oneShotArgs(tool, 'acme-fast');
      expect(args).toContain('--model=acme-fast');
      expect(args).not.toContain('-m');
      expect(args).not.toContain('--model');
    }
    expect(oneShotArgs('claude', '').some((a) => a.startsWith('--model'))).toBe(false);
  });
});

describe('what reaches spawn', () => {
  it('knows the three tools and nothing else', () => {
    expect(AI_TOOLS.every(isAiTool)).toBe(true);
    for (const bad of ['bash', 'claude ', '../claude', '', undefined, 1]) expect(isAiTool(bad)).toBe(false);
  });

  it('refuses a model that is a flag, or not one token', () => {
    expect(modelProblem('')).toBeNull();
    expect(modelProblem('haiku')).toBeNull();
    expect(modelProblem('gpt-5.4-mini')).toBeNull();
    expect(modelProblem('acme/model:latest')).toBeNull();
    expect(modelProblem('--dangerously-skip-permissions')).not.toBeNull();
    expect(modelProblem('-m')).not.toBeNull();
    expect(modelProblem('haiku --tools=Bash')).not.toBeNull();
    expect(modelProblem('haiku\n')).not.toBeNull();
    expect(modelProblem('haiku\u0000')).not.toBeNull();
    expect(modelProblem('x'.repeat(201))).not.toBeNull();
  });

  it('runOneShot spawns nothing for an unknown tool or a bad model', async () => {
    const tool = await runOneShot('bash' as never, 'hi');
    expect(tool.ok).toBe(false);
    const model = await runOneShot('claude', 'hi', { model: '--dangerously-skip-permissions' });
    expect(model.ok).toBe(false);
    expect(model.error).toMatch(/model name/);
    expect(spawned).toEqual([]);
  });

  it('runInvestigation spawns nothing for a bad model', async () => {
    const job = runInvestigation('hi', { cwd: '/work/acme', model: '-x', onStep: () => undefined });
    expect((await job.result).ok).toBe(false);
    expect(spawned).toEqual([]);
  });
});

describe('the seed investigation deny list', () => {
  const deny = (args: string[]) => args.find((a) => a.startsWith('--disallowedTools='))!;

  it('covers every kind of secrets file repoScan never opens, and the usual home-directory ones', () => {
    const rules = deny(investigateArgs(''));
    for (const name of [
      '.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore',
      'secret*', 'credentials*', 'id_rsa*', 'id_ed25519*', '.npmrc', '.pgpass', '.netrc',
    ]) {
      expect(rules, name).toContain(`Read(./**/${name})`);
      expect(rules, name).toContain(`Read(./${name})`);
    }
    for (const dir of ['.aws', '.ssh', 'secrets']) {
      expect(rules, dir).toContain(`Read(./**/${dir}/**)`);
    }
  });

  it('denies the same in every extra repo, by absolute path', () => {
    const rules = deny(investigateArgs('', ['/code/acme-billing']));
    expect(rules).toContain('Read(//code/acme-billing/**/credentials*)');
    expect(rules).toContain('Read(//code/acme-billing/**/.ssh/**)');
    expect(rules).toContain('Read(//code/acme-billing/**/*.p12)');
  });

  it('keeps every rule free of the comma that separates them', () => {
    const rules = deny(investigateArgs('', ['/code/acme-billing'])).slice('--disallowedTools='.length).split(',');
    expect(rules.every((r) => /^Read\([^,()]+\)$/.test(r))).toBe(true);
  });
});
