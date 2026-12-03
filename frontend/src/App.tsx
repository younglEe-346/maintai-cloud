// Squelette de l'application : en-tête (menu, langue, thème, déconnexion) + écran choisi dans l'adresse (#/...).
import { useState } from "react";
import { useAuth } from "./auth";
import { useI18n, type TranslationKey } from "./i18n";
import { hrefFor, menuPage, useRoute, type Route } from "./router";
import { BellRing, Cpu, LogOut, SlidersHorizontal, Users, type LucideIcon } from "lucide-react";
import { Button, ErrorBox, Notice, Spinner } from "./components/ui";
import Brand from "./components/Brand";
import ThemeToggle from "./components/ThemeToggle";
import AuthPage from "./pages/AuthPage";
import AlertsPage from "./pages/AlertsPage";
import MachineDetailPage from "./pages/MachineDetailPage";
import MachinesPage from "./pages/MachinesPage";
import SettingsPage from "./pages/SettingsPage";
import TeamPage from "./pages/TeamPage";
import AdminPage from "./pages/AdminPage";
import AcceptInvitationPage, { clearInvitationFromUrl, readInvitationToken } from "./pages/AcceptInvitationPage";

// Menu principal (les six écrans demandés ; le détail d'une machine s'ouvre depuis « Machines »).
const MENU: { route: Route; label: TranslationKey; icon: LucideIcon }[] = [
  { route: { page: "machines" }, label: "nav.machines", icon: Cpu },
  { route: { page: "alerts" }, label: "nav.alerts", icon: BellRing },
  { route: { page: "settings" }, label: "nav.settings", icon: SlidersHorizontal },
  { route: { page: "team" }, label: "nav.team", icon: Users },
];

function LangSwitch() {
  const { lang, setLang, t } = useI18n();
  return (
    <button type="button" onClick={() => setLang(lang === "fr" ? "en" : "fr")}
      className="rounded-md px-2 py-1 text-sm text-ink-soft underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {t("lang.switch")}
    </button>
  );
}

/** Langue et thème : présents sur tous les écrans, même avant la connexion. */
function Preferences() {
  return <div className="flex items-center gap-1"><LangSwitch /><ThemeToggle /></div>;
}

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case "machines": return <MachinesPage />;
    case "machine": return <MachineDetailPage key={route.id} id={route.id} />;
    case "alerts": return <AlertsPage />;
    case "settings": return <SettingsPage />;
    case "team": return <TeamPage />;
  }
}

export default function App() {
  const { status, me, error, retry, logout } = useAuth();
  const { t } = useI18n();
  const route = useRoute();
  // Lien reçu par e-mail (?invitation=...) : on montre la page d'acceptation avant tout le reste.
  const [invitation, setInvitation] = useState(readInvitationToken);

  if (status === "loading") {
    return <div className="flex min-h-screen items-center justify-center"><Spinner /></div>;
  }

  if (invitation) {
    return (
      <>
        <div className="flex justify-end p-4"><Preferences /></div>
        <AcceptInvitationPage token={invitation} onDone={() => { clearInvitationFromUrl(); setInvitation(null); }} />
      </>
    );
  }

  if (status === "unreachable") {
    return (
      <>
        <div className="flex justify-end p-4"><Preferences /></div>
        <div className="mx-auto max-w-md space-y-4 px-4 py-6">
          <Notice tone="warning">{t("auth.unreachable")}</Notice>
          <ErrorBox error={error} onRetry={retry} />
          <Button variant="secondary" onClick={logout}>{t("auth.logout")}</Button>
        </div>
      </>
    );
  }

  if (status === "signedOut" || !me) {
    return (
      <>
        <div className="flex justify-end p-4"><Preferences /></div>
        <AuthPage />
      </>
    );
  }

  const current = menuPage(route);
  const pageKey = route.page === "machine" ? `machine-${route.id}` : route.page;

  return (
    <div className="min-h-screen">
      {/* Barre du haut : plaque de la marque, écrans, puis qui est connecté */}
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-8 gap-y-2 px-4 py-3 md:px-8">
          <Brand />

          {me.organization && (
            <nav aria-label={t("nav.label")} className="order-last flex w-full gap-1 overflow-x-auto md:order-none md:w-auto md:overflow-visible">
              {MENU.map((item) => {
                const active = current === item.route.page;
                const Icon = item.icon;
                return (
                  <a key={item.route.page} href={hrefFor(item.route)}
                    aria-current={active ? "page" : undefined}
                    className={`flex items-center gap-2 whitespace-nowrap rounded-md border-b-2 px-3 py-2 text-sm ${
                      active ? "border-brand bg-surface-2 font-bold text-ink"
                        : "border-transparent text-ink-soft hover:bg-surface-2 hover:text-ink"}`}>
                    <Icon aria-hidden="true" className="h-4 w-4" strokeWidth={1.75} />
                    {t(item.label)}
                  </a>
                );
              })}
            </nav>
          )}

          <div className="ml-auto flex items-center gap-3">
            <div className="hidden text-right leading-tight lg:block">
              <p className="max-w-[14rem] truncate text-sm font-bold">{me.organization ? me.organization.name : t("admin.signedInAs")}</p>
              <p className="max-w-[14rem] truncate text-xs text-ink-muted">
                {me.organization ? `${t(`role.${me.role}`)} · ` : ""}{me.full_name}
              </p>
            </div>
            <Preferences />
            <Button variant="secondary" className="flex items-center gap-2" onClick={logout}>
              <LogOut aria-hidden="true" className="h-4 w-4" strokeWidth={1.75} />
              <span className="hidden sm:inline">{t("auth.logout")}</span>
            </Button>
          </div>
        </div>
      </header>

      <main className="min-w-0 px-4 py-8 md:px-8 md:py-10">
        <div key={pageKey} className="page-enter mx-auto max-w-6xl">
          {me.organization ? <Page route={route} /> : me.is_superadmin ? <AdminPage /> : (
            <Notice tone="warning">
              <p className="font-medium">{t("home.superadminTitle")}</p>
              <p>{t("home.superadminText")}</p>
            </Notice>
          )}
        </div>
      </main>
    </div>
  );
}
