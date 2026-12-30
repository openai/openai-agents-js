import { refund } from './refund.ts';

for (const observe of [false, true]) {
  for (const approve of [true, false]) {
    const { events, ledger, answer, pendingApproval } = await refund(
      approve,
      observe,
    );
    console.log({
      observe,
      approve,
      events,
      recorded: ledger.get('R7') ?? 0,
      answer,
      pendingApproval,
    });
    if (ledger.size !== Number(approve))
      throw new Error(
        'Unexpected ledger result. Check the tool requests and reviewer decision.',
      );
  }
}
