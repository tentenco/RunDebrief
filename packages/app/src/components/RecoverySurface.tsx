import { CircleAlert, RotateCcw, X } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";

type RecoveryAction = () => void | Promise<void>;

export type RecoverySurfaceProps =
  | {
      scope: "root";
      onRetry: RecoveryAction;
    }
  | {
      scope: "detail";
      onRetry: RecoveryAction;
      onClose: RecoveryAction;
    };

export function RecoverySurface(props: RecoverySurfaceProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const isRoot = props.scope === "root";

  return (
    <section
      className="state-screen"
      role="alert"
      aria-labelledby={headingId}
    >
      <CircleAlert aria-hidden="true" />
      <h2 id={headingId}>
        {t(isRoot ? "recovery.rootTitle" : "recovery.detailTitle")}
      </h2>
      <p>
        {t(
          isRoot
            ? "recovery.rootDescription"
            : "recovery.detailDescription",
        )}
      </p>
      <div className="runtime-actions">
        <button
          className="secondary-button"
          type="button"
          autoFocus
          onClick={() => void props.onRetry()}
        >
          <RotateCcw aria-hidden="true" />
          {t(isRoot ? "recovery.reload" : "recovery.retry")}
        </button>
        {!isRoot && (
          <button
            className="secondary-button"
            type="button"
            onClick={() => void props.onClose()}
          >
            <X aria-hidden="true" />
            {t("recovery.close")}
          </button>
        )}
      </div>
    </section>
  );
}
