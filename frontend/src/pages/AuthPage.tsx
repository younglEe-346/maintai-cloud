// Écran 1 : connexion et inscription d'une usine.
// Les règles des champs reprennent celles de l'API (RegisterIn dans app/api/v1/auth.py),
// pour prévenir l'utilisateur avant même d'envoyer la requête.
import { useState, type FormEvent } from "react";
import { ApiError } from "../api";
import { useAuth } from "../auth";
import { useI18n, type TranslationKey } from "../i18n";
import { Button, ErrorBox, Field, Notice } from "../components/ui";
import Brand from "../components/Brand";

type Mode = "login" | "register";
type Errors = Partial<Record<string, TranslationKey>>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function AuthPage() {
  const { t } = useI18n();
  const { expired } = useAuth();
  const [mode, setMode] = useState<Mode>("login");

  return (
    <div className="page-enter mx-auto grid min-h-[calc(100vh-4rem)] max-w-6xl gap-10 px-4 pb-10 md:grid-cols-[1.05fr_1fr] md:items-center md:gap-16 md:px-8">
      {/* Panneau de présentation : de vrais chiffres du modèle, pas de slogan creux */}
      <aside className="hidden rounded-lg border border-line bg-panel p-10 text-on-panel md:block">
        <Brand className="text-on-panel" />
        <h1 className="mt-14 max-w-sm text-4xl font-semibold leading-[1.1]">{t("auth.panelTitle")}</h1>
        <p className="mt-4 max-w-sm text-base text-on-panel/70">{t("auth.panelText")}</p>
        <dl className="mt-12 space-y-6 border-t border-on-panel/15 pt-8">
          {([1, 2, 3] as const).map((n) => (
            <div key={n} className="grid grid-cols-[7.5rem_1fr] items-baseline gap-4">
              <dt className="num text-lg font-medium text-brand-on-panel">{t(`auth.fact${n}Value`)}</dt>
              <dd className="text-sm text-on-panel/70">{t(`auth.fact${n}Label`)}</dd>
            </div>
          ))}
        </dl>
      </aside>

      <div className="mx-auto w-full max-w-md pt-6 md:pt-0">
        <div className="mb-8 md:hidden">
          <Brand />
          <p className="mt-1 text-ink-muted">{t("app.tagline")}</p>
        </div>

        <div className="mb-5 flex gap-6 border-b border-line" role="tablist">
          {(["login", "register"] as const).map((m) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              className={`-mb-px border-b-2 pb-2.5 text-sm font-medium ${
                mode === m ? "border-brand text-ink" : "border-transparent text-ink-muted hover:text-ink"}`}
            >
              {t(m === "login" ? "auth.loginTab" : "auth.registerTab")}
            </button>
          ))}
        </div>

        <div>
          {expired && mode === "login" && <div className="mb-4"><Notice tone="warning">{t("auth.sessionExpired")}</Notice></div>}
          {mode === "login" ? <LoginForm /> : <RegisterForm />}
        </div>

        <p className="mt-6 text-sm text-ink-muted">{t("auth.invited")}</p>
      </div>
    </div>
  );
}

function LoginForm() {
  const { t } = useI18n();
  const { login } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [apiError, setApiError] = useState<unknown>(null);
  const [sending, setSending] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const found: Errors = {};
    if (!EMAIL_RE.test(email.trim())) found.email = "valid.email";
    if (!password) found.password = "valid.required";
    setErrors(found);
    setApiError(null);
    if (Object.keys(found).length) return;

    setSending(true);
    try {
      await login(email.trim(), password);
    } catch (err) {
      setApiError(err);
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{t("auth.loginTitle")}</h2>
        <p className="text-sm text-ink-muted">{t("auth.loginHelp")}</p>
      </div>
      <Field id="login-email" label={t("auth.email")} type="email" autoComplete="email"
        value={email} onChange={(e) => setEmail(e.target.value)} error={errors.email && t(errors.email)} />
      <Field id="login-password" label={t("auth.password")} type="password" autoComplete="current-password"
        value={password} onChange={(e) => setPassword(e.target.value)} error={errors.password && t(errors.password)} />
      {apiError != null && <ErrorBox error={apiError} />}
      <Button type="submit" disabled={sending} className="w-full">
        {sending ? t("auth.submitting") : t("auth.submitLogin")}
      </Button>
    </form>
  );
}

function RegisterForm() {
  const { t } = useI18n();
  const { register } = useAuth();
  const [form, setForm] = useState({ org_name: "", full_name: "", email: "", password: "", confirm: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [apiError, setApiError] = useState<unknown>(null);
  const [sending, setSending] = useState(false);

  // Mise à jour « fonctionnelle » : on part toujours de la dernière valeur du formulaire.
  const set = (name: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((prev) => ({ ...prev, [name]: e.target.value }));

  function validate(): Errors {
    const found: Errors = {};
    const org = form.org_name.trim();
    if (org.length < 2 || org.length > 100) found.org_name = "valid.orgName";
    if (!form.full_name.trim()) found.full_name = "valid.required";
    if (!EMAIL_RE.test(form.email.trim())) found.email = "valid.email";
    if (form.password.length < 8) found.password = "valid.password";
    if (form.confirm !== form.password) found.confirm = "valid.passwordMatch";
    return found;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const found = validate();
    setErrors(found);
    setApiError(null);
    if (Object.keys(found).length) return;

    setSending(true);
    try {
      await register({
        org_name: form.org_name.trim(), full_name: form.full_name.trim(),
        email: form.email.trim(), password: form.password,
      });
    } catch (err) {
      // Champ refusé par l'API (422) : on l'affiche sous le bon champ.
      if (err instanceof ApiError && err.fields.length) {
        const fromApi: Errors = {};
        for (const f of err.fields) fromApi[f.field] = f.field === "email" ? "valid.email" : "valid.required";
        setErrors(fromApi);
      }
      setApiError(err);
    } finally {
      setSending(false);
    }
  }

  const err = (name: string) => errors[name] && t(errors[name]!);

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{t("auth.registerTitle")}</h2>
        <p className="text-sm text-ink-muted">{t("auth.registerHelp")}</p>
      </div>
      <Field id="reg-org" label={t("auth.orgName")} hint={t("auth.orgNameHint")} autoComplete="organization"
        value={form.org_name} onChange={set("org_name")} error={err("org_name")} />
      <Field id="reg-name" label={t("auth.fullName")} autoComplete="name"
        value={form.full_name} onChange={set("full_name")} error={err("full_name")} />
      <Field id="reg-email" label={t("auth.email")} type="email" autoComplete="email"
        value={form.email} onChange={set("email")} error={err("email")} />
      <Field id="reg-password" label={t("auth.password")} hint={t("auth.passwordHint")} type="password"
        autoComplete="new-password" value={form.password} onChange={set("password")} error={err("password")} />
      <Field id="reg-confirm" label={t("auth.passwordConfirm")} type="password" autoComplete="new-password"
        value={form.confirm} onChange={set("confirm")} error={err("confirm")} />
      {apiError != null && <ErrorBox error={apiError} />}
      <Button type="submit" disabled={sending} className="w-full">
        {sending ? t("auth.submitting") : t("auth.submitRegister")}
      </Button>
    </form>
  );
}
