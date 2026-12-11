import type {
  DashboardRepository,
  UsageDashboardSnapshot,
} from "../types";
import { useLazySnapshot } from "./use-lazy-snapshot";

const USAGE_QUERY_TIMEOUT_MS = 5_000;

export function useUsageDashboard(
  repository: DashboardRepository | null,
  enabled: boolean,
) {
  return useLazySnapshot<UsageDashboardSnapshot>({
    repository,
    enabled,
    timeoutMs: USAGE_QUERY_TIMEOUT_MS,
    timeoutKey: "errors.usageDashboardTimeout",
    load: (repo) => repo.loadUsageDashboard(),
  });
}
