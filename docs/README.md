# Docs

The documentation is generated using Astro Starlight.

## Running the docs

To run the docs from the root of the project run:

```bash
pnpm docs:dev
```

## Translating docs

The translator updates the Japanese, Korean, and Chinese versions of authored pages. By default, it refreshes each translation if its last commit predates the English page or its literal model IDs differ. It refreshes heading IDs on pages it considers current.

```bash
pnpm docs:translate
```

Run `pnpm docs:translate -- --mode check-models` to compare model IDs and their counts in existing translations without API calls or file changes. The docs build runs this check and warns about mismatches. It ignores heading metadata. Verify meaning and links separately.

The check requires regular files and rejects symbolic links in page paths. It warns and skips comparisons involving an English page or translation larger than 1 MiB. This size limit applies only to the model check. Larger pages can still be translated and published.

To resume an interrupted run, repeat the same command with `--resume`. For example, after a default run, use

```bash
pnpm docs:translate -- --resume
```

Keep any original `--file`, `--file-list`, or `--mode full` options. For each locale, `--resume` skips both translation and heading updates when Git reports local changes to the output, including staged changes and untracked files. Review skipped files before committing. Local changes can include partial translations or unrelated edits, and commit timestamps cannot detect uncommitted source edits. To deliberately regenerate a page in all languages, save your edits and run `pnpm docs:translate -- --mode full --file <source-relative-path>` without `--resume`.

## Building the docs

The docs are automatically built and deployed using GitHub Actions. To build them locally run:

```bash
pnpm docs:build
```
