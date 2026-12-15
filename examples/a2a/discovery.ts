import { A2AClient } from '@openai/agents-extensions/a2a';
import { rpcUrl, warehouse } from './warehouse.js';

const card = await warehouse().discover();
console.log(card.skills.map((skill) => skill.name));
const snapshot = new A2AClient({ rpcUrl, card });
card.skills.length = 0;
console.log((await snapshot.discover()).skills.length);
const reply = await snapshot.sendMessage('green mugs');
if ('parts' in reply) console.log(reply.parts[0].content?.value);
