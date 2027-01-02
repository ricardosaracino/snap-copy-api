# Agent instructions for Snap Copy API

## Start here

[README](README.md) · [Privacy policy](PRIVACY.md) · [License](LICENSE) · [Handoffs](handoffs/README.md) · [Changelog](CHANGES.md)

Run `git status --short` and review the relevant diff before editing. Preserve unrelated changes.

| Task           | Where to start                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP contract  | Compare [OpenAPI](openapi.yaml) with the [shared controller](src/transfer/transfer.controller.ts) and both [Standard](src/standard/) and [Secure](src/secure/) routes.                      |
| Storage        | Trace [file metadata](src/transfer/file-metadata.store.ts), [schema](src/database/schema.ts) and [cleanup](src/cleanup.service.ts) together. Preserve file UUIDs and independent deadlines. |
| Receive events | Check [receive access](src/transfer/receive.controller.ts) and the [event gateway](src/events/events.gateway.ts) together when changing subscriptions.                                      |
| Verification   | Use [local development](README.md#local-development) and `npm run check` with isolated test storage. Keep database initialization separate from ordinary startup.                           |

## Current contract only

- No backward compatibility and no migrations. Keep one current contract across Snap Copy.
  Remove superseded routes, identifiers, fields, readers, feature negotiation and adapters.
  Change affected clients, tests, documentation and deployment checks together.
- Every API deployment, redeployment and rollback starts empty. With the service stopped,
  clear both private upload roots and the dedicated SQLite directory, then run the target
  build's installer once. Never back up, import or restore transfer data. Follow the
  [Ops runbook](https://github.com/ricardosaracino/snap-copy-ops/blob/main/handoffs/sqlite-wal.md).
- Ordinary restarts, reboots, web-only and configuration-only changes preserve the store.
  Fail closed on a mismatch. Never erase local downloads or user-selected originals.
- In Snap Copy Web, use Angular `@defer` only for the header's popup menus. Keep the
  triggers available immediately and open the requested menu on the first click or keypress.
  Render dialogs, key prompts and transfer views directly. Never use RxJS `defer()`.
  Cover cancellation, cleanup and retries in tests.

## Git permissions

- Leave edits unstaged for review by default. A request to commit authorizes staging and committing the requested work. A request to push also authorizes the necessary commit and a normal push to the requested branch, including `main` when specified.
- Apply permission only to the repositories and changes in the current request. For a multi-project request, check each repository separately. Preserve unrelated staged, unstaged and untracked work.
- Review the diff, run applicable checks and verify the destination before pushing. If the remote advances, inspect the new commits and revalidate the combined result. Verify the remote commit and report any failed or skipped checks.
- Get separate explicit authorization for history rewrites, force pushes, tags, releases, signing, store submissions and deployments. A Git push alone grants none of these permissions.

## Handoff lifecycle

Use the [handoff index](handoffs/README.md) as the source of status. Read the relevant brief and check the current branch before resuming work. Keep one row per brief and update it in the same change as the work.

- **Planned** records a proposal. **In progress** means work has started. **Blocked** names the dependency and what would unblock it.
- **Partial** separates working behaviour from outstanding scope. **Implemented** requires a link to the implementation or delivered document and verification evidence. Record release status separately.
- **Archived** retains the history of a retired or superseded item. Link its replacement or explain why it ended. Reopen the existing item if work resumes.

For a new brief, use `handoffs/<topic>.md`. Record the goal, owning component, current behaviour, remaining work, relevant files, checks and results, and the next concrete action. Keep secrets and personal data out of examples. Use the existing guide directly when it already covers the topic.

## Project scope

- Work in `snap-copy-api` only by default. Change another repository or run its tools only
  when the user explicitly includes that repository in the current task. This applies to
  Web, Ops and every other project, including their documentation.
- Permission covers only the requested work and ends with that task. Never carry it forward
  to a later request. “Continue” keeps the current scope. “All instances” means all instances
  within the authorized repositories. A shared API contract does not expand that scope.
- When another project needs a matching change outside the current scope, finish the API work
  and report the dependency. Leave that project for its own maintainer.
- When a change affects the architecture shown in the [project README](README.md#architecture),
  update the Mermaid diagram and accompanying text in the same task. Check node names, arrow
  directions, labels and API paths against the implementation and verify that the updated diagram renders.
- When the user explicitly includes Ops in the current task, follow `../snap-copy-ops/AGENTS.md`.
  Update the relevant sections of `../snap-copy-ops/README.md` for changes to production settings,
  deployment, verification or rollback. Preserve existing edits and use placeholders for secrets.
- Apply the same Git permissions to Ops when the request includes it. Report any remaining cross-project work.

## Storage changes

- Always assume a clean installation. Transfer data is short-lived and disposable.
  Never back up transfer data or add legacy readers.
- A request to reset or reinstall local storage covers the database and all transfer files.
  Stop the API and verify the configured local paths. Empty both Standard and Secure upload
  directories, including thumbnails and temporary uploads. Remove the SQLite database, its
  `.identity` file and any matching `-wal`, `-shm` and `-journal` files.
- Run `npm run build` followed by `npm run db:init` once. Verify the current schema, empty
  `transfers` and `files` tables and empty upload directories before accepting new uploads.
  Restart the API and check `GET /environment`. Never change the schema version by hand.
- Preserve recovery on ordinary restarts. Never automatically wipe data on API startup.

## Validation

- Validate required fields at contract boundaries. Reject incomplete requests and responses.
  Keep distinct workflows such as Reverse Copy explicit. Never infer them from missing data.
- Report required changes for clients outside the authorized scope. Do not add temporary support
  for outdated clients, API versions or storage formats.

## Standard and Secure transfers

- The API owns all request validation, transfer rules and configurable limits. Define each rule
  and configuration value once on the server. Enforce it for every client, including requests
  with missing or inaccurate size headers. Publish the four public settings through `GET /environment` for advisory preflight checks.
- Keep Standard and Secure behavior consistent. Review both paths whenever a transfer rule changes
  and use the same server implementation for shared validation, limits, errors and cleanup.
- Return the saved file's complete listing entry from both upload endpoints. Use the same
  per-file deadline and preview paths as the listing. The sender must never need a download
  request or a scan of the transfer directory to get that metadata.
- Return the appropriate HTTP status for each outcome, including `413` for oversized uploads.
  Use the same status for the same failure in both modes. Document statuses in OpenAPI and
  test them at the HTTP boundary. Clients must be able to react without parsing error messages.
- Preserve differences required by encryption, manifests and preview generation. Account for
  encryption overhead when comparing sizes. Document intentional differences and test both modes
  at the same boundaries, including failure and cancellation.

## Questions

- Answer questions without running commands, editing files, or carrying out the action discussed unless the user explicitly asks you to act.
- If intent is unclear, answer the question and stop. For example, “Can we remove this dependency?” calls for an assessment. “Remove this dependency” authorizes the change.

## TypeScript changes

Whenever you create or edit a `.ts`, `.tsx`, `.mts`, or `.cts` file, run the following steps before handing back the work. Include tests and declaration files. Run commands from the owning package directory.

### Before editing

- Read `package.json`, the applicable `.editorconfig` files, and the project's Prettier and lint configurations. Use the project's package manager, local tools, plugins, and ignore rules.
- Resolve EditorConfig settings per file. Honour nested overrides, test exceptions, and `unset` values. Follow applicable JetBrains `ij_typescript_*` settings for imports, quotes, semicolons, and braces when writing code.
- Keep consecutive imports in one block with no blank lines between them, including type-only and side-effect imports. Preserve side-effect order and leave one blank line after the import block.
- Keep the opening brace on the declaration line and the closing brace on the next line for empty classes, constructors and other code blocks. Keep empty object literals as `{}`.
- In NestJS `@Module` declarations, omit blank lines between metadata properties and between entries in the `imports`, `controllers`, `providers`, and `exports` arrays.

### After editing

1. **Format the changed files.** Run `npm exec --no -- prettier --write` followed by the quoted paths of the TypeScript files you changed. Keep EditorConfig support enabled. Avoid repository-wide writes.
2. **Lint the project.** Run `npm run lint`. If the script is missing, run the configured local linter on the changed files, preserving project flags such as `--type-aware`. Fix issues introduced by your changes. Use `lint:fix` only if it can limit writes to the intended files.
3. **Verify EditorConfig.** Run the project's EditorConfig check script if available, or use a locally installed `editorconfig-checker`. If neither exists, run a local Node.js check against the changed files using their resolved rules. Check encoding, indentation, line endings, trailing whitespace, final newlines, and any active line-length limit. Review IDE-specific rules separately.
4. **Verify formatting.** Run `npm run format:check`. If the script is missing or excludes any changed TypeScript files, run `npm exec --no -- prettier --check` with those paths.

Repeat the checks after any fixes. Review the diff and preserve unrelated edits. Do not weaken rules, add suppressions, or change project settings to make checks pass.

In the final response, briefly report which checks passed, failed, or could not run. Identify any pre-existing failures or conflicting rules separately.

### Project checks

Use `npm.cmd` in PowerShell if script execution is blocked. `npm run check` runs the formatting check, type-aware lint, type checking, unit tests, end-to-end tests and production build. It does not write formatting changes. Run `npm audit` separately for the lockfile.

The [formatting exclusions](./.prettierignore) cover tests, helpers and fixtures. Keep them linted and type-checked. The format scripts scan all supported project files, including configuration, Markdown and [openapi.yaml](./openapi.yaml). See the [video fixtures](./src/thumbnail/fixtures/README.md) for the FFmpeg test setup.

## API diagnostics

Use the existing Nest modules, shared validation and structured application errors. Refer to
the installed NestJS packages and lockfile for available APIs. The application does not register
a telemetry service. Keep file names, paths, grant values, keys and bodies out of diagnostic
output. Use the [Ops checks](https://github.com/ricardosaracino/snap-copy-ops#verify-and-roll-back)
for proxy, service, SQLite and release diagnostics.

## Documentation and handoff

- Keep the README introduction and navigation above the detailed sections. Preserve section anchors, examples and third-party notices. Keep policy dates and stable section IDs intact when reformatting.
- Check relative links, heading targets and the final diff. Keep policy wording and licensing terms intact during layout changes.
- Summarize the change, checks run, remaining risks and next step if work is unfinished. For a contract change, name the affected endpoints and clients.

## Commit messages

- After completing changes, review Git status, staged and unstaged diffs, and untracked files
  in each repository in scope.
- For uncommitted work, suggest one message per repository covering the requested changes.
- For similar changes across Snap Copy projects, follow the user's example or a recent matching
  commit in a repository within the current scope. Reuse the title, bullet wording, and order
  for shared changes.
- Adapt only the version and project-specific details for shared changes.
- Start with a concise, descriptive title summarizing the overall changes.
- Separate the title from the bullet points with a blank line.
- Format supporting details as bullet points using `-`.
- Use concise, imperative language (Add, Fix, Update, Remove, Refactor).
- Use one bullet point per logical change.
- Group related changes together.
- Avoid unnecessary implementation details.
- Do not include conventional commit prefixes, emojis, trailing periods, or AI attribution.
- Provide the entire commit message in a single code block for easy copying.

### Version bump example

```text
Bump application version to 1.2.0

- Update package version and synchronize the lockfile
- Record the version change in the changelog
```

## Changelog and release notes

Maintain two changelog files in the project root.

- `CHANGES.md` — Complete GitHub release history without store restrictions.
- `CHANGES_STORE.md` — User-facing release notes for the in-app modal.

### During development

- Record pending changes under `## Unreleased` in `CHANGES.md`. If missing, create it with
  `# Changelog` and `## Unreleased`.
- Update `CHANGES_STORE.md` automatically for user-facing changes when the target version is known.
  If the next version is unclear, keep pending changes in `CHANGES.md` until it is confirmed.
- Consolidate related changes and avoid duplicate entries.
- Update existing entries when refining the same feature.
- Remove pending entries for reverted changes.
- Preserve unrelated entries and previously published release history.
- Keep version numbers consistent across both files.
- Never require a separate request to update either changelog.

### GitHub release notes (CHANGES.md)

- Maintain a comprehensive history without character limits.
- Include features, improvements, bug fixes, performance optimizations, security updates, breaking changes, dependency updates, and technical improvements.
- Include relevant architectural, infrastructure, and build changes.
- Document coordinated releases, clean installation and deployment checks.
- Use descriptive Markdown bullet points.
- Group changes under the following headings, omitting empty sections.
  - `### Added`
  - `### Improved`
  - `### Fixed`
  - `### Removed`
  - `### Security`
  - `### Breaking Changes`
  - `### Technical Changes`
- Format entries for direct use in GitHub Releases.

### In-app release notes (CHANGES_STORE.md)

- Start each release with `## Release VERSION`, for example `## Release 1.0.1`. Leave a blank line,
  then write a flat list of short bullets starting with a hyphen and a space.
- Use only version headings and bullets. Omit the file title, `Unreleased`, draft labels, dates,
  category headings, and store metadata.
- Treat 1.0.1 as the initial release. Describe what people can do in the app. For later versions,
  include only features, improvements, and fixes users will notice since the previous release.
- Write in plain language, with one idea per bullet. Leave out technical details, maintenance,
  tests, and promotional language.

### Store submissions

Apply these rules only when preparing a separate store submission. Keep the in-app notes intact.

- **Google Play**
  - Maximum 500 Unicode characters per language.
  - Include the appropriate Play Console locale tags on separate lines.
  - Avoid promotional language.

- **Chrome Web Store**
  - Provide a short version heading and concise bullet points.
  - Preserve the existing store listing description.

- **Microsoft Store**
  - Maximum 1,500 characters for the What's New section.
  - Leave the section blank for the first submission.

### When preparing a release

1. Verify the target version against the project's release configuration.
2. If unclear, report the discrepancy and leave entries under `## Unreleased` in `CHANGES.md`.
3. Compare changes against the last published version when available.
4. In `CHANGES.md`, move only this release's entries from `## Unreleased` to `## [VERSION] - Draft`.
5. Use `## Release VERSION` in `CHANGES_STORE.md` only for versions with user-facing changes.
6. Reuse existing version headings, keep releases newest first, and verify that the notes agree.
7. Check each store submission's character limit per version, including spaces and line breaks.
8. Once published, replace `Draft` with the release date (`YYYY-MM-DD`) only in `CHANGES.md`.

### Release restrictions

- Never invent changes, version numbers, or release dates.
- Never automatically increment version numbers.
- Never apply store restrictions to `CHANGES.md`.
- Never modify previously published release history unless explicitly requested.
- Follow [Git permissions](#git-permissions) for commits, pushes and releases.
