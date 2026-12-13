<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# No guessing

All design authority belongs to the human. **Never guess a design or implementation decision.** If anything is ambiguous — naming, behavior, data shapes, UX, defaults, scope boundaries, prompt wording — STOP and ask with the ask-user-question tool before proceeding. If you are "a little unsure," you are unsure: ask. A wrong guess is far more expensive than a question. Ask early, ask specific, one question per call.

Concretely: first investigate and plan rigorously (asking the user design questions along the way), get the plan approved by the user, and only then implement. Implementation should be mechanical execution of an approved plan — not interpretation.

## Maintaining this fork

This project is independently maintained on `Chivier/learnharness`. Keep local features here, including Chinese UI and prompts, per-model reasoning levels and account-scoped ChatGPT models.

- Verify both fetch and push URLs before publishing. Push only to `origin` (`github.com/Chivier/learnharness`). Keep `upstream` (`github.com/amosblomqvist/learnharness`) read-only. Do not push branches or tags, open pull requests or publish releases to the upstream project.
- The owner approved a weekly sync on Mondays at 10:00 Europe/London. Fetch both main branches and merge `upstream/main` into our `main` with history intact. Stop and report if there are local edits, unpublished commits, conflicts, new design decisions or failed checks. Never overwrite work or force-push.
- Before pushing a sync, verify the candidate with the repository's typecheck, tests, lint, production build and standalone runtime checks. Use temporary test data and credentials. Push the verified merge only to `origin/main` and report the new commit and relevant changes.
- Keep the desktop package's `selfMaintained` flag enabled. Deliver updates via our own verified builds so upstream releases cannot replace fork features. The scheduled source sync does not authorize deployment.
