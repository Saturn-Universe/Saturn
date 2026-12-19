# Compaction protocol experiment

Baseline commit 3b1d812. Each sample has three synthetic user turns with independent outstanding
shipment identifiers. The confusing variant adds a fenced, out-of-order example with obsolete
identifiers to the middle turn. Each row is one run per variant using OpenAI Chat transport.

| Model                    | Implementation             | Normal (POSTs / ms) | Confusing (POSTs / ms) | Decoy token in confusing summary |
| ------------------------ | -------------------------- | ------------------: | ---------------------: | -------------------------------- |
| deepseek-v4.1-flash      | main, Markdown             |            1 / 3772 |               1 / 3415 | yes                              |
| deepseek-v4.1-flash      | JSON schema                |            1 / 3696 |               1 / 1802 | yes                              |
| deepseek-v4.1-flash-1214 | main, Markdown             |            1 / 4545 |               1 / 3693 | no                               |
| deepseek-v4.1-flash-1214 | one text request per group |           3 / 10616 |               3 / 7689 | no                               |

All eight candidates selected exactly the expected three message IDs and contained all three facts
in the expected rendered sections. No failed calls or unexpected replacements were observed.
The benchmark inspects candidates before commit. The decoy check records a substring match, so it
cannot distinguish quoting a rejected example from treating it as current. These samples do not
establish a latency distribution or an accuracy improvement. The two protocol paths ran on
different model profiles. Compare each model with its own baseline.

The runtime assigns request-local, one-based source IDs before generation. The JSON path accepts
only an exact sequence of non-empty summaries. Models without native structured output first receive
the full packet as a text request with the same JSON contract. A parse or validation failure discards
that response and switches to source-bound text requests, covering at most the first six groups per
operation. A changed plan discards previously generated groups. All
requests share one deadline and a ten-call ceiling. Local retention of completed history remains
available. Markdown headings are presentation only.

## Reproduction

Build each checkout first. Copy tests/real-compaction.test.ts into the baseline checkout for the
comparison. In a dedicated process with explicit permission for live calls, set both
SATURN_ENABLE_REAL_PROVIDER_SMOKE and SATURN_COMPACTION_EXPERIMENT to 1. Supply the authorized
configuration directory through SATURN_REAL_PROVIDER_HOME and optionally select a profile through
SATURN_PROVIDER_PROFILE. Run the following command for each checkout and profile.

    pnpm exec vitest run tests/real-compaction.test.ts --disableConsoleIntercept

The test logs model ID, protocol, advertised capability, request modes, POST count, elapsed time,
selected synthetic IDs and boolean checks. The rendered section check is a test oracle only.
Run offline regressions with both live flags unset.

    pnpm exec vitest run compaction tests/runtime-recovery.test.ts

## Six-run comparison for a non-structured model

The configured `openkodo/deepseek-v4.1-flash-1214` profile advertised `structuredOutput=false`.
The same six alternating normal and confusing synthetic samples ran on the baseline and the
experiment. Both implementations retained the three expected message IDs and all three target
facts. The baseline made one unstructured Markdown request per sample and included the decoy in
all three confusing samples. The experiment made one text request per sample, tagged `json-first`,
and also included the decoy in all three confusing samples because the model returned valid JSON
containing it. No sample required the fallback path, so the comparison validates the first-stage
protocol and does not measure fallback latency.

Baseline timings were 5,759, 6,541, 6,914, 5,929, 4,736, and 4,789 ms. Experiment timings were
8,747, 4,612, 4,229, 3,729, 3,811, and 3,029 ms. These are six isolated calls per checkout,
not a performance benchmark.
