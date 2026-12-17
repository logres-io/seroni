import { readFile } from "node:fs/promises";
import path from "node:path";
import { err, ok, type EnvironmentPort, type Result } from "@seroni/core";

export type AwsProfile = ReadonlyMap<string, string>;

/** The profiles of `~/.aws/config` and `~/.aws/credentials`, merged as the AWS SDK for Go merges them. */
export interface AwsProfiles {
  readonly selected: AwsProfile;
  readonly name: string;
  /** The profile, or why it cannot be used. */
  get(name: string): Result<AwsProfile, string>;
  /** `endpoint_url` of a service in the `[services x]` section that the selected profile names. */
  serviceEndpoint(service: string): string | undefined;
}

function unquote(value: string): string {
  return /^(".*"|'.*')$/.test(value) && value.length >= 2 ? value.slice(1, -1) : value;
}

function subKey(key: string, name: string): string {
  return `${key}\n${name}`; // no line holds both, so it cannot meet a key of the file
}

function parseIni(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let section: Map<string, string> | undefined;
  let lastKey = "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[")) {
      const header = /^\[([^\]]*)\]/.exec(trimmed);
      const name = (header?.[1] ?? "").trim().replace(/[ \t]+/, " ");
      section = sections.get(name) ?? new Map<string, string>();
      sections.set(name, section);
      lastKey = "";
      continue;
    }
    if (section === undefined) continue;
    const property = /^([^=:]+)[=:](.*)$/.exec(trimmed.replace(/[ \t][#;].*$/, ""));
    if (property === null) continue;
    const key = property[1]!.trim().toLowerCase();
    const value = unquote(property[2]!.trim());
    // Indented lines under a key without a value are that key's own settings ("s3 =").
    if (/^[ \t]/.test(line) && lastKey !== "" && section.get(lastKey) === "") {
      section.set(subKey(lastKey, key), value);
      continue;
    }
    lastKey = key;
    section.set(key, value);
  }
  return sections;
}

async function readIni(file: string | undefined): Promise<Map<string, Map<string, string>>> {
  if (file === undefined) return new Map();
  try {
    return parseIni(await readFile(file, "utf8"));
  } catch {
    return new Map(); // a file that cannot be read counts as missing, as in the SDK
  }
}

/** Reads the profile that `AWS_PROFILE` names, or `default`. Only a named one must exist. */
export async function loadAwsProfiles(env: EnvironmentPort): Promise<Result<AwsProfiles, string>> {
  const home = env.get("HOME") || env.get("USERPROFILE");
  const file = (variable: string, name: string): string | undefined =>
    env.get(variable) || (home ? path.join(home, ".aws", name) : undefined);
  const [config, credentials] = await Promise.all([
    readIni(file("AWS_CONFIG_FILE", "config")),
    readIni(file("AWS_SHARED_CREDENTIALS_FILE", "credentials")),
  ]);

  const profiles = new Map<string, Map<string, string>>();
  // A key without its secret is a mistake in the file, and not half of the other file's pair.
  const partial = new Set<string>();
  const note = (name: string, values: ReadonlyMap<string, string>): void => {
    if (values.has("aws_access_key_id") !== values.has("aws_secret_access_key")) partial.add(name);
  };
  for (const [section, values] of config) {
    if (section === "default" && !config.has("profile default")) profiles.set("default", values);
    if (section.startsWith("profile ")) profiles.set(section.slice("profile ".length), values);
  }
  for (const [name, values] of profiles) note(name, values);
  for (const [section, values] of credentials) {
    if (section.startsWith("profile ")) continue;
    note(section, values);
    const merged = new Map([...(profiles.get(section) ?? []), ...values]);
    if (values.has("aws_access_key_id") && !values.has("aws_session_token")) {
      merged.delete("aws_session_token");
    }
    profiles.set(section, merged);
  }

  const named = env.get("AWS_PROFILE") || env.get("AWS_DEFAULT_PROFILE");
  const name = named || "default";
  const get = (n: string): Result<AwsProfile, string> => {
    const profile = profiles.get(n);
    if (profile === undefined) return err(`failed to get shared config profile, ${n}`);
    return partial.has(n) ? err(`partial credentials found for profile ${n}`) : ok(profile);
  };
  const selected = !named && !profiles.has(name) ? ok<AwsProfile>(new Map()) : get(name);
  if (!selected.ok) return selected;
  const services = config.get(`services ${selected.value.get("services") ?? ""}`);
  const serviceEndpoint = (service: string): string | undefined =>
    services?.get(subKey(service, "endpoint_url")) || undefined;
  return ok({ selected: selected.value, name, get, serviceEndpoint });
}
