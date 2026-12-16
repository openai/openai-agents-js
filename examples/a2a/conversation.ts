import { warehouse } from './warehouse.js';

const client = warehouse();
const blue = await client.sendMessage('blue mugs');
if (!blue.contextId) throw new Error('Expected a conversation ID.');
const green = await client.sendMessage('green mugs', {
  contextId: blue.contextId,
});
if ('parts' in blue && 'parts' in green) {
  console.log(blue.parts[0].content?.value, green.parts[0].content?.value);
}
