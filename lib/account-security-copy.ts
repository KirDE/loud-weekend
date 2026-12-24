import type { Language } from "./language-preference";

type Copy = Record<
  | "heading"
  | "recently"
  | "newPassword"
  | "savePassword"
  | "passwordSaved"
  | "passkey"
  | "added"
  | "lastUsed"
  | "addPasskey"
  | "passkeyAdded"
  | "passkeyExists"
  | "passkeyCancelled"
  | "passkeyRemoved"
  | "removeGoogle"
  | "googleRemoved"
  | "signOutOthers"
  | "othersSignedOut"
  | "failed",
  string
> & { removePasskey: (number: number) => string };

export const accountSecurityCopy: Record<Language, Copy> = {
  en: {
    heading: "Sign-in and security",
    recently:
      "You can change how you sign in for ten minutes after signing in. " +
      "Later, sign out and sign in again first. Before you sign out, make sure that you can sign in: " +
      "a lost password cannot be reset.",
    newPassword: "New password",
    savePassword: "Save new password",
    passwordSaved: "Your new password is saved. All other devices are signed out.",
    passkey: "Passkey",
    added: "added",
    lastUsed: "last used",
    addPasskey: "Add a passkey",
    passkeyAdded: "The passkey is added.",
    passkeyExists: "This device already has a passkey for your account.",
    passkeyCancelled: "Passkey request was cancelled.",
    removePasskey: (number) => `Remove passkey ${number}`,
    passkeyRemoved: "The passkey is removed.",
    removeGoogle: "Remove Google link",
    googleRemoved: "The Google link is removed.",
    signOutOthers: "Sign out all other devices",
    othersSignedOut: "All other devices are signed out.",
    failed: "Could not confirm the change. Check that you are signed in and try again.",
  },
  de: {
    heading: "Anmeldung und Sicherheit",
    recently:
      "Deine Anmeldemethoden kannst du bis zehn Minuten nach der Anmeldung ändern. " +
      "Danach musst du dich zuerst ab- und wieder anmelden. Prüfe vor dem Abmelden, ob du dich wieder " +
      "anmelden kannst: Ein verlorenes Passwort lässt sich nicht zurücksetzen.",
    newPassword: "Neues Passwort",
    savePassword: "Neues Passwort speichern",
    passwordSaved: "Dein neues Passwort ist gespeichert. Alle anderen Geräte sind abgemeldet.",
    passkey: "Passkey",
    added: "hinzugefügt am",
    lastUsed: "zuletzt verwendet am",
    addPasskey: "Passkey hinzufügen",
    passkeyAdded: "Der Passkey ist hinzugefügt.",
    passkeyExists: "Dieses Gerät hat bereits einen Passkey für dein Konto.",
    passkeyCancelled: "Passkey-Anfrage wurde abgebrochen.",
    removePasskey: (number) => `Passkey ${number} entfernen`,
    passkeyRemoved: "Der Passkey ist entfernt.",
    removeGoogle: "Google-Verknüpfung entfernen",
    googleRemoved: "Die Google-Verknüpfung ist entfernt.",
    signOutOthers: "Alle anderen Geräte abmelden",
    othersSignedOut: "Alle anderen Geräte sind abgemeldet.",
    failed:
      "Die Änderung konnte nicht bestätigt werden. Prüfe, ob du angemeldet bist, und versuche es erneut.",
  },
  ru: {
    heading: "Вход и безопасность",
    recently:
      "Способы входа можно изменить в течение десяти минут после входа. " +
      "Позже сначала выйдите и войдите снова. Перед выходом убедитесь, что сможете войти: " +
      "забытый пароль нельзя сбросить.",
    newPassword: "Новый пароль",
    savePassword: "Сохранить новый пароль",
    passwordSaved: "Новый пароль сохранён. На всех других устройствах выполнен выход.",
    passkey: "Паскей",
    added: "добавлен",
    lastUsed: "последний вход",
    addPasskey: "Добавить паскей",
    passkeyAdded: "Паскей добавлен.",
    passkeyExists: "На этом устройстве уже есть паскей для вашего аккаунта.",
    passkeyCancelled: "Запрос паскея отменён.",
    removePasskey: (number) => `Удалить паскей ${number}`,
    passkeyRemoved: "Паскей удалён.",
    removeGoogle: "Отвязать Google",
    googleRemoved: "Аккаунт Google отвязан.",
    signOutOthers: "Выйти на всех других устройствах",
    othersSignedOut: "На всех других устройствах выполнен выход.",
    failed: "Не удалось подтвердить изменение. Проверьте, выполнен ли вход, и повторите попытку.",
  },
};
