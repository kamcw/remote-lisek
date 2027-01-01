# Remote Lisek

Sterowanie Firefoksem z asystenta AI przez [MCP](https://modelcontextprotocol.io). Asystent otwiera własne karty, czyta strony, klika, pisze i robi zrzuty ekranu, a Ty decydujesz, do których witryn ma dostęp.

Jeden program napisany w Rust (ok. 3 MB, bez Node.js i Pythona) i rozszerzenie Firefoksa bez zależności.

> **English:** Remote Lisek lets an AI assistant control Firefox over MCP. Download the program for Windows from [Releases](https://github.com/kamcw/remote-lisek/releases), run `remote-lisek.exe install`, add the extension and turn it on. You allow each site separately. See the [privacy policy](docs/privacy.md) and the [notes for reviewers](docs/amo-review.md).

## Dwa silniki

| | `extension` (domyślny) | `bidi` |
|---|---|---|
| Przeglądarka | Twój Firefox z zalogowanymi kontami | osobny Firefox z pustym profilem, kasowanym po zakończeniu |
| Start | działa w otwartej przeglądarce | uruchamia się przy pierwszym użyciu |
| Kliknięcia i klawisze | zdarzenia syntetyczne (`isTrusted = false`) | natywne |
| Własny JavaScript | nie (zasady katalogu dodatków) | tak, narzędzie `javascript` |
| Zgoda na witryny | tak, dla każdej osobno | nie, profil nie zawiera Twoich danych |

Do pracy na Twoich kontach służy `extension`, do testowania własnych aplikacji `bidi`.

## Instalacja

1. Pobierz `remote-lisek-…-windows-x64.zip` z [wydań](https://github.com/kamcw/remote-lisek/releases), rozpakuj i uruchom w tym katalogu:

   ```
   .\remote-lisek.exe install
   ```

   Program nie ma podpisu cyfrowego, więc Windows może wyświetlić ostrzeżenie SmartScreen. Sumy SHA-256 są w pliku `SHA256SUMS.txt`. Zamiast pobierać, możesz zbudować go z kodu: `cargo build --release`, potem `target/release/remote-lisek install`. Na macOS i Linuksie to jedyny sposób, a program nie był tam testowany.

   Polecenie kopiuje program do katalogu danych użytkownika i rejestruje go w Firefoksie. Nie wymaga uprawnień administratora.

2. Dodaj rozszerzenie. Do czasu publikacji w katalogu Mozilli: `about:debugging#/runtime/this-firefox`, „Tymczasowo dodaj dodatek…”, plik `extension/manifest.json`. Firefox usuwa taki dodatek przy zamknięciu.

3. Kliknij ikonę lisa i zaznacz „Zezwalaj na połączenia z tego komputera”.

4. Dodaj serwer do asystenta. Dokładne polecenie ze ścieżką wypisuje `install`, na przykład:

   ```
   claude mcp add --scope user firefox -- "%LOCALAPPDATA%\Remote Lisek\bin\remote-lisek.exe" mcp
   claude mcp add --scope user firefox-bidi -- "%LOCALAPPDATA%\Remote Lisek\bin\remote-lisek.exe" mcp --engine bidi
   ```

`remote-lisek doctor` sprawdza połączenie, `remote-lisek uninstall` usuwa rejestrację.

## Narzędzia

`tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `computer`, `read_page`, `find`, `form_input`, `get_page_text`, `read_console`, `read_network`, `file_upload`, `resize_window`, `batch`, a w silniku `bidi` także `javascript`.

- `find` porównuje słowa z tekstem, etykietą i rolą elementu. Nie używa modelu językowego, więc nie zna synonimów.
- `batch` wykonuje do 50 kroków w jednym wywołaniu i zatrzymuje się na pierwszym błędzie.
- `file_upload` jest wyłączone, dopóki nie wskażesz katalogów w `config.json` w katalogu danych: `{"upload_roots": ["C:\\Users\\ja\\Obrazy"]}`.

## Ograniczenia silnika `extension`

- Strony, które wymagają prawdziwego gestu użytkownika (odtwarzanie dźwięku, schowek, pełny ekran, część zabezpieczeń przed botami), zignorują kliknięcie.
- Strony wewnętrzne Firefoksa, katalog dodatków Mozilli i okna prywatne są niedostępne.
- Listy `select` ustawia `form_input`, bo ich lista rozwija się poza stroną.
- Karty działają w tle, więc strona może w nich zwalniać animacje.

## Bezpieczeństwo

Rozszerzenie jest wyłączone po instalacji. Pyta o każde nowe połączenie i o każdą witrynę, osobno o czytanie i o działanie. Cofnięcie zgody działa od następnego kroku.

- Silnik `extension` nie otwiera żadnego portu. Silnik `bidi` używa losowego portu dostępnego tylko z tego komputera.
- Program nie łączy się z internetem i nie wysyła nic autorowi. Treść stron trafia do asystenta, a ten może przesłać ją dostawcy modelu.
- Hasła, kody i numery kart są zakrywane w odczycie i na zrzutach, o ile da się rozpoznać pole.
- Katalog danych jest dostępny tylko dla Twojego konta, systemu i administratorów.

Szczegóły: [model zagrożeń](docs/threat-model.md), [polityka prywatności](docs/privacy.md).

## Wydajność

Zmierzone na Windows 11 i Firefoksie 162, build wydaniowy, silnik `extension`, lokalna strona testowa:

| | Wynik |
|---|---|
| Pamięć prywatna serwera MCP | 2,0 MB |
| Pamięć prywatna hosta | 1,1 MB |
| Czas procesora obu procesów w spoczynku (8 s) | 0 ms |
| `tabs_context` (mediana) | 1,0 ms |
| `find`, `read_page` (mediana) | 2,6 ms, 2,4 ms |
| Zrzut ekranu (mediana) | 8,9 ms |

Pomiar powtarza `node tests/e2e/run.mjs extension`. Nie obejmuje pamięci samego Firefoksa. Duże strony czyta się dłużej.

## Rozwój

```
cargo fmt --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
npx web-ext lint --source-dir extension
cargo build --release && node tests/e2e/run.mjs   # oba silniki, Windows, na tymczasowych profilach
node scripts/package.mjs          # pliki wydania dla Windows w dist/release
```

| Katalog | Zawartość |
|---|---|
| `crates/protocol` | komunikaty, limity, schematy narzędzi |
| `crates/host` | most między Firefoksem a serwerami MCP |
| `crates/bidi` | silnik WebDriver BiDi |
| `crates/cli` | serwer MCP i instalacja |
| `extension` | rozszerzenie; `page.js` jest wspólny dla obu silników |

Uwagi dla recenzenta Mozilli: [docs/amo-review.md](docs/amo-review.md).

## Licencja

[MIT](LICENSE)
