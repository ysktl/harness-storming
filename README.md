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
- [ollama](https://ollama.com), a generation model, and an embedding model (the default configuration uses `qwen3:14b`, which fits in 12 GB of VRAM, and `bge-m3`; with 8 GB of VRAM, set the models to `ollama/qwen3:8b`)
  - Set up with `ollama pull qwen3:14b && ollama pull bge-m3`; check with `ollama list`
- Only for cloud models (`openrouter/...` and so on): the `pi` CLI and provider credentials (check with `pi auth check --provider openrouter`)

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

# Keep a request you repeat in a YAML brief (same keys as the brainstorm tool)
node src/cli.ts run --brief briefs/example.yaml
```

In a brief, command-line flags take precedence, and `--constraint` adds to the brief's constraints. See [briefs/example.yaml](briefs/example.yaml).

Example output:

```text
run en-1  2026-12-19 01:37   theme: public transit in rural areas
  seeds         [rss:news-bbc-world] … | [structured-tuple] region=remote island / scale=a team of 10 / …
  axes          target … / intervention … / constraint zero cost to build and run / operator …
  generated 15 → rejected as similar 0 / missing who/cost/how 0 / breaks constraint 0 / selected 4

 1. Shared Bus Rides via Community Loan  en-1:0  pending
    A community-based loan system allows neighbors to borrow a bus for shared trips to the nearest town.
    Who   A farmer in a remote village who needs to travel once a month to sell produce …
    Cost  The farmer pays in time and effort, by spending an hour every few months helping another neighbor …
    How   The system reduces the cost of transportation by distributing the burden among the community …
    est. 0.70 (novelty 0.70, feasibility 0.80, impact 0.60)  similarity to past 0.00

 W. [wildcard] Modular Transit Hubs Built from Recycled Materials  en-1:12  pending
    …

Next steps:
  node src/cli.ts triage --run-id en-1    # triage the selected ideas
  node src/cli.ts report --run-id en-1    # view as HTML
```

The harness works in English: prompts, axes, seeds, and output are all English. Scores are estimates by the scoring model. With the local qwen3:14b on a GPU like an RTX 4070 Ti, a run takes about a minute and a half (about 30 seconds of that is the constraint check); free cloud models can take several minutes. Progress is printed to standard error; in a terminal it shows the step number and elapsed time, for example `[3/5 generate] … (1:42)`.

### Idea IDs

Ideas are shown with short IDs such as `9de84901:7` (a run ID prefix and the idea number). Every command accepts the full ID, a unique run ID prefix, or `latest:<n>` for the newest run. `--run-id` in `search`, `triage` and `report` also accepts a prefix or `latest`.

### Review ideas

Selected ideas are saved as `pending`. Accepting an idea makes the facets used for that run more likely to be sampled in future runs.

```bash
node src/cli.ts triage                     # Walk through every pending idea
node src/cli.ts triage --run-id latest     # Only the newest run
node src/cli.ts review 9de84901:7 accept --reason "cheap to pilot"   # One idea at a time
```

`triage` shows one idea at a time. Press `a` (accept) or `r` (reject) and then type an optional reason, `s` to skip, `d` for seeds, facets and score details, or `q` to stop. Each decision is saved immediately, so stopping early keeps what you decided. Run `review` again to change a decision.

### Browse history and saturation clusters

```bash
node src/cli.ts history --limit 5     # Recent runs and selected ideas
node src/cli.ts clusters --refresh    # Common patterns (anti-patterns for the next run)
node src/cli.ts search --query "childcare" --min-score 0.6   # Search past ideas (no model calls)
node src/cli.ts show latest:7         # Full idea with seeds, facets, scores and review log
```

### Share results as HTML

```bash
node src/cli.ts report                       # All runs → data/reports/brainstorm-<timestamp>.html
node src/cli.ts report --run-id latest       # One run
node src/cli.ts report --out ideas.html      # Choose the output file
```

The report is a single HTML file with no external resources, so you can open it offline or send it to someone. It has a keyword and status filter, and buttons that copy the `review` command for each idea. The report does not change the history.

`search` returns pending and accepted ideas by default; add `--status rejected` to include discarded candidates.

### Generate in volume (`loop`)

Brainstorming favors quantity, so `loop` runs many runs back to back, several at a time, and stops on the first limit it reaches.

```bash
node src/cli.ts loop --runs 50 --concurrency 3          # 50 runs, 3 at a time
node src/cli.ts loop --duration 30m --max-calls 400     # stop after 30 minutes or 400 model calls
node src/cli.ts loop --runs 20 --theme "local transport" --mock --offline
```

- Ideas from runs that are still in progress also repel each other, so parallel runs do not return the same idea.
- Within a run, the generator models are called in parallel.
- Stop conditions: `--runs`, `--duration`, the call budget (`--max-calls`, default `loop.max_calls`), consecutive failed runs (`loop.max_consecutive_failures`), and the hourly run quota. Press Ctrl-C once to stop starting new runs; press it again to cancel the runs in progress.
- Runs are named `<loop_id>-001`, `<loop_id>-002`, …. Sort the results with `triage` and `report` as usual.
- `loop` requires the `loop` permission (only `admin` by default). It is not available as an agent tool.

### Scripting with `--json`

`run`, `loop`, `search`, `show` and `review` accept `--json`. Standard output then contains only one JSON document, and progress goes to standard error. Each document carries a versioned `schema` field (`brainstorm.run.v1`, `brainstorm.loop.v1`, `brainstorm.search.v1`, `brainstorm.idea.v1`, `brainstorm.review.v1`). Failures print `brainstorm.error.v1`:

```json
{ "schema": "brainstorm.error.v1", "error": { "code": "not_found", "message": "unknown idea_id: nope:0 …", "field": "idea_id" } }
```

| Exit code | Meaning | Error codes |
|---:|---|---|
| 0 | Success | |
| 1 | The run failed or was cancelled | `run_failed`, `aborted` |
| 2 | Invalid input or an option this version does not support | `invalid_input`, `unsupported_option` |
| 3 | Unknown ID, or a `run_id` reused with different inputs | `not_found`, `run_id_conflict` |
| 4 | Not permitted by `config/rbac.yaml`, or the hourly run quota is used up | `forbidden`, `quota_exceeded` |
| 5 | The data directory is not writable, or pi is missing. Checked before any model call. | `environment` |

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
| `/brainstorm-triage [run]` | Accept or reject pending ideas one by one in dialogs |
| `/brainstorm-search <keywords>` | Search past ideas |
| `/brainstorm-show <idea_id>` | Show one idea with its provenance |

Agents can call these tools. Each returns the same JSON as the CLI `--json` output; errors are returned as `brainstorm.error.v1` results.

| Tool | Side effects | Description |
|---|---|---|
| `brainstorm` | Calls models; appends to history | Generate ideas. Takes `theme`, `constraints`, `audience`, `run_id` and `offline`. Unsupported conditions such as `goals` or `idea_count` are rejected instead of being ignored. |
| `search_ideas` | None | Filter past ideas by keywords, theme, tag, status, minimum score or run, with paging. |
| `get_idea` | None | Get one idea with its provenance and review log. |
| `review_idea` | Appends to history | Record a user's accept or reject with an optional reason. |

The tool definitions live in `src/agent/tools.ts` and do not depend on pi, so other agent runtimes can reuse them.

Once you trust this project in pi, the extension under `.pi/extensions/` loads automatically.

`ollama/` models are called directly from both the CLI and the pi extension, so `temperature` and `max_tokens` apply as configured. For models called through pi, the CLI uses model defaults; the extension applies the configured values.

## Configuration

Configuration lives in four files under `config/`. Files are validated when loaded; errors identify the file and setting.

| File | Contents |
|---|---|
| `config/harness.yaml` | Models for generation, critique, and scoring; temperature; similarity threshold; selection counts; embedding method |
| `config/facets.yaml` | Candidates and prior weights for the four divergence axes |
| `config/seeds.yaml` | External seed sources (`list`, `tuple`, `rss`) and their weights |
| `config/rbac.yaml` | Roles, principals and hourly run quotas |

Frequently changed settings:

| Setting | Default | Description |
|---|---:|---|
| `generator_models` | `ollama/qwen3:14b` | Model IDs (`provider/model`) used for generation. `ollama/<name>` calls the local ollama; other IDs go through pi. Multiple models enable mixed-model generation. |
| `temperature` | `0.9` | Values above `1.2` are rejected. Diversity comes from seeds and facets. |
| `similarity_threshold` | `0.82` | Ideas at or above this similarity to earlier ideas are discarded. The value is tuned for `bge-m3`; other embedders need their own value. |
| `min_candidates` | `6` | If fewer ideas pass, generate more while avoiding existing ideas. |
| `selection.top_k` / `wildcards` | `3` / `1` | Number of ideas to keep. |
| `selection.check_constraint` | `true` | Before scoring, one extra model call (with thinking on ollama) finds ideas that break the constraint axis and rejects them, with the reason. Set to `false` to save that time. |
| `embedding.provider` | `ollama` | `ollama` detects paraphrases with `embedding.model` (`bge-m3`; pull it first). `hash` needs no model but scores paraphrases below 0.6, so the similarity gate rarely fires; `--mock` always uses it. `openrouter` requires credits. |
| `ollama.base_url` / `num_ctx` / `think` | `http://127.0.0.1:11434` / `8192` / `false` | Where ollama runs (the `OLLAMA_BASE_URL` environment variable takes precedence), the context length, and whether the model thinks. qwen3 is several times faster with thinking off. |

| `routing.fallback_models` | None | Models to try, in order, when a model fails or is cooling down. Add pi model IDs to fall back to the cloud. |
| `rate_limits.providers` | `ollama`: 1 at a time; `openrouter`: 20 rpm, 4 at a time | Request limits per provider. |
| `loop.concurrency` / `max_calls` | `1` / `300` | Defaults for `loop`. |

List ollama models with `ollama list`, and pi model IDs with `pi --list-models <search term>`.

## Security and permissions

The design is in [`docs/security-throughput-plan.md`](docs/security-throughput-plan.md).

**Automatic model switching.** When a model call fails with 429 (rate limited), 402 (no credits), 404 (unknown model) or a 5xx/timeout, that model cools down for a while (`routing.cooldown_ms`, or the server's `retry-after`) and the call moves to the next model in `routing.fallback_models`. Each idea records the model that actually answered, and the failure appears in the run's warnings. Other failures are not retried on another model.

**Rate limits.** Calls to each provider are limited to `rpm` per minute and `concurrency` at a time. If the wait for a free slot would exceed `rate_limits.max_wait_ms`, the call moves to another model instead. A call budget caps the total number of calls in a `loop`.

**Roles (RBAC).** `config/rbac.yaml` maps principals to roles, and roles to permissions:

| Permission | Allows |
|---|---|
| `read` | `search`, `show`, `history`, `clusters`; the `search_ideas` and `get_idea` tools |
| `report` | `report` |
| `review` | `review`, `triage`; the `review_idea` tool |
| `run` | `run`; the `brainstorm` tool |
| `loop` | `loop` |

The pi tools that the model calls always act as the principal `agent` (role `operator`, 10 runs per hour by default). The CLI and pi slash commands act as `$BRAINSTORM_PRINCIPAL`, or the OS user name. Names not listed get the `default` role, which is `admin` for local use. Runs and reviews record the principal as `actor`. Principals are asserted by whoever starts the process. They are not authenticated, so on a shared machine set `default` to `viewer` and fix `BRAINSTORM_PRINCIPAL` in the launcher.

**Container sandbox.** `compose.yaml` runs the CLI as a non-root user with a read-only root file system, no Linux capabilities, `no-new-privileges`, and limits on processes, memory and CPU. Only `data/` is writable (`BRAINSTORM_DATA` selects another directory), `config/` is mounted read-only, and the API key comes from a secret file. The app container sits on an internal network with no route out; outgoing traffic goes through `egress-proxy`, which allows only `EGRESS_ALLOW` (default `openrouter.ai` and the host's ollama) and the RSS hosts in `config/seeds.yaml`, and logs every decision. Inside the container, Node's permission model limits reads to the app and pi's package, and writes to `data/` and a temporary home. pi inherits the same limits. The pi subprocess only receives allow-listed environment variables, so other credentials on the host are not passed to it.

```bash
mkdir -p secrets && printf %s "$OPENROUTER_API_KEY" > secrets/openrouter_api_key
docker compose build
docker compose run --rm brainstorm loop --runs 20 --concurrency 3
docker compose run --rm brainstorm-offline        # mock run with no network
```

With rootless podman, add `compose.podman.yaml`. Rootless podman maps the container's uid to a different host uid, so without it the container cannot write `data/`. The override maps your own uid into the container (still not root):

```bash
podman-compose -f compose.yaml -f compose.podman.yaml build brainstorm
podman-compose -f compose.yaml -f compose.podman.yaml run --rm brainstorm run
```

If you ran an earlier version that created a pod, run `podman-compose down` once first.

**Using ollama from the container.** ollama runs on the host (the GPU is not passed into the container). The container calls `host.docker.internal:11434` through `egress-proxy`; set `OLLAMA_PORT` to use another port. If the host's ollama listens only on `127.0.0.1`, the container cannot reach it (`cannot reach ollama`). Make it also listen on an address the bridge can reach. For example, run `sudo systemctl edit ollama`, add `Environment="OLLAMA_HOST=0.0.0.0:11434"`, and run `sudo systemctl restart ollama`. `0.0.0.0` also opens ollama to your LAN, so restrict it with a firewall or bind a specific host address if needed. Without OpenRouter, the secret can be an empty file (`mkdir -p secrets && touch secrets/openrouter_api_key`).

Cooldowns are saved in `data/model_health.json`, so a model that returned 402 is skipped by later processes too. Updates to `facet_stats.json` are locked, so several `loop` processes can share one history.

The image installs pi from npm. pi reads `OPENROUTER_API_KEY` and goes out through the proxy (verified with a dummy key: OpenRouter answered 401 through `egress-proxy`). Build with `--build-arg INSTALL_PI=0` and a different tag (for example `harness-storming:ci`) for mock-only use, so it does not replace the image with pi.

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
| `402 … requires more credits` | The model has insufficient credits. The run switches to `routing.fallback_models` automatically. To stop trying the model, change `generator_models` to `:free` models or add credits. |
| `429 … rate-limited upstream` | A free model is busy. The model cools down and the run switches to the next fallback. If every model is cooling down, the run waits and retries. |
| `error (environment): cannot write …/data/history.jsonl` | The data directory is not writable for the container's user. With rootless podman, add `-f compose.podman.yaml`. |
| `error (environment): cannot reach ollama` | ollama is not running. Start it with `ollama serve`, or point `OLLAMA_BASE_URL` at it. |
| `error (environment): ollama does not have …` | The model is not pulled. Run the `ollama pull …` command shown. |
| `error (environment): pi was not found` | The configuration names a model that goes through pi, but pi is missing. In the container, the image was built without pi; rebuild it: `docker compose build brainstorm`. |
| `authentication failed … check the API key` | The key in `secrets/openrouter_api_key` is wrong. Runs stop without retrying or switching models. |
| `error (forbidden)` / `error (quota_exceeded)` | The principal lacks the permission or used up its hourly runs. See `config/rbac.yaml`. |
| `Response was truncated` | The model's output limit was reached. The run switches to the next fallback model. To stop it happening, reduce `ideas_per_model` or run from the pi extension to apply `max_tokens`. |
| `timed out after 180s` / `still waiting for the model` | Free models can take minutes to write `ideas_per_model` ideas. A timed-out model cools down and the run switches to the next fallback; each retry is printed. Lower `ideas_per_model` for faster calls, or raise `llm_timeout_ms`. |
| `seed source … unavailable` | RSS could not be fetched. Static seeds are used automatically. |
| `all generator models failed` | Every model failed. Check the errors in `history.jsonl`. For ollama, check that the model loads with `ollama ps`; for models through pi, verify credentials with `pi auth check`. |

## Development

```bash
npm test            # Unit, pipeline and pseudo-real tests (mock LLM, fake pi, fake OpenRouter; no network)
scripts/ci-container-check.sh   # Sandbox and egress checks with docker compose (COMPOSE=podman-compose also works)
node scripts/bench.ts 200 4      # Throughput benchmark with the mock model (no network)
npm run typecheck   # Type checking
```

## License

WTFPL
