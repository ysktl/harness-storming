# pi Auto-Brainstorming Harness

An automated brainstorming harness built on [pi](https://github.com/earendil-works). It keeps generating varied ideas, even without a user-supplied theme.

Instead of relying on a high temperature for randomness, it creates diversity in four layers:

1. **External seeds:** Bring in fresh prompts from news feeds, statistics, and practices from other industries.
2. **Divergence facets:** Independently sample four axes—target, intervention, constraint, and thinking operator—to set the direction of exploration.
3. **Generation and repulsion:** Generate ideas with multiple models and discard ideas that are too similar to earlier ones. Frequently recurring patterns become anti-patterns for future runs.
4. **Evaluation and record keeping:** Score ideas that explain whose costs they reduce and how. Keep the top three and one deliberately unconventional wildcard.

See [docs/plan.md](docs/plan.md) for the design and [the original specification](pi_auto_brainstorming_harness_claude_code_spec.md). The [Japanese README](README.ja.md) is also available.

## Requirements

- Node.js 24 or later (runs `.ts` files directly)
- The `pi` CLI and provider credentials for the models you use (the default configuration uses free OpenRouter models)
  - Check credentials with `pi auth check --provider openrouter`

## Setup

```bash
git clone https://github.com/ysktl/harness-storming.git
cd harness-storming
npm install
```

You can first check the pipeline with a mock run that uses neither the network nor a model:

```bash
node src/cli.ts run --mock --offline
```

## Usage

### Run from the CLI

```bash
node src/cli.ts run                          # Fully automatic, without a theme
node src/cli.ts run --theme "local transport" # Set a theme
node src/cli.ts run --run-id my-run-01        # Name the run; an existing run_id returns the stored result
node src/cli.ts run --offline                 # Use static seeds instead of RSS
node src/cli.ts run --json                    # Print results as JSON (schema brainstorm.run.v1)

# Hard requirements and intended users are passed to the generator
node src/cli.ts run --theme "local transport" \
  --constraint "no smartphone required" --constraint "budget under 100k JPY" \
  --audience "elderly people living alone"
```

Example output:

```text
run_id: live-cli-1
seeds: [rss:news-nhk] Typhoon No. 13 impacts will continue for some time … | [statistics] Many public school teachers work over 45 hours of overtime a month
facets: Individuals running small side businesses / Replace with sharing and mutual aid / Communities with fewer than 5,000 residents / Inversion (flip assumptions or roles)
ideas: 15 generated, 0 repelled, 0 not viable

Shared childcare task calendar  (live-cli-1:7)
  …
  Who: Entrepreneurs with children and people without children / Cost: time / How: …
  total 0.69  novelty 0.59  feasibility 0.70  impact 0.80  maxSim 0.22

[WILDCARD] Mutual weather-buffer savings circle  (live-cli-1:2)
  …
```

Free models can take several minutes per run. Progress is printed to standard error.

### Review ideas

Selected ideas are saved as `pending`. Accepting an idea makes the facets used for that run more likely to be sampled in future runs.

```bash
node src/cli.ts review live-cli-1:7 accept --reason "cheap to pilot"
node src/cli.ts review live-cli-1:2 reject
```

### Browse history and saturation clusters

```bash
node src/cli.ts history --limit 5     # Recent runs and selected ideas
node src/cli.ts clusters --refresh    # Common patterns (anti-patterns for the next run)
node src/cli.ts search --query "childcare" --min-score 0.6   # Search past ideas (no model calls)
node src/cli.ts show live-cli-1:7     # Full idea with seeds, facets, scores and review log
```

`search` returns pending and accepted ideas by default; add `--status rejected` to include discarded candidates.

### Scripting with `--json`

`run`, `search`, `show` and `review` accept `--json`. Standard output then contains only one JSON document, and progress goes to standard error. Each document carries a versioned `schema` field (`brainstorm.run.v1`, `brainstorm.search.v1`, `brainstorm.idea.v1`, `brainstorm.review.v1`). Failures print `brainstorm.error.v1`:

```json
{ "schema": "brainstorm.error.v1", "error": { "code": "not_found", "message": "unknown idea_id: nope:0 …", "field": "idea_id" } }
```

| Exit code | Meaning | Error codes |
|---:|---|---|
| 0 | Success | |
| 1 | The run failed or was cancelled | `run_failed`, `aborted` |
| 2 | Invalid input or an option this version does not support | `invalid_input`, `unsupported_option` |
| 3 | Unknown ID, or a `run_id` reused with different inputs | `not_found`, `run_id_conflict` |

Scores in the output are estimates by the scoring model, not measurements.

### Use inside pi

```bash
pi -e .pi/extensions/brainstorm/index.ts
```

Inside pi, use these commands:

| Command | Description |
|---|---|
| `/brainstorm [theme] [--run-id ID] [--mock] [--offline]` | Run the pipeline and show results |
| `/brainstorm-review <idea_id> accept\|reject [reason]` | Record your decision |

Agents can call these tools. Each returns the same JSON as the CLI `--json` output; errors are returned as `brainstorm.error.v1` results.

| Tool | Side effects | Description |
|---|---|---|
| `brainstorm` | Calls models; appends to history | Generate ideas. Takes `theme`, `constraints`, `audience`, `run_id` and `offline`. Unsupported conditions such as `goals` or `idea_count` are rejected instead of being ignored. |
| `search_ideas` | None | Filter past ideas by keywords, theme, tag, status, minimum score or run, with paging. |
| `get_idea` | None | Get one idea with its provenance and review log. |
| `review_idea` | Appends to history | Record a user's accept or reject with an optional reason. |

The tool definitions live in `src/agent/tools.ts` and do not depend on pi, so other agent runtimes can reuse them.

Once you trust this project in pi, the extension under `.pi/extensions/` loads automatically.

When run as a pi extension, `temperature` and `max_tokens` are applied as configured. The CLI uses model defaults, so use the extension for models with lower output limits.

## Configuration

Configuration lives in three files under `config/`. Files are validated when loaded; errors identify the file and setting.

| File | Contents |
|---|---|
| `config/harness.yaml` | Models for generation, critique, and scoring; temperature; similarity threshold; selection counts; embedding method |
| `config/facets.yaml` | Candidates and prior weights for the four divergence axes |
| `config/seeds.yaml` | External seed sources (`list`, `tuple`, `rss`) and their weights |

Frequently changed settings:

| Setting | Default | Description |
|---|---:|---|
| `generator_models` | Two free models | pi model IDs (`provider/model`) used for generation. Multiple models enable mixed-model generation. |
| `temperature` | `0.9` | Values above `1.2` are rejected. Diversity comes from seeds and facets. |
| `similarity_threshold` | `0.82` | Ideas at or above this similarity to earlier ideas are discarded. |
| `min_candidates` | `6` | If fewer ideas pass, generate more while avoiding existing ideas. |
| `selection.top_k` / `wildcards` | `3` / `1` | Number of ideas to keep. |
| `embedding.provider` | `hash` | `hash` is local and needs no API; `openrouter` detects semantic similarity and requires credits. |

Find model IDs with `pi --list-models <search term>`.

## Stored data

Run data is saved under `data/` (excluded from git).

| File | Contents |
|---|---|
| `history.jsonl` | Seeds, facets, all ideas, scores, and decisions for each run. Rejection reasons (`similarity`, `viability`, `not_selected`) are retained. |
| `vectors.jsonl` | Idea embeddings used for similarity checks in later runs. |
| `clusters.json` | Cache of saturated clusters (anti-patterns). |
| `facet_stats.json` | Performance statistics for facets, used to adjust sampling weights. |

Delete `data/` to start without history. Use `--data <dir>` to keep separate histories.

## Reproducibility and audit

- A `run_id` that already has a successful run returns that stored result without calling models. Reusing it with a different theme, constraints or audience fails with `run_id_conflict`.
- On a fresh history, the same `run_id` selects the same seeds when RSS is not used. Facet sampling also depends on the current `facet_stats.json`.
- RSS headlines and their retrieved text are stored in `history.jsonl`. Use `--replay-seeds <run_id>` to rerun with the same seeds.

## Troubleshooting

| Symptom | Resolution |
|---|---|
| `402 … requires more credits` | The model has insufficient credits. Change `generator_models` to `:free` models or add credits. |
| `429 … rate-limited upstream` | A free model is busy. Wait or switch models. Failed models are recorded and the run continues with others. |
| `Response was truncated` | The model's output limit was reached. Reduce `ideas_per_model` or run from the pi extension to apply `max_tokens`. |
| `seed source … unavailable` | RSS could not be fetched. Static seeds are used automatically. |
| `all generator models failed` | Every model failed. Check the errors in `history.jsonl` and verify credentials with `pi auth check`. |

## Development

```bash
npm test            # Unit and pipeline tests (mocked; no network required)
npm run typecheck   # Type checking
```

## License

WTFPL
