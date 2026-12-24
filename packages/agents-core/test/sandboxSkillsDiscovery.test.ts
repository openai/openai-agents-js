import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  dir,
  file,
  skills,
  Manifest,
  prepareSandboxAgent,
  SandboxAgent,
  SandboxWorkspaceReadNotFoundError,
  SandboxWorkspaceScope,
} from '../src/sandbox';
import { localDirLazySkillSource } from '../src/sandbox/local';
import { scriptedSandboxSession } from '../src/testing';
import { RunContext } from '../src/runContext';

describe('Skills discovery', () => {
  it('skips invalid UTF-8 in lazy local skills when listing and loading', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agents-skill-utf8-'));
    try {
      for (const name of ['bad-description', 'bad-body', 'good']) {
        mkdirSync(join(root, name));
      }
      writeFileSync(
        join(root, 'bad-description', 'SKILL.md'),
        '---\ndescription: Caf\xe9\n---\n',
        'latin1',
      );
      writeFileSync(
        join(root, 'bad-body', 'SKILL.md'),
        '---\nname: good\n---\n\xff',
        'latin1',
      );
      writeFileSync(
        join(root, 'good', 'SKILL.md'),
        '---\ndescription: Caf\uFFFD\n---\n',
      );

      const session = scriptedSandboxSession([
        { method: 'pathExists', result: false },
        { method: 'materializeEntry', result: undefined },
      ]);
      session.state.manifest = new Manifest({
        extraPathGrants: [{ path: root, readOnly: true }],
      });
      const capability = skills({
        lazyFrom: localDirLazySkillSource(root),
      }).bind(session);
      const instructions = await capability.instructions(
        session.state.manifest,
      );
      expect(instructions).toContain('- good: Caf\uFFFD (file: .agents/good)');
      expect(instructions).not.toContain('bad-description');
      expect(instructions).not.toContain('bad-body');

      const [loadSkill] = capability.tools();
      if (loadSkill.type !== 'function') {
        throw new Error('Expected a load_skill function tool.');
      }
      const load = (skill_name: string) =>
        loadSkill.invoke(new RunContext(), JSON.stringify({ skill_name }));
      await expect(load('bad-description')).resolves.toBe(
        'An error occurred while running the tool.',
      );
      expect(session.calls).toHaveLength(0);
      await expect(load('good')).resolves.toEqual({
        status: 'loaded',
        skill_name: 'good',
        path: '.agents/good',
      });
      expect(session.calls[1].args[0]).toMatchObject({
        path: '.agents/good',
        entry: { type: 'local_dir', src: `${root}/good` },
      });
      session.assertComplete();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops the last eager skill when its file disappears between prompts', async () => {
    const entry = { name: 'review', path: 'review', type: 'dir' } as const;
    const session = scriptedSandboxSession([
      { method: 'listDir', result: [entry] },
      { method: 'readFile', result: '---\nname: live-review\n---\n' },
      { method: 'listDir', result: [entry] },
      {
        method: 'readFile',
        error: new SandboxWorkspaceReadNotFoundError('deleted skill file'),
      },
    ]);
    const prepared = prepareSandboxAgent({
      agent: new SandboxAgent({
        name: 'skills',
        baseInstructions: 'Base',
        runAs: 'worker',
      }),
      session,
      workspaceScope: SandboxWorkspaceScope.fromCwd('review'),
      capabilities: [
        skills({
          skillsPath: '.',
          from: dir({
            children: {
              review: dir({
                children: { 'SKILL.md': file({ content: 'Bundled review' }) },
              }),
            },
          }),
        }),
      ],
    });

    await expect(prepared.getSystemPrompt(new RunContext())).resolves.toContain(
      '- live-review: No description provided. (file: /workspace/review)',
    );
    const prompt = await prepared.getSystemPrompt(new RunContext());
    expect(prompt).toContain('Base');
    expect(prompt).toContain('Skills are materialized under /workspace\n');
    expect(prompt).not.toContain('### Available skills');
    expect(prompt).not.toContain('(file: /workspace/review)');
    expect(session.calls[2].args).toEqual([{ path: '', runAs: 'worker' }]);
    expect(session.calls[3].args).toEqual([
      { path: 'review/SKILL.md', runAs: 'worker' },
    ]);
    session.assertComplete();
  });

  describe.each(['lazy', 'runtime'] as const)(
    '%s frontmatter discovery',
    (mode) => {
      it.each([
        {
          label: 'wrapped plain description',
          frontmatter: 'description: Review issues\n  and suggest next steps.',
          description: 'Review issues and suggest next steps.',
        },
        {
          label: 'plain description starting on the next line',
          frontmatter:
            'description:\n  Review issues\n  and suggest next steps.',
          description: 'Review issues and suggest next steps.',
        },
        {
          label: 'plain description below a comment with a paragraph break',
          frontmatter: 'description:\n\n  # note\n  First\n\n  Last',
          description: 'First\nLast',
        },
        {
          label: 'plain description with a colon in an inline comment',
          frontmatter: 'description:\n  triage # note: nightly',
          description: 'triage # note: nightly',
        },
        {
          label: 'folded description',
          frontmatter:
            'description: >\n  Review issues.\n  Suggest next steps.',
          description: 'Review issues. Suggest next steps.',
        },
        {
          label: 'literal description',
          frontmatter:
            'description: |\n  Review issues.\n  Suggest next steps.',
          description: 'Review issues.\nSuggest next steps.',
        },
        {
          label: 'plain paragraphs and comments',
          frontmatter:
            'description: First paragraph.\n  # ignored\n\n  Second paragraph.\n  Continued.',
          description: 'First paragraph.\nSecond paragraph. Continued.',
        },
        {
          label: 'folded paragraphs and more-indented lines',
          frontmatter:
            'description: >\n  First paragraph.\n\n  Second paragraph.\n\n    code one\n    code two\n\n  Last paragraph.',
          description:
            'First paragraph.\nSecond paragraph.\n\n  code one\n  code two\n\nLast paragraph.',
        },
        {
          label: 'literal indentation, hashes, quotes and escapes',
          frontmatter:
            'description: |\n  "quoted"\n    indented\n\n  # content\n  \\n is literal',
          description: '"quoted"\n  indented\n\n# content\n\\n is literal',
        },
        {
          label: 'folded document marker',
          frontmatter: 'description: >\n  First\n  ---\n  last',
          description: 'First --- last',
        },
        {
          label: 'literal document marker and key-shaped content',
          frontmatter:
            'description: |\n  First\n  ---\n  name: content\n  description: content',
          description: 'First\n---\nname: content\ndescription: content',
        },
        {
          label: 'folded header indicators and comment',
          frontmatter: 'description: >2- # comment +9\n    first\n  last\n\n',
          description: 'first\nlast',
        },
        {
          label: 'literal header indicators and comment',
          frontmatter: 'description: |+2 # comment\n  first\n    last\n\n',
          description: 'first\n  last',
        },
        {
          label: 'header comments without indentation indicators',
          frontmatter:
            'description: > # comment 9+\n  first\n  last\n # trailing metadata comment',
          description: 'first last',
        },
        {
          label: 'empty block before a dedented comment',
          frontmatter:
            'description: >2\n # metadata comment\n  # another comment',
          description: '',
        },
        {
          label: 'single-line quoted whitespace',
          frontmatter: 'description: "  Keep spaces  "\n\n  # ignored',
          description: '  Keep spaces  ',
        },
        {
          label: 'single-line inline hash',
          frontmatter: "description: 'Review' # keep hash text",
          description: "'Review' # keep hash text",
        },
        {
          label: 'opaque tag text',
          frontmatter: 'description: !custom text',
          description: '!custom text',
        },
        {
          label: 'unresolved alias',
          frontmatter:
            'metadata: &details\n  description: nested\ndescription: *details',
          description: '*details',
        },
        {
          label: 'opaque collection text',
          frontmatter: 'description: [review, triage]',
          description: '[review, triage]',
        },
        {
          label: 'unsupported multiline quoted semantics',
          frontmatter: 'description: "first\n  last"',
          description: '"first',
        },
      ])(
        'renders $label in the skill index',
        async ({ frontmatter, description }) => {
          // Put the name after the scalar to verify that parsing resumes at the next field.
          const markdown = `---\n${frontmatter}\nname: issue-review\n---\n# Body\nname: body-only\n`;
          await expectDiscoveredSkillIndex(
            mode,
            markdown,
            'issue-review',
            description,
          );
        },
      );

      it.each([
        '# comment only',
        'nested: value',
        'triage#tag: nightly',
        '"nested": "value"',
        '- entry',
        '[review, triage]',
        '!custom text',
        '&details\n    nested: value',
        '*details',
        '>\n    first\n    second',
      ])('keeps the description empty for %j below the key', async (body) => {
        const markdown = `---\ndescription:\n  ${body}\nname: issue-review\n---\n`;
        await expectDiscoveredSkillIndex(mode, markdown, 'issue-review', '');
      });

      it.each([
        {
          label: 'nested mapping after root metadata',
          frontmatter:
            'name: issue-review\ndescription: Review issues.\nmetadata:\n  name: nested\n  description: nested',
          name: 'issue-review',
          description: 'Review issues.',
        },
        {
          label: 'nested sequence before root metadata',
          frontmatter:
            'metadata:\n  - name: nested\n    description: nested\nname: issue-review\ndescription: Review issues.',
          name: 'issue-review',
          description: 'Review issues.',
        },
        {
          label: 'only nested metadata',
          frontmatter: 'metadata:\n  name: nested\n  description: nested',
          name: 'review',
          description: 'No description provided.',
        },
        {
          label: 'consistently indented root fields',
          frontmatter:
            '  name: issue-review\n  description: >2\n    Review issues.\n    Keep café and 🐍.',
          name: 'issue-review',
          description: 'Review issues. Keep café and 🐍.',
        },
      ])(
        'keeps $label at the correct level',
        async ({ frontmatter, name, description }) => {
          const markdown = `---\n${frontmatter}\n---\n# Body\n`;
          await expectDiscoveredSkillIndex(mode, markdown, name, description);
        },
      );

      it.each([
        '# No frontmatter\n',
        '---\nname: unfinished\n',
        '\n---\nname: not-frontmatter\n---\n',
      ])('keeps fallback metadata for %j', async (markdown) => {
        await expectDiscoveredSkillIndex(
          mode,
          markdown,
          'review',
          'No description provided.',
        );
      });

      it('reads CRLF frontmatter', async () => {
        await expectDiscoveredSkillIndex(
          mode,
          '---\r\nname: issue-review\r\ndescription: >\r\n  First\r\n  last\r\n---\r\n',
          'issue-review',
          'First last',
        );
      });
    },
  );

  it('renders a large literal description from lazy discovery', async () => {
    const description = `First line\n${'Detail\n'.repeat(1_000_000)}Last line`;
    const markdown = `---\nname: large-skill\ndescription: |\n  ${description.split('\n').join('\n  ')}\n---\n`;
    await expectDiscoveredSkillIndex(
      'lazy',
      markdown,
      'large-skill',
      description,
    );
  });

  it('renders a large discovered literal description in prepared-agent instructions', async () => {
    const description = `First line\n${'Detail\n'.repeat(1_000_000)}Last line`;
    const markdown = `---\nname: large-skill\ndescription: |\n  ${description.split('\n').join('\n  ')}\n---\n`;
    const capability = skills({ from: { type: 'dir', children: {} } });
    const session = scriptedSandboxSession([
      {
        method: 'listDir',
        result: [{ name: 'review', path: '.agents/review', type: 'dir' }],
      },
      { method: 'readFile', result: markdown },
    ]);
    const instructions = await prepareSandboxAgent({
      agent: new SandboxAgent({ name: 'skills', baseInstructions: 'Base' }),
      session: { ...session, state: { manifest: new Manifest() } },
      capabilities: [capability],
    }).getSystemPrompt(new RunContext());

    expect(instructions).toContain(
      `- large-skill: ${description} (file: .agents/review)`,
    );
    session.assertComplete();
  });
});

async function expectDiscoveredSkillIndex(
  mode: 'lazy' | 'runtime',
  markdown: string,
  name: string,
  description: string,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'agents-skill-frontmatter-'));
  try {
    const skillDir = join(root, 'review');
    mkdirSync(skillDir);
    writeFileSync(join(skillDir, 'SKILL.md'), markdown);
    const manifest = new Manifest({
      extraPathGrants: [{ path: root, readOnly: true }],
    });
    const capability =
      mode === 'lazy'
        ? skills({ lazyFrom: localDirLazySkillSource(root) })
        : skills({ from: { type: 'dir', children: {} } });
    const session = scriptedSandboxSession([
      {
        method: 'listDir',
        result: [{ name: 'review', path: '.agents/review', type: 'dir' }],
      },
      { method: 'readFile', result: markdown },
    ]);
    if (mode === 'runtime') {
      capability.bind(session);
    }

    const instructions = await capability.instructions(manifest);

    expect(instructions).toContain(
      `- ${name}: ${description} (file: .agents/review)`,
    );
    if (mode === 'runtime') {
      session.assertComplete();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
