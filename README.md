# NightCrew

An unattended night-shift crew for a Node repo: three Omega agents
(**Scout / Fixer / Verifier**) watch for stale and vulnerable dependencies
plus SonarQube-style tech debt, fix what is safe to fix, gate on the test
suite, and leave a morning report. Built for the WeMakeDevs Night Shift
hackathon (Tirion + SonarQube + Omega).

Design rule: **deterministic checks first, LLM second.** Scout's findings
come from real checks (dependency floors with known advisories, README
script drift, Sonar-rule code smells, and SonarQube Cloud open issues when
connected). The agents classify, summarize and judge — they never invent
findings. If the model is down or rate-limited (429), the crew backs off
and the deterministic core carries on, so a 6-hour unattended run survives
a dead free tier.

## Run one pass

```sh
npm install
npm run reset-target   # restore the deliberately imperfect sample-service
node src/pass.mjs      # Scout -> Fixer -> Verifier -> runs/morning-report.md
```

## Run the night (6 hours unattended)

```sh
node src/launcher.mjs --hours 6 --interval-min 15
```

One pass every 15 minutes, timestamped JSONL in `runs/launcher.jsonl`,
per-pass logs and checkpoints in `runs/night-<date>-passNN/`. State is on
disk (`runs/launcher-state.json`): kill it, reboot, rerun the same command
and it resumes the remaining time instead of starting over.

## Pull the plug

Every step checkpoints to `runs/<run-id>/checkpoint.json` before the next
starts. Kill a pass mid-flight and rerun with the same `--run-id`: finished
steps are skipped, the rest resume. Try it:

```sh
PAUSE_FOR_DRILL=1 node src/pass.mjs --run-id drill   # kill -9 it at the pause
node src/pass.mjs --run-id drill                     # resumes, Scout not redone
```

## How fixes are gated

Fixer snapshots the target before touching anything, applies one finding at
a time (idempotent, line-content-guarded — a stale finding never blind-edits),
then Verifier runs the target's tests and re-scouts. Tests red after fixes
means automatic rollback and an honest FAIL in the morning report. Findings
that need a real refactor (e.g. duplicated code) are left open for
Tirion/human and reported as such; set `NIGHTCREW_USE_TIRION=1` to hand
those to headless Tirion (`tirion --prompt`).

## SonarQube

Set `SONAR_TOKEN` and `SONAR_PROJECT_KEY` and Scout also pulls open issues
from SonarQube Cloud into the same queue. Without them it runs the local
Sonar-style checks and says so in the report.

## Models / cost

Omega agents run on any OpenAI-compatible endpoint
(`chatCompletionsModel`); default is the AMD Token Factory free tier
(DeepSeek-V4-Flash, key read from `~/.config/amd-tokenfactory/api-key`,
never printed). Clean passes make no model call at all. Other tools used:
Tirion (optional headless fixer, above). Everything else is Node stdlib.

## Tests

```sh
npm test
```

## AI tools used

- **Omega** (`@future-agi/omega-core/sdk/memory`): the three agents
  (Scout / Fixer / Verifier) and their run loop.
- **Tirion**: coding agent for refactor-class findings
  (`NIGHTCREW_USE_TIRION=1`, headless `tirion --prompt`) and the
  SonarQube-connected coding workflow (Vortex) in the demo.
- **SonarQube Cloud**: quality gate on `main` and open-issue feed for
  Scout when `SONAR_TOKEN`/`SONAR_PROJECT_KEY` are set.
- Other AI assistance (Muse) was used for scaffolding, review and
  operations; the runtime crew above is Omega + Tirion + SonarQube.
