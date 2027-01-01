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
- Zbiór operacji jest zamknięty. Żadna nie przyjmuje kodu do wykonania w rozszerzeniu ani na stronie.
- Hasła, kody jednorazowe i dane kart płatniczych w polach formularzy są maskowane, wartości parametrów w adresach z `read_network` ukryte.
- Wysyłanie plików działa tylko dla katalogów wskazanych w konfiguracji, po rozwinięciu dowiązań.
- Długość komunikatu jest sprawdzana przed przydzieleniem pamięci, kolejki i dzienniki mają stały rozmiar.
- Po zerwaniu połączenia operacja nie jest powtarzana. Asystent dostaje informację, że wynik jest nieznany.
- Silnik `bidi` nasłuchuje na losowym porcie pętli zwrotnej i zawsze używa osobnego profilu. Na Windows jego Firefox kończy się razem z serwerem MCP, także po jego zabiciu.

## Ryzyka, które pozostają

- Złośliwy program działający na koncie użytkownika może podać się za dowolnego klienta MCP, a także odczytać pliki profilu Firefoksa bez udziału tego narzędzia. Nazwa w oknie połączenia pochodzi od samego programu.
- Zatwierdzona witryna może próbować nakłonić asystenta do działania na innej zatwierdzonej witrynie. Warto zatwierdzać tylko to, czego wymaga zadanie.
- Zrzut ekranu obejmuje wszystko, co widać na stronie, w tym osadzone ramki z innych witryn i dane wrażliwe poza polami formularzy.
- Adres otwierany przez asystenta może przenosić dane w parametrach. Zgoda na witrynę obejmuje więc także wysyłanie do niej danych.
- WebDriver BiDi nie ma uwierzytelniania. Inny program na tym komputerze mógłby znaleźć port i sterować osobnym profilem, dlatego nie należy się w nim logować na ważne konta.
- Rejestrator konsoli działa w przestrzeni strony, więc strona może go wykryć i podrobić wpisy.
