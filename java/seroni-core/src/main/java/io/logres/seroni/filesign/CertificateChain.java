package io.logres.seroni.filesign;

import io.logres.seroni.filesign.CmsVerifier.DerNode;
import java.security.GeneralSecurityException;
import java.security.cert.CertificateEncodingException;
import java.security.cert.CertificateExpiredException;
import java.security.cert.CertificateNotYetValidException;
import java.security.cert.X509Certificate;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.Deque;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * From a signer's certificate to one that the caller trusts (RFC 5280 §6.1), with the rules of the
 * other languages. The JDK's {@code PKIX} validator takes a trust anchor as a name and a key: it
 * does not see that a root is no authority, is expired or limits the length of the path, and it
 * accepts certificates that are signed with SHA-1.
 */
final class CertificateChain {

  /**
   * Certificates can name each other as issuers in a circle, so the search ends after this many
   * signatures.
   */
  private static final int MAX_CHECKS = 100;

  private static final int MAX_BETWEEN = 10;
  private static final int KEY_CERT_SIGN = 5;

  private static final String OID_BASIC_CONSTRAINTS = "2.5.29.19";
  private static final String OID_RSASSA_PSS = "1.2.840.113549.1.1.10";

  private static final Set<String> SHA2 =
      Set.of(
          "2.16.840.1.101.3.4.2.1", "2.16.840.1.101.3.4.2.2", "2.16.840.1.101.3.4.2.3");

  /** RSA and ECDSA with SHA-256, SHA-384 and SHA-512, and Ed25519. */
  private static final Set<String> STRONG =
      Set.of(
          "1.2.840.113549.1.1.11",
          "1.2.840.113549.1.1.12",
          "1.2.840.113549.1.1.13",
          "1.2.840.10045.4.3.2",
          "1.2.840.10045.4.3.3",
          "1.2.840.10045.4.3.4",
          "1.3.101.112");

  /** Those that are checked here, and those that change nothing about the answer. */
  private static final Set<String> UNDERSTOOD =
      Set.of(
          "2.5.29.15", // key usage
          "2.5.29.17", // subject alternative names
          OID_BASIC_CONSTRAINTS,
          "2.5.29.30", // name constraints
          "2.5.29.31", // where to ask for revocations
          "2.5.29.32", // policies
          "2.5.29.33",
          "2.5.29.35", // the issuer's key
          "2.5.29.36",
          "2.5.29.37", // further uses
          "2.5.29.54");

  /** A certificate with the parts that the JDK does not read as the other languages do. */
  private record Read(
      X509Certificate x509,
      CertificateNames.@Nullable Names names,
      CertificateNames.@Nullable Limits limits,
      boolean unknownCritical) {}

  private final List<Read> roots;
  private final List<Read> between;
  private final Date when;
  private final CertificateNames checker = new CertificateNames();
  private int checks;
  private boolean sawExpired;

  private CertificateChain(List<Read> roots, List<Read> between, Date when) {
    this.roots = roots;
    this.between = between;
    this.when = when;
  }

  /** Refuses a certificate whose names or limits are malformed. */
  static void check(X509Certificate cert) {
    read(cert);
  }

  /** Refuses a signer that no root vouches for. */
  static void verify(
      X509Certificate signer, List<X509Certificate> roots, List<X509Certificate> sent, Date when) {
    Read leaf = read(signer);
    if (leaf.unknownCritical()) {
      throw refuse(
          FileSignException.REASON_UNTRUSTED_SIGNER,
          "signer certificate has a critical extension that is not understood");
    }
    if (!isValid(signer, when)) {
      throw refuse(FileSignException.REASON_CERT_EXPIRED, "signer certificate expired");
    }
    if (roots.contains(signer)) {
      return;
    }
    Set<X509Certificate> between = new LinkedHashSet<>(sent);
    between.remove(signer);
    CertificateChain chain =
        new CertificateChain(
            roots.stream().map(CertificateChain::read).toList(),
            between.stream().map(CertificateChain::read).toList(),
            when);
    if (chain.climb(leaf, leaf, new ArrayDeque<>())) {
      return;
    }
    if (chain.checks > MAX_CHECKS) {
      throw refuse(
          FileSignException.REASON_UNTRUSTED_SIGNER,
          "more than " + MAX_CHECKS + " signature checks to find a chain");
    }
    if (chain.sawExpired) {
      throw refuse(
          FileSignException.REASON_CERT_EXPIRED,
          "a certificate between the signer and a root is expired");
    }
    throw refuse(
        FileSignException.REASON_UNTRUSTED_SIGNER, "no root vouches for the signer certificate");
  }

  /** {@code path} are the certificates from the signer, without it, up to {@code current}. */
  private boolean climb(Read signer, Read current, Deque<Read> path) {
    for (Read root : roots) {
      if (mayIssue(signer, current, root, true, path)) {
        return true;
      }
    }
    if (path.size() >= MAX_BETWEEN) {
      return false;
    }
    for (Read next : between) {
      if (checks > MAX_CHECKS) {
        return false;
      }
      if (path.contains(next) || !mayIssue(signer, current, next, false, path)) {
        continue;
      }
      path.addLast(next);
      if (climb(signer, next, path)) {
        return true;
      }
      path.removeLast();
    }
    return false;
  }

  private boolean mayIssue(Read signer, Read current, Read issuer, boolean root, Deque<Read> path) {
    X509Certificate cert = issuer.x509();
    if (!Arrays.equals(
        current.x509().getIssuerX500Principal().getEncoded(),
        cert.getSubjectX500Principal().getEncoded())) {
      return false;
    }
    checks++;
    if (checks > MAX_CHECKS || issuer.unknownCritical()) {
      return false;
    }
    int maxPath = cert.getBasicConstraints();
    if (maxPath < 0) {
      // Version 1 certificates have no extensions to say it with: old internal authorities are such.
      boolean silent = cert.getExtensionValue(OID_BASIC_CONSTRAINTS) == null;
      if (!root || !silent || cert.getVersion() == 3) {
        return false;
      }
    } else if (path.size() > maxPath) {
      return false;
    }
    boolean[] usage = cert.getKeyUsage();
    if (usage != null && !usage[KEY_CERT_SIGN]) {
      return false;
    }
    if (issuer.limits() != null) {
      List<Read> below = new ArrayList<>(path);
      below.add(signer);
      for (Read b : below) {
        if (b.names() != null && checker.violation(issuer.limits(), b.names()) != null) {
          return false;
        }
      }
    }
    if (!isStronglySigned(current.x509())) {
      return false;
    }
    try {
      current.x509().verify(cert.getPublicKey());
    } catch (GeneralSecurityException | RuntimeException e) {
      return false;
    }
    if (!isValid(cert, when)) {
      sawExpired = true;
      return false;
    }
    return true;
  }

  private static boolean isStronglySigned(X509Certificate cert) {
    if (!OID_RSASSA_PSS.equals(cert.getSigAlgOID())) {
      return STRONG.contains(cert.getSigAlgOID());
    }
    byte[] params = cert.getSigAlgParams();
    if (params == null) {
      return false;
    }
    try {
      // Without a hash in [0] it is SHA-1.
      for (DerNode field : CmsVerifier.parseDer(params).children()) {
        if (field.tag == 0xa0) {
          DerNode hash = field.children().getFirst().children().getFirst();
          return SHA2.contains(CmsVerifier.readOid(hash));
        }
      }
      return false;
    } catch (FileSignException | java.util.NoSuchElementException e) {
      return false;
    }
  }

  private static boolean isValid(X509Certificate cert, Date when) {
    try {
      cert.checkValidity(when);
      return true;
    } catch (CertificateExpiredException | CertificateNotYetValidException e) {
      return false;
    }
  }

  private static Read read(X509Certificate cert) {
    try {
      // The JDK reads some parts only when they are asked for.
      cert.getEncoded();
      Set<String> critical = cert.getCriticalExtensionOIDs();
      Set<String> marked = critical == null ? Set.of() : critical;
      CertificateNames.Names names = CertificateNames.names(cert);
      CertificateNames.Limits limits = CertificateNames.limits(cert);
      boolean unknown =
          !UNDERSTOOD.containsAll(marked)
              || (names != null && !names.evaluated() && marked.contains("2.5.29.17"))
              || (limits != null && !limits.evaluated() && marked.contains("2.5.29.30"));
      return new Read(cert, names, limits, unknown);
    } catch (CertificateEncodingException e) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "a certificate cannot be read", e);
    }
  }

  private static FileSignException refuse(String reason, String why) {
    return new FileSignException(reason, why);
  }
}
