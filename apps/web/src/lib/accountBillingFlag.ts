import { isElectron } from "~/env";

export const ACCOUNT_BILLING_ENABLED =
  (isElectron && import.meta.env.VITE_QOOQI_BILLING_ENABLED === "1") ||
  import.meta.env.VITE_QOOQI_BILLING_SANDBOX === "1";
