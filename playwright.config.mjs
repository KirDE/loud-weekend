import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60_000,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: "http://localhost:3245", trace: "retain-on-failure" },
  webServer: {
    command: "npm run dev -- --port 3245",
    url: "http://localhost:3245",
    reuseExistingServer: false,
    env: {
      DATABASE_URL: process.env.DATABASE_URL,
      NEXT_PUBLIC_ANALYTICS_ENDPOINT: "/api/analytics/page-view/",
      LEGAL_NOTICES_JSON: JSON.stringify(
        Object.fromEntries(
          ["en", "de", "ru"].map((lang) => [
            lang,
            {
              impressum: [`Synthetic operator (${lang})`],
              privacy: [
                { heading: "Test section", paragraphs: [`Synthetic disclosure (${lang})`] },
              ],
            },
          ]),
        ),
      ),
      ACCOUNT_SELF_DELETION_ENABLED: "true",
      CALENDAR_SUBSCRIPTIONS_ENABLED: "1",
      AUTH_SECRET: "admin-e2e-secret-at-least-32-characters",
      APP_URL: "http://localhost:3245",
      ADMIN_EMAILS: [
        "browser-admin@example.test",
        "browser-editor@example.test",
        "browser-viewer@example.test",
        "browser-tier-admin@example.test",
        "browser-corrections-editor@example.test",
        "browser-onboarding-editor@example.test",
      ].join(","),
      SUBMISSION_HASH_SALT: "browser-submission-test-salt",
      EMAIL_WEBHOOK_URL: "http://provider.example.test/email",
      TELEGRAM_BOT_TOKEN: "browser-test-token",
      TELEGRAM_BOT_NAME: "BrowserFixtureBot",
      TELEGRAM_WEBHOOK_SECRET: "browser-test-webhook-secret",
      WEB_PUSH_WEBHOOK_URL: "http://provider.example.test/web-push",
      NEXT_PUBLIC_WEB_PUSH_VAPID_KEY: "browser-test-vapid-key",
    },
  },
});
