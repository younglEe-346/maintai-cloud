import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import MachineDetailPage from "../pages/MachineDetailPage";
import type { Machine, Measure, Prediction } from "../api";

const mocks = vi.hoisted(() => ({
  me: { role: "owner" } as { role: string },
  list: vi.fn(),
  measures: vi.fn(),
  rotateKey: vi.fn(),
  revokeKey: vi.fn(),
  archive: vi.fn(),
}));

vi.mock("../auth", () => ({ useAuth: () => ({ me: mocks.me }) }));

vi.mock("../i18n", () => ({
  useI18n: () => ({
    lang: "fr",
    t: (key: string, params?: Record<string, string>) => (params ? `${key} ${Object.values(params).join(" ")}` : key),
    errorText: (e: unknown) => String(e),
    formatDate: (d: Date) => d.toISOString().slice(0, 10),
    formatTime: (d: Date) => d.toISOString().slice(11, 19),
    formatPercent: (v: number) => `${Math.round(v * 100)}%`,
    formatNumber: (v: number) => String(Math.round(v * 10) / 10),
  }),
}));

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  machinesApi: {
    list: mocks.list, measures: mocks.measures,
    rotateKey: mocks.rotateKey, revokeKey: mocks.revokeKey, archive: mocks.archive,
  },
}));

const machine = (over: Partial<Machine> = {}): Machine => ({
  id: "m1", name: "Tour CN 1", status: "ACTIVE", created_at: "2026-01-01T00:00:00",
  api_key_prefix: "mk_abcd", api_key_created_at: "2026-01-01T00:00:00", api_key_revoked_at: null, ...over,
});

const prediction = (risk: number, over: Partial<Prediction> = {}): Prediction => ({
  risk_score: risk, decision: risk >= 0.5, threshold: 0.5, model_version: "v3",
  probable_mode: risk >= 0.5 ? "TWF" : null,
  mode_probabilities: { TWF: 0.7, HDF: 0.1 }, flagged_modes: ["TWF"],
  explanation: "usure élevée", base_risk: 0.02, reference: { air_temp: 300, process_temp: 310, rotational_speed: 1500, torque: 40, tool_wear: 100 },
  contributions: { air_temp: 0.01, process_temp: 0, rotational_speed: -0.05, torque: 0.1, tool_wear: 0.4 }, ...over,
});

const measure = (id: string, ts: string, p: Prediction | null): Measure => ({
  id, message_id: id, timestamp: ts, label_failure: null, label_modes: null,
  air_temp: 300, process_temp: 310, rotational_speed: 1500, torque: 42, tool_wear: 200, prediction: p,
});

// l'API renvoie les plus récentes d'abord
const rows = [
  measure("c", "2026-01-01T12:00:00", prediction(0.9)),
  measure("b", "2026-01-01T11:00:00", prediction(0.2, { decision: false, probable_mode: null })),
  measure("a", "2026-01-01T10:00:00", null),
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.me.role = "owner";
  mocks.list.mockResolvedValue([machine()]);
  mocks.measures.mockResolvedValue(rows);
});

describe("MachineDetailPage", () => {
  it("affiche la machine, le risque de la dernière mesure et les contributions", async () => {
    render(<MachineDetailPage id="m1" />);
    expect(await screen.findByRole("heading", { name: "Tour CN 1" })).toBeTruthy();
    expect(screen.getByText("90%")).toBeTruthy();             // risque de la mesure la plus récente
    expect(screen.getByText("mode.TWF", { selector: "p" })).toBeTruthy();   // mode probable
    expect(screen.getByText(/usure élevée/)).toBeTruthy();    // explication
    expect(screen.getByText("sensor.tool_wear")).toBeTruthy();// tableau des contributions
    expect(screen.getByText(/detail\.pending 1/)).toBeTruthy();// une mesure pas encore calculée
  });

  it("permet de revenir à la mesure précédente", async () => {
    render(<MachineDetailPage id="m1" />);
    await screen.findByText("90%");
    fireEvent.click(screen.getByRole("button", { name: "detail.prev" }));
    expect(await screen.findByText("20%")).toBeTruthy();
    expect(screen.getByText("detail.below 50%")).toBeTruthy();
  });

  it("annonce une machine introuvable", async () => {
    mocks.list.mockResolvedValue([]);
    render(<MachineDetailPage id="inconnue" />);
    expect(await screen.findByText("detail.notFound")).toBeTruthy();
  });

  it("montre un état vide quand aucune prédiction n'existe encore", async () => {
    mocks.measures.mockResolvedValue([measure("a", "2026-01-01T10:00:00", null)]);
    render(<MachineDetailPage id="m1" />);
    expect(await screen.findByText("detail.emptyTitle")).toBeTruthy();
  });

  it("propose la gestion de la clé aux responsables et révoque après confirmation", async () => {
    mocks.revokeKey.mockResolvedValue(machine());
    render(<MachineDetailPage id="m1" />);
    await screen.findByText("manage.title");
    fireEvent.click(screen.getByRole("button", { name: "manage.revoke" }));
    expect(mocks.revokeKey).not.toHaveBeenCalled();             // premier clic : on demande confirmation
    fireEvent.click(screen.getByRole("button", { name: "manage.revokeConfirm" }));
    await waitFor(() => expect(mocks.revokeKey).toHaveBeenCalledWith("m1"));
  });

  it("cache la gestion à un simple membre", async () => {
    mocks.me.role = "member";
    render(<MachineDetailPage id="m1" />);
    await screen.findByRole("heading", { name: "Tour CN 1" });
    expect(screen.queryByText("manage.title")).toBeNull();
  });

  it("prévient qu'une machine archivée n'accepte plus de mesures et cache la gestion", async () => {
    mocks.list.mockResolvedValue([machine({ status: "ARCHIVED" })]);
    render(<MachineDetailPage id="m1" />);
    expect(await screen.findByText("manage.archivedNotice")).toBeTruthy();
    expect(screen.queryByText("manage.title")).toBeNull();
  });
});
