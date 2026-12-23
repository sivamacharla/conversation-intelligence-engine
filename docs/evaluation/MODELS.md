# Real models: plan and cost limit

**No real model has been called.** This page is the plan that waits for a budget. When it has run, its results
replace it. The tool exists and is tested against fakes: `pnpm eval:models`.

## Which models

Two providers, a small and a large model of each. Prices are per million tokens, from the providers' own
pages and AWS's price files on 2026-12-23.

| Model | Through | In / out | Role |
| --- | --- | --- | --- |
| `gpt-6-luna` | OpenAI | $0.10 / $0.50 | Extraction for every conversation |
| `gpt-6.2-sol` | OpenAI | $2.00 / $10.00 | Critic, and the second look at rejected claims |
| `claude-haiku-5-5` | Bedrock, `global.` profile | $0.10 / $0.50 up to 100,000 tokens | As the first |
| `claude-sonnet-5-6` | Bedrock, `global.` profile | $2.00 / $10.00 | As the second |

The larger ones cost twenty times as much. The question is not whether they are better, but whether using them only for
the critic or for rejected claims gets most of the gain.

## What it can cost

The tool counts the real requests with a deliberately high estimate and prices them before it starts. "At most" means
every answer as long as allowed, thinking included (4,000 tokens on top of each answer). "Never more" means every
possible retry of every case, which would take a provider that fails all the time.

| Run | Cases | At most, if every call works | Never more |
| --- | ---: | ---: | ---: |
| `gpt-6-luna` or `claude-haiku-5-5` | 48 (`review-v1`) | $0.28 | $4.18 |
| The same | 70 (`final-v1`) | $0.38 | $6.13 |
| Small model, large critic | 48 / 70 | $2.35 / $2.90 | $60 / $89 |
| `gpt-6.2-sol` or `claude-sonnet-5-6` alone | 48 / 70 | $5.64 / $7.70 | $84 / $123 |

The last column cannot be reached, because each run has a hard limit of its own that is checked before every call.

## Order

1. **A first look, $0.50.** 8 cases of `review-v1` on each small model. Shows whether the adapters work with the live
   services at all, how good the token estimate is, and how much the models think.
2. **Development, $3.** `review-v1` on both small models (at most $0.56), then a large critic for the better one (at most
   $2.35). Read the errors. Choose the model, the prompts and the thresholds for confidence here and nowhere else.
3. **Freeze**, and write down the hashes of prompts and rules.
4. **The result, $4.** `final-v1` once: both small models (at most $0.76), the chosen one with its large critic (at most
   $2.90), and the mock beside them.
5. **Kept back, $2.50**, for repeating step 2 after a change to the prompts. Never for repeating step 4.

**Limit for all of it: $10.** Every step fits its amount even if every answer is as long as allowed. With answers of
ordinary length and moderate thinking it should be nearer to $3; how much the models think is the unknown. The large models
alone on the final set ($15 for both, at most) are left out of the limit; they are worth it only if step 4 is close to the
targets.

```bash
export LLM_PRICES='{"gpt-6-luna":{"inputPerMTok":0.10,"outputPerMTok":0.50},"gpt-6.2-sol":{"inputPerMTok":2,"outputPerMTok":10}}'
pnpm eval:models --providers openai:gpt-6-luna --set review-v1 --limit 8                            # prints the cost and stops
pnpm eval:models --providers openai:gpt-6-luna --set review-v1 --limit 8 --approve-spend-usd 0.25   # runs, at most that much
pnpm eval:models --providers mock,openai:gpt-6-luna,openai:gpt-6-luna~gpt-6.2-sol --set final-v1 --approve-spend-usd 3.50
```

The estimate needs the prices but no key and no account, and it calls nobody. It ends with exit code 3, which `pnpm` reports as a
failed command. In PowerShell, set the prices with `$env:LLM_PRICES='…'` instead of `export`.

Answers are kept, so a run that stops is continued and not paid for again. It writes the numbers, how each target of
[RESULTS.md](RESULTS.md#targets) was met, and a chart with one bar per model.

## What it will and will not show

- Topic, sentiment, resolution, urgency and product against the labels; wrong and invented values among the accepted
  ones; when it says nothing and should; whether injected text got anywhere; tokens, cost and time per conversation.
- For each check on meaning, how many wrong and how many right claims it held. A check that holds more right ones than
  wrong ones is removed.
- Whether the model's confidence is worth anything: the error among accepted claims at each level.
- Intent, issue and next step are free text and need people (`pnpm eval:review texts`).
- **The labels are drafts by an AI assistant.** Until two people have labelled `final-v1`, agreement with them is
  agreement with that assistant, and a Claude model may agree more easily for that reason alone.
- 70 cases give wide intervals: 90% right would mean somewhere between 81% and 95%.

## For nothing

A small open model on this laptop costs no money and leaves nothing on anyone's server. It needs a download of 2 to 5 GB
and most of the free memory, and it would say little about the models above. It would show how the pipeline copes with
answers from a real model.
