export const legalLabels = {
  en: { impressum: "Legal notice", privacy: "Privacy policy", account: "Account data" },
  de: { impressum: "Impressum", privacy: "Datenschutzerklärung", account: "Kontodaten" },
  ru: {
    impressum: "Сведения о владельце сайта",
    privacy: "Политика конфиденциальности",
    account: "Данные аккаунта",
  },
} as const;

export const accountDataCopy = {
  en: {
    signIn: "Sign in to manage your account data.",
    openSignIn: "Sign in",
    download: "Download account data (JSON)",
    downloadInfo:
      "The download includes account details, linked Google and Spotify accounts, synced plans, " +
      "the calendar subscription and preferences. " +
      "It does not include the calendar link, group-trip data or plans stored only in this browser.",
    remove: "Delete account",
    warning:
      "This permanently deletes your account, ends all sessions and removes synced plans, " +
      "trips you own, links and subscriptions. It does not erase browser data or copies held by others. " +
      "Manage access and copies held by external services separately.",
    confirm: "I understand that this cannot be undone.",
    recently: "Sign out and sign in again before deleting your account.",
    unavailable:
      "Self-service deletion is not available for this account. Contact the site operator.",
    disabled: "Self-service deletion is not currently available.",
    failure: "Could not confirm deletion. Check your sign-in status before trying again.",
    removed: "Your account has been deleted.",
  },
  de: {
    signIn: "Melde dich an, um deine Kontodaten zu verwalten.",
    openSignIn: "Anmelden",
    download: "Kontodaten herunterladen (JSON)",
    downloadInfo:
      "Der Download enthält Kontodaten, verknüpfte Google- und Spotify-Konten, synchronisierte Pläne, " +
      "das Kalenderabo und Einstellungen. Der Kalenderlink, Daten zu Gruppenreisen " +
      "und nur in diesem Browser gespeicherte Pläne sind nicht enthalten.",
    remove: "Konto löschen",
    warning:
      "Dein Konto wird endgültig gelöscht. Alle Sitzungen enden, und synchronisierte Pläne, eigene Gruppenreisen, " +
      "Links und Abonnements werden gelöscht. Browserdaten und Kopien Dritter bleiben erhalten. " +
      "Zugriffe und Kopien bei externen Diensten verwaltest du separat.",
    confirm: "Ich weiß, dass sich dies nicht rückgängig machen lässt.",
    recently: "Melde dich ab und erneut an, bevor du dein Konto löschst.",
    unavailable:
      "Dieses Konto kann nicht direkt gelöscht werden. Wende dich an den Betreiber der Website.",
    disabled: "Die direkte Kontolöschung ist derzeit nicht verfügbar.",
    failure:
      "Die Löschung konnte nicht bestätigt werden. Prüfe vor einem neuen Versuch, ob du angemeldet bist.",
    removed: "Dein Konto wurde gelöscht.",
  },
  ru: {
    signIn: "Войдите, чтобы управлять данными аккаунта.",
    openSignIn: "Войти",
    download: "Скачать данные аккаунта (JSON)",
    downloadInfo:
      "В файл войдут данные аккаунта, привязанные аккаунты Google и Spotify, синхронизированные планы, " +
      "подписка на календарь и настройки. В файле не будет ссылки на календарь, " +
      "данных о групповых поездках и планов, сохранённых только в этом браузере.",
    remove: "Удалить аккаунт",
    warning:
      "Аккаунт будет удалён безвозвратно. Все сеансы завершатся, а синхронизированные планы, созданные вами " +
      "групповые поездки, ссылки и подписки будут удалены. Данные в браузере и чужие копии останутся. " +
      "Доступом и копиями во внешних сервисах нужно управлять отдельно.",
    confirm: "Я понимаю, что это действие нельзя отменить.",
    recently: "Чтобы удалить аккаунт, выйдите и войдите снова.",
    unavailable: "Этот аккаунт нельзя удалить самостоятельно. Обратитесь к владельцу сайта.",
    disabled: "Самостоятельное удаление аккаунта пока недоступно.",
    failure:
      "Не удалось подтвердить удаление. Проверьте, выполнен ли вход, прежде чем повторить попытку.",
    removed: "Ваш аккаунт удалён.",
  },
} as const;
