/**
 * Read-only CLIProxyAPI management surface for T3's colored limit bars.
 *
 * T3 only paints bars for hub accounts it understands: Codex, Claude, and
 * Grok (`xai`). Kiro, Devin and the rest are left off this hub. T3 would
 * otherwise file them under Claude, and their initials would sit next to the
 * real Claude logins. The HTTP source lists them with the email and the
 * credit counts. Pass `extras` to park them on Claude anyway.
 */
import { listAccounts, type HttpQuotaWindow, type ListedAccount, type MapOptions } from "./map.ts";

export interface AuthFile {
  id: string;
  auth_index: string;
  provider: "codex" | "claude" | "xai";
  email?: string;
  id_token?: {
    plan_type?: string;
    chatgpt_plan_type?: string;
  };
}

export interface HubOptions extends MapOptions {
  /** Report Kiro, Devin and the rest as Claude scoped windows. */
  extras?: boolean;
}

export interface ApiCallResult {
  status_code: number;
  /** CLIProxyAPI v8 returns upstream headers as string arrays. v0 ignores this. */
  header: Record<string, string[]>;
  body: string;
}

export interface HubSnapshot {
  readonly files: readonly AuthFile[];
  call(authIndex: string, url: string): ApiCallResult;
}

const FIVE_HOURS = 5 * 3600;
const SEVEN_DAYS = 7 * 86400;

export function buildHub(payload: unknown, now = Date.now(), options: HubOptions = {}): HubSnapshot {
  const { extras = false, ...listOptions } = options;
  const files: AuthFile[] = [];
  const bodies = new Map<string, unknown>();
  const credits = new Map<string, unknown>();
  for (const account of listAccounts(payload, { ...listOptions, now })) {
    const native = nativeProvider(account.provider);
    if (!native && !extras) continue;
    files.push({
      // T3 prints this id when an account has no email. Kiro and Devin stay
      // emailless so they do not merge into a real Claude login, and a short
      // id is the chip under the bar (`Kiro`, not `kiro-6cfc4986`).
      id: native ? account.id : shortId(account, takenIds(files)),
      auth_index: account.id,
      provider: native ?? "claude",
      // A shared email merges with a real Claude login and can drop these rows.
      ...(native && account.email ? { email: account.email } : {}),
      ...(native === "codex" && account.plan
        ? { id_token: { plan_type: account.plan, chatgpt_plan_type: account.plan } }
        : {}),
    });
    bodies.set(account.id, usageBody(account, native));
    if (native === "codex" && account.resets.length > 0) credits.set(account.id, codexCredits(account));
  }

  return {
    files,
    call(authIndex, url) {
      const provider = nativeOf(files, authIndex);
      if (!accepts(provider, url)) return apiResult(404, "");
      const body = isCodexCredits(url) ? credits.get(authIndex) : bodies.get(authIndex);
      if (!body) return apiResult(404, "");
      return apiResult(200, JSON.stringify(body));
    },
  };
}

function apiResult(status: number, body: string): ApiCallResult {
  return {
    status_code: status,
    header: body ? { "Content-Type": ["application/json"] } : {},
    body,
  };
}

function nativeProvider(provider: string): AuthFile["provider"] | null {
  if (provider === "codex") return "codex";
  if (provider === "claude") return "claude";
  if (provider === "grok" || provider === "xai") return "xai";
  return null;
}

function nativeOf(files: readonly AuthFile[], authIndex: string): AuthFile["provider"] | null {
  return files.find((file) => file.auth_index === authIndex)?.provider ?? null;
}

function accepts(provider: AuthFile["provider"] | null, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (provider === "codex") {
    return (
      parsed.hostname === "chatgpt.com" &&
      (parsed.pathname.endsWith("/wham/usage") || parsed.pathname.endsWith("/rate-limit-reset-credits"))
    );
  }
  if (provider === "claude") {
    return parsed.hostname === "api.anthropic.com" && parsed.pathname.endsWith("/api/oauth/usage");
  }
  if (provider === "xai") {
    return parsed.hostname === "cli-chat-proxy.grok.com" && parsed.pathname.endsWith("/v1/billing");
  }
  return false;
}

function usageBody(account: ListedAccount, native: AuthFile["provider"] | null): unknown {
  if (native === "codex") return codexUsage(account);
  if (native === "xai") return grokUsage(account);
  return claudeUsage(account, native === null);
}

function codexUsage(account: ListedAccount): unknown {
  const primary = account.windows.find((window) => window.kind === "session");
  const secondary = account.windows.find((window) => window.kind === "weekly") ?? account.windows.find((window) => window !== primary);
  return {
    ...(account.plan ? { plan_type: account.plan } : {}),
    rate_limit: {
      primary_window: primary ? codexWindow(primary, FIVE_HOURS) : null,
      secondary_window: secondary ? codexWindow(secondary, SEVEN_DAYS) : null,
    },
  };
}

function isCodexCredits(url: string): boolean {
  try {
    return new URL(url).pathname.endsWith("/rate-limit-reset-credits");
  } catch {
    return false;
  }
}

/** T3 reads this list, then shows the count and when the next one expires. Redeem stays off. */
function codexCredits(account: ListedAccount) {
  return {
    credits: account.resets.map((credit) => ({
      id: credit.id,
      status: "available",
      reset_type: "codex_rate_limits",
      expires_at: credit.expiresAt,
    })),
  };
}

function codexWindow(window: HttpQuotaWindow, seconds: number) {
  const resetAt = resetSeconds(window.resetsAt);
  return {
    used_percent: window.usedPercent,
    ...(resetAt === null ? {} : { reset_at: resetAt }),
    limit_window_seconds: seconds,
  };
}

/**
 * Session, week, model weeks, and usage credits only. Claude reset grants are
 * not read: Magpie dropped that call because it can get the account suspended.
 */
function claudeUsage(account: ListedAccount, scopedOnly: boolean): unknown {
  if (scopedOnly) {
    return {
      limits: account.windows.map((window) => ({
        kind: "weekly_scoped",
        percent: window.usedPercent,
        resets_at: window.resetsAt ?? null,
        scope: { model: { display_name: scopedName(account, window) } },
      })),
    };
  }
  const session = account.windows.find((window) => window.kind === "session" && !window.model && !window.spend);
  const weekly = account.windows.find((window) => window.kind === "weekly" && !window.model && !window.spend);
  return {
    five_hour: session ? claudeWindow(session) : null,
    seven_day: weekly ? claudeWindow(weekly) : null,
    ...(account.extraUsage ? { extra_usage: account.extraUsage } : {}),
    limits: account.windows.flatMap((window) =>
      window.model
        ? [
            {
              kind: "weekly_scoped",
              percent: window.usedPercent,
              resets_at: window.resetsAt ?? null,
              scope: { model: { display_name: window.model } },
            },
          ]
        : [],
    ),
  };
}

function claudeWindow(window: HttpQuotaWindow) {
  return {
    utilization: window.usedPercent,
    resets_at: window.resetsAt ?? null,
  };
}

const PROVIDER_NAMES: Record<string, string> = {
  kiro: "Kiro",
  devin: "Devin",
};

function prettyProvider(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

function takenIds(files: readonly AuthFile[]): Set<string> {
  return new Set(files.map((file) => file.id));
}

/** Chip text for an account T3 will not label by email. */
function shortId(account: ListedAccount, used: Set<string>): string {
  const base = prettyProvider(account.provider);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

/**
 * Row title under Claude. The email, plan and `312 / 312` already live on the
 * chip and the bar, and repeating them wraps every bucket onto three lines.
 */
function scopedName(account: ListedAccount, window: HttpQuotaWindow): string {
  const pretty = prettyProvider(account.provider);
  const name = window.label.replace(/ · \d[\d.,]* \/ \d[\d.,]*$/, "");
  const rest = name.replace(new RegExp(`^${pretty}\\s+`, "i"), "");
  const title = rest.charAt(0).toUpperCase() + rest.slice(1);
  return `${pretty} · ${title}`;
}

function grokUsage(account: ListedAccount): unknown {
  const window = account.windows.find((item) => item.kind === "weekly") ?? account.windows[0];
  if (!window) return { config: {} };
  return {
    config: {
      creditUsagePercent: window.usedPercent,
      currentPeriod: {
        type: window.kind === "monthly" ? "MONTHLY" : "WEEKLY",
        ...(window.resetsAt ? { end: window.resetsAt } : {}),
      },
    },
  };
}

function resetSeconds(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.floor(ms / 1000);
}
