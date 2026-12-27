import type { CheckReason, SourceAction, SourceState } from "@/lib/ingestion/source-state";
import type { Language } from "./LanguageProvider";

type FailureKind = "fetch_error" | "parser_error" | "pre_attempt_error" | "post_attempt_error";
type Outcome =
  | "claimRefused"
  | "deferred"
  | "error"
  | "failed"
  | "partialReview"
  | "published"
  | "reviewPending"
  | "reviewSettled"
  | "running"
  | "unchanged"
  | "unrecorded";
type Label =
  | "sources"
  | "others"
  | "back"
  | "nextStep"
  | "operations"
  | "source"
  | "festival"
  | "edition"
  | "address"
  | "checks"
  | "checksHelp"
  | "state"
  | "failingSince"
  | "lastSuccess"
  | "selected"
  | "recipe"
  | "noRecipe"
  | "invalidRecipe"
  | "revision"
  | "generation"
  | "binding"
  | "engine"
  | "declarative"
  | "documents"
  | "fields"
  | "effects"
  | "notRecorded"
  | "lineupPage"
  | "selections"
  | "rollback"
  | "rollbackHelp"
  | "lastChecks"
  | "capture"
  | "expires"
  | "candidate"
  | "otherStatus"
  | "none";

/** Texts about one source for the list in Parser diagnostics and for the page of the source. */
export const sourceCopy: Record<
  Language,
  Record<Label, string> & {
    states: Record<SourceState, string>;
    kinds: Record<FailureKind, string>;
    editions: Record<"CURRENT" | "ARCHIVED" | "TRACKING", string>;
    outcomes: Record<Outcome, string>;
    actions: Record<SourceAction, string>;
    /** What the check expected and what it found. */
    reasons: Record<CheckReason, string>;
  }
> = {
  en: {
    sources: "Sources",
    others: "Sources without a failure",
    back: "Back to Parser diagnostics",
    nextStep: "Next step",
    operations:
      "This page only names the operation. An administrator runs it with the recipe API " +
      "(docs/ingestion-persistence.md, “Administrator recipe API”).",
    source: "Source",
    festival: "Festival",
    edition: "Edition",
    address: "Registered address",
    checks: "Checks",
    checksHelp:
      "A working check means that the importer can read the page. It does not mean that the published " +
      "facts are current.",
    state: "State",
    failingSince: "Failing since",
    lastSuccess: "Last successful check",
    selected: "Selected recipe",
    recipe: "Recipe",
    noRecipe: "No recipe is selected.",
    invalidRecipe: "The stored recipe is no longer valid.",
    revision: "Revision",
    generation: "Generation",
    binding: "Binding",
    engine: "Engine",
    declarative: "Declarative steps",
    documents: "Documents",
    fields: "Covered fields",
    effects: "Approved effects",
    notRecorded: "not recorded",
    lineupPage: "Lineup page",
    selections: "Selections",
    rollback: "Rollback target",
    rollbackHelp: "The selected recipe replaced this one. A selection must prove it again.",
    lastChecks: "Last 20 checks",
    capture: "Capture",
    expires: "expires",
    candidate: "Candidate",
    otherStatus: "The page had to answer 200, but answered with another code.",
    none: "none",
    states: {
      working: "Working",
      waiting: "Waiting for the first check",
      failing: "Failing",
      paused: "Paused",
      deprecated: "Deprecated",
      notChecked: "Not checked: no recipe or incomplete configuration",
      retired: "Switched off",
    },
    kinds: {
      fetch_error: "The page could not be fetched",
      parser_error: "The page could not be read",
      pre_attempt_error: "The check could not start",
      post_attempt_error: "Unexpected error",
    },
    editions: { CURRENT: "current", ARCHIVED: "archived", TRACKING: "tracked" },
    outcomes: {
      claimRefused: "Could not start",
      deferred: "Deferred",
      error: "Stopped without a result",
      failed: "Failed",
      partialReview: "Sent to review, but a document failed",
      published: "Published",
      reviewPending: "Sent to review",
      reviewSettled: "Same result as already rejected",
      running: "Running",
      unchanged: "No change",
      unrecorded: "No result recorded",
    },
    actions: {
      none: "Nothing to do.",
      wait:
        "Wait for the next check. If the reason stays the same for several checks, open the page and " +
        "look for the cause.",
      pageMoved:
        "The page has moved or is gone. Find the official page. Use moveSource for the registered " +
        "address. For a linked document, register and select a recipe revision with the new path.",
      replaceSource:
        "The page has moved or is gone, and moveSource does not accept this source. Find the official " +
        "page and register it with registerSource. Then switch this source off with retireSource. For a " +
        "linked document, register and select a recipe revision with the new path.",
      accessRefused:
        "The website refuses the importer. Do not bypass this. Ask the organizer for access, register " +
        "another official page with registerSource, or switch the source off with retireSource.",
      repairProgram:
        "The stored program no longer fits the page. Repair it with the repair case of this failure, " +
        "or register and select a repaired revision.",
      compareRecipe:
        "Compare the page with the recipe and the catalogue. If the recipe no longer fits, register a " +
        "new revision and select it.",
      noRecipe:
        "The importer never checks this source. Select a recipe, or switch the source off with " +
        "retireSource.",
    },
    reasons: {
      http: "The page had to answer 200, but answered {status}.",
      destinationChanged:
        "The answer had to come from the requested address, but it came from another one.",
      transport: "The website had to answer, but the connection failed.",
      deadline: "The page had to load within the time limit, but it took longer.",
      originBusy: "The website had to be free for this check, but another check was using it.",
      originPaused: "The website had to accept a request, but it had asked the importer to wait.",
      captureQuota: "The storage for page copies had to have space, but it was full.",
      unexpectedContentType:
        "The page had to have the format that the recipe names, but it had another one.",
      emptyBody: "The page had to have content, but it was empty.",
      invalidEncoding: "The page had to be readable as UTF-8 text, but it was not.",
      bodyTooLarge: "The page had to stay within the size limit, but it was larger.",
      linkEvidence:
        "The previous page had to link to this document as the recipe describes, but it did not.",
      unprocessablePage:
        "The page had to stay within the limits of the importer's parser, but it exceeded them.",
      incompleteCollection:
        "The recipe had to read every required document, but at least one was missing or unreadable.",
      fetch_error: "The importer had to fetch every document, but at least one failed.",
      parser_error: "The recipe had to read every document, but at least one was unreadable.",
      selectionNotApplicable:
        "The selected recipe had to match its approval, source and current edition, but it did not.",
      catalogueContextUnavailable:
        "The catalogue had to supply the current edition for a comparison, but it could not.",
      recipeEditionDatesMismatch:
        "The dates on the page had to match the catalogue, but they were different.",
      recipeEditionDatesUnproven:
        "The page and the catalogue had to state the dates of the edition, but at least one did not.",
      lineupPageMismatch:
        "The lineup had to come from the registered page, but it came from another one.",
      organizerPageMismatch:
        "The organizer had to come from the registered page, but it came from another one.",
      invalidProgram: "The stored program had to be valid, but it was not.",
      invalidInput:
        "The documents had to fit the input rules of the stored program, but they did not.",
      executionFailed: "The stored program had to finish, but it stopped with an error.",
      resourceLimit:
        "The stored program had to stay within its time and memory limits, but it exceeded them.",
      invalidOutput: "The stored program had to return data in a valid form, but it did not.",
      outputTooLarge:
        "The result of the stored program had to stay within the size limit, but it was larger.",
      programCandidateOutOfScope:
        "The stored program had to return only the approved fields, but its result was different.",
      programCaptureMismatch:
        "The result had to belong to the fetched documents and this edition, but it did not.",
      programCandidateEvidenceUnproven:
        "The page had to prove every returned value, but at least one had no proof.",
      programDateIntervalUnproven: "The page had to prove the returned dates, but it did not.",
      programLineupUnproven: "The page had to prove the returned lineup, but it did not.",
      unexpectedError:
        "The check had to end with a result, but the importer stopped with an unexpected error.",
    },
  },
  de: {
    sources: "Quellen",
    others: "Quellen ohne Fehler",
    back: "Zurück zur Parser-Diagnose",
    nextStep: "Nächster Schritt",
    operations:
      "Diese Seite nennt den Vorgang nur. Ein Administrator führt ihn über die Rezept-API aus " +
      "(docs/ingestion-persistence.md, „Administrator recipe API“).",
    source: "Quelle",
    festival: "Festival",
    edition: "Edition",
    address: "Registrierte Adresse",
    checks: "Prüfungen",
    checksHelp:
      "Eine funktionierende Prüfung bedeutet, dass der Importer die Seite lesen kann. Sie bedeutet nicht, " +
      "dass die veröffentlichten Angaben aktuell sind.",
    state: "Zustand",
    failingSince: "Fehlerhaft seit",
    lastSuccess: "Letzte erfolgreiche Prüfung",
    selected: "Ausgewähltes Rezept",
    recipe: "Rezept",
    noRecipe: "Es ist kein Rezept ausgewählt.",
    invalidRecipe: "Das gespeicherte Rezept ist nicht mehr gültig.",
    revision: "Revision",
    generation: "Generation",
    binding: "Bindung",
    engine: "Engine",
    declarative: "Deklarative Schritte",
    documents: "Dokumente",
    fields: "Abgedeckte Felder",
    effects: "Freigegebene Wirkungen",
    notRecorded: "nicht erfasst",
    lineupPage: "Line-up-Seite",
    selections: "Auswahlverlauf",
    rollback: "Rollback-Ziel",
    rollbackHelp:
      "Das ausgewählte Rezept hat dieses ersetzt. Bei einer Auswahl muss es erneut nachgewiesen werden.",
    lastChecks: "Letzte 20 Prüfungen",
    capture: "Seitenkopie",
    expires: "läuft ab",
    candidate: "Kandidat",
    otherStatus: "Die Seite musste mit 200 antworten, hat aber mit einem anderen Code geantwortet.",
    none: "keine",
    states: {
      working: "Funktioniert",
      waiting: "Wartet auf die erste Prüfung",
      failing: "Fehlerhaft",
      paused: "Pausiert",
      deprecated: "Veraltet",
      notChecked: "Nicht geprüft: kein Rezept oder unvollständige Konfiguration",
      retired: "Abgeschaltet",
    },
    kinds: {
      fetch_error: "Die Seite konnte nicht abgerufen werden",
      parser_error: "Die Seite konnte nicht gelesen werden",
      pre_attempt_error: "Die Prüfung konnte nicht starten",
      post_attempt_error: "Unerwarteter Fehler",
    },
    editions: { CURRENT: "aktuell", ARCHIVED: "archiviert", TRACKING: "in Beobachtung" },
    outcomes: {
      claimRefused: "Konnte nicht starten",
      deferred: "Verschoben",
      error: "Ohne Ergebnis abgebrochen",
      failed: "Fehlgeschlagen",
      partialReview: "Zur Prüfung eingereicht, aber ein Dokument ist fehlgeschlagen",
      published: "Veröffentlicht",
      reviewPending: "Zur Prüfung eingereicht",
      reviewSettled: "Dasselbe Ergebnis wurde schon abgelehnt",
      running: "Läuft",
      unchanged: "Keine Änderung",
      unrecorded: "Kein Ergebnis erfasst",
    },
    actions: {
      none: "Nichts zu tun.",
      wait:
        "Die nächste Prüfung abwarten. Bleibt der Grund über mehrere Prüfungen gleich, die Seite öffnen " +
        "und die Ursache suchen.",
      pageMoved:
        "Die Seite ist umgezogen oder gelöscht. Die offizielle Seite suchen. Für die registrierte Adresse " +
        "moveSource verwenden. Für ein verlinktes Dokument eine Rezeptrevision mit dem neuen Pfad " +
        "registrieren und auswählen.",
      replaceSource:
        "Die Seite ist umgezogen oder gelöscht, und moveSource nimmt diese Quelle nicht an. Die offizielle " +
        "Seite suchen und mit registerSource registrieren. Danach diese Quelle mit retireSource abschalten. " +
        "Für ein verlinktes Dokument eine Rezeptrevision mit dem neuen Pfad registrieren und auswählen.",
      accessRefused:
        "Die Website weist den Importer ab. Diese Sperre nicht umgehen. Den Veranstalter um Zugang bitten, " +
        "eine andere offizielle Seite mit registerSource registrieren oder die Quelle mit retireSource " +
        "abschalten.",
      repairProgram:
        "Das gespeicherte Programm passt nicht mehr zur Seite. Es mit dem Reparaturfall zu diesem Fehler " +
        "reparieren oder eine reparierte Revision registrieren und auswählen.",
      compareRecipe:
        "Die Seite mit dem Rezept und dem Katalog vergleichen. Passt das Rezept nicht mehr, eine neue " +
        "Revision registrieren und auswählen.",
      noRecipe:
        "Der Importer prüft diese Quelle nie. Ein Rezept auswählen oder die Quelle mit retireSource " +
        "abschalten.",
    },
    reasons: {
      http: "Die Seite musste mit 200 antworten, hat aber mit {status} geantwortet.",
      destinationChanged:
        "Die Antwort musste von der angefragten Adresse kommen, kam aber von einer anderen.",
      transport: "Die Website musste antworten, aber die Verbindung ist fehlgeschlagen.",
      deadline: "Die Seite musste innerhalb des Zeitlimits laden, hat aber länger gebraucht.",
      originBusy:
        "Die Website musste für diese Prüfung frei sein, aber eine andere Prüfung hat sie genutzt.",
      originPaused:
        "Die Website musste eine Anfrage annehmen, hatte den Importer aber um eine Pause gebeten.",
      captureQuota: "Im Speicher für Seitenkopien musste Platz sein, aber er war voll.",
      unexpectedContentType:
        "Die Seite musste das im Rezept genannte Format haben, hatte aber ein anderes.",
      emptyBody: "Die Seite musste Inhalt haben, war aber leer.",
      invalidEncoding: "Die Seite musste als UTF-8-Text lesbar sein, war es aber nicht.",
      bodyTooLarge: "Die Seite musste unter dem Größenlimit bleiben, war aber größer.",
      linkEvidence:
        "Die vorherige Seite musste dieses Dokument so verlinken, wie es im Rezept steht, tat es aber nicht.",
      unprocessablePage:
        "Die Seite musste innerhalb der Grenzen des Parsers bleiben, hat sie aber überschritten.",
      incompleteCollection:
        "Das Rezept musste jedes Pflichtdokument lesen, aber mindestens eines fehlte oder war nicht lesbar.",
      fetch_error:
        "Der Importer musste jedes Dokument abrufen, aber bei mindestens einem ist es misslungen.",
      parser_error:
        "Das Rezept musste jedes Dokument lesen, aber mindestens eines war nicht lesbar.",
      selectionNotApplicable:
        "Das ausgewählte Rezept musste zu Freigabe, Quelle und aktueller Edition passen, tat es aber nicht.",
      catalogueContextUnavailable:
        "Der Katalog musste die aktuelle Edition für einen Vergleich liefern, konnte es aber nicht.",
      recipeEditionDatesMismatch:
        "Die Termine auf der Seite mussten mit dem Katalog übereinstimmen, wichen aber ab.",
      recipeEditionDatesUnproven:
        "Seite und Katalog mussten die Termine der Edition nennen, aber mindestens einer davon tat es nicht.",
      lineupPageMismatch:
        "Das Line-up musste von der registrierten Seite kommen, kam aber von einer anderen.",
      organizerPageMismatch:
        "Der Veranstalter musste von der registrierten Seite kommen, kam aber von einer anderen.",
      invalidProgram: "Das gespeicherte Programm musste gültig sein, war es aber nicht.",
      invalidInput:
        "Die Dokumente mussten zu den Eingaberegeln des gespeicherten Programms passen, taten es aber nicht.",
      executionFailed:
        "Das gespeicherte Programm musste zu Ende laufen, ist aber mit einem Fehler abgebrochen.",
      resourceLimit:
        "Das gespeicherte Programm musste seine Zeit- und Speichergrenzen einhalten, hat sie aber überschritten.",
      invalidOutput:
        "Das gespeicherte Programm musste Daten in gültiger Form liefern, tat es aber nicht.",
      outputTooLarge:
        "Das Ergebnis des gespeicherten Programms musste unter dem Größenlimit bleiben, war aber größer.",
      programCandidateOutOfScope:
        "Das gespeicherte Programm durfte nur die freigegebenen Felder liefern, das Ergebnis wich aber ab.",
      programCaptureMismatch:
        "Das Ergebnis musste zu den abgerufenen Dokumenten und dieser Edition gehören, tat es aber nicht.",
      programCandidateEvidenceUnproven:
        "Die Seite musste jeden gelieferten Wert belegen, aber mindestens einer war nicht belegt.",
      programDateIntervalUnproven:
        "Die Seite musste die gelieferten Termine belegen, tat es aber nicht.",
      programLineupUnproven: "Die Seite musste das gelieferte Line-up belegen, tat es aber nicht.",
      unexpectedError:
        "Die Prüfung musste ein Ergebnis liefern, wurde aber durch einen unerwarteten Fehler abgebrochen.",
    },
  },
  ru: {
    sources: "Источники",
    others: "Источники без ошибок",
    back: "Назад к диагностике парсера",
    nextStep: "Следующий шаг",
    operations:
      "Эта страница только называет операцию. Администратор выполняет её через API рецептов " +
      "(docs/ingestion-persistence.md, «Administrator recipe API»).",
    source: "Источник",
    festival: "Фестиваль",
    edition: "Выпуск",
    address: "Зарегистрированный адрес",
    checks: "Проверки",
    checksHelp:
      "Если проверка работает, импортёр может прочитать страницу. Это не значит, что опубликованные " +
      "данные актуальны.",
    state: "Состояние",
    failingSince: "Ошибки начались",
    lastSuccess: "Последняя успешная проверка",
    selected: "Выбранный рецепт",
    recipe: "Рецепт",
    noRecipe: "Рецепт не выбран.",
    invalidRecipe: "Сохранённый рецепт больше не действителен.",
    revision: "Ревизия",
    generation: "Поколение",
    binding: "Привязка",
    engine: "Движок",
    declarative: "Декларативные шаги",
    documents: "Документы",
    fields: "Охваченные поля",
    effects: "Одобренные действия",
    notRecorded: "не записано",
    lineupPage: "Страница лайнапа",
    selections: "История выбора рецепта",
    rollback: "Рецепт для отката",
    rollbackHelp: "Выбранный рецепт заменил этот. При выборе его нужно подтвердить заново.",
    lastChecks: "Последние 20 проверок",
    capture: "Копия страницы",
    expires: "хранится до",
    candidate: "Кандидат",
    otherStatus: "Страница должна была ответить кодом 200, но ответила другим кодом.",
    none: "нет",
    states: {
      working: "Работает",
      waiting: "Ждёт первой проверки",
      failing: "С ошибками",
      paused: "На паузе",
      deprecated: "Устарел",
      notChecked: "Не проверяется: нет рецепта или настройка не завершена",
      retired: "Отключён",
    },
    kinds: {
      fetch_error: "Не удалось загрузить страницу",
      parser_error: "Не удалось прочитать страницу",
      pre_attempt_error: "Не удалось начать проверку",
      post_attempt_error: "Неожиданная ошибка",
    },
    editions: { CURRENT: "текущий", ARCHIVED: "архивный", TRACKING: "отслеживается" },
    outcomes: {
      claimRefused: "Не удалось начать",
      deferred: "Отложена",
      error: "Прервана без результата",
      failed: "Ошибка",
      partialReview: "Отправлена на рассмотрение, но один документ не получен",
      published: "Опубликовано",
      reviewPending: "Отправлена на рассмотрение",
      reviewSettled: "Такой результат уже отклонён",
      running: "Выполняется",
      unchanged: "Без изменений",
      unrecorded: "Результат не записан",
    },
    actions: {
      none: "Ничего делать не нужно.",
      wait:
        "Дождитесь следующей проверки. Если причина не меняется несколько проверок подряд, откройте " +
        "страницу и найдите, в чём дело.",
      pageMoved:
        "Страница переехала или удалена. Найдите официальную страницу. Для зарегистрированного адреса " +
        "используйте moveSource. Для связанного документа зарегистрируйте и выберите ревизию рецепта " +
        "с новым путём.",
      replaceSource:
        "Страница переехала или удалена, а moveSource не принимает этот источник. Найдите официальную " +
        "страницу и зарегистрируйте её через registerSource. Затем отключите этот источник через " +
        "retireSource. Для связанного документа зарегистрируйте и выберите ревизию рецепта с новым путём.",
      accessRefused:
        "Сайт не пускает импортёр. Не обходите запрет. Попросите доступ у организатора, зарегистрируйте " +
        "другую официальную страницу через registerSource или отключите источник через retireSource.",
      repairProgram:
        "Сохранённая программа больше не подходит к странице. Исправьте её через заявку на ремонт для этой " +
        "ошибки или зарегистрируйте и выберите исправленную ревизию.",
      compareRecipe:
        "Сравните страницу с рецептом и каталогом. Если рецепт больше не подходит, зарегистрируйте и " +
        "выберите новую ревизию.",
      noRecipe:
        "Импортёр никогда не проверяет этот источник. Выберите рецепт или отключите источник через " +
        "retireSource.",
    },
    reasons: {
      http: "Страница должна была ответить кодом 200, но ответила кодом {status}.",
      destinationChanged: "Ответ должен был прийти с запрошенного адреса, но пришёл с другого.",
      transport: "Сайт должен был ответить, но соединение не удалось.",
      deadline: "Страница должна была загрузиться за отведённое время, но не успела.",
      originBusy:
        "Сайт должен был быть свободен для этой проверки, но его использовала другая проверка.",
      originPaused: "Сайт должен был принять запрос, но ранее попросил импортёр подождать.",
      captureQuota: "В хранилище копий страниц должно было быть место, но оно заполнено.",
      unexpectedContentType:
        "Страница должна была быть в формате из рецепта, но формат оказался другим.",
      emptyBody: "На странице должно было быть содержимое, но она оказалась пустой.",
      invalidEncoding: "Страница должна была читаться как текст UTF-8, но не читается.",
      bodyTooLarge: "Страница должна была уложиться в лимит размера, но оказалась больше.",
      linkEvidence:
        "Предыдущая страница должна была ссылаться на этот документ так, как описано в рецепте, но этого нет.",
      unprocessablePage: "Страница должна была уложиться в ограничения парсера, но превысила их.",
      incompleteCollection:
        "Рецепт должен был прочитать все обязательные документы, но хотя бы один отсутствует или не читается.",
      fetch_error:
        "Импортёр должен был загрузить все документы, но хотя бы один загрузить не удалось.",
      parser_error: "Рецепт должен был прочитать все документы, но хотя бы один не читается.",
      selectionNotApplicable:
        "Выбранный рецепт должен был соответствовать одобрению, источнику и текущему выпуску, но не соответствует.",
      catalogueContextUnavailable:
        "Каталог должен был передать текущий выпуск для сравнения, но не смог.",
      recipeEditionDatesMismatch:
        "Даты на странице должны были совпасть с каталогом, но отличаются.",
      recipeEditionDatesUnproven:
        "Даты выпуска должны были быть и на странице, и в каталоге, но где-то их нет.",
      lineupPageMismatch:
        "Лайнап должен был прийти с зарегистрированной страницы, но пришёл с другой.",
      organizerPageMismatch:
        "Организатор должен был быть взят с зарегистрированной страницы, но взят с другой.",
      invalidProgram: "Сохранённая программа должна была быть корректной, но это не так.",
      invalidInput:
        "Документы должны были подходить под правила ввода сохранённой программы, но не подошли.",
      executionFailed: "Сохранённая программа должна была завершиться, но остановилась с ошибкой.",
      resourceLimit:
        "Сохранённая программа должна была уложиться в лимиты времени и памяти, но превысила их.",
      invalidOutput:
        "Сохранённая программа должна была вернуть данные в правильной форме, но не вернула.",
      outputTooLarge:
        "Результат сохранённой программы должен был уложиться в лимит размера, но оказался больше.",
      programCandidateOutOfScope:
        "Сохранённая программа должна была вернуть только одобренные поля, но результат оказался другим.",
      programCaptureMismatch:
        "Результат должен был относиться к загруженным документам и этому выпуску, но не относится.",
      programCandidateEvidenceUnproven:
        "Страница должна была подтвердить каждое значение, но хотя бы одно не подтверждено.",
      programDateIntervalUnproven:
        "Страница должна была подтвердить полученные даты, но не подтвердила.",
      programLineupUnproven:
        "Страница должна была подтвердить полученный лайнап, но не подтвердила.",
      unexpectedError:
        "Проверка должна была дать результат, но импортёр остановился из-за неожиданной ошибки.",
    },
  },
};

/** The text of a known code, or the code itself. */
export function codeText(table: Partial<Record<string, string>>, code: string) {
  return table[code] ?? code;
}
