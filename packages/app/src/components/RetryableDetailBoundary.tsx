import { lazy, Suspense, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  Project,
  ProjectDetail,
  Session,
  SessionTurnLogState,
} from "../types";
import { DetailPanelLoader } from "./DetailPanelLoader";
import { RecoverySurface } from "./RecoverySurface";
import { RenderErrorBoundary } from "./RenderErrorBoundary";

interface RetryableDetailBoundaryProps {
  inspectionNavigation?: import("./DetailPanel").InspectionNavigation;
  onProjectDisplayed?(id: number): void;
  resetKey: number | null;
  detail: ProjectDetail | null;
  loading: boolean;
  detailError?: string | null;
  busySummaryId: number | null;
  turnLogs: ReadonlyMap<number, SessionTurnLogState>;
  children?: ReactNode;
  onRetry(): Promise<boolean>;
  onRetryDetail?(): void;
  onClose(): void;
  onCopyRecap(project: Project): void;
  onCopySessionRecap(project: Project, session: Session): Promise<boolean>;
  onCopyText?(text: string): Promise<void>;
  onOpenTerminal(project: Project): void;
  onAcknowledge(summaryId: number): Promise<boolean>;
  onLoadTurnLog(
    sessionId: number,
    options?: { force?: boolean; earlier?: boolean; first?: boolean },
  ): void;
  onOpenExternalLink(url: string): void;
}

export const DETAIL_CHUNK_RETRY_PROJECT_KEY =
  "debrief:detail-chunk-retry-project";

export function RetryableDetailBoundary({
  inspectionNavigation,
  onProjectDisplayed,
  resetKey,
  detail,
  loading,
  detailError,
  busySummaryId,
  turnLogs,
  children,
  onRetry,
  onRetryDetail,
  onClose,
  onCopyRecap,
  onCopySessionRecap,
  onCopyText,
  onOpenTerminal,
  onAcknowledge,
  onLoadTurnLog,
  onOpenExternalLink,
}: RetryableDetailBoundaryProps) {
  const [retryAttempt, setRetryAttempt] = useState(0);
  const chunkFailure = useRef(false);
  const DetailPanelLazy = useMemo(
    () =>
      lazy(async () => {
        try {
          const { DetailPanel: DetailPanelModule } = await import(
            "./DetailPanel"
          );
          chunkFailure.current = false;
          return { default: DetailPanelModule };
        } catch (error) {
          chunkFailure.current = true;
          throw error;
        }
      }),
    [retryAttempt],
  );

  return (
    <RenderErrorBoundary
      key={retryAttempt}
      resetKey={resetKey}
      renderFallback={({ reset }) => (
        <RecoverySurface
          scope="detail"
          onRetry={async () => {
            if (!(await onRetry())) return;
            if (chunkFailure.current && resetKey !== null) {
              window.sessionStorage.setItem(
                DETAIL_CHUNK_RETRY_PROJECT_KEY,
                String(resetKey),
              );
              window.location.reload();
              return;
            }
            reset();
            setRetryAttempt((attempt) => attempt + 1);
          }}
          onClose={() => {
            reset();
            return onClose();
          }}
        />
      )}
    >
      {children}
      <Suspense
        fallback={<DetailPanelLoader onClose={onClose} />}
      >
        <DetailPanelLazy
          inspectionNavigation={inspectionNavigation}
          onProjectDisplayed={onProjectDisplayed}
          detail={detail}
          loading={loading}
          error={detailError}
          busySummaryId={busySummaryId}
          turnLogs={turnLogs}
          onRetry={onRetryDetail}
          onClose={onClose}
          onCopyRecap={onCopyRecap}
          onCopySessionRecap={onCopySessionRecap}
          onCopyText={onCopyText}
          onOpenTerminal={onOpenTerminal}
          onAcknowledge={onAcknowledge}
          onLoadTurnLog={onLoadTurnLog}
          onOpenExternalLink={onOpenExternalLink}
        />
      </Suspense>
    </RenderErrorBoundary>
  );
}
