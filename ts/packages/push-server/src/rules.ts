import { hasPermission, permission, type Context, type Permission } from "@seroni/core";
import { MAX_TOPIC_LENGTH, isApplication, isSegment } from "./topics.ts";

const PLACEHOLDER_RE = /^\{[a-z][A-Za-z0-9]*\}$/;

export function isPlaceholder(s: string): boolean {
  return PLACEHOLDER_RE.test(s);
}

/** A topic pattern (push contract 6.3): a literal application, then literal or `{name}` segments. */
export interface Pattern {
  readonly text: string;
  /** A placeholder keeps its braces. */
  readonly segs: readonly string[];
}

/** Checks a pattern; a string is the reason it was refused. */
export function parsePattern(text: string): Pattern | string {
  if (text.length > MAX_TOPIC_LENGTH) return `a topic pattern is at most ${MAX_TOPIC_LENGTH} characters`;
  const segs = text.split(":");
  if (segs.length < 2 || !isApplication(segs[0] ?? "")) {
    return `a topic pattern is {application}:{segment}(:{segment})* with a literal application: '${text}'`;
  }
  for (const s of segs.slice(1)) {
    if (!isSegment(s) && !isPlaceholder(s)) {
      return `a pattern segment is [0-9A-Za-z_.-]+ or {name}: '${text}'`;
    }
  }
  return { text, segs };
}

export function patternApplication(p: Pattern): string {
  return p.segs[0] ?? "";
}

/**
 * Who may subscribe to the topics of a pattern without a ticket (push contract 6.3). A rule is data:
 * the application declares it, `Pushes.gatewaySync` sends it to the Logres push gateway, and the
 * gateway applies it to a subscribe (contract section 18). Make one with {@link pushRule} or
 * {@link publicPushRule}.
 */
export interface Rule {
  readonly pattern: string;
  readonly requires: readonly string[];
  readonly public: boolean;
}

export interface RuleOptions {
  /** Permissions the subscriber's Context must hold; all are needed. */
  readonly requires?: readonly string[];
}

function makeRule(pat: Pattern, requires: readonly Permission[], isPublic: boolean): Rule {
  return Object.freeze({ pattern: pat.text, requires: requires.map(String), public: isPublic });
}

/**
 * A rule on `pattern`, as the gateway applies it: `{principal}` must equal the subscriber's principal,
 * `{client}` its client, any other `{name}` matches one segment, and every `requires` permission must
 * be held. A rule with
 * neither `{principal}` nor `requires` is refused (the string): declare a deliberately open topic
 * with {@link publicPushRule}.
 */
export function pushRule(pattern: string, opts: RuleOptions = {}): Rule | string {
  const pat = parsePattern(pattern);
  if (typeof pat === "string") return pat;
  const perms: Permission[] = [];
  for (const p of opts.requires ?? []) {
    try {
      perms.push(permission(p));
    } catch (e: unknown) {
      return `push rule ${pattern}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (perms.length === 0 && !pat.segs.includes("{principal}")) {
    return `push rule ${pattern}: a push rule needs a {principal} placeholder or requires; declare a deliberately open topic with a public rule`;
  }
  return makeRule(pat, perms, false);
}

/** A deliberately open rule: anyone may subscribe, with or without credentials. */
export function publicPushRule(pattern: string): Rule | string {
  const pat = parsePattern(pattern);
  if (typeof pat === "string") return pat;
  return makeRule(pat, [], true);
}

/**
 * Whether `rule` lets `ctx` read the concrete `topic` (push contract 6.3, as the `rules` cases of
 * `conformance/push/topics.json` fix); `undefined` is a caller without credentials. The gateway
 * applies the same rules to a subscribe; the service applies them before it signs a ticket
 * (`Pushes.checkedTicket`, contract 6.4a).
 */
export function ruleAllows(rule: Rule, ctx: Context | undefined, topic: string): boolean {
  const pat = parsePattern(rule.pattern);
  if (typeof pat === "string") return false;
  if (ctx === undefined && !rule.public) return false;
  const segs = topic.split(":");
  if (segs.length !== pat.segs.length) return false;
  for (let i = 0; i < pat.segs.length; i++) {
    const want = pat.segs[i] as string;
    const got = segs[i] as string;
    if (want === "{principal}") {
      if (ctx?.principal === undefined || ctx.principal.id !== got) return false;
    } else if (want === "{client}") {
      if (ctx === undefined || ctx.client !== got) return false;
    } else if (!isPlaceholder(want) && want !== got) {
      return false;
    }
  }
  if (rule.requires.length > 0) {
    if (ctx === undefined) return false;
    for (const p of rule.requires) if (!hasPermission(ctx, permission(p))) return false;
  }
  return true;
}

/** Whether at least one of `rules` lets `ctx` read the concrete `topic`. */
export function anyRuleAllows(rules: readonly Rule[], ctx: Context | undefined, topic: string): boolean {
  return rules.some((r) => ruleAllows(r, ctx, topic));
}
