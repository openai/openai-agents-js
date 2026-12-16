import { tool } from '@openai/agents';
import { z } from 'zod';
import { warehouse } from './warehouse.js';

export const stock = tool({
  name: 'check_stock',
  description: 'Look up mug inventory by color.',
  parameters: z.object({ color: z.enum(['blue', 'green']) }),
  errorFunction: null,
  async execute({ color }) {
    const reply = await warehouse().sendMessage(color + ' mugs');
    if ('parts' in reply) {
      const part = reply.parts[0].content;
      if (part?.$case === 'text' && /^\d{1,6}$/.test(part.value))
        return Number(part.value) + ' mugs available';
    }
    throw new Error('Expected a stock count.');
  },
});
