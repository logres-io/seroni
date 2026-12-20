/**
 * The wire of the users section's operations (admin contract section 12.1): structural copies of the schemas the
 * users page reads, decoded as `wire.ts` decodes the others (an unknown field ignored, an absent one its zero value,
 * a field of the wrong type makes the answer malformed).
 */
import type { Reader } from "./wire.ts";

export interface UserView {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly active: boolean;
  readonly clientId: string;
  readonly idpType: string;
  readonly roles: readonly string[];
  readonly invitation: string;
  readonly lastLoginAt: string;
  readonly createdAt: string;
}

export function readUser(r: Reader): UserView {
  return {
    id: r.str("id"),
    email: r.str("email"),
    name: r.str("name"),
    active: r.bool("active"),
    clientId: r.str("clientId"),
    idpType: r.str("idpType"),
    roles: r.strings("roles"),
    invitation: r.str("invitation"),
    lastLoginAt: r.str("lastLoginAt"),
    createdAt: r.str("createdAt"),
  };
}

export interface InvitationView {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly clientId: string;
  readonly roles: readonly string[];
  readonly status: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export function readInvitation(r: Reader): InvitationView {
  return {
    userId: r.str("userId"),
    email: r.str("email"),
    name: r.str("name"),
    clientId: r.str("clientId"),
    roles: r.strings("roles"),
    status: r.str("status"),
    createdAt: r.str("createdAt"),
    expiresAt: r.str("expiresAt"),
  };
}

/** The answer of `inviteAdminUser`; `inviteLink` is a credential, present only when it was asked for. */
export interface InviteResultView {
  readonly id: string;
  readonly invitationSent: boolean;
  readonly inviteLink: string;
}

export function readInviteResult(r: Reader): InviteResultView {
  return { id: r.str("id"), invitationSent: r.bool("invitationSent"), inviteLink: r.str("inviteLink") };
}

/** The answer of `resendAdminInvitation`. */
export interface ResendResultView {
  readonly expiresAt: string;
  readonly inviteLink: string;
}

export function readResendResult(r: Reader): ResendResultView {
  return { expiresAt: r.str("expiresAt"), inviteLink: r.str("inviteLink") };
}

/** The body of `inviteAdminUser`. */
export interface InviteBody {
  readonly email: string;
  readonly name: string;
  readonly clientId: string;
  readonly roles: readonly string[];
  readonly sendInvitation: boolean;
  readonly returnInviteLink: boolean;
}

/** The body of `resendAdminInvitation`. */
export interface ResendBody {
  readonly returnInviteLink: boolean;
}
