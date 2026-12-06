# ŻabHop

ŻabHop to mobilny radar prowadzący do najbliższej Żabki albo sklepu innej popularnej sieci. Działa jako natywna aplikacja iPhone oraz jako instalowana w Safari aplikacja WWW. Obie wersje wyszukują sklepy lokalnie, pokazują kierunek i dystans, czas dojścia pieszo oraz informację o godzinach otwarcia.

## Jedno źródło projektu

To repozytorium jest jedyną kanoniczną kopią aplikacji. Pliki wersji WWW znajdują się bezpośrednio w jego katalogu głównym, projekt iPhone w `ZabHop.xcodeproj`, a narzędzia publikacji w `Tools/`. Nie należy kopiować zmian do osobnego katalogu `web/` ani budować aplikacji z niepowiązanej kopii projektu.

Serwis GitHub Pages publikuje również istniejące aplikacje Energylandii. Te strony zachowują swoje dotychczasowe adresy. Zarówno aktualizacje katalogów ŻabHop, jak i publikacja jego strony WWW działają niezależnie od powodzenia bieżącej kompilacji Energylandii.

## Katalogi i niezależne aktualizacje

Aplikacja zaczyna pracę natychmiast na lokalnym katalogu. Aktualizacje odczytuje bezpośrednio z zatwierdzonych plików repozytorium:

- Żabka: `https://raw.githubusercontent.com/jakiesluchawki/zabhop/main/stores-manifest.json`
- Inne sklepy: `https://raw.githubusercontent.com/jakiesluchawki/zabhop/main/other-stores-manifest.json`

Manifesty wskazują odpowiednio sąsiednie `stores.json` i `other-stores.json`. Zawierają wersję schematu, datę aktualizacji, liczbę sklepów i sumę SHA-256. Pełna baza jest pobierana tylko po zmianie sumy kontrolnej; przed instalacją sprawdzane są jej zawartość, liczba rekordów i integralność. Ostatnia poprawna lub wbudowana baza pozostaje dostępna bez internetu.

Workflow `Refresh Żabka catalog` pobiera oficjalny lokalizator każdego dnia, z drugą poranną próbą na wypadek chwilowej niedostępności źródła. Workflow `Refresh other store catalog` odświeża dane OpenStreetMap w środę i ponawia odświeżenie w czwartek, aby po awarii źródła nie czekać kolejnego tygodnia. Obejmuje sieci ALDI, Auchan, Biedronka, Carrefour, Delikatesy Centrum, Dino, Kaufland, Lewiatan, Lidl, Netto, SPAR i Stokrotka. Uruchamia się również po zmianie importera lub jego workflow na gałęzi `main`; najpierw sprawdza testy zabezpieczeń. Zmiana samych plików katalogu nie uruchamia kolejnego odświeżenia.

Import innych sklepów wyszukuje dokładne warianty nazw i marek w prostokącie obejmującym Polskę, a następnie jednokrotnie sprawdza granicę kraju dla całej partii. Unika w ten sposób wielokrotnego kosztownego filtrowania granic dla sieci z wieloma nazwami, takich jak SPAR. Każdy serwer Overpass, także zapasowy, otrzymuje 75 sekund na odpowiedź na zapytanie z limitem pracy 60 sekund. Niekompletne odpowiedzi, w tym HTTP 200 z informacją o przekroczeniu czasu, są odrzucane. Po wyczerpaniu prób ostatni poprawny katalog pozostaje bez zmian.

Oba procesy aktualizują jednocześnie katalog publiczny, manifest oraz bazę dołączaną do aplikacji iPhone. Odrzucają podejrzanie małe wyniki, utratę znacznej części sklepów i nieprawidłowe sumy kontrolne. Import OSM pomija sklepy zamknięte, planowane i niedostępne; deklarację „24/7” uznaje tylko po udokumentowanej aktualnej weryfikacji. Niepotwierdzone godziny są wyraźnie oznaczane.

Przy przeciążeniu OSM odstępy na serwerze głównym rosną z 7 do 14 sekund (z uwzględnieniem `Retry-After`); druga runda zaczyna się po minucie. Domyślne źródła to overpass-api.de i private.coffee. Dawny adres kumi.systems nie jest osobnym zapasowym operatorem, więc nie dublujemy prób — patrz [lista publicznych instancji OSM](https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances). HTML zamiast JSON i niepełne wyniki nadal zatrzymują daną próbę. Logi błędów sieciowych zachowują kod przyczyny. Dodatkowe próby odbywają się na GitHubie, nie na urządzeniach użytkowników.

Pobieranie Żabki ma limit 30 sekund na próbę i maksymalnie cztery próby (przerwy 5, 15 i 45 sekund). Ponawiane są także odpowiedzi HTTP 200 z niepełną bazą lub uszkodzonym JSON-em. Kolejne próby żądają świeżych danych pod adresem z unikalnym parametrem cache. Po wyczerpaniu prób proces zgłasza błąd i pozostawia ostatnią poprawną bazę; nie obniża progów bezpieczeństwa. Logi zawierają liczby rekordów, a nie pełne rekordy źródłowe.

Importer Żabki obsługuje zarówno starsze rekordy `storeId`/`active`, jak i publiczny format lokalizatora z grudnia 2026 (`locationId`/`isNano`, bez wewnętrznych flag). Nowy katalog używa identyfikatorów lokalizacji ze źródła; format sześciu pól odczytywany przez aplikację nie zmienia się. Nieznany schemat nadal zatrzymuje publikację. Planowane, ukryte i jawnie nieaktywne sklepy są pomijane. Powtórzone `locationId` są scalane tylko przy identycznym adresie i współrzędnych; sprzeczne godziny danego dnia stają się niepotwierdzone. Konflikt lokalizacji zatrzymuje import. Diagnostyka podaje liczby rozpoznanych, pominiętych i scalonych wpisów bez kopiowania surowych danych źródłowych.

Jeśli wszystkie próby Overpass zawiodą, workflow korzysta z [dziennego wyciągu Polski Geofabrik](https://download.geofabrik.de/europe/poland.html). Pobranie około 2 GB i przetwarzanie przez Osmium odbywa się wyłącznie na tymczasowym runnerze GitHub; plik jest usuwany po zakończeniu. Sprawdzane są suma pliku oraz timestamp danych (maksymalnie 72 godziny). Import zachowuje identyfikatory OSM, filtruje sklepy według rzeczywistej granicy Polski z danych OSM i ponownie stosuje dotychczasowe progi jakości całej bazy i każdej sieci. Niepełny import awaryjny także blokuje publikację. Użytkownicy nadal pobierają tylko wynikowy mały katalog, wyłącznie gdy zmieni się jego suma kontrolna. Parametr `force_extract=true` przy ręcznym uruchomieniu workflow pozwala sprawdzić źródło awaryjne bez wcześniejszych zapytań Overpass.

Ręczne sprawdzenie i odświeżenie:

```sh
node Tools/ValidateCatalogs.mjs
node Tools/RefreshZabkaCatalog.mjs
node Tools/RefreshOtherStores.mjs
node --test tests/*.test.cjs Tools/*.test.mjs
```

Sprawdzenie samego pobierania SPAR, bez zapisywania katalogów:

```sh
node Tools/RefreshOtherStores.mjs --probe-chain SPAR
```

## Aplikacja WWW

Otwórz stronę w Safari, wybierz rodzaj sklepu oraz tryb `Otwarte teraz` albo `Na później`, następnie zezwól na lokalizację i kompas. Opcja `Dodaj do ekranu początkowego` instaluje wersję PWA. Katalogi i najważniejsze elementy interfejsu pozostają dostępne offline.

Workflow `Publish ŻabHop` samodzielnie publikuje zmianę aplikacji WWW. Pobiera ostatni poprawny snapshot Pages z własnego wcześniejszego wdrożenia albo z wdrożenia Energylandii; snapshoty pozostają dostępne przez 30 dni. Odtwarza z nich wyłącznie obie wcześniej zbudowane strony Energylandii, sprawdza ich kompletność i dokłada aktualne, publiczne pliki ŻabHop. Nie uruchamia testów, instalacji zależności ani budowania Energylandii; działa samodzielnie również podczas dłuższej niedostępności jej procesu wydawniczego. Kod iOS, testy, skrypty publikacji oraz lokalne dane dostępowe nigdy nie trafiają na publiczny serwis. Osobny workflow `Publish Energylandia websites` odpowiada za harmonogram i wdrożenia Energylandii. Obie publikacje są kolejkowane, więc nie anulują się wzajemnie.

Niezależne aktualizacje baz dodatkowo wykorzystują adresy Git raw, dzięki czemu trafiają do aplikacji również bez następnego wdrożenia Pages.

## Aplikacja iPhone i TestFlight

Otwórz `ZabHop.xcodeproj` albo uruchom testy z terminala:

```sh
xcodebuild -project ZabHop.xcodeproj -scheme ZabHop \
  -destination 'platform=iOS Simulator,name=iPhone 17' test
```

Przed wydaniem uruchom także osobny schemat `ZabHopUITests` na małym iPhonie i iPadzie. Test sprawdza, czy ekran startowy mieści się w oknie, można przewinąć go do linku Pomoc oraz nacisnąć przycisk startu i przejść dalej także bez zgody na lokalizację. Test iPada pozostawia aplikację w rzeczywistym trybie zgodności z iPhone'em — nie zmienia obsługiwanych rodzin urządzeń.

```sh
xcodebuild -project ZabHop.xcodeproj -scheme ZabHopUITests \
  -destination 'platform=iOS Simulator,name=iPhone SE (3rd generation)' \
  -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO test
xcodebuild -project ZabHop.xcodeproj -scheme ZabHopUITests \
  -destination 'platform=iOS Simulator,name=iPad Air 11-inch (M3)' \
  -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO test
```

Nazwy muszą odpowiadać lokalnym symulatorom z `xcrun simctl list devices available`; można zamiast nazwy wskazać `id=UDID`.

Samodzielny proces TestFlight znajduje się w `Tools/ReleaseTestFlight.sh`. Nie korzysta ze skryptów innych projektów. Przed budową i wysłaniem zawsze wykonuje testy WWW, sprawdza oba katalogi oraz uruchamia testy jednostkowe aplikacji iPhone. Testy interfejsu z osobnego schematu należy wykonać przed uruchomieniem tego procesu.

Dane dostępowe należy przekazać przez zmienne `ZABHOP_ASC_KEY_PATH`, `ZABHOP_ASC_KEY_ID` i `ZABHOP_ASC_ISSUER_ID` lub zapisać je w ignorowanym przez Git pliku `.local/app-store-connect.env`. Zmienna `ZABHOP_ASC_ENV_FILE` pozwala jednorazowo wskazać istniejący plik konfiguracyjny podczas migracji. Sekrety i archiwa nigdy nie trafiają do repozytorium.

Domyślnie Xcode zarządza podpisem automatycznie. Jeżeli certyfikat dystrybucyjny znajduje się w oddzielnym pęku kluczy, można jawnie wybrać właściwą tożsamość i odpowiadający aplikacji profil App Store:

```sh
ZABHOP_SIGNING_KEYCHAIN_PATH='/ścieżka/do/pęku-kluczy.keychain-db' \
ZABHOP_SIGNING_IDENTITY='odcisk-SHA1-certyfikatu-dystrybucyjnego' \
sh Tools/CheckAppStoreConnect.sh --prepare-signing

ZABHOP_SIGNING_KEYCHAIN_PATH='/ścieżka/do/pęku-kluczy.keychain-db' \
ZABHOP_SIGNING_IDENTITY='odcisk-SHA1-certyfikatu-dystrybucyjnego' \
ZABHOP_PROVISIONING_PROFILE_SPECIFIER='nazwa-profilu-App-Store-ŻabHop' \
ZABHOP_SIGNING_KEYCHAIN_PASSWORD_FILE='/ścieżka/do/lokalnego-pliku-z-hasłem' \
sh Tools/ReleaseTestFlight.sh
```

Polecenie `--prepare-signing` sprawdza dokładny odcisk istniejącego certyfikatu oraz identyfikator aplikacji, odnajduje albo tworzy ręcznie zarządzany profil App Store wyłącznie dla ŻabHop i instaluje go lokalnie. Nie generuje nowego certyfikatu ani nie korzysta z innych pęków kluczy. Plik hasła jest opcjonalny, jeśli pęk został już odblokowany. Przy jego podaniu skrypt odblokowuje wyłącznie wskazany istniejący pęk kluczy; nie wypisuje hasła, nie zapisuje go w repozytorium ani nie zmienia listy pęków czy uprawnień klucza. Podpis ręczny wymaga ręcznie zarządzanego profilu i wykorzystuje tę samą tożsamość podczas tworzenia archiwum oraz wysyłki do TestFlight.

Jeżeli dostępny profil dystrybucyjny jest zarządzany automatycznie przez Xcode, można przygotować niepodpisane archiwum; prawidłowy podpis App Store zostanie zastosowany automatycznie dopiero podczas eksportu i wysyłki:

```sh
ZABHOP_ARCHIVE_SIGNING_MODE=unsigned sh Tools/ReleaseTestFlight.sh
```

Istniejące, wcześniej sprawdzone archiwum można wysłać ponownie bez powtarzania testów i kompilacji. Wymaga ono jawnie wskazanego archiwum oraz konfiguracji eksportu z ręcznym profilem dystrybucyjnym ŻabHop:

```sh
ZABHOP_EXISTING_ARCHIVE_PATH='/ścieżka/do/ZabHop.xcarchive' \
ZABHOP_EXPORT_OPTIONS_PATH='/ścieżka/do/ExportOptions-TestFlight.plist' \
ZABHOP_SIGNING_IDENTITY='odcisk-SHA1-certyfikatu-dystrybucyjnego' \
ZABHOP_PROVISIONING_PROFILE_SPECIFIER='nazwa-profilu-App-Store-ŻabHop' \
sh Tools/UploadExistingArchive.sh
```

```sh
sh Tools/ReleaseTestFlight.sh
sh Tools/CheckAppStoreConnect.sh --builds
sh Tools/CheckAppStoreConnect.sh --inspect-external
```

Udostępnienie konkretnego przetworzonego buildu grupie `Testerzy` wymaga jednoznacznego wskazania jego identyfikatora i wersji:

```sh
ZABHOP_EXTERNAL_BUILD_ID='identyfikator-buildu' \
ZABHOP_EXTERNAL_BUILD_VERSION='numer-buildu' \
ZABHOP_EXTERNAL_CONFIRM='SUBMIT_EXTERNAL_numer-buildu' \
sh Tools/CheckAppStoreConnect.sh --submit-external
```

Opcjonalne `ZABHOP_BUILD_NUMBER` ustawia numer wydania, a `ZABHOP_TEST_DESTINATION` wybiera konkretny symulator. Bez tej zmiennej skrypt automatycznie znajduje dostępnego iPhone’a.

Źródła danych: Żabka Polska oraz © OpenStreetMap contributors, ODbL.
