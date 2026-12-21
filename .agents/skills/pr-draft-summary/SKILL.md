---
name: pr-draft-summary
description: Prepare a local PR title, branch and template-based description, including verified merged sources for Python/TypeScript alignment.
---

# PR Draft Summary

## When to trigger

Follow [AGENTS.md](../../../AGENTS.md#mandatory-skill-usage) after required review and verification, including for uncommitted work. Editorial changes alone preserve behavior, expectations and documented meaning. Include repo-meta work for explicit draft requests and implementation-kickoff. Honor explicit opt-outs. A draft grants no Git or publishing authority.

## Establish the complete change

Reuse current handoff evidence. Collect any missing inputs directly.

1. Identify the intended target (default `origin/main`, falling back to `main` if unavailable). A feature branch's tracking ref may already include the patch. Use `git merge-base <target> HEAD` for the base, `git log --oneline <base>..HEAD` for intent and `git diff --stat <base>` plus `git diff <base>` for the net tracked change including staged and unstaged edits. Inspect the diff even on a clean branch.
2. Check `git status -sb` and `git ls-files --others --exclude-standard`. Inspect task-owned new files separately. Use the request, initial state and implementation history to exclude unrelated or operational files. Resolve material ownership ambiguity before handoff. If there is no net task change, report that and skip the draft.
3. Explain the original problem, complete outcome and material limitations. For compatibility claims reuse the latest release boundary from implementation-strategy or establish it there when needed. Keep unreleased churn out of migration guidance.
4. Use `git branch --show-current`. Keep an existing branch for this task, including `issue-<number>`. On main, an unrelated branch or detached HEAD, suggest an unused `feat/<slug>`, `fix/<slug>` or `docs/<slug>` with a numeric suffix on collision. Never suggest `HEAD` or inherit unrelated issue references.

## Attribute SDK alignment automatically

For work ported or aligned from a merged counterpart, cite the original PR even when the user did not ask for a link. Check the request, linked issues, working notes, commits and handoff. If the number is missing, use a bounded read-only lookup by distinctive symbol or behavior and merge history in the counterpart repository. Verify repository, number, merged status and matching scope. Reuse current verification on regeneration.

For example, write `This pull request aligns retry handling with openai/openai-agents-python#1234.` Use the actual source number and describe any narrower scope or intentional differences. For the reverse direction use `openai/openai-agents-js#1234` in the Python repository. Include each distinct verified source in Summary, separate from issue closure and same-repository takeover credit.

Similarity, an open PR or an ambiguous match cannot establish merged provenance. Omit unverified attribution and flag the gap outside the draft. Skip counterpart searches for unrelated work.

## Output

Return one English `markdown` block following [GitHub-ready Output](../../../AGENTS.md#github-ready-output) and the [current template](../../../.github/PULL_REQUEST_TEMPLATE/pull_request_template.md). Keep local diagnostics and handoff status outside it. Use a concise imperative Conventional Commit title. Begin Summary with "This pull request <verb> ...". For a takeover, lead with "This pull request supersedes #123 and ...".

Normalize issue and PR links to native `#123` and `owner/repo#123` references and inspect the literal block before returning it. A branch name is only an issue hint. Use closing keywords only for issues the change actually resolves. Keep verified `Fixes` or `Resolves` lines separate from attribution. Report actual checks and limitations. Copy the template's Checks section and mark only verified steps. Leave unrun or inapplicable items unchecked. An independent pass alone does not count as `/review`.

```markdown
# Pull Request Draft

## Branch name suggestion

<branch name>

## Title

<imperative title>

## Description

### Summary

This pull request <change, motivation and any verified alignment source>.

### Test plan

<checks, results and relevant limitations>

### Issue number

<verified issue relationship or N/A>

### Checks

<current template checklist with accurate status>
```
