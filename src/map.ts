/**
 * Magpie `GET /v1/magpie/quotas` → T3 Code HTTP quota source.
 *
 * T3 decodes this with `HttpQuotaResponse` (`version: 1` only). One bad
 * window fails the whole source, so anything that cannot be a bar is dropped
 * instead of being sent. Every account with a percent is included.
 */

/** Providers T3's own CLIProxy hub already paints. A second source should skip them. */
export const HUB_PROVIDERS = ["codex", "claude", "grok", "xai"] as const;

const WINDOW_KINDS = ["session", "weekly", "monthly", "other"] as const;
export type WindowKind = (typeof WINDOW_KINDS)[number];

export interface HttpQuotaWindow {
  id: string;
  kind: WindowKind;
  label: string;
  usedPercent: number;
  resetsAt?: string;
}

/** A window kept for the hub. Extra fields are stripped before the HTTP list. */
export interface ListedWindow extends HttpQuotaWindow {
  /** Claude's model week, such as Fable. The plan's own 5-hour and 7-day windows have none. */
  model?: string;
  /** Claude's usage-credits month. The hub reports it as extra usage, not as another model. */
  spend?: boolean;
}

export interface HttpQuotaAccount {
  id: string;
  label: string;
  providerInstanceId?: string;
  windows: HttpQuotaWindow[];
}

/** One Magpie account that has at least one bar, before the HTTP-only fields. */
export interface ListedAccount {
  id: string;
  provider: string;
  email: string | null;
  /** The vendor's plan slug, such as `plus` or `self_serve_business_prolite`. */
  plan: string | null;
  label: string;
  windows: ListedWindow[];
  /** Codex banked reset credits. Empty for every other provider. */
  resets: readonly ResetCredit[];
  /**
   * Claude's monthly usage-credit cap, when Magpie read one.
   * T3 turns this into the Monthly spend bar, or a zero-cap mark when the limit is 0.
   */
  extraUsage?: ClaudeExtraUsage;
}

/** The `extra_usage` object T3's Claude hub reader decodes. Every field is required. */
export interface ClaudeExtraUsage {
  is_enabled: true;
  monthly_limit: number | null;
  used_credits: number | null;
  utilization: number | null;
}

export interface ResetCredit {
  id: string;
  expiresAt: string;
}

export interface HttpQuotaResponse {
  version: 1;
  accounts: HttpQuotaAccount[];
}

export interface MapOptions {
  /** Provider ids to keep. Empty means every provider that is not excluded. */
  providers?: readonly string[];
  /** Provider ids to drop. Empty by default, so Codex, Claude and Grok are included. */
  exclude?: readonly string[];
  /**
   * When true, set `providerInstanceId` to the Magpie provider id if it is a
   * T3 instance id (a letter, then letters, digits, `-` or `_`, at most 64).
   * Off by default: a wrong id never fails the decode, but it also never
   * matches a thread unless that instance actually exists.
   */
  bind?: boolean;
  now?: number;
}

interface MagpieWindow {
  name?: unknown;
  used?: unknown;
  remaining?: unknown;
  resetsAt?: unknown;
  /** When a bonus bucket is deleted, not refilled. Kiro holiday credits use this. */
  runsOutAt?: unknown;
  span?: unknown;
  unlimited?: unknown;
  text?: unknown;
  display?: unknown;
  amount?: unknown;
  limit?: unknown;
  unit?: unknown;
  /** Set on Claude's "Usage credits" window. */
  extra?: unknown;
}

interface MagpieAccount {
  provider?: unknown;
  name?: unknown;
  plan?: unknown;
  user?: unknown;
  windows?: unknown;
  resets?: unknown;
}

const INSTANCE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function listAccounts(payload: unknown, options: MapOptions = {}): ListedAccount[] {
  const now = options.now ?? Date.now();
  const allow = new Set((options.providers ?? []).map(norm));
  const exclude = new Set((options.exclude ?? []).map(norm));
  const seenIds = new Set<string>();
  const seenLabels = new Map<string, number>();
  const accounts: ListedAccount[] = [];

  for (const raw of accountsOf(payload)) {
    const provider = text(raw.provider);
    if (!provider) continue;
    const key = norm(provider);
    if (allow.size > 0 && !allow.has(key)) continue;
    if (exclude.has(key)) continue;

    const { windows, extraUsage } = windowsOf(raw, now);
    if (windows.length === 0 && !extraUsage) continue;

    const name = text(raw.name) || provider;
    const user = splitUser(text(raw.user));
    let label = accountLabel(name, provider, text(raw.plan), user.email, user.note);
    const copies = seenLabels.get(label) ?? 0;
    seenLabels.set(label, copies + 1);
    if (copies > 0) label = `${label} #${copies + 1}`;

    accounts.push({
      id: uniqueAccountId(provider, raw, seenIds),
      provider: key,
      email: user.email,
      plan: text(raw.plan),
      label,
      windows,
      resets: resetsOf(raw.resets, now),
      ...(extraUsage ? { extraUsage } : {}),
    });
  }

  accounts.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  return accounts;
}

export function toHttpQuota(payload: unknown, options: MapOptions = {}): HttpQuotaResponse {
  const accounts = listAccounts(payload, options).flatMap((account) => {
    if (account.windows.length === 0) return [];
    return [
      {
        id: account.id,
        label: account.label,
        windows: account.windows.toSorted(compareWindows).map(publicWindow),
        ...(options.bind && INSTANCE_ID.test(account.provider) ? { providerInstanceId: account.provider } : {}),
        free: isFreePlan(account.plan),
        open: account.windows.some((window) => window.usedPercent < 100),
      },
    ];
  });
  accounts.sort(compareAccounts);
  return {
    version: 1,
    accounts: accounts.map(({ free: _free, open: _open, ...account }) => account),
  };
}

/** A plan named Free. Trial credits on a paid plan are not a free account. */
function isFreePlan(plan: string | null): boolean {
  return /\bfree\b/i.test(plan ?? "");
}

/**
 * Windows that still have time left come first, soonest reset first.
 * A full window stays, under those, and a full window with no date goes last.
 */
function compareWindows(a: ListedWindow, b: ListedWindow): number {
  const rank = windowRank(a) - windowRank(b);
  if (rank !== 0) return rank;
  if (a.resetsAt && b.resetsAt && a.resetsAt !== b.resetsAt) return a.resetsAt < b.resetsAt ? -1 : 1;
  return 0;
}

function windowRank(window: ListedWindow): number {
  const spent = window.usedPercent >= 100;
  if (!spent && window.resetsAt) return 0;
  if (!spent) return 1;
  if (window.resetsAt) return 2;
  return 3;
}

function compareAccounts(
  a: { label: string; id: string; free: boolean; open: boolean },
  b: { label: string; id: string; free: boolean; open: boolean },
): number {
  const rank = accountRank(a) - accountRank(b);
  if (rank !== 0) return rank;
  return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
}

function accountRank(account: { free: boolean; open: boolean }): number {
  if (account.free) return 2;
  if (!account.open) return 1;
  return 0;
}

/**
 * Codex slugs follow T3's `codexPlanLabel`, shortened because the account name
 * is already "ChatGPT". `self_serve_business_prolite` is Business Premium, not
 * Business: T3 uses Business for the usage-based workspace plan.
 */
const CODEX_PLANS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro 200",
  prolite: "Pro 100",
  promax: "Pro 500",
  self_serve_business_prolite: "Business Premium",
  team: "Business",
  self_serve_business_usage_based: "Business",
  business: "Business",
  ent26: "Enterprise",
  enterprise_cbp_automation: "Enterprise",
  enterprise_cbp_usage_based: "Enterprise",
  enterprise: "Enterprise",
  edu: "Edu",
  edu_plus: "Edu",
  edu_pro: "Edu",
  unknown: "Subscription",
};

/**
 * Claude slugs follow T3's `claudeSubscriptionLabel`, which ignores case,
 * spaces, `_` and `-`. Magpie sends `pro`, `max_5x`, `max_20x` and friends;
 * T3 calls the 20x tier Ultra, not Max.
 */
const CLAUDE_PLANS: Record<string, string> = {
  free: "Free",
  pro: "Pro",
  max: "Max",
  maxplan: "Max",
  max5: "Max",
  max5x: "Max",
  max20: "Ultra",
  max20x: "Ultra",
  team: "Team",
  enterprise: "Enterprise",
  claudefreesubscription: "Free",
  claudeprosubscription: "Pro",
  claudemaxsubscription: "Max",
  claudemax5xsubscription: "Max",
  claudemax20xsubscription: "Ultra",
  claudeteamsubscription: "Team",
  claudeenterprisesubscription: "Enterprise",
};

function accountLabel(
  name: string,
  provider: string,
  plan: string | null,
  email: string | null,
  note: string | null,
): string {
  const pretty = planLabel(provider, plan);
  let label = name;
  if (pretty) {
    const planText = pretty.toLowerCase();
    const nameText = name.toLowerCase();
    // The first word of the name counts too: "Antigravity (agy TUI)" with
    // plan "Antigravity Starter Quota" reads better without the repeat.
    const head = name.split(/[\s(]+/)[0] ?? name;
    if (planText === nameText) label = name;
    else if (planText.startsWith(`${nameText} `)) label = pretty;
    else if (head.length < name.length && planText.startsWith(`${head.toLowerCase()} `))
      label = `${name} · ${pretty.slice(head.length + 1)}`;
    else label = `${name} · ${pretty}`;
  }
  if (note) label = `${label} · ${note}`;
  if (email) label = `${label} · ${email}`;
  return label;
}

/** Magpie sometimes appends the workspace after the address: `a@b.c · My Team`. */
function splitUser(user: string | null): { email: string | null; note: string | null } {
  if (!user) return { email: null, note: null };
  const parts = user.split(" · ").map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length > 1 && parts[0]?.includes("@")) {
    return { email: parts[0] ?? null, note: parts.slice(1).join(" · ") };
  }
  return { email: user, note: null };
}

function resetsOf(raw: unknown, now: number): ResetCredit[] {
  if (!raw || typeof raw !== "object") return [];
  const each = (raw as { each?: unknown }).each;
  if (!Array.isArray(each)) return [];
  const credits: ResetCredit[] = [];
  for (const item of each) {
    if (!item || typeof item !== "object") continue;
    const id = text((item as { id?: unknown }).id);
    const expiresAt = futureReset((item as { until?: unknown }).until, now);
    if (!id || !expiresAt) continue;
    credits.push({ id, expiresAt });
  }
  return credits;
}

function planLabel(provider: string, plan: string | null): string | null {
  if (!plan) return null;
  const key = plan.trim().toLowerCase();
  const kind = norm(provider);
  if (kind === "codex") return CODEX_PLANS[key] ?? humanize(plan);
  // Kiro, Devin, Grok and Antigravity already send display names such as
  // "Kiro Pro" or "Antigravity Starter Quota", so they pass through humanize.
  if (kind === "claude") return CLAUDE_PLANS[key.replace(/[\s_-]+/g, "")] ?? humanize(plan);
  return humanize(plan);
}

function humanize(plan: string): string {
  if (!/[_-]/.test(plan) && /[A-Z ]/.test(plan)) return plan;
  if (!/[_-]/.test(plan)) return plan.charAt(0).toUpperCase() + plan.slice(1);
  return plan
    .split(/[_-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function accountsOf(payload: unknown): MagpieAccount[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data.filter((item): item is MagpieAccount => !!item && typeof item === "object");
}

function windowsOf(account: MagpieAccount, now: number): { windows: ListedWindow[]; extraUsage?: ClaudeExtraUsage } {
  if (!Array.isArray(account.windows)) return { windows: [] };
  const usedIds = new Set<string>();
  const windows: ListedWindow[] = [];
  let extraUsage: ClaudeExtraUsage | undefined;
  for (const raw of account.windows) {
    if (!raw || typeof raw !== "object") continue;
    const window = raw as MagpieWindow;
    if (window.text === true || window.unlimited === true) continue;
    const name = text(window.name);
    const usedPercent = percent(window);
    const spend = claudeSpend(window, usedPercent);
    if (spend) extraUsage = spend;
    if (!name || usedPercent === null) continue;
    const id = uniqueWindowId(name, usedIds);
    const resetsAt = futureReset(window.resetsAt, now) ?? futureReset(window.runsOutAt, now);
    const model = claudeModelScope(name);
    const mapped: ListedWindow = {
      id,
      kind: spend ? "monthly" : kindOf(name, window.span),
      label: windowLabel(shownName(name), text(window.display) ?? (spend ? spendLabel(window) : null)),
      usedPercent,
      ...(model ? { model } : {}),
      ...(spend ? { spend: true } : {}),
    };
    if (resetsAt) mapped.resetsAt = resetsAt;
    windows.push(mapped);
  }
  return extraUsage ? { windows, extraUsage } : { windows };
}

function publicWindow(window: ListedWindow): HttpQuotaWindow {
  return {
    id: window.id,
    kind: window.kind,
    label: window.label,
    usedPercent: window.usedPercent,
    ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
  };
}

/** "7 days · Fable" counts that model. "7 days" and "7 days · All models" are the plan week. */
function claudeModelScope(name: string): string | null {
  const match = /^7 days · (.+)$/i.exec(name.trim());
  if (!match) return null;
  const scope = match[1]?.trim() ?? "";
  if (!scope || /^all models$/i.test(scope)) return null;
  return scope;
}

/**
 * Claude's usage-credit month, as Magpie's "Usage credits" window.
 * Amounts are what T3 divides; a bare percent is the fallback. A limit of 0
 * is the zero cap, which has no bar.
 */
function claudeSpend(window: MagpieWindow, usedPercent: number | null): ClaudeExtraUsage | null {
  const name = text(window.name)?.trim().toLowerCase() ?? "";
  if (window.extra !== true && name !== "usage credits") return null;
  const limit = finite(window.limit);
  const used = finite(window.amount);
  if (limit !== null && used !== null && limit >= 0 && used >= 0) {
    return {
      is_enabled: true,
      monthly_limit: limit,
      used_credits: used,
      utilization: limit > 0 ? Math.round(Math.min(100, (used / limit) * 100) * 100) / 100 : null,
    };
  }
  if (usedPercent === null) return null;
  return { is_enabled: true, monthly_limit: null, used_credits: null, utilization: usedPercent };
}

function spendLabel(window: MagpieWindow): string | null {
  const used = finite(window.amount);
  const limit = finite(window.limit);
  if (used === null || limit === null || limit <= 0) return null;
  const unit = text(window.unit);
  return `${countText(used)} / ${countText(limit)}${unit ? ` ${unit}` : ""}`;
}

function countText(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function percent(window: MagpieWindow): number | null {
  let value: number | null = null;
  if (typeof window.used === "number" && Number.isFinite(window.used)) value = window.used;
  else if (typeof window.remaining === "number" && Number.isFinite(window.remaining)) {
    value = 100 - window.remaining;
  } else if (
    typeof window.amount === "number" &&
    typeof window.limit === "number" &&
    Number.isFinite(window.amount) &&
    Number.isFinite(window.limit) &&
    window.limit > 0
  ) {
    value = (window.amount / window.limit) * 100;
  }
  if (value === null || !Number.isFinite(value)) return null;
  const rounded = Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
  return rounded;
}

function kindOf(name: string, span: unknown): WindowKind {
  if (typeof span === "number" && Number.isFinite(span) && span > 0) {
    if (span <= 6 * 3600) return "session";
    if (span <= 8 * 86400) return "weekly";
    if (span <= 32 * 86400) return "monthly";
    return "other";
  }
  const n = name.trim().toLowerCase();
  if (/5\s*h|session/.test(n)) return "session";
  if (/week|7\s*d/.test(n)) return "weekly";
  if (/month|30\s*d/.test(n)) return "monthly";
  return "other";
}

const WINDOW_NAMES: Record<string, string> = {
  "1 day": "Daily",
  "7 days": "Weekly",
};

function shownName(name: string): string {
  return WINDOW_NAMES[name.trim().toLowerCase()] ?? name;
}

function windowLabel(name: string, display: string | null): string {
  if (!display || name.includes(display)) return name;
  return `${name} · ${display}`;
}

/** A reset that has already passed is omitted. Current T3 accepts any string, but a past one reads as still counting down. */
function futureReset(value: unknown, now: number): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at <= now) return null;
  return value;
}

function uniqueAccountId(provider: string, account: MagpieAccount, seen: Set<string>): string {
  const basis = [provider, text(account.user) ?? "", text(account.plan) ?? "", text(account.name) ?? ""].join(
    "\0",
  );
  let id = `${slug(provider)}-${fnv(basis)}`;
  while (seen.has(id)) id = `${id}-2`;
  seen.add(id);
  return id;
}

function uniqueWindowId(name: string, seen: Set<string>): string {
  const base = slug(name);
  let id = base;
  let n = 2;
  while (seen.has(id)) id = `${base}-${n++}`;
  seen.add(id);
  return id;
}

function slug(value: string): string {
  const out = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return out || "window";
}

function fnv(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function norm(value: string): string {
  return value.trim().toLowerCase();
}
