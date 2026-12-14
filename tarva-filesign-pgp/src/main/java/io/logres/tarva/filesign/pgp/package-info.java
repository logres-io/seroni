/**
 * Optional OpenPGP (RFC 4880 / 9580) file signature verification module (file-signing contract
 * section 6), isolated from {@code tarva-core} so applications that do not verify OpenPGP files
 * do not pull in BouncyCastle.
 */
@NullMarked
package io.logres.tarva.filesign.pgp;

import org.jspecify.annotations.NullMarked;
