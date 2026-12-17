import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { isIPv4 } from "node:net";

/** A certificate and its private key, both PEM. */
export interface TestCertificate {
  readonly certificate: string;
  readonly privateKey: string;
}

export interface TestAuthority {
  /** The authority's own certificate: what a client is given to trust. */
  readonly ca: string;
  /** A certificate for these host names and IPv4 addresses, for a server or a client. */
  issue(...hosts: readonly string[]): TestCertificate;
}

// Just enough DER to write a certificate: Node can read one, but not make one.
function der(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const seq = (...parts: readonly Uint8Array[]): Buffer => der(0x30, ...parts);
const hex = (tag: number, value: string): Buffer => der(tag, Buffer.from(value, "hex"));
const text = (tag: number, value: string): Buffer => der(tag, Buffer.from(value, "latin1"));

const ECDSA_SHA256 = seq(hex(0x06, "2a8648ce3d040302"));
const COMMON_NAME = hex(0x06, "550403");
const TRUE = hex(0x01, "ff");
/** Fixed, so that no test depends on the day it runs. */
const VALIDITY = seq(text(0x17, "000101000000Z"), text(0x17, "491231235959Z"));

const name = (common: string): Buffer => seq(der(0x31, seq(COMMON_NAME, text(0x0c, common))));

function certificate(issuer: string, issuerKey: KeyObject, subject: string, key: KeyObject, extension: Buffer): string {
  const body = seq(
    der(0xa0, hex(0x02, "02")),
    der(0x02, Buffer.from([1]), randomBytes(8)),
    ECDSA_SHA256,
    name(issuer),
    VALIDITY,
    name(subject),
    key.export({ type: "spki", format: "der" }),
    der(0xa3, seq(extension)),
  );
  const whole = seq(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign("sha256", body, issuerKey)));
  return `-----BEGIN CERTIFICATE-----\n${whole.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`;
}

/** A certificate authority for one test, whose key is made now and kept nowhere. */
export function createTestAuthority(commonName = "seroni test authority"): TestAuthority {
  const own = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const basicConstraints = seq(hex(0x06, "551d13"), TRUE, der(0x04, seq(TRUE)));
  return {
    ca: certificate(commonName, own.privateKey, commonName, own.publicKey, basicConstraints),
    issue(...hosts) {
      const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const names = hosts.map((h) => (isIPv4(h) ? der(0x87, Buffer.from(h.split(".").map(Number))) : text(0x82, h)));
      const altNames = seq(hex(0x06, "551d11"), der(0x04, seq(...names)));
      return {
        certificate: certificate(commonName, own.privateKey, hosts[0] ?? "nobody", publicKey, altNames),
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      };
    },
  };
}
