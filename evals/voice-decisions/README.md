# Voice decisions

This eval sends synthetic speech recognition results through the server’s Decisions request builder and response thresholds. The Stage shows one file by default, the sidebar is open and two other threads are available. Cases with a `screen` use a page beside code, two files, a page beside a diagram or a two-by-two grid. A route such as `make_bigger_pane_2` requires a zoom on that pane alone.

Run from `evals/` with `OPENAI_API_KEY` in the environment. The default uses the production Decisions model.

```sh
pnpm voice-decisions --case partial --samples 1 --out runs/first
pnpm voice-decisions --out runs/before
pnpm voice-decisions --baseline runs/before/results.json --out runs/after
```

Use `--model <id>` to test another Decisions model, `--case <id,id>` to filter, or `--dry-run` to check the wiring offline with fixed no-action answers. Each real sample costs one Decisions request. The default is three per case. Check provider billing for the price. The eval allows ten seconds for a response so that timeouts on a remote machine do not look like successful abstentions.

Add a synthetic example to [cases.ts](cases.ts) with its source, an id and the route after thresholds. Use `agent` for no direct action, `+agent` for additional work, `waiting` to offer a presentation and `note` to check the summary a mixed request must carry. Server integration tests verify delivery to the next prompt. The eval does not call a coding agent, play audio or change a real thread.

`results.json` holds the route and scores for each sample. `summary.txt` compares pass counts with the baseline. A case passes when more than half of its samples pass. Compare the same cases and model on both revisions. A dry run gives no evidence about wording.
