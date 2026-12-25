import { describe, expect, test } from "bun:test";
import { toHttpQuota, type HttpQuotaResponse } from "./map.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");

const SAMPLE = {
  object: "list",
  data: [
    {
      provider: "claude",
      name: "Claude Code",
      kind: "subscription",
      plan: "pro",
      user: "a@example.com",
      windows: [
        { name: "5 hours", used: 6, remaining: 94, resetsAt: "2026-12-24T22:00:00Z" },
        { name: "7 days", used: 1, remaining: 99, resetsAt: "2026-12-25T05:00:00Z" },
      ],
    },
    {
      provider: "grok",
      name: "Grok",
      kind: "subscription",
      user: "g@example.com",
      windows: [{ name: "7 days", used: 26, remaining: 74, resetsAt: "2026-12-26T12:58:43.996Z" }],
    },
    {
      provider: "codex",
      name: "ChatGPT",
      kind: "subscription",
      plan: "plus",
      user: "c@example.com",
      windows: [
        { name: "5 hours", used: 0, remaining: 100, resetsAt: "2026-12-24T11:00:00Z" },
        { name: "7 days", used: 63, remaining: 37, resetsAt: "2026-12-26T22:02:08Z" },
      ],
    },
    {
      provider: "kiro",
      name: "Kiro",
      kind: "subscription",
      plan: "Kiro Pro",
      user: "k@example.com",
      windows: [
        {
          name: "Credits",
          used: 100,
          remaining: 0,
          resetsAt: "2027-01-01T00:00:00Z",
          display: "312 / 312",
          amount: 312,
          limit: 312,
          unit: "credits",
        },
        {
          name: "Kiro holiday credits",
          used: 0.3192,
          remaining: 99.6808,
          display: "31.92 / 10000",
          unit: "credits",
          runsOutAt: "2027-01-31T23:59:59Z",
          aside: true,
        },
        { name: "Bonus", used: 10, unlimited: true },
        { name: "Note", text: true, used: 0, display: "+$10" },
      ],
    },
    {
      provider: "devin",
      name: "Devin",
      kind: "subscription",
      plan: "Devin Free",
      user: "d@example.com · My Team",
      windows: [
        { name: "1 day", used: 0, remaining: 100, resetsAt: "2026-12-25T08:00:00Z" },
        { name: "7 days", used: 0, remaining: 100, resetsAt: "2026-12-27T08:00:00Z" },
      ],
    },
    {
      provider: "agy-tui",
      name: "Antigravity (agy TUI)",
      kind: "subscription",
      error: "not read yet",
      windows: [],
    },
    {
      provider: "ollama-cloud",
      name: "Ollama Cloud",
      kind: "balance",
      error: "401 Unauthorized",
      windows: [],
    },
  ],
};

function kinds(account: HttpQuotaResponse["accounts"][number]) {
  return account.windows.map((window) => [window.label, window.kind, window.usedPercent, window.resetsAt ?? null]);
}

describe("toHttpQuota", () => {
  test("includes every account that has a percent, including the hub providers", () => {
    const out = toHttpQuota(SAMPLE, { now: NOW });
    expect(out.version).toBe(1);
    expect(out.accounts.map((account) => account.label)).toEqual([
      "ChatGPT · Plus · c@example.com",
      "Claude Code · Pro · a@example.com",
      "Grok · g@example.com",
      "Kiro Pro · k@example.com",
      "Devin Free · My Team · d@example.com",
    ]);
    for (const provider of ["codex", "claude", "grok"]) {
      expect(out.accounts.some((account) => account.id.startsWith(provider))).toBe(true);
    }
    const kiro = out.accounts.find((account) => account.label.startsWith("Kiro"));
    expect(kiro?.providerInstanceId).toBeUndefined();
    expect(kinds(kiro!)).toEqual([
      ["Kiro holiday credits · 31.92 / 10000", "other", 0.32, "2027-01-31T23:59:59Z"],
      ["Credits · 312 / 312", "other", 100, "2027-01-01T00:00:00Z"],
    ]);
    const devin = out.accounts.find((account) => account.label.startsWith("Devin"));
    expect(kinds(devin!)).toEqual([
      ["Daily", "other", 0, "2026-12-25T08:00:00Z"],
      ["Weekly", "weekly", 0, "2026-12-27T08:00:00Z"],
    ]);
  });

  test("a provider filter can ask for one plan, including a hub provider", () => {
    const out = toHttpQuota(SAMPLE, { now: NOW, providers: ["kiro"] });
    expect(out.accounts).toHaveLength(1);
    expect(out.accounts[0]?.label).toBe("Kiro Pro · k@example.com");

    const claude = toHttpQuota(SAMPLE, { now: NOW, providers: ["claude"] });
    expect(claude.accounts).toHaveLength(1);
    expect(claude.accounts[0]?.windows.map((window) => window.kind)).toEqual(["session", "weekly"]);
  });

  test("bind sets providerInstanceId only when the provider id is a T3 instance id", () => {
    const out = toHttpQuota(SAMPLE, { now: NOW, bind: true });
    const kiro = out.accounts.find((account) => account.label.startsWith("Kiro"));
    expect(kiro?.providerInstanceId).toBe("kiro");
  });

  test("keeps Claude model weeks and usage credits as ordinary http windows", () => {
    const out = toHttpQuota(
      {
        data: [
          {
            provider: "claude",
            name: "Claude Code",
            plan: "pro",
            user: "a@example.com",
            windows: [
              { name: "7 days · Fable", used: 12, resetsAt: "2026-12-29T20:00:00Z" },
              { name: "Usage credits", extra: true, amount: 271.4, limit: 500, unit: "USD", used: 54.28 },
              { name: "5 hours", used: 3 },
            ],
          },
        ],
      },
      { now: NOW, exclude: [] },
    );
    expect(out.accounts[0]?.windows).toEqual([
      {
        id: "7-days-fable",
        kind: "weekly",
        label: "7 days · Fable",
        usedPercent: 12,
        resetsAt: "2026-12-29T20:00:00Z",
      },
      { id: "usage-credits", kind: "monthly", label: "Usage credits · 271.4 / 500 USD", usedPercent: 54.28 },
      { id: "5-hours", kind: "session", label: "5 hours", usedPercent: 3 },
    ]);
  });

  test("drops a reset that has already passed and still keeps the window", () => {
    const out = toHttpQuota(
      {
        data: [
          {
            provider: "kiro",
            name: "Kiro",
            windows: [{ name: "5 hours", used: 80, resetsAt: "2026-12-24T11:00:00Z" }],
          },
        ],
      },
      { now: NOW, exclude: [] },
    );
    expect(out.accounts[0]?.windows[0]).toEqual({
      id: "5-hours",
      kind: "session",
      label: "5 hours",
      usedPercent: 80,
    });
  });

  test("derives a percent from remaining or amount/limit, and skips what is not a bar", () => {
    const out = toHttpQuota(
      {
        data: [
          {
            provider: "demo",
            name: "Demo",
            windows: [
              { name: "from remaining", remaining: 40 },
              { name: "from amount", amount: 25, limit: 50 },
              { name: "no reading" },
              { name: "   " },
              null,
            ],
          },
        ],
      },
      { now: NOW },
    );
    expect(out.accounts[0]?.windows.map((window) => [window.label, window.usedPercent])).toEqual([
      ["from remaining", 60],
      ["from amount", 50],
    ]);
  });

  test("span wins over the window name, and duplicate names get distinct ids", () => {
    const out = toHttpQuota(
      {
        data: [
          {
            provider: "demo",
            name: "Demo",
            windows: [
              { name: "Credits", used: 1, span: 5 * 3600 },
              { name: "Credits", used: 2, span: 30 * 86400 },
            ],
          },
        ],
      },
      { now: NOW },
    );
    const windows = out.accounts[0]?.windows ?? [];
    expect(windows.map((window) => window.kind)).toEqual(["session", "monthly"]);
    expect(windows.map((window) => window.id)).toEqual(["credits", "credits-2"]);
  });

  test("emails distinguish accounts, and Codex slugs use T3's plan names", () => {
    const out = toHttpQuota(
      {
        data: [
          { provider: "kiro", name: "Kiro", plan: "Kiro Pro", user: "a@example.com", windows: [{ name: "Credits", used: 1 }] },
          { provider: "kiro", name: "Kiro", plan: "Kiro Pro", user: "b@example.com", windows: [{ name: "Credits", used: 2 }] },
          {
            provider: "codex",
            name: "ChatGPT",
            plan: "self_serve_business_prolite",
            user: "work@example.com",
            windows: [{ name: "7 days", used: 10 }],
          },
        ],
      },
      { now: NOW },
    );
    expect(out.accounts.map((account) => account.label)).toEqual([
      "ChatGPT · Business Premium · work@example.com",
      "Kiro Pro · a@example.com",
      "Kiro Pro · b@example.com",
    ]);
    expect(new Set(out.accounts.map((account) => account.id)).size).toBe(3);
  });

  test("plan slugs from Magpie and T3 all read as the short plan name", () => {
    // Codex follows T3's codexPlanLabel, Claude its claudeSubscriptionLabel.
    // Kiro, Devin and Antigravity send display names, which pass through.
    const cases: Array<[string, string, string | null, string]> = [
      ["codex", "ChatGPT", "free", "ChatGPT · Free"],
      ["codex", "ChatGPT", "go", "ChatGPT · Go"],
      ["codex", "ChatGPT", "plus", "ChatGPT · Plus"],
      ["codex", "ChatGPT", "pro", "ChatGPT · Pro 200"],
      ["codex", "ChatGPT", "prolite", "ChatGPT · Pro 100"],
      ["codex", "ChatGPT", "promax", "ChatGPT · Pro 500"],
      ["codex", "ChatGPT", "self_serve_business_prolite", "ChatGPT · Business Premium"],
      ["codex", "ChatGPT", "team", "ChatGPT · Business"],
      ["codex", "ChatGPT", "self_serve_business_usage_based", "ChatGPT · Business"],
      ["codex", "ChatGPT", "business", "ChatGPT · Business"],
      ["codex", "ChatGPT", "ent26", "ChatGPT · Enterprise"],
      ["codex", "ChatGPT", "enterprise", "ChatGPT · Enterprise"],
      ["codex", "ChatGPT", "edu", "ChatGPT · Edu"],
      ["codex", "ChatGPT", "unknown", "ChatGPT · Subscription"],
      ["claude", "Claude Code", "free", "Claude Code · Free"],
      ["claude", "Claude Code", "pro", "Claude Code · Pro"],
      ["claude", "Claude Code", "max", "Claude Code · Max"],
      ["claude", "Claude Code", "max_5x", "Claude Code · Max"],
      ["claude", "Claude Code", "max_20x", "Claude Code · Ultra"],
      ["claude", "Claude Code", "Claude Max 20x Subscription", "Claude Code · Ultra"],
      ["claude", "Claude Code", "team", "Claude Code · Team"],
      ["claude", "Claude Code", "enterprise", "Claude Code · Enterprise"],
      ["kiro", "Kiro", "Kiro Pro", "Kiro Pro"],
      ["kiro", "Kiro", "Kiro Free", "Kiro Free"],
      ["devin", "Devin", "Devin Free", "Devin Free"],
      ["devin", "Devin", "free", "Devin · Free"],
      ["agy-tui", "Antigravity (agy TUI)", "Antigravity Starter Quota", "Antigravity (agy TUI) · Starter Quota"],
      ["grok", "Grok", null, "Grok"],
      ["ollama-cloud", "Ollama Cloud", null, "Ollama Cloud"],
    ];
    const out = toHttpQuota(
      {
        data: cases.map(([provider, name, plan], i) => ({
          provider,
          name,
          plan,
          user: `case${i}@example.com`,
          windows: [{ name: "Credits", used: i % 7 }],
        })),
      },
      { now: NOW },
    );
    const byEmail = new Map(out.accounts.map((account) => [account.label.split(" · ").at(-1), account.label]));
    cases.forEach(([, , , expected], i) => {
      expect(byEmail.get(`case${i}@example.com`)).toBe(`${expected} · case${i}@example.com`);
    });
  });

  test("puts windows that still have time first, and free accounts last", () => {
    const out = toHttpQuota(
      {
        data: [
          {
            provider: "devin",
            name: "Devin",
            plan: "Devin Free",
            user: "d@example.com",
            windows: [{ name: "1 day", used: 0, resetsAt: "2026-12-25T08:00:00Z" }],
          },
          {
            provider: "kiro",
            name: "Kiro",
            plan: "Kiro Pro",
            user: "k@example.com",
            windows: [
              { name: "Credits", used: 100, resetsAt: "2027-01-01T00:00:00Z" },
              { name: "kiroween", used: 100 },
              { name: "Holiday", used: 12, resetsAt: "2027-01-31T23:59:59Z" },
              { name: "Trial", used: 100 },
            ],
          },
          {
            provider: "ollama-cloud",
            name: "Ollama Cloud",
            windows: [{ name: "Month", used: 91, resetsAt: "2026-12-28T06:39:52Z" }],
          },
        ],
      },
      { now: NOW },
    );
    expect(out.accounts.map((account) => account.label.split(" · ")[0])).toEqual([
      "Kiro Pro",
      "Ollama Cloud",
      "Devin Free",
    ]);
    expect(out.accounts[0]?.windows.map((window) => window.label)).toEqual(["Holiday", "Credits", "kiroween", "Trial"]);
  });

  test("an empty or broken payload is a valid empty source, not a throw", () => {
    expect(toHttpQuota(null)).toEqual({ version: 1, accounts: [] });
    expect(toHttpQuota({ data: "nope" })).toEqual({ version: 1, accounts: [] });
  });
});
