import type {
  AccountOverviewSnapshot,
  DashboardRepository,
} from "../types";
import { useLazySnapshot } from "./use-lazy-snapshot";

const ACCOUNT_OVERVIEW_TIMEOUT_MS = 5_000;

export function useAccountOverview(
  repository: DashboardRepository | null,
  enabled: boolean,
) {
  return useLazySnapshot<AccountOverviewSnapshot>({
    repository,
    enabled,
    timeoutMs: ACCOUNT_OVERVIEW_TIMEOUT_MS,
    timeoutKey: "errors.accountOverviewTimeout",
    load: (repo) => repo.loadAccountOverview(),
  });
}
