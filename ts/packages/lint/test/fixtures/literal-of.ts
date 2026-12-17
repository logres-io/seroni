import { ApplicationCode, ClientId, CorrelationId, PrincipalId, Secret, type Ids } from "@seroni/core";

declare const header: string;
const NAMES = ["acme", "globex"] as const;

export const bad = [
  ClientId.of(header), // want: literal-of
  ClientId.of("not a client!"), // want: literal-of
  PrincipalId.of(`prn_${header}`), // want: literal-of
];

export const good = (ids: Ids): readonly unknown[] => [
  ClientId.of("acme"),
  ApplicationCode.of("orders"),
  NAMES.map((n) => ClientId.of(n)),
  CorrelationId.of(ids.generate()),
  Secret.of(header),
  ClientId.parse(header),
];
