# devloop

AI agent ile yazılım geliştiren, üretimi katmanlı otomatik review'den geçiren, sonuçları kanıt zincirli event günlüğüne yazan ve insan-onaylı derslerle (L1/L2/L3) öğrenen CLI (**trusted repos only**).

## Ön koşullar

- **Node.js ≥ 22.0.0**
- **Hedef repo bir TypeScript projesi olmalı:** `tsconfig.json`, **ESLint flat config** (`eslint.config.js` / `.mjs`) ve Vitest test altyapısı beklenir. Eksik config durumunda ilgili gate fail-closed hata verir.
- **Fallback toolchain:** Hedef repoda araç kurulu değilse çözümleme sırası *hedef repo → devloop `node_modules`* şeklindedir.
- **API anahtarları yalnız ortam değişkeninden okunur:** `ANTHROPIC_API_KEY` (varsayılan) ve/veya `OPENAI_API_KEY`. Sırlar çocuk süreçlere sızdırılmaz (`safeEnv`).

## Kurulum

```bash
npm ci && npm run build
npm link                                  # global `devloop` komutu
# veya kurulumsz koşum:
node dist/index.js --help
```

- `DEVLOOP_REPO`: çalışma dizininden bağımsız hedef repo yolu (örn. `DEVLOOP_REPO=/path/to/repo devloop status`).
- `LOG_LEVEL` (`debug|info|warn|error|silent`) ve `LOG_FORMAT` (`human|json`): yapısal stderr loglama. Global `--verbose` / `--quiet` bayraklarıyla geçersiz kılınabilir.

## Hızlı başlangıç

```bash
# 1. Görevleri çalıştır (feature branch + worktree + PR/yerel rapor)
devloop run tasks.json                    # --skip-model-check ile model API doğrulaması atlanabilir

# 2. İnsan kararı kaydet (son TaskPicked run_id otomatik çözülür)
devloop decide --task task-1 --reject --reason false-positive --findings f1,f2

# 3. L1/L2 öğrenme
devloop learn [--json]                    # aday dersleri listele
devloop learn confirm <lessonId>          # insan onayı → aktif ders
devloop learn reject <lessonId>           # aday ret (tombstone) veya aktif dersi emekli et
devloop learn proposals [--json]          # L2 önerileri (l2MinDecisions eşiği üstünde)
devloop learn apply <proposalId>          # yalnız .devloop/proposals/ staging'ine yazar

# 4. Durum ve kanıt zinciri
devloop status [--json] [--check-models]
```

## Sistem durumu ve L3 veri yolu

Döngü **kanıt → ders → evrim** üzerinde çalışır; hiçbir aşama insan onayı olmadan üretimi otomatik değiştirmez:

```bash
# Golden dataset küratörlüğü (staging → insan onayı)
devloop golden draft [--from-run <runId>]
devloop golden list [--json]
devloop golden accept <draftId>
devloop golden discard <draftId>

# Eval harness (deterministik veya --full ensemble; tek repo veya multi-repo)
devloop eval                              # production golden eval
devloop eval --full                       # LLM ensemble dahil (bütçe kapılı)
devloop eval --candidate <policyDir>      # salt-okunur shadow karşılaştırma
devloop eval --repos ../repoA,../repoB    # multi-repo weightedScore agregasyonu (salt-okunur hedefler)

# L3 evrim (l3Active: own goldenCount >= l3MinGoldenTasks veya multi-eval batch toplamı)
devloop evolve --shadow [--llm]           # shadow aday üretimi + eval
devloop evolve apply <evoId>              # golden-gerileme kapılı staging (.devloop/playbooks/)
devloop evolve retire <evoId>             # uygulanmış playbook'u devre dışı bırak (rollback)
```

## CI Entegrasyonu (`review-diff`)

Generator çalıştırmadan bir PR diff'ini deterministik gate'ler ve risk-tiered LLM ensemble ile değerlendirir:

```bash
devloop review-diff --diff pr.diff --task pr-17 [--json]
```

- **Exit kodları:** `0` = gates pass + critical bulgu yok; `1` = gate fail veya critical bulgu; `2` = yalnız advisory bulgular.
- **Risk-tiered derinlik:** Risk skoru `ciEnsembleRiskThreshold` (varsayılan `20`) altındaysa yalnız gate pipeline koşar (LLM maliyeti sıfır).
- Örnek iş akışı: [docs/ci/github-actions.yml](docs/ci/github-actions.yml).

## Politika (`policy.yaml`)

`policy.yaml` katı (`.strict()`) şema ile doğrulanır; bilinmeyen anahtarlar ve negatif maliyet/ağırlıklar fail-closed reddedilir. Başlıca alanlar:

| Alan | Varsayılan | Açıklama |
| --- | --- | --- |
| `gates` / `advisory` | `5 gate` / `llm-ensemble` | Bloklayıcı ve danışman stage listeleri (kesişim yasak) |
| `budgetUsd` / `wallClockMinutes` | `5.0` / `60` | Tek `BudgetedGateway` harcama ve süre sınırları |
| `llm.provider` | `anthropic` | `anthropic` (`ANTHROPIC_API_KEY`) veya `openai` (`OPENAI_API_KEY`) |
| `llm.crossProviderFallback` | `false` | `true` ise diğer sağlayıcı yedek ayak olarak zincirlenir |
| `llm.timeoutMs` / `llm.backoffMs` | `60000` / `500` | İstek zaman aşımı ve exponential backoff + full jitter |
| `sandbox.mode` / `sandbox.image` | `host` / `node:20-bookworm-slim` | `docker` modunda CIS-sertleştirilmiş konteyner izolasyonu |
| `ensembleRiskThreshold` / `ciEnsembleRiskThreshold` | `40` / `20` | Alt reviewer ve CI ensemble tetikleme risk eşikleri |
| `mutationScoreThreshold` / `mutationScopeLow` / `mutationScopeHigh` | `60` / `5` / `10` | Stryker skoru ve risk bazlı hedef dosya kapsamı |
| `l2MinDecisions` / `l3MinGoldenTasks` | `100` / `50` | L2 öneri ve L3 evrim aktivasyon eşikleri |

## Sinyal Yönetimi & Çalışma Güvenliği

- `SIGINT` veya `SIGTERM` alındığında `.devloop/STOP` atomik olarak yazılır; aktif tur temiz şekilde sonlanır ve git worktree temizlenir. İkinci sinyal kontrollü acil çıkış (`130`/`143`) tetikler.
- Tüm koşum kanıtları `<repo>/.devloop/events.jsonl` dosyasına kilitli + `fsync`'li append-only zincirle yazılır (`devloop status` zinciri doğrular).
- Güvenlik modeli ve bildirim politikası için [SECURITY.md](SECURITY.md) dosyasına bakın.

## Geliştirme ve Test

```bash
npm run build              # TypeScript derleme (dist/)
npm run typecheck:tests    # Strict test tip kontrolü
npm run lint               # ESLint (src + tests)
npm test -- --coverage     # Vitest + V8 coverage eşikleri
```

### İsteğe bağlı canlı testler

- **Docker sandbox testi:**
  ```bash
  DEVLOOP_DOCKER=1 npx vitest run tests/shell/sandbox.test.ts
  ```
- **Cross-provider canlı fallback testi (R36):**
  ```bash
  CROSS_PROVIDER_LIVE=1 OPENAI_API_KEY=... ANTHROPIC_API_KEY=... \
    npx vitest run tests/gateway/factory.test.ts
  ```
- **Uçtan uca canlı döngü testi (Issue #12):**
  ```bash
  DEVLOOP_LIVE_E2E=1 ANTHROPIC_API_KEY=... \
    npx vitest run tests/e2e/liveRun.test.ts
  # veya OPENAI_API_KEY ile:
  DEVLOOP_LIVE_E2E=1 OPENAI_API_KEY=... \
    npx vitest run tests/e2e/liveRun.test.ts
  ```

Faz 2–8 tarihçesi ve kabul checklist'leri için [CHANGELOG.md](CHANGELOG.md), detaylı tasarım için [docs/superpowers/specs/2026-11-18-ai-dev-loop-design.md](docs/superpowers/specs/2026-11-18-ai-dev-loop-design.md) dosyasına bakın.
