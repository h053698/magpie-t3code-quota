import { describe, expect, test } from "bun:test";
import { buildHub } from "./hub.ts";

const NOW = Date.parse("2026-12-25T12:00:00Z");

const SAMPLE = {
  data: [
    {
      provider: "codex",
      name: "ChatGPT",
      plan: "self_serve_business_prolite",
      user: "work@example.com · Team",
      resets: {
        count: 1,
        until: "2026-12-26T06:09:13Z",
        each: [{ id: "RateLimitResetCredit_test", until: "2026-12-26T06:09:13Z" }],
      },
      windows: [{ name: "7 days", used: 54, resetsAt: "2026-12-27T17:57:39Z" }],
    },
    {
      provider: "claude",
      name: "Claude Code",
      plan: "pro",
      user: "a@example.com",
      windows: [
        { name: "7 days · Fable", used: 12, resetsAt: "2026-12-29T20:00:00Z" },
        { name: "5 hours", used: 3, resetsAt: "2026-12-25T18:00:00Z" },
        { name: "7 days", used: 2, resetsAt: "2026-12-29T20:00:00Z" },
        { name: "Usage credits", extra: true, amount: 271.4, limit: 500, unit: "USD", used: 54.28 },
      ],
    },
    {
      provider: "grok",
      name: "Grok",
      user: "g@example.com",
      windows: [{ name: "7 days", used: 31, resetsAt: "2026-12-26T12:58:43.996Z" }],
    },
    {
      provider: "kiro",
      name: "Kiro",
      plan: "Kiro Pro",
      user: "k@example.com",
      windows: [{ name: "Credits", used: 100, remaining: 0, resetsAt: "2027-01-01T00:00:00Z", display: "312 / 312" }],
    },
  ],
};

describe("buildHub", () => {
  test("can park Kiro on Claude when asked, and otherwise leaves it off the hub", () => {
    expect(buildHub(SAMPLE, NOW).files.some((file) => !file.email)).toBe(false);
    const hub = buildHub(SAMPLE, NOW, { extras: true, exclude: ["codex", "claude", "grok", "xai"] });
    expect(hub.files.map((file) => file.provider)).toEqual(["claude"]);
    expect(hub.files[0]?.email).toBeUndefined();
    expect(hub.files[0]?.id).toBe("Kiro");
    const kiro = JSON.parse(hub.call(hub.files[0]!.auth_index, "https://api.anthropic.com/api/oauth/usage").body);
    expect(kiro.limits[0].scope.model.display_name).toBe("Kiro · Credits");
  });

  test("speaks the three provider payloads T3 paints, and parks everyone else on Claude when asked", () => {
    const hub = buildHub(SAMPLE, NOW, { extras: true });
    const providers = Object.fromEntries(hub.files.map((file) => [file.provider === "claude" && !file.email ? "extra" : file.provider, file]));

    expect(providers.codex?.email).toBe("work@example.com");
    expect(providers.codex?.id_token?.plan_type).toBe("self_serve_business_prolite");
    const codex = JSON.parse(
      hub.call(providers.codex!.auth_index, "https://chatgpt.com/backend-api/wham/usage").body,
    );
    expect(codex.plan_type).toBe("self_serve_business_prolite");
    expect(codex.rate_limit.primary_window).toBeNull();
    expect(codex.rate_limit.secondary_window.used_percent).toBe(54);
    expect(codex.rate_limit.secondary_window.reset_at).toBe(Math.floor(Date.parse("2026-12-27T17:57:39Z") / 1000));

    const claude = JSON.parse(
      hub.call(providers.claude!.auth_index, "https://api.anthropic.com/api/oauth/usage").body,
    );
    expect(claude.five_hour.utilization).toBe(3);
    expect(claude.seven_day.utilization).toBe(2);
    expect(claude.extra_usage).toEqual({
      is_enabled: true,
      monthly_limit: 500,
      used_credits: 271.4,
      utilization: 54.28,
    });
    expect(claude.limits).toEqual([
      {
        kind: "weekly_scoped",
        percent: 12,
        resets_at: "2026-12-29T20:00:00Z",
        scope: { model: { display_name: "Fable" } },
      },
    ]);

    const grok = JSON.parse(
      hub.call(providers.xai!.auth_index, "https://cli-chat-proxy.grok.com/v1/billing?format=credits").body,
    );
    expect(grok.config.creditUsagePercent).toBe(31);
    expect(grok.config.currentPeriod.type).toBe("WEEKLY");

    expect(providers.extra?.email).toBeUndefined();
    expect(providers.extra?.id).toBe("Kiro");
    expect(providers.extra?.provider).toBe("claude");
    const kiro = JSON.parse(
      hub.call(providers.extra!.auth_index, "https://api.anthropic.com/api/oauth/usage").body,
    );
    expect(kiro.five_hour).toBeUndefined();
    expect(kiro.limits[0].kind).toBe("weekly_scoped");
    expect(kiro.limits[0].percent).toBe(100);
    expect(kiro.limits[0].scope.model.display_name).toBe("Kiro · Credits");
    expect(kiro.limits[0].scope.model.display_name).not.toContain("312");

    const credits = JSON.parse(
      hub.call(providers.codex!.auth_index, "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits").body,
    );
    expect(credits.credits).toEqual([
      {
        id: "RateLimitResetCredit_test",
        status: "available",
        reset_type: "codex_rate_limits",
        expires_at: "2026-12-26T06:09:13Z",
      },
    ]);
    expect(hub.call(providers.codex!.auth_index, "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume").status_code).toBe(404);
    expect(hub.call("missing", "https://api.anthropic.com/api/oauth/usage").status_code).toBe(404);
  });
});
