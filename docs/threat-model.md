# Model zagrożeń

## Co chronimy

Zalogowane sesje, treść stron i działania wykonywane w imieniu użytkownika.

## Granice

1. **Strona → asystent.** Treść strony może zawierać polecenia podszywające się pod użytkownika (prompt injection). Opis serwera MCP mówi modelowi, że to dane. To ogranicza ryzyko, ale go nie usuwa.
2. **Program na komputerze → rozszerzenie.** Serwer MCP łączy się z hostem przez nazwany potok o losowej nazwie, dostępny tylko dla bieżącego użytkownika.
3. **Rozszerzenie → witryna.** Każda witryna (protokół, domena i port) wymaga zgody. Poziom „odczyt” obejmuje treść, zrzuty, konsolę i sieć, poziom „działanie” także klikanie i pisanie.

## Zabezpieczenia

- Zgody sprawdza wyłącznie rozszerzenie, przy każdym kroku, także wewnątrz `batch` i dla osadzonych ramek.
- Operacja jest przypisana do konkretnego dokumentu. Gdy strona zmieni się między sprawdzeniem zgody a działaniem, operacja kończy się błędem. To samo dotyczy zrzutu ekranu.
- Sesja widzi tylko własne karty. Kartę użytkownika może dostać wyłącznie przez przycisk „Udostępnij tę kartę”.
- Po przekazaniu karty innej sesji poprzednia traci do niej dostęp od razu, także w trakcie trwającej operacji. Dziennik sieci i konsoli poprzedniej sesji jest kasowany.
- Anulowanie wywołania zamyka otwarte pytanie o zgodę, a niewykonana jeszcze akcja się nie odbędzie.
- Oznaczenia elementów są przypisane do dokumentu i karty. Stare oznaczenie nie wskaże innego elementu na nowej stronie.
- Zasłonięty element nie jest klikany. Asystent dowiaduje się, co go zasłania.
- Zbiór operacji jest zamknięty. Żadna nie przyjmuje kodu do wykonania w rozszerzeniu ani na stronie.
- Hasła, kody jednorazowe i dane kart płatniczych w polach formularzy są maskowane w odczycie i na zrzutach ekranu. Ramki z witryn bez zgody są na zrzutach ukryte. Pole jest rozpoznawane po typie, `autocomplete` i nazwie, więc nietypowo nazwane pole może zostać pominięte. Wartości parametrów w adresach z `read_network` są ukryte.
- Wysyłanie plików działa tylko dla katalogów wskazanych w konfiguracji, po rozwinięciu dowiązań.
- Długość komunikatu jest sprawdzana przed przydzieleniem pamięci, kolejki i dzienniki mają stały rozmiar.
- Po zerwaniu połączenia operacja nie jest powtarzana. Asystent dostaje informację, że wynik jest nieznany.
- Katalog danych programu jest dostępny tylko dla bieżącego użytkownika, systemu i administratorów. Program usuwa uprawnienia odziedziczone po katalogu nadrzędnym.
- Na Windows Firefox uruchomiony przez silnik `bidi` kończy się razem z serwerem MCP, także po jego zabiciu.

## Porty i sieć

| Element | Kanał | Dostęp |
|---|---|---|
| Silnik `extension` | nazwany potok (Unix: gniazdo w katalogu danych), żadnego portu TCP | bieżący użytkownik |
| Silnik `bidi` | losowy port na `127.0.0.1`, tylko gdy działa jego Firefox | programy na tym komputerze |
| Serwer MCP | standardowe wejście i wyjście | program, który go uruchomił |

Program sam nie łączy się z internetem. Firefox odrzuca połączenia z portem `bidi`, które mają nagłówek `Origin` strony internetowej albo obcy `Host`, więc strona w przeglądarce nie może z niego skorzystać. Dopóki sesja trwa, drugi program nie otworzy własnej.

Profil silnika `bidi` jest pusty przy każdym uruchomieniu i kasowany po zakończeniu. Jeśli serwer został zabity albo pliki były jeszcze zajęte, profil znika przy następnym użyciu.

## Ryzyka, które pozostają

- Złośliwy program działający na koncie użytkownika może podać się za dowolnego klienta MCP, a także odczytać pliki profilu Firefoksa bez udziału tego narzędzia. Nazwa w oknie połączenia pochodzi od samego programu.
- Zatwierdzona witryna może próbować nakłonić asystenta do działania na innej zatwierdzonej witrynie. Warto zatwierdzać tylko to, czego wymaga zadanie.
- Zrzut ekranu obejmuje wszystko, co widać na stronie, w tym dane wrażliwe poza polami formularzy.
- Adres otwierany przez asystenta może przenosić dane w parametrach. Zgoda na witrynę obejmuje więc także wysyłanie do niej danych.
- WebDriver BiDi nie ma uwierzytelniania. Inny program na tym komputerze mógłby zająć sesję w chwili między startem Firefoksa a połączeniem serwera, dlatego nie należy się w nim logować na ważne konta.
- Rejestrator konsoli działa w przestrzeni strony, więc strona może go wykryć i podrobić wpisy. Na czas ładowania obejmuje wszystkie karty tego samego hosta, dlatego jest pomijany, gdy użytkownik ma ten host otwarty we własnej karcie. Najwcześniejsze wpisy mogą wtedy przepaść.
