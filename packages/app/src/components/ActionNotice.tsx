import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { ActionNotice as Notice } from "../hooks/use-action-notice";

export function ActionNotice({ notice, onDismiss, surfaceRef }: {
  notice: Notice;
  onDismiss: () => void;
  surfaceRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation();
  const floating = notice.severity === "success" && !notice.retried;
  return (
    <div
      className="action-notice"
      data-severity={notice.severity}
      data-floating={floating || undefined}
      ref={surfaceRef}
    >
      <p role={notice.severity === "error" && !notice.pending ? "alert" : "status"} aria-atomic="true">
        {notice.pending ? t("notices.retrying") : t(notice.cause ? `notices.${notice.cause}` : `notices.${notice.operation}.${notice.severity}`)}
      </p>
      <div className="action-notice-controls">
        {(notice.severity === "error" || notice.retried) && (
          <button type="button" className="secondary-button"
            aria-disabled={notice.pending || notice.severity === "success"}
            aria-busy={notice.pending}
            onClick={() => { if (!notice.pending && notice.severity === "error") void notice.retry(); }}>
            {notice.pending ? t("notices.retrying") : notice.severity === "success" ? t("notices.done") : t("common.retry")}
          </button>
        )}
        <button type="button" className="secondary-button" onClick={onDismiss}>{t("notices.dismiss")}</button>
      </div>
    </div>
  );
}
