# Şarj fiyat tablosu ve rota şarj maliyeti

Tarih: 2026-12-26. Sürüm: `charging-tariffs/1.0.0` (tablo), `charging-cost/1.0.0` (tahmin).

## Ne yapıyor

Plan yanıtına, planın yanında ayrı bir `chargingCost` alanı eklenir. Her şarj durağı için işletmecinin kendi sitesinde ilan
ettiği TL/kWh fiyatından tahmini ücret, bütün duraklar fiyatlanabiliyorsa plan toplamı verilir. Rota, duraklar, enerji ve
süreler değişmez: tahmin bitmiş ve doğrulanmış planı okur, ona dokunmaz. Tablo yoksa veya tahmin hata verirse alan yanıttan
çıkar, plan yine döner.

Neden şimdi mümkün: Nisan 2026'dan beri işletmeciler güce göre kademe yerine AC ve DC için tek fiyat ilan ediyor
(know-how raporu, 26 Ara 2026). Yine de bazı işletmeciler lokasyona veya saate göre bir **aralık** ilan ediyor; o zaman
maliyet de aralık olarak verilir (`min`/`max`).

## Veri: `data/charging-tariffs/tr-operator-tariffs.json`

- Her işletmeci için AC ve DC fiyat aralığı, KDV bilgisi, geçerlilik başlangıcı, kaynak sayfa adresi ve okunma zamanı.
- `status: published` yalnızca işletmecinin **kendi sayfasından** okunmuş fiyat içindir. Haber siteleri ve fiyat
  karşılaştırma listeleri kaynak olarak kullanılmaz.
- Okunamayan işletmeci `status: unverified`, fiyatları `null` kalır. Şema bu durumda fiyat girilmesini reddeder.
- İstasyon eşleşmesi: EPDK istasyonlarında `operatorId` EPDK lisans numarasıdır (`ŞH/...`), Open Charge Map'te
  `ocm:operator:<id>`. Tablo bu iki anahtarla eşler; bir anahtar iki işletmeciye bağlanamaz.
- Tablo sürümü (`version`) her fiyat değişikliğinde artırılır; tahmin hangi tablo sürümüyle yapıldığını taşır.

### 26 Aralık 2026 durumu

| İşletmeci | AC TL/kWh | DC TL/kWh | Kaynak, okunma | Plan eşleşmesi |
|---|---|---|---|---|
| Trugo | 9,95 | 12,00–14,98 (lokasyona göre) | trugo.com.tr/price, 26 Ara | EPDK lisansı + OCM 3712 |
| Voltrun | 9,90 | 12,90 (KDV dahil, 14.01.2026'dan beri) | voltrun.com/tr/tarifeler, 26 Ara | Lisans no eksik |
| Beefull | 9,90 | 13,99 (KDV dahil) | beefull.com, 26 Ara | Lisans no eksik |
| Aksa Şarj | 9,90–10,90 | 11,99–13,99 (KDV dahil, 7 Ağu 2026'dan beri) | aksasarj.com.tr/tr/ucretler, 26 Ara | Lisans no eksik |
| WAT Mobilite | 9,99–10,99 | 11,99–14,49 (8 Eki 2026'dan beri) | watmobilite.com, 26 Ara | Lisans no eksik |
| Ovolt | 9,99 | 10,49–14,49 | ovolt.com.tr/tarifeler, 26 Ara | Lisans no eksik |
| Lumicle | 9,99 | 13,49 (KDV dahil) | lumicle.com.tr, 26 Ara | Lisans no eksik |
| ZES | doğrulanmadı | doğrulanmadı | zes.net sunucu hatası verdi | EPDK lisansı + OCM 3323 |
| Eşarj | doğrulanmadı | doğrulanmadı | esarj.com otomatik okumaya kapalı (robots.txt) | EPDK lisansı + OCM 70 |
| Astor, Sharz.net, Tesla | doğrulanmadı | doğrulanmadı | sayfa açılamadı / fiyat dinamik | Lisans no eksik |

Bugün gerçek bir planda fiyatı çıkan duraklar Trugo istasyonlarıdır. ZES ve Eşarj istasyonları eşleşir ama fiyatları
doğrulanmadığı için `price_unverified` döner. Diğer fiyatlı işletmecilerin EPDK lisans numaraları bu ortamdan EPDK'ya
erişilemediği için eklenemedi; duraklarında `operator_unknown` döner.

Voltrun sayfası Ocak 2026 tarihli fiyat gösteriyor; Aralık 2026 tarihli üçüncü taraf listeler daha yüksek rakam veriyor.
Tablo işletmecinin sayfasını izler; not alanında bu uyarı durur.

## Hesap kuralları

- Ücretlendirilen enerji, araca girişte verilen enerjidir (`energyDeliveredAtInletKwh`), bataryada depolanan değil.
- Kuruş düzeyinde yuvarlanır; toplam kuruş toplamıdır.
- Durak durumu: `estimated`, `operator_unknown`, `price_unverified`, `power_type_unknown` (bağlayıcı AC/DC bilinmiyor).
- Bilinmeyen fiyat sıfır sayılmaz: bir durak bile fiyatlanamazsa `total` `null` olur. Fiyatlanan durakların toplamı
  ayrıca `estimatedStopsSubtotal` olarak, sayısıyla (`estimatedStopCount`) verilir.
- Hesaba katılmayanlar `excluded` listesinde: işgaliye, kampanya/üyelik, saat indirimi ve yolculuğa bataryada başlanan enerji.
- `evaluatedAt` planın oluşturulma zamanıdır; aynı plan ve aynı tablo sürümü her zaman aynı tahmini verir.

## Tabloyu güncellemek

1. İşletmecinin kendi fiyat sayfasını açın, AC ve DC fiyatını, KDV ve geçerlilik tarihini girin; `source.readAt` ve
   `readVia: "manual"` yazın, `status`'u `published` yapın. `version`'ı artırın.
2. Lisans eşleşmesi için kaydedilmiş bir ulusal EPDK yanıtıyla:
   `pnpm --filter @chargeroad/api tariffs:operators -- --epdk=<dosya> --top=15`
   Komut soket sayısına göre işletmecileri, lisans numaralarını, EPDK marka ve unvanlarını ve tabloda olup olmadıklarını
   listeler. Ağa çıkmaz, tabloyu değiştirmez. Lisansı yalnız marka ve unvan doğruysa `match.epdkLicenseNumbers`'a ekleyin.
3. `pnpm --filter @chargeroad/api test -- src/tariffs` tabloyu şemaya karşı doğrular.

İşletmeci sitelerinin otomatik okunması bu sürümde yok; kullanım koşulları ayrıca değerlendirilmeli. Başka bir tablo
dosyası `CHARGING_TARIFFS_FILE` ortam değişkeniyle verilebilir.

## Açık işler

- ZES ve Eşarj fiyatlarını kendi sitelerinden elle girmek.
- Voltrun, Beefull, Aksa, WAT, Ovolt, Lumicle için EPDK lisans numaralarını `tariffs:operators` ile eşlemek.
- Mobil uygulamada maliyeti göstermek: alan yanıtta (`view=mobile` dahil) var, ekran henüz okumuyor.
- Canlı fiyat (OCPI Tariffs veya EPDK servisi) gelince bu tablo yedek kaynak olarak kalır.
