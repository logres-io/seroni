import { isIP } from "node:net";
import { err, ok, type Result } from "@seroni/core";
import { ASN1_CLASS_CONTEXT, parseDerChildren, parseDerSingle, type DerElement } from "./asn1.ts";

// RFC 5280 section 4.2.1.10, with the readings of Go's crypto/x509: a DNS or URI constraint that
// starts with a period matches subdomains only, a wildcard name is excluded when an excluded name
// is one of the names it stands for, and names of a constrained chain must be well formed.

const NAME_EMAIL = 1;
const NAME_DNS = 2;
const NAME_URI = 6;
const NAME_IP = 7;

/** Comparisons allowed for one signature; both lists are the sender's, and they multiply. */
export const MAX_NAME_COMPARISONS = 250_000;

/** The names of a certificate's subject alternative name extension that a constraint can limit. */
export interface SubjectNames {
  readonly dns: readonly string[];
  readonly emails: readonly string[];
  readonly uris: readonly string[];
  readonly ips: readonly Uint8Array[];
}

interface IpRange {
  readonly address: Uint8Array;
  readonly mask: Uint8Array;
}

interface Subtrees {
  readonly dns: readonly string[];
  readonly emails: readonly string[];
  readonly uris: readonly string[];
  readonly ips: readonly IpRange[];
}

export interface NameConstraints {
  readonly permitted: Subtrees;
  readonly excluded: Subtrees;
}

interface Mailbox {
  readonly local: string;
  readonly domain: string;
}

function ia5(bytes: Uint8Array): string | undefined {
  return bytes.every((b) => b < 0x80) ? Buffer.from(bytes).toString("latin1") : undefined;
}

function isIpv4Mapped(ip: Uint8Array): boolean {
  return ip.byteLength === 16 && ip.subarray(0, 10).every((b) => b === 0) && ip[10] === 0xff && ip[11] === 0xff;
}

/** Reads a subjectAltName value. `evaluated` is false when it holds no name of a known kind. */
export function parseSubjectNames(
  der: Uint8Array,
): Result<{ readonly names: SubjectNames; readonly evaluated: boolean }, string> {
  const seq = parseDerSingle(der);
  const elements = seq.ok ? parseDerChildren(seq.value.valueBytes) : seq;
  if (!elements.ok) return err("invalid subject alternative names");
  const dns: string[] = [];
  const emails: string[] = [];
  const uris: string[] = [];
  const ips: Uint8Array[] = [];
  for (const e of elements.value) {
    if (e.tagClass !== ASN1_CLASS_CONTEXT) return err("invalid subject alternative names");
    if (e.tagNumber === NAME_IP) {
      const size = e.valueBytes.byteLength;
      if ((size !== 4 && size !== 16) || isIpv4Mapped(e.valueBytes)) {
        return err("invalid IP address in the subject alternative names");
      }
      ips.push(e.valueBytes);
      continue;
    }
    const list = e.tagNumber === NAME_DNS ? dns : e.tagNumber === NAME_EMAIL ? emails : e.tagNumber === NAME_URI ? uris : undefined;
    if (list === undefined) continue;
    const text = ia5(e.valueBytes);
    if (text === undefined) return err("a subject alternative name is not ASCII");
    list.push(text);
  }
  return ok({
    names: { dns, emails, uris, ips },
    evaluated: dns.length + emails.length + uris.length + ips.length > 0,
  });
}

/** Reads a nameConstraints value. `evaluated` is false when it limits a kind that is not checked. */
export function parseNameConstraints(
  der: Uint8Array,
): Result<{ readonly constraints: NameConstraints; readonly evaluated: boolean }, string> {
  const seq = parseDerSingle(der);
  const fields = seq.ok ? parseDerChildren(seq.value.valueBytes) : seq;
  if (!fields.ok) return err("invalid name constraints");
  const found: (DerElement | undefined)[] = [undefined, undefined];
  let last = -1;
  for (const f of fields.value) {
    if (f.tagClass !== ASN1_CLASS_CONTEXT || !f.constructed || f.tagNumber > 1 || f.tagNumber <= last) {
      return err("invalid name constraints");
    }
    last = f.tagNumber;
    found[f.tagNumber] = f;
  }
  if (!found.some((f) => f !== undefined && f.valueBytes.byteLength > 0)) {
    return err("empty name constraints");
  }
  const permitted = parseSubtrees(found[0]);
  if (!permitted.ok) return permitted;
  const excluded = parseSubtrees(found[1]);
  if (!excluded.ok) return excluded;
  return ok({
    constraints: { permitted: permitted.value.subtrees, excluded: excluded.value.subtrees },
    evaluated: permitted.value.evaluated && excluded.value.evaluated,
  });
}

function parseSubtrees(
  field: DerElement | undefined,
): Result<{ readonly subtrees: Subtrees; readonly evaluated: boolean }, string> {
  const dns: string[] = [];
  const emails: string[] = [];
  const uris: string[] = [];
  const ips: IpRange[] = [];
  let evaluated = true;
  const subtrees = field === undefined ? ok([]) : parseDerChildren(field.valueBytes);
  if (!subtrees.ok) return err("invalid name constraints");
  for (const subtree of subtrees.value) {
    const parts = parseDerChildren(subtree.valueBytes);
    const base = parts.ok ? parts.value[0] : undefined;
    if (base === undefined) return err("invalid name constraints");
    if (base.tagClass !== ASN1_CLASS_CONTEXT) {
      evaluated = false;
      continue;
    }
    switch (base.tagNumber) {
      case NAME_IP: {
        const half = base.valueBytes.byteLength / 2;
        const address = base.valueBytes.subarray(0, half);
        const mask = base.valueBytes.subarray(half);
        if ((half !== 4 && half !== 16) || !isIpMask(mask) || isIpv4Mapped(address)) {
          return err("invalid IP address name constraint");
        }
        ips.push({ address, mask });
        break;
      }
      case NAME_DNS:
      case NAME_URI: {
        const domain = ia5(base.valueBytes);
        if (domain === undefined || !isDomain(domain, true)) return err("invalid domain name constraint");
        if (base.tagNumber === NAME_URI && isIP(domain) !== 0) return err("invalid URI name constraint");
        (base.tagNumber === NAME_DNS ? dns : uris).push(domain);
        break;
      }
      case NAME_EMAIL: {
        const email = ia5(base.valueBytes);
        if (
          email === undefined ||
          (email.includes("@") ? parseMailbox(email) === undefined : !isDomain(email, true))
        ) {
          return err("invalid email name constraint");
        }
        emails.push(email);
        break;
      }
      default:
        evaluated = false;
    }
  }
  return ok({ subtrees: { dns, emails, uris, ips }, evaluated });
}

function isIpMask(mask: Uint8Array): boolean {
  const bits = Array.from(mask, (b) => b.toString(2).padStart(8, "0")).join("");
  return /^1*0*$/.test(bits);
}

function isDomain(name: string, constraint: boolean): boolean {
  if (name === "") return true;
  const labels = constraint && name.startsWith(".") ? name.slice(1) : name;
  return /^[!-~]+$/.test(labels) && !labels.split(".").includes("");
}

/** Checks the names of the certificates below a constrained one, against one budget of work. */
export class NameChecker {
  #comparisons = 0;

  /** Why `names` may not stand below a certificate with these constraints, or undefined. */
  violation(constraints: NameConstraints, names: SubjectNames): string | undefined {
    const { permitted, excluded } = constraints;
    for (const ip of names.ips) {
      if (!this.#allows(permitted.ips, excluded.ips, (range) => inRange(range, ip))) return "IP address";
    }
    for (const name of names.dns) {
      if (!isDomain(name, false) || !this.#allowsDomain(permitted.dns, excluded.dns, name)) return "DNS name";
    }
    for (const uri of names.uris) {
      const host = uriHost(uri);
      if (host === undefined || !this.#allowsDomain(permitted.uris, excluded.uris, host)) return "URI";
    }
    for (const email of names.emails) {
      const mailbox = parseMailbox(email);
      if (
        mailbox === undefined ||
        !this.#allows(permitted.emails, excluded.emails, (c, isExcluded) => mailboxMatches(c, mailbox, isExcluded))
      ) {
        return "email address";
      }
    }
    return undefined;
  }

  #allowsDomain(permitted: readonly string[], excluded: readonly string[], name: string): boolean {
    return this.#allows(permitted, excluded, (c, isExcluded) => domainMatches(c, name, isExcluded));
  }

  #allows<C>(
    permitted: readonly C[],
    excluded: readonly C[],
    matches: (constraint: C, isExcluded: boolean) => boolean,
  ): boolean {
    this.#comparisons += permitted.length + excluded.length;
    if (this.#comparisons > MAX_NAME_COMPARISONS) return false;
    if (permitted.length > 0 && !permitted.some((c) => matches(c, false))) return false;
    return !excluded.some((c) => matches(c, true));
  }
}

function inRange({ address, mask }: IpRange, ip: Uint8Array): boolean {
  return ip.byteLength === address.byteLength && ip.every((b, i) => (b & mask[i]!) === (address[i]! & mask[i]!));
}

function domainMatches(constraint: string, name: string, isExcluded: boolean): boolean {
  if (constraint === "") return true;
  const limit = constraint.toLowerCase();
  const domain = name.toLowerCase();
  if (domain === limit || domain.endsWith(limit.startsWith(".") ? limit : `.${limit}`)) return true;
  if (!isExcluded || !domain.startsWith("*")) return false;
  const dot = limit.indexOf(".");
  return dot >= 0 && domain.indexOf(".") >= 0 && limit.slice(dot) === domain.slice(domain.indexOf("."));
}

function mailboxMatches(constraint: string, mailbox: Mailbox, isExcluded: boolean): boolean {
  if (!constraint.includes("@")) return domainMatches(constraint, mailbox.domain, isExcluded);
  const limit = parseMailbox(constraint);
  return limit !== undefined && limit.local === mailbox.local && limit.domain === mailbox.domain;
}

/** The host a constraint is compared with; none for a URI without one, or with an IP address. */
function uriHost(uri: string): string | undefined {
  const host = /^(?:[a-z][a-z0-9+.-]*:)?\/\/(?:[^/?#@]*@)?([^/?#@:%[\]\\]+)(?::\d*)?(?:[/?#].*)?$/i.exec(uri)?.[1];
  if (host === undefined || isIP(host) !== 0 || !isDomain(host, false)) return undefined;
  return host.toLowerCase();
}

/** A mailbox of RFC 2821; the local part without its quotes, the domain in lower case. */
function parseMailbox(text: string): Mailbox | undefined {
  const quoted = /^"((?:[\x01-\x08\x0b\x0c\x0e-\x21\x23-\x5b\x5d-\x7f]|\\[\x01-\x09\x0b\x0c\x0e-\x7f])*)"@([^@]*)$/.exec(text);
  const plain = quoted ?? /^((?:[0-9A-Za-z!#$%&'*+\-/=?^_`{|}~.]|\\[^])+)@([^@]*)$/.exec(text);
  if (plain === null) return undefined;
  const local = plain[1]!.replace(/\\([^])/g, "$1");
  if (quoted === null && /^\.|\.$|\.\./.test(local)) return undefined;
  const domain = plain[2]!;
  return isDomain(domain, false) ? { local, domain: domain.toLowerCase() } : undefined;
}
