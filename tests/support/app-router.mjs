import { createElement as h } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";

/** Components with `useRouter` render outside a running app only below this provider. */
export const withAppRouter = (element, router = { refresh() {} }) =>
  h(AppRouterContext.Provider, { value: router }, element);
