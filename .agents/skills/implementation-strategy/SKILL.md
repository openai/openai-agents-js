---
name: implementation-strategy
description: Choose supported scope and compatibility boundaries for SDK behavior changes; revisit when feedback changes the design.
---

# Implementation Strategy

## Workflow

1. Identify the surface you are changing or reviewing: released public API, unreleased branch-local API, internal helper, persisted schema, wire protocol, CLI/config/env surface, or docs/examples only.
2. When released compatibility is relevant, determine the latest release tag from `origin` first, falling back to local tags only when remote tags are unavailable. Reuse an already verified baseline within the task unless new release evidence or changed scope makes it stale:
   ```bash
   BASE_TAG="$(.agents/skills/final-release-review/scripts/find_latest_release_tag.sh origin 'v*' 2>/dev/null || git tag -l 'v*' --sort=-v:refname | head -n1)"
   echo "$BASE_TAG"
   ```
   Report a local-tag fallback as potentially stale.
3. Record the implementation scope contract below before coding.
4. Identify the nearest existing implementation pipeline and the functions, types, or modules that are the source of truth for each affected concern. Prefer adapting the required input into that pipeline over creating parallel schema, metadata, validation, identity, conversion, or execution machinery.
5. Before choosing the smallest coherent change, [check the decision at its point of use](#check-the-decision-at-its-point-of-use). Add compatibility machinery only for a required supported boundary.
6. Revisit affected decisions when evidence changes scope, ownership or implementation shape, or triggers a complexity reset. A new test for an unchanged rule can reuse the contract.
7. Use focused results for the applicable effectiveness checks before independent review. Resolve gaps before freezing the diff.

## Implementation scope contract

Record these four items in the existing plan or working notes, and update them before widening or narrowing the implementation. A local fix can use one concise paragraph; mark unaffected dimensions as not applicable rather than inventing unsupported cases or creating another document:

1. **Required behavior:** The smallest user-visible scenario that must work.
2. **Compatibility requirements:** Supported released behavior or a durable boundary that must remain usable.
3. **Intentionally unsupported cases:** Nearby exclusions and any required rejection behavior. An exclusion alone does not require a new guard.
4. **Supported alternative:** An existing wrapper, override, adapter, configuration, or lower-level API; state `none` when absent.

If the intentionally unsupported cases cannot be stated clearly, do not start by adding a general resolver. First define a narrower behavior contract. If no adequate supported alternative exists, add one only when the task requires it; do not invent one speculatively.

A released-version reproducer proves reachability, not support. Treat the exact shape as a compatibility requirement only when intentionally covered by public documentation, examples, tests, or typing; required by a durable boundary; or backed by concrete user reliance or maintainer intent. Otherwise record the risk. Require a contract or a concrete consequence under AGENTS.md before adding validation.

## Check the decision at its point of use

When a change relies on representation, identity, ordering or ownership across a boundary, name the effect and the evidence its consumer uses in the existing contract. Trace one supported operation from its producer through the decision to that effect. Include the next public operation when it consumes retained state. If an adapter transforms input, compare what validation or approval saw with what the recipient acts on.

Choose the closest supported case where the proposed shortcut and the required rule predict different outcomes. Establish the expected result and a healthy control from the contract or baseline. For example, if two parallel agent tools share a context and one finishes first, which computer instance should the surviving run use? Compare with separate contexts. Check whether the proposed key distinguishes the owners when cleanup happens. If it cannot, revisit the decision or the evidence reaching it before adding exceptions.

Start with source and existing tests. Reuse the case in focused verification and review. This check requires no separate matrix, additional review or runtime execution. For local changes without such dependencies, the ordinary caller example suffices.

## Review-feedback gate

Use this checkpoint when feedback changes the scope contract or implementation shape. Reuse unchanged evidence instead of reconstructing it:

```text
Review checkpoint:
- Root cause and required behavior:
- Compatibility evidence and unsupported cases:
- Source of truth:
- Behavior-space change: narrows / unchanged / widens
- Action: focused patch / complexity reset / reject as unsupported
```

Classify each finding as a required-behavior defect, supported compatibility requirement, another combination of the same implementation dimensions, or unrelated issue. Widening the behavior space requires new contract evidence.

Before editing, compare validated findings across rounds, external feedback and handoffs. Group by the rule, who decides it and where its effect becomes observable. Different labels can describe the same failure. Duplicate reports and unrelated fixes under one label do not establish recurrence.

Run the complexity reset before extending the same decision with another condition, protocol hop, compatibility case or test permutation for a second distinct finding. Also reset if a local fix starts tracking another component's lifecycle. Require evidence that the case belongs to the supported contract before adding machinery.

After a reset spec is frozen, classify each later finding as a violation of that spec, an evidence-backed reason to revise it, an intentionally unsupported case, or an unrelated issue. Do not resume incremental patching merely because the new finding is locally fixable.

Example: if successive findings require traversing a direct wrapper, nested wrapper, generic adapter, module interop boundary, and bound method, do not add another hop. Retain the required callable behavior. Reject ambiguous wrappers before invocation only when the contract or a concrete risk requires it.

## Core decision rules

Apply the [design principles](../../../AGENTS.md#design-principles) when choosing where the behavior belongs. Compare the cost of composing existing APIs correctly with the contract a new capability would add.

For example, if a generated link loses its fragment, check the source and what regeneration produces. Correct a bad source link or refresh stale output if that resolves the issue. If the transformation drops the fragment on valid input, fix it and verify that regeneration preserves the target. Avoid a downstream workaround that the next generation would overwrite.

- Preserve released public APIs, documented behavior, and supported durable boundaries, or provide an explicit migration path.
- Rewrite branch-local interfaces, internal helpers, same-branch tests, and post-release additions on `main` directly unless they already define a supported durable boundary.
- Unreleased persisted schema versions may be renumbered or folded into the next schema when intermediate snapshots are intentionally unsupported; update the support set and tests together.
- Do not equate a broad structural type, overload, generic, JavaScript reflection surface, module boundary, or third-party interface with support for every representable shape.
- Prefer the nearest existing pipeline and one source of truth for schema, documentation, validation, identity, package exports, conversion, and invocation.
- Treat an interface as everything a caller must know to use the behavior correctly, including ordering, errors, lifecycle, configuration, and performance constraints when relevant; do not judge its size from the signature alone.
- Apply the deletion test before retaining a new abstraction: keep it when removing it would distribute required complexity across callers, but remove it when the complexity itself would disappear.
- Add a replaceable boundary only for demonstrated variation, ownership, or testability. One hypothetical adapter or a test-only indirection is not enough when the existing pipeline already provides a stable boundary.
- Add abstractions, state, classifications, branches, configuration, dependencies, or parallel paths only for a stated requirement, supported contract, or verified risk.
- Prefer deletion or direct replacement for unreleased code. Treat branch-local implementation and tests as disposable.
- When rejection is required, prefer an actionable error at the owning boundary and point to an existing alternative when available.
- Keep unrelated refactors and pre-existing failures out of the patch.
- Test the required behavior, the nearest supported path and representative required rejections. Skip permutations without a supported producer, contract or verified risk.
- Call out changes to supported released behavior or durable formats in the plan, changeset, and handoff.

## Complexity reset

Stop extending the current design when:

- Related findings keep combining the same dimensions, such as wrappers, overloads, union members, generics, binding, context injection, sync/async or streaming classification, runtime targets, or provider variants.
- The patch starts emulating TypeScript, JavaScript reflection, module resolution or a third-party interface, or separately infers representations that can drift.
- A narrow requirement starts accumulating recursive resolution, cached modes, parallel state or unrelated package or runtime-adapter changes.
- Tests enumerate mechanics or the full diff keeps growing while the required scenario remains small.

When a trigger fires:

1. Stop editing and freeze the current revision for analysis instead of addressing comments one by one.
2. Group findings by root cause and re-read the original requirement, scope contract, and supported release or durable boundaries.
3. Write a candidate finding-derived reset spec using those inputs. Do not treat accumulated review explanations, branch-local machinery, or same-branch tests as requirements.
4. Audit the candidate spec against every affected entry point and the nearest supported alternatives. Compare fixing the owner with extending the current patch. Predict one neighboring case the design should already handle and check it alongside a healthy control. If the prediction fails, revisit the design before adding another exception. Freeze the revised spec before resuming edits.
5. Compare the complete diff with the intended merge base, check released compatibility separately, and map each abstraction, branch, and test to the frozen spec as `retain`, `replace`, or `delete`.
6. Delete unmapped machinery. Keep required rejections before the side effects they protect.
7. Rebuild tests around required behavior, supported compatibility, cross-entry-point consistency, and representative required rejections.
8. Evaluate later findings against the frozen spec. Stop and record new contract evidence before changing the spec or widening the behavior space.

For a reset triggered by recurrence after a focused fix, use an independent pass within the existing review budget to challenge the design before editing. Reuse existing review evidence when it covers the question. Trace the rule forward from its owner and backward from each distinct kind of observable effect. If work changes hands or waits, follow one supported path through those transitions together. Verify which decision actually governs the effect when it starts. A local check can succeed against a different owner's state. If ownership can change again, test whether the same rule survives that crossing. Keep one representative failure and a healthy control per distinct mechanism.

For work spanning reviews or handoffs, keep the owner, prediction, exclusions and relevant check with the reset spec in the existing plan or notes. On resumption, compare that decision with current instructions, code and evidence. A missed application of a settled rule can use a focused correction within the spec. Revisit a disproved rule or ownership choice. Existing closure and escalation rules still apply. Resuming alone does not trigger a reset or another review.

Use this compact reset spec in the plan or working notes:

```text
Finding-derived reset spec:
- Original required outcome:
- Supported release or durable boundaries:
- Grouped findings and common root cause:
- Invariants across affected entry points:
- Allowed states and behavior:
- Rejected states, failure timing, and side-effect boundary:
- Trusted and untrusted boundaries:
- Single sources of truth:
- Persistence, resume, cleanup, or other lifecycle semantics:
- Non-goals and supported alternatives:
- Representative test categories:
- Diff reset: retain / replace / delete:
```

The candidate spec is a falsifiable design hypothesis, not a record of the current implementation. The audit may correct it before it is frozen. Once frozen, require explicit evidence to revise it and re-run the complete diff mapping after any revision.

Do not wait for the user or reviewer to request this reset when the signals are already present.

## SDK-specific decision rules

- Treat released package export maps, ESM/CJS entry points, public type signatures, `RunState`, session persistence, sandbox state, and documented model/provider configuration as compatibility-sensitive when they are supported across processes, runtimes, or machines.
- Treat persisted or resumed state as untrusted input. `RunState`, sandbox session state, provider snapshot state, and serialized session data must not be allowed to override trusted runtime configuration such as `baseUrl`, credentials, `secretRefs`, `launchParameters`, `environment`, `userParameters`, manifest roots, or provider blueprints.
- Retry or replay only when it is safe to assume the request was not accepted server-side. WebSocket timeouts, MCP reconnects, Realtime `response.create`, hosted tool calls, and sandbox operations can duplicate model or tool side effects if replayed after the server may have received the request.
- Avoid lossy conversion across OpenAI API surfaces. Responses items, Chat Completions messages, Realtime tools, compaction output, and SDK protocol items should either preserve supported data or fail fast in strict paths instead of silently dropping unsupported content, IDs, or metadata.
- Apply policy decisions across every input path, not only the primary run loop. Check streaming and non-streaming runs, session callbacks, local sessions, OpenAI Conversations sessions, compaction sessions, RunState resume, and public history replay for settings such as `reasoningItemIdPolicy`, approval policies, strict validation, and model defaults.
- Normalize and validate replacement data before destructive storage updates. Compaction, session replacement, and restore paths should only clear or replace persisted history after the new payload has been converted successfully, and failed partial clears should restore the original snapshot without duplicating items.
- Preserve API defaults when `undefined` is meaningful. Do not normalize omitted OpenAI or provider settings to concrete SDK defaults unless the API contract requires it; this is especially important for approval policies, lifecycle defaults, model settings, and provider options.
- Verify provider behavior against authoritative sources and, when practical, a small live probe. Provider docs, generated SDK types, and live backends can disagree on field names, timeout units, credential refresh behavior, and lifecycle semantics.

## Effectiveness check

Use existing evidence for each applicable question. Resolve gaps before independent review without producing another report.

- Can the required behavior be described without naming internal helper types or reflection mechanics?
- Does the implementation reuse the nearest existing pipeline rather than maintain a parallel interpretation?
- Does every new abstraction and branch map to the scope contract or a verified risk?
- Would deleting each new abstraction merely push required complexity into multiple callers, and does each new boundary correspond to demonstrated variation, ownership, or testability?
- Do required rejections precede the relevant side effects, with a supported alternative identified when available?
- Do tests exercise the highest stable caller boundary that reproduces the required behavior, with expected values independent of the implementation logic?
- Do the complete diff and tests cover the contract without making every constructible permutation supported?
- Does the latest review revision shrink or preserve the behavior space rather than widen it without evidence?
- When a complexity reset occurred, does every retained abstraction, branch, and test map to the frozen reset spec, with later findings classified against it?

## When to stop and confirm

Reuse explicit scope decisions. Confirm only unresolved choices in these cases.

- The change would alter supported behavior shipped in the latest release tag, or concrete evidence shows material reliance on behavior that the release incidentally accepted.
- The change would modify durable external data, protocol formats, or serialized state.
- The correct solution would materially expand beyond the requested outcome or require unrelated architectural work.
- A complexity reset trigger fires and the narrower replacement would change an already released supported contract rather than branch-local code.
- A requested compatibility, deprecation or migration policy leaves a consequential choice unresolved.

## Output expectations

When this skill materially affects the implementation approach, state the decision briefly in your reasoning or handoff, for example:

- `Compatibility boundary: latest release tag v0.x.y; branch-local interface rewrite, no shim needed.`
- `Implementation scope contract: support X; preserve Y; reject Z before side effects; use supported alternative W, or none exists.`
- `Complexity reset: repeated edge-case combinations show the approach is too broad; redesign from the original requirement instead of adding another branch.`
- `Finding-derived reset spec: findings F1-F3 expose invariant X across entry points A-C; freeze that contract, delete unmapped machinery, and review later findings against it.`
