# Changelog

All notable changes and phase milestones for `devloop` are documented in this file.

## [Unreleased] — Security, Reliability, Eval, Architecture & DX Hardening

- **Security (#1, #3, #4)**: Canonical path containment & expanded write denylist (`.git/`, `.github/workflows/`, configs), dangling symlink protection, strict `SafeIdSchema`, `git push --` separator, CIS Docker Benchmark sandbox hardening + orphan container cleanup, narrowed `safeEnv` allowlist, added-line-only modern secret scanner, sensitive file exclusion in `readRepoContext`, XML prompt boundaries, and moving `reviewerLessons` out of system prompts.
- **Reliability & ACID Store (#2, #5, #6, #11)**: Shared `runWithRetryAndFallback` with `AbortSignal.timeout`, `Retry-After`, exponential backoff + full jitter, fail-fast on 400/401/403; `DEFAULT_MODELS` single source of truth (`claude-haiku-4-5`) + startup/`status --check-models` API validation; `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` detection; `BudgetExceededError` propagation through advisory stages and `eval`/`evolve`; worktree reset/clean between fix tours; in-tour `.devloop/STOP` and `wallClockMinutes` checks; `RunCompleted` event; JSON-first mutation score + anti-spoof stdout parser; atomic writes (`src/util/atomicWrite.ts`), `VerdictStore` mutex + lockfile + `fsyncSync` + mtime/size cache + `corruptLineCount`, `z.discriminatedUnion`, and `canonicalJson` fixes.
- **AI/Eval Governance (#7)**: Balanced-brace JSON extraction, cumulative FinOps cost tracking across parse-fail retries and fallback model rates, OpenAI `max_completion_tokens` + strict `json_schema` + refusal handling, `temperature: 0` on reviewers, `GoldenTaskSchema.split` (`train`/`holdout`), chronological draft conflict resolution, ratio-based L1 thresholds, `evolve retire <evoId>`, and `applyEvolution` integrity checks.
- **Architecture & CLI Modularization (#8)**: Extracted `createReviewPipeline`, `src/evolution/l3Gate.ts`, `src/pipeline/stages/reviewerCommon.ts`, and `src/shell/commands/*.ts`; `policy.gates`-driven blocking; `mutantId` in dedupe key; `repoPath`-relative ESLint/tsc parsers and Vitest JSON reporter; `parseDiff` quoted paths/timestamps/hunk counters; `.strict()` policy schema + dynamic `apiKeyEnvVar`.
- **CI/CD, Observability & Packaging (#9)**: GitHub Actions CI (`build`, `typecheck:tests`, `lint`, `test -- --coverage`, `npm audit`), root `eslint.config.js`, `.editorconfig`, `stryker.config.json`, Vitest V8 coverage thresholds, shared `SIGINT`/`SIGTERM` handler (`src/shell/signals.ts`), structured logger (`src/util/logger.ts`), `--json` / `--verbose` / `--quiet` CLI flags, `PrReporter` stderr warnings, `LICENSE`, `SECURITY.md`, `CHANGELOG.md`, and npm `files` allowlist.

---

## Faz 8 — Sistem Durumu & Kapanış

Sistem tek bir kapanmış veri yolu üzerinde çalışır: L1'de `run` gerçek koşum kanıtını (`.devloop/events.jsonl`) biriktirir; kanıt üzerinden L2'de `learn` aday dersleri üretir ve insan onayıyla aktifleştirir; kabul edilen koşum kanıtı `golden` küratörlüğüyle değerlendirme setini büyütür; golden veri eşiği geçince L3 `evolve` devreye girer — aday playbook shadow eval ile ölçülür ve insan onayıyla staging'e yazılır. Döngü **kanıt → ders → evrim**'dir.

### Kabul checklist (R42)

| Kriter | Kanıt |
| --- | --- |
| ✅ (a) mevcut paket bozulmaz (faz 7 kapanışı: 318+2skip) | `npx vitest run` — faz 8 kapanışında **321+2skip / 34 dosya** |
| ✅ (b) duplicate repo yolu fail-closed | `tests/cli/cli.test.ts` — "R40: --repos duplicate yol → fail-closed hata (çift maliyet/kanıt yok)" |
| ✅ (c) resolveL3 multiEvalTotal dönüş alanları | `tests/cli/cli.test.ts` — "R40: resolveL3 multiEvalTotal döndürür — multi-eval/none path'lerinde dolu, own-path'te tanımsız" |
| ✅ (d) evolve kapalı-yol mesajı tek hesapla tutarlı | `tests/cli/cli.test.ts` — "R40: evolve eşik-altı mesajı multiEvalTotal değeri resolveL3 ile tutarlı" |
| ✅ (e) README/CHANGELOG sistem-durumu yürüyüşü komutları gerçek işlevlerle eşleşir | `tests/e2e/invariants.test.ts` |
| ✅ (f) iki tsc + build temiz | `npx tsc --noEmit` + `npm run typecheck:tests` + `npm run build` |

---

## Faz 7

### L3 kapı genişletmesi (R37)

- **`multiEvalId` batch işareti:** `devloop eval --repos` koşumu TEK `multiEvalId` üretir ve AYNI koşumun TÜM per-repo `EvalRun` event'leri bu id'yi payload kökünde taşır.
- **`resolveL3` kapısı (tek kaynak):** `status` ve `evolve` AYNI kapıyı kullanır. Aktif EĞER kendi `goldenCount ≥ l3MinGoldenTasks` (`own`) YA DA en son `multiEvalId` batch'inin production golden toplamı ≥ eşik (`multi-eval`); değilse inaktif (`none`).
- **`devloop status`:** tek satırlı çıktıya additive `l3Source=<own|multi-eval|none>` alanı eklendi. `evolve` eşik-altı bildirimi `multiEvalTotal` sayısını raporlar.

### comparedTo repo-scope + hijyen (R35)

- `--candidate` aday koşumu yalnız AYNI reponun en son production koşumuyla karşılaştırılır.
- `--repos` boş segment fail-closed (`boş repo yolu`); duplicate repo yolu fail-closed (`duplicate repo yolu`).

### Cross-provider canlı test kullanımı (R36)

`tests/gateway/factory.test.ts` içinde `CROSS_PROVIDER_LIVE=1` + `OPENAI_API_KEY` + `ANTHROPIC_API_KEY` koşullarıyla gate'lenen canlı cross-provider fallback testi eklendi.

### Kabul checklist (R38)

| Kriter | Kanıt |
| --- | --- |
| ✅ (a) mevcut paket bozulmaz (faz 6 kapanışı: 307+1skip) | `npx vitest run` — faz 7 kapanışında **318+2skip / 34 dosya** |
| ✅ (b) L3 kapı genişletmesi (resolveL3 gruplama + status l3Source + evolve mesajı) | `tests/cli/cli.test.ts` & `tests/eval/evalRunner.test.ts` |
| ✅ (c) comparedTo repo-scope | `tests/eval/evalRunner.test.ts` |
| ✅ (d) --repos boş segment fail-closed | `tests/cli/cli.test.ts` |
| ✅ (e) canlı test skip davranışı | `tests/gateway/factory.test.ts` |
| ✅ (f) tsconfig strict | `npm run typecheck:tests` |

---

## Faz 6

### Multi-repo eval (R30)

- `devloop eval --repos <p1,p2,...>`: `perRepo[]` + `aggregate` (`weightedScore`, `totalTasks`, `totalPassed`, `totalFailed`, `mergedInvalid`). Hedef repolar **salt-okunur**dur; kanıt çalışma dizininin store'unda toplanır.

### Hijyen batch (R31)

- `reDel` trailing-whitespace simetrisi (`--- /dev/null `).
- `signalExcludedFor` tek predicate'i ile `eval-` prefix'li koşumların prompt-bağlamından dışlanması.
- `policyHash` üretiminin `canonicalJson(policy)` üzerinden key-order bağımsız hâle getirilmesi.
- `readGoldenDraftFiles` ortak yardımcısı.

### Canlı doğrulama ortam denetimi (R32)

- **Docker:** `DEVLOOP_DOCKER=1 npx vitest run tests/shell/sandbox.test.ts` → 11/11 PASS (gerçek tsc-in-container koşumu).
- **Cross-provider canlı:** `OPENAI_API_KEY` olmadan bilinçli atlanan doğrulama olarak raporlandı.

### Kabul checklist (R33)

| Kriter | Kanıt |
| --- | --- |
| ✅ (a) mevcut paket bozulmaz (faz 5 kapanışı: 296+1skip) | `npx vitest run` — faz 6 kapanışında **307+1skip / 34 dosya** |
| ✅ (b) multi-repo aggregate aritmetiği + salt-okunur hedef store | `tests/cli/cli.test.ts` |
| ✅ (c) fail-closed girişler | `tests/cli/cli.test.ts` |
| ✅ (d) tek-repo geriye-uyumluluk | `tests/eval/evalRunner.test.ts` |
| ✅ (e) hijyen pin'leri (R31) | `tests/shell/reviewDiff.test.ts`, `tests/evolution/evolve.test.ts`, `tests/eval/evalRunner.test.ts`, `tests/golden/draft.test.ts` |
| ✅ (f) tsconfig strict | `npm run typecheck:tests` |

---

## Faz 5

### decide → run bağlantısı (R25)

- `devloop decide` `--run` verilmezse store'daki son eşleşen `TaskPicked` koşumunun `run_id`'sini **auto-resolve** eder; eşleşen koşum yoksa fail-closed hata verir.

### SHIP batch (R26) & Aktivasyon görünürlüğü (R27)

- Sentineller tek kaynakta (`src/shell/sentinels.ts`), `createGatewayOrChain`, `runToolDockerAware`, **canonical JSON** (`src/util/canonicalJson.ts`), `npm run typecheck:tests`.
- `devloop status` çıktısına `goldenCount`, `goldenDrafts`, `l3Active`, `l3Source`, `lastEvalScore` alanları eklendi (`l3MinGoldenTasks` eşiği).

### Kabul checklist (R28)

| Kriter | Kanıt |
| --- | --- |
| ✅ (a) mevcut 267+1skip bozulmaz | `npx vitest run` — faz 5 kapanışında **296+1skip / 34 dosya** |
| ✅ (b) decide fail-closed | `tests/cli/cli.test.ts` |
| ✅ (c) E2E zinciri | `tests/e2e/decisionPath.test.ts` |
| ✅ (d) canonical JSON key-order | `tests/util/canonicalJson.test.ts` + `tests/e2e/invariants.test.ts` |
| ✅ (e) tsconfig strict | `npm run typecheck:tests` |
| ✅ (f) sentinels drift pin'leri | `tests/shell/sentinels.test.ts` |

---

## Faz 4

- **Golden veri yolu (R17):** `devloop golden draft | list | accept | discard` (staging-only, insan küratörlüğü).
- **Generator playbook bağlamı (R18):** `.devloop/playbooks/` çift bağlam (`playbook-reviewer` & `playbook-generator`).
- **Evolve `--llm` (R19):** `l3Active` + golden-gerileme kapılı LLM mutasyon taslakları.
- **Sandbox mutation genişletmesi (R20):** Docker modunda Stryker + `:ro` `node_modules` mount.
- **Cross-provider fallback (R21):** `llm.crossProviderFallback` ile Anthropic ↔ OpenAI zinciri.

---

## Faz 3

- **Eval harness + golden dataset (R9):** `devloop eval [--full] [--candidate <dir>]`, donmuş yargıç, `EvalRun` kanıt event'i.
- **L3 evrim (R10):** `devloop evolve --shadow` ve `devloop evolve apply <evoId>` (golden-gerileme red kapısı).
- **Risk-tiered davranış (R11):** `ciEnsembleRiskThreshold`, `mutationScopeLow` / `mutationScopeHigh`.
- **OpenAI provider (R12):** `llm.provider: openai`, `OPENAI_API_KEY`.
- **Container sandbox (R13):** `sandbox.mode: docker`.

---

## Faz 2

- **LLM ensemble:** İki heterojen reviewer + `corroborated` işaretlemesi + `ensembleRiskThreshold`.
- **Gerçek mutation gate:** Stryker + `mutationScoreThreshold` + `mutationTimeoutMinutes`.
- **CI trigger mode (`review-diff`):** Diff tabanlı generator'sız review (`exit 0/1/2`).
- **L2 kural indüksiyonu:** `devloop learn proposals` & `devloop learn apply <proposalId>` (staging-only).
- **Bütçe doğruluğu (R1) & dayanıklılık (R4):** Tek `BudgetedGateway`, `gateConfigHash` parmak izi.
