/**
 * File signing and verification (file-signing contract): streaming outbound signing in {@code
 * fc-file-sig/v1} (single-file and multi-file signed ZIP bundles, detached sidecars, and HTTP
 * headers) with classical defaults ({@code EdDSA} / {@code RS256}) and opt-in post-quantum hybrid
 * ({@code ML-DSA-65}, FIPS 204), plus inbound SAP SSF / STRUST CMS (PKCS#7, RFC 5652) verification.
 */
@NullMarked
package io.logres.seroni.filesign;

import org.jspecify.annotations.NullMarked;
