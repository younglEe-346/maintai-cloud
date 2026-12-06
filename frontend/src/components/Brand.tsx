// Nom du produit : une pastille bleue avec une courbe de risque, puis le nom.
import { useI18n } from "../i18n";

export default function Brand({ className = "" }: { className?: string }) {
  const { t } = useI18n();
  return (
    <span className={`inline-flex items-center gap-2.5 font-display text-lg font-semibold tracking-tight ${className}`}>
      <span aria-hidden="true" className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-brand">
        <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 14l4-5 4 3 6-8" />
        </svg>
      </span>
      {t("app.name")}
    </span>
  );
}
