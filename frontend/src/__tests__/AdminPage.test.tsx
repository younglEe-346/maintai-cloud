import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import AdminPage from "../pages/AdminPage";
import type { AdminOrganization, WorkersStatus } from "../api";

const mocks = vi.hoisted(() => ({ organizations: vi.fn(), workers: vi.fn(), setPlan: vi.fn() }));

vi.mock("../i18n", () => ({
  useI18n: () => ({
    lang: "fr",
    t: (key: string, params?: Record<string, string>) => (params ? `${key} ${Object.values(params).join(" ")}` : key),
    errorText: (e: unknown) => String(e),
    formatDate: (d: Date) => d.toISOString().slice(0, 10),
    formatTime: (d: Date) => d.toISOString().slice(11, 19),
    formatNumber: (v: number) => String(v),
  }),
}));

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  adminApi: { organizations: mocks.organizations, workers: mocks.workers, setPlan: mocks.setPlan },
}));

const org = (over: Partial<AdminOrganization>): AdminOrganization => ({
  id: "o1", name: "Usine Alpha", plan: "FREE", created_at: "2026-01-01T00:00:00", members: 2,
  machines: 1, max_machines: 3, measures_today: 10, max_measures_per_day: 1000,
  active_alerts: 0, last_measure_at: null, model: "v3", ...over,
});

const orgs = [
  org({ id: "o1", name: "Usine Alpha" }),
  org({ id: "o2", name: "Équipe Béta", plan: "PRO", active_alerts: 2, machines: 5, max_machines: 50 }),
];

const oneWorker: WorkersStatus = {
  queued_tasks: 4,
  workers: [{ name: "celery@w1", online: true, active_tasks: 1, running: [], processes: 2, tasks_done: { predict: 7, retrain: 1 } }],
};

const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.organizations.mockResolvedValue(orgs);
  mocks.workers.mockResolvedValue(oneWorker);
});

describe("AdminPage", () => {
  it("liste les usines et les workers", async () => {
    render(<AdminPage />);
    expect(await screen.findByText("Usine Alpha")).toBeTruthy();
    expect(screen.getByText("Équipe Béta")).toBeTruthy();
    expect(screen.getByText("celery@w1")).toBeTruthy();
    expect(screen.getByText("admin.workersOnline 1")).toBeTruthy();
  });

  it("avertit quand aucun worker n'est en ligne", async () => {
    mocks.workers.mockResolvedValue({ workers: [], queued_tasks: null });
    render(<AdminPage />);
    expect(await screen.findByText("admin.noWorker")).toBeTruthy();
    expect(screen.getByText("admin.queueUnknown")).toBeTruthy();
  });

  it("montre un état vide sans usine", async () => {
    mocks.organizations.mockResolvedValue([]);
    render(<AdminPage />);
    expect(await screen.findByText("admin.noOrgs")).toBeTruthy();
  });

  it("recherche sans tenir compte des accents ni des majuscules", async () => {
    render(<AdminPage />);
    await screen.findByText("Usine Alpha");
    fireEvent.change(screen.getByLabelText("admin.search"), { target: { value: "equipe" } });
    expect(screen.queryByText("Usine Alpha")).toBeNull();
    expect(screen.getByText("Équipe Béta")).toBeTruthy();
  });

  it("filtre les usines qui ont des alertes actives", async () => {
    render(<AdminPage />);
    await screen.findByText("Usine Alpha");
    fireEvent.click(screen.getByLabelText("admin.onlyAlerts"));
    expect(screen.queryByText("Usine Alpha")).toBeNull();
    expect(screen.getByText("Équipe Béta")).toBeTruthy();
  });

  it("change le plan après confirmation puis recharge la liste", async () => {
    mocks.setPlan.mockResolvedValue({});
    render(<AdminPage />);
    await screen.findByText("Usine Alpha");
    const row = within(rowOf("Usine Alpha"));
    fireEvent.click(row.getByRole("button", { name: "admin.toPro" }));
    expect(mocks.setPlan).not.toHaveBeenCalled();
    fireEvent.click(row.getByRole("button", { name: "admin.planConfirm" }));
    await waitFor(() => expect(mocks.setPlan).toHaveBeenCalledWith("o1", "PRO"));
    await waitFor(() => expect(mocks.organizations).toHaveBeenCalledTimes(2));
  });
});
