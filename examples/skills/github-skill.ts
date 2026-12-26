import { Agent, GitSource, Skill, ScriptRuntime, run } from '@openai/agents';
import { UnixLocalSandboxClient } from '@openai/agents/sandbox/local';

// The optional helper uses Deno permissions. Review the pinned package first.
const helpers = process.argv.includes('--helpers');
const skill = await Skill.fromGit(GitSource.github('openai/skills'), {
  ref: '49f948faa9258a0c61caceaf225e179651397431',
  subpath: 'skills/.system/openai-docs',
  allowScripts: helpers,
});
const scriptRuntime = helpers
  ? ScriptRuntime.sandbox({
      client: new UnixLocalSandboxClient(),
      options: {},
      command: [
        'deno',
        'run',
        '--no-config',
        '--no-npm',
        '--no-remote',
        '--no-prompt',
        '--unstable-detect-cjs',
        '--allow-read=.',
        '--allow-net=developers.openai.com:443',
      ],
      extensions: ['.js', '.mjs'],
      runtimeId: 'public-docs-v1',
    })
  : undefined;
const researcher = new Agent({
  name: 'Researcher',
  skills: [skill],
  skillConfig: { scriptRuntime },
});
console.log(
  'Revision',
  skill.revision,
  'Available helpers',
  scriptRuntime?.paths(skill) ?? [],
);
researcher.on('agent_tool_start', (_, tool) =>
  console.log('Calling', tool.name),
);
const result = await run(
  researcher,
  'Find official model migration and prompting guides using the OpenAI docs skill. Distinguish saved references from current information.',
);
console.log(result.finalOutput);
