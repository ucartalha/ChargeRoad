# Uzun rota yük ve darboğaz raporu — 2026-12-26

Branch: `perf/sunucu-yuk-darbogazi` (taban: `main` 6c14977). Ana kod değiştirilmeden, her adım ayrı commit.

## Ölçüm düzeni

- Araç: `apps/api/scripts/benchmark-long-route.ts` + `src/planning/validation/long-route-world.ts`.
  Ağsız, PG'siz, sağlayıcısız sentetik dünya: 1 km DEM benzeri segmentler (inişli çıkışlı arazi), 26 aday istasyon,
  istasyon başına 2 EVSE (50/120/180/300 kW), 21 düğümlü 800 V şarj eğrisi, 80/100/120 km/s tüketim referansları.
  Gerçek araç, yol veya istasyon iddiası değildir; plan iş yükünün şeklini taklit eder.
- Her planın çıktı parmak izi (sonuç JSON'unun `elapsedMilliseconds` hariç sha256'sı) her ölçümde kontrol edilir;
  değişirse araç durur.
- Makine: 4 vCPU Xeon 2.1 GHz, 16 GB, Node 22.24. Paylaşımlı ortam: tek koşular arasında ±%10 gürültü var.
- `inprocess` = bugünkü düzen (tüm planlar tek event loop'ta, gömülü worker / senkron API gibi).
  `processes` = CR-PERF-013 (planlar ayrı worker süreçlerinde, ana süreç yalnız dağıtır; onun event-loop gecikmesi
  API'nin yanıt verebilirliğini temsil eder). Gecikme, isteğin gönderildiği andan itibaren kuyruk beklemesini de içerir.

## Sonuçlar

### 620 km (2 şarj durağı), planlar aynı anda gönderilir

| Eşzamanlı | Bugün: plan/dk | Bugün p95 | Bugün API gecikmesi | 3 worker: plan/dk | 3 worker p95 | 3 worker API gecikmesi |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 47,2 | 1,36 sn | 196 ms | 46,7 | 1,36 sn | 1 ms |
| 2 | 53,2 | 2,34 sn | 262 ms | 88,8 | 1,49 sn | 4 ms |
| 4 | 47,3 | 5,17 sn | 659 ms | 96,3 | 2,57 sn | 14 ms |
| 8 | 47,8 | 10,12 sn | 1256 ms | 128,8 | 3,78 sn | 9 ms |

Bellek: bugün 8 eşzamanlı planda tek süreç 1,14 GB tepe RSS. 3 worker'da süreç başına ~360–370 MB (üst sınır toplam
~1,4 GB). 16 GB sunucuda rahat.

### 950 km (3 şarj durağı, hava sorgu bütçesi doluyor)

| Eşzamanlı | Bugün: plan/dk | Bugün p95 | 3 worker: plan/dk | 3 worker p95 |
|---:|---:|---:|---:|---:|
| 1 | 6,7 | 8,9 sn | 6,9 | 8,7 sn |
| 4 | 6,5 | 36,8 sn | 12,0 | 20,1 sn |

### Gerçek PostgreSQL kuyruğu ile (migration 013, izole şema)

`scripts/validate-worker-pool-pg.ts`: 12 iş, gerçek `PlanningJobsWorker`'lar ayrı süreçlerde, her iş gerçek bir 620 km
sentetik plan hesaplar. 1 worker 37,9 plan/dk; 3 worker 86,1 plan/dk. Her iş tam bir kez çalıştı (generation 1),
3 farklı süreç iş aldı, tüm sonuçların duraklar parmak izi aynı.

## Profil bulguları (sıcak 620 km plan, ~1,2 sn CPU)

| Pay | Kalem |
|---:|---|
| ~27 % | Enerji motoru (bacak enerjisi; segment fiziği, referans seçimi, sonuç kontrolü) |
| ~10–13 % | Çöp toplayıcı |
| ~8 % | Hava oturum önbelleği anahtarı (`canonicalJsonSha256`, 600 sorguluk diziler) |
| ~6 % | Hava örnekleme (`sampleRouteWeather`, en yakın çapa araması) |
| ~4–5 % | Plan derleme + Zod son kontrol |
| < 1 % | **Şarj eğrisi entegrasyonu** |

Sonuç: 30 Kasım planındaki "kümülatif şarj tablosu" (CR-PERF-016 fikri) bu iş yükünde kazanç getirmez; şarj
entegrasyonu plan CPU'sunun %1'inden azı. Gerçek Hyundai profillerinde 12 noktalı, araç başına 3 eğri var; bu payı
birkaç kat artırsa bile anlamlı olmaz. Bu yüzden branch'te uygulanmadı (NO-GO, ölçüme dayalı). Üretimde doğrulamak
için `PLANNING_METRICS_ENABLED=true` iken `charge_integration` aşamasının plan süresine oranı bakılabilir.

## Branch'teki değişiklikler

1. **Ölçüm aracı** (commit `perf(bench)`): yukarıdaki uzun rota benchmark'ı ve sentetik dünya.
2. **CR-PERF-013 worker ayrımı** (commit `perf(planning): CR-PERF-013`):
   - `src/planning-worker.ts`: HTTP sunucusu olmadan iş worker'ı.
   - `src/planning-workers.ts`: `PLANNING_WORKER_PROCESSES` (varsayılan CPU−1) worker'ı ayakta tutan gözetici;
     süreç başına heap (`PLANNING_WORKER_HEAP_MB`, 1536) ve yarı-alan (`PLANNING_WORKER_SEMI_SPACE_MB`, 32) sınırı,
     çöken worker'ı geri çekilmeyle yeniden başlatır.
   - `main.ts`: `PLANNING_EMBEDDED_WORKER=false` ise API kendi içinde worker çalıştırmaz. **Varsayılan bugünkü gibi**
     (gömülü worker açık), yani bu değişken ayarlanmadan davranış değişmez.
   - `PlanningJobsWorker`: isteğe bağlı `PLANNING_WORKER_JOB_CONCURRENCY` (varsayılan 1 = eski "busy" davranışı).
     1'den büyük değer yalnız sağlayıcı bekleyen soğuk planlarda işe yarar.
   - Long-poll zaten her saniye satırı yeniden okuyor; ayrı süreçte biten iş en geç ~1 sn içinde görülür.
3. **Hava yolunda birebir aynı çıktılı hızlandırmalar** (commit `perf(planning): exact speed-ups`):
   - `canonicalJsonSha256`: sayı/boolean hızlı yolu ve anahtar önekleri önbelleği; aynı baytlar hash'lenir,
     600 sorguluk dizide ~1,7 kat hızlı.
   - `sampleRouteWeather` en yakın çapa: enlem farkı tek başına en iyi mesafeyi aşan çapa için `meters()` atlanır
     (büyük daire mesafesi meridyen yayından kısa olamaz; yuvarlama payı var). Aynı nesne, aynı mesafe.
   - Tek plan CPU'sundaki etki küçük (gürültü içinde %1–4); asıl kazanç 2. maddedir.

## Doğruluk kapıları

- Uzun rota parmak izleri `main` ile birebir aynı: 450 km `f8a109942d002d38`, 620 km `1cb4a549bba5f3c7`,
  950 km `f8babbd7abed0e40` (aynı duraklar, aynı şarj süreleri).
- `scripts/validate-analytical-gates.ts`: analitik şarj (4 vaka, en büyük hata 4,3e-8 sn ≤ 0,001 sn) ve enerji
  (4 vaka, ≤ 1e-8 kWh) kapıları geçti; tüm sonuçların özeti `main` ile aynı (`3f80df30…`, `441230210…`).
- Jest: 1226 geçti, 154 atlandı (DB isteyen entegrasyonlar), 1 başarısız. Başarısız olan
  `rate-limit.config.spec.ts`, `main`'de de aynı şekilde başarısız (ortamda `DATABASE_URL` yok), bu branch'le ilgisiz.
  Eşdeğerlik testleri (frontier, session-repeat, state-shadow, eligibility, energy-reuse-proof, arama checksum'ları) geçti.
- `validate-charging` / `validate-energy` betiklerinin DB'li kısmı (araç kataloğu) ve tarihli kanıt üreten
  `validate-*` betikleri (eski commit'leri `git show` ile okuyor, kanıt dosyası varsa durur) bu ortamda çalıştırılamadı.

## Devreye alma (öneri)

1. API: `PLANNING_EMBEDDED_WORKER=false` ile başlat.
2. Yanında: `pnpm --filter @chargeroad/api start:workers` (systemd/pm2 ayrı servis). 4 çekirdekte varsayılan 3 worker;
   Valhalla aynı makinedeyse 2 ile başlayıp `job_wait` metriğine bakmak daha güvenli.
3. Geri dönüş: `PLANNING_EMBEDDED_WORKER` değişkenini kaldırıp worker servisini durdurmak yeterli; şema değişikliği yok.
4. Senkron `POST /v1/plans` hâlâ API sürecinde hesaplanıyor; mobil uygulama asenkron işleri kullandığı için bu
   branch'te dokunulmadı.

## Sıradaki darboğaz (950 km'de belirgin)

Uzun rotada maliyetin çoğu, her durumdan varışa kadar uzanan önizleme bacaklarının enerji hesabı ve hava sorgu
bütçesi (950 km'de 30 bin sorgu sınırı doluyor). Bunu azaltmak arama davranışını değiştirebileceği için ayrı bir
iş olarak, aynı parmak izi kapılarıyla ele alınmalı.
