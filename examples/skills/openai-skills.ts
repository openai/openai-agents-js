import { Agent, Skill, run } from '@openai/agents';
import OpenAI, { toFile } from 'openai';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const client = new OpenAI();
const input = process.argv[2];
if (!input)
  throw new Error(
    'Pass an existing skill ID or --create to upload a temporary example.',
  );
const name = 'returns-' + randomUUID();
const markdown = [
  '---',
  'name: ' + name,
  'description: Check return eligibility.',
  '---',
  'Unworn shoes may be returned within 21 days.',
].join('\n');
const created =
  input === '--create'
    ? await client.skills.create({
        files: [
          await toFile(Buffer.from(markdown), name + '/SKILL.md', {
            type: 'text/markdown',
          }),
        ],
      })
    : undefined;
let cleanupError: unknown;
try {
  if (created) {
    console.log('Temporary skill', created.id);
    for (const wait of [1000, 2000, 4000, 8000]) {
      try {
        await client.skills.versions.retrieve(created.default_version, {
          skill_id: created.id,
        });
        break;
      } catch (error) {
        if (!(error instanceof OpenAI.NotFoundError)) throw error;
        await delay(wait);
      }
    }
  }
  const skill = await Skill.fromOpenAI(created?.id ?? input, {
    client,
    version: created?.default_version ?? process.argv[3],
  });
  if (created && skill.markdown.trim() !== markdown)
    throw new Error('Upload content changed.');
  console.log('Imported version', skill.revision);
  const agent = new Agent({ name: 'Support', skills: [skill] });
  console.log(
    (
      await run(
        agent,
        created
          ? 'May I return unworn shoes after 24 days?'
          : 'Explain when you would use this procedure.',
      )
    ).finalOutput,
  );
} finally {
  if (created) {
    try {
      const deleted = await client.skills.delete(created.id);
      if (!deleted.deleted || deleted.id !== created.id)
        cleanupError = new Error('Deletion unconfirmed.');
      else console.log('Deleted temporary skill', created.id);
    } catch (error) {
      console.error('Check temporary skill cleanup', created.id);
      cleanupError = error;
    }
  }
}
if (cleanupError) throw cleanupError;
