import { warehouse } from './warehouse.js';

const reply = await warehouse().sendMessage('blue mugs');
if ('parts' in reply) console.log(reply.parts[0].content?.value);
else console.log('Track task', reply.id);
