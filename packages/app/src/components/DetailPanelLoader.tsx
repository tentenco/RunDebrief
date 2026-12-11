import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

export function DetailPanelLoader({
  onClose,
}: {
  onClose(): void;
}) {
  const { t } = useTranslation();
  return (
    <section
      className="detail-panel handoff-inspector"
      role="dialog"
      aria-modal="false"
      aria-label={t("detail.loadingAria")}
      aria-busy="true"
    >
      <header className="inspector-identity">
        <button
          type="button"
          className="icon-button inspector-close"
          aria-label={t("detail.close")}
          aria-keyshortcuts="Escape"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
        <div
          className="detail-title-skeleton"
          aria-label={t("detail.loading")}
        />
      </header>
      <p className="sr-only" role="status">
        {t("detail.loading")}
      </p>
    </section>
  );
}
