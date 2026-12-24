import type { Language } from "./language-preference";

type ErrorKey =
  | "credentials"
  | "tooManyAttempts"
  | "registrationInput"
  | "passwordTooLong"
  | "recentSignIn"
  | "lastMethod"
  | "duplicateEmail"
  | "emailRequired"
  | "passkeyUnavailable"
  | "passkeyInvalid"
  | "passkeyExpired"
  | "passkeyFailed"
  | "duplicatePasskey";

// Exact API messages are an existing wire contract. Unknown or new errors never
// appear verbatim in a translated interface; they fall back to generic copy.
const apiErrors: Record<string, ErrorKey> = {
  "Invalid credentials.": "credentials",
  "Too many attempts. Please try again later.": "tooManyAttempts",
  "A valid email and a password of at least 12 characters are required.": "registrationInput",
  "The password is longer than 72 bytes.": "passwordTooLong",
  "Sign out and sign in again before you change how you sign in.": "recentSignIn",
  "The last sign-in method cannot be removed.": "lastMethod",
  "This email is already registered.": "duplicateEmail",
  "A valid email is required.": "emailRequired",
  "Passkey sign-in is unavailable.": "passkeyUnavailable",
  "Passkey registration is unavailable.": "passkeyUnavailable",
  "Invalid passkey response.": "passkeyInvalid",
  "Passkey sign-in expired. Please try again.": "passkeyExpired",
  "Passkey registration expired. Please try again.": "passkeyExpired",
  "Passkey sign-in failed.": "passkeyFailed",
  "Passkey registration could not be verified.": "passkeyFailed",
  "This email or passkey is already registered.": "duplicatePasskey",
};

const messages: Record<Language, Record<ErrorKey, string>> = {
  en: {
    credentials: "Invalid email or password.",
    tooManyAttempts: "Too many attempts. Try again in a few minutes.",
    registrationInput: "Enter a valid email and a password of at least 12 characters.",
    passwordTooLong:
      "This password is too long. The limit is 72 characters. " +
      "Letters such as ä or я count as two, emoji as four or more.",
    recentSignIn: "Sign out and sign in again before you change how you sign in.",
    lastMethod: "This is your only way to sign in. Add another one first.",
    duplicateEmail: "This email is already registered.",
    emailRequired: "Enter a valid email.",
    passkeyUnavailable: "Passkey service is unavailable. Try again later.",
    passkeyInvalid: "The passkey response was invalid. Try again.",
    passkeyExpired: "The passkey request expired. Try again.",
    passkeyFailed: "Passkey verification failed. Try again.",
    duplicatePasskey: "This email or passkey is already registered.",
  },
  de: {
    credentials: "E-Mail oder Passwort ungültig.",
    tooManyAttempts: "Zu viele Versuche. Bitte warte ein paar Minuten.",
    registrationInput: "Gib eine gültige E-Mail und ein Passwort mit mindestens 12 Zeichen ein.",
    passwordTooLong:
      "Dieses Passwort ist zu lang. Möglich sind höchstens 72 Zeichen. " +
      "Buchstaben wie ä oder я zählen doppelt, Emojis mindestens vierfach.",
    recentSignIn: "Melde dich ab und erneut an, bevor du deine Anmeldung änderst.",
    lastMethod: "Das ist deine einzige Anmeldemethode. Füge zuerst eine andere hinzu.",
    duplicateEmail: "Diese E-Mail ist bereits registriert.",
    emailRequired: "Gib eine gültige E-Mail ein.",
    passkeyUnavailable: "Der Passkey-Dienst ist nicht verfügbar. Versuche es später erneut.",
    passkeyInvalid: "Die Passkey-Antwort war ungültig. Versuche es erneut.",
    passkeyExpired: "Die Passkey-Anfrage ist abgelaufen. Versuche es erneut.",
    passkeyFailed: "Die Passkey-Prüfung ist fehlgeschlagen. Versuche es erneut.",
    duplicatePasskey: "Diese E-Mail oder dieser Passkey ist bereits registriert.",
  },
  ru: {
    credentials: "Неверный адрес почты или пароль.",
    tooManyAttempts: "Слишком много попыток. Повторите попытку через несколько минут.",
    registrationInput: "Введите корректный адрес почты и пароль не короче 12 символов.",
    passwordTooLong:
      "Пароль слишком длинный: допускается не больше 72 символов. " +
      "Буквы вроде ä или я считаются за два символа, эмодзи — за четыре и больше.",
    recentSignIn: "Чтобы изменить способы входа, выйдите и войдите снова.",
    lastMethod: "Это ваш единственный способ входа. Сначала добавьте другой.",
    duplicateEmail: "Этот адрес почты уже зарегистрирован.",
    emailRequired: "Введите корректный адрес почты.",
    passkeyUnavailable: "Сервис паскеев недоступен. Повторите попытку позже.",
    passkeyInvalid: "Некорректный ответ паскея. Повторите попытку.",
    passkeyExpired: "Запрос паскея истёк. Повторите попытку.",
    passkeyFailed: "Не удалось проверить паскей. Повторите попытку.",
    duplicatePasskey: "Этот адрес почты или паскей уже зарегистрирован.",
  },
};

export function authErrorMessage(
  language: Language,
  apiMessage: unknown,
  fallback: string,
): string {
  const key = typeof apiMessage === "string" ? apiErrors[apiMessage] : undefined;
  return key ? messages[language][key] : fallback;
}
