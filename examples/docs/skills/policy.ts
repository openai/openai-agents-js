import { Agent, Skill } from '@openai/agents';

const policy = Skill.fromMarkdown(`---
name: returns
description: Check whether a purchase qualifies for a return.
---
Ask for the delivery date and item condition if either is missing.
Accept unworn items within 30 days of delivery.
`);

const support = new Agent({ name: 'Support', skills: [policy] });

// Include the policy on every request to this specialist.
const returns = support.clone({
  name: 'Returns',
  skillConfig: { selectedSkills: ['returns'] },
});
