import { TaskState } from '@a2a-js/sdk';
import { warehouse } from './warehouse.js';

const client = warehouse();
const replies = await Promise.all(
  ['blue mugs', 'closed site'].map((item) => client.sendMessage(item)),
);
for (const reply of replies) {
  console.log(
    'parts' in reply
      ? reply.parts[0].content?.value
      : TaskState[reply.status!.state],
  );
}
