package io.logres.seroni.filesign.pgp;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import org.bouncycastle.bcpg.HashAlgorithmTags;
import org.bouncycastle.bcpg.PublicKeyAlgorithmTags;
import org.bouncycastle.bcpg.SignatureSubpacketTags;
import org.bouncycastle.bcpg.sig.Exportable;
import org.bouncycastle.bcpg.sig.IssuerFingerprint;
import org.bouncycastle.bcpg.sig.KeyFlags;
import org.bouncycastle.bcpg.sig.NotationData;
import org.bouncycastle.bcpg.sig.RevocationReason;
import org.bouncycastle.bcpg.sig.RevocationReasonTags;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.bouncycastle.openpgp.PGPException;
import org.bouncycastle.openpgp.PGPPublicKey;
import org.bouncycastle.openpgp.PGPPublicKeyRing;
import org.bouncycastle.openpgp.PGPPublicKeyRingCollection;
import org.bouncycastle.openpgp.PGPSignature;
import org.bouncycastle.openpgp.PGPSignatureList;
import org.bouncycastle.openpgp.PGPSignatureSubpacketVector;
import org.bouncycastle.openpgp.operator.jcajce.JcaPGPContentVerifierBuilderProvider;
import org.jspecify.annotations.Nullable;

/**
 * Which keys of a ring may sign files, and until when. Bouncy Castle reads the packets and does the
 * arithmetic but decides none of this: a ring from it holds whatever anybody added to a public key.
 */
final class PgpKeys {

  private static final BouncyCastleProvider BC = new BouncyCastleProvider();
  private static final int MIN_RSA_BITS = 2048;

  /** Critical subpackets that change nothing here, or that this class obeys. */
  private static final Set<Integer> UNDERSTOOD =
      Set.of(2, 3, 4, 5, 6, 9, 11, 16, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 32, 33, 35, 39);

  private PgpKeys() {}

  /**
   * @param about what the primary key says about itself; null when its algorithm is not accepted,
   *     so that nothing it signed can be checked
   */
  record Holder(
      PGPPublicKey primary,
      List<String> names,
      @Nullable PGPSignature about,
      List<PGPSignature> revocations,
      List<Subkey> subkeys) {}

  record Subkey(
      PGPPublicKey key,
      PGPSignature binding,
      @Nullable PGPSignature cross,
      List<PGPSignature> revocations) {}

  /** The key that a signature names, when it may sign files. */
  record Signer(Holder holder, @Nullable Subkey subkey) {
    PGPPublicKey key() {
      return subkey == null ? holder.primary() : subkey.key();
    }

    boolean usable() {
      return holder.about() != null && isUsable(key());
    }
  }

  /** A key that has something in it which its owner did not sign is left out as a whole. */
  static List<Holder> holders(PGPPublicKeyRingCollection rings) {
    List<Holder> out = new ArrayList<>();
    for (PGPPublicKeyRing ring : rings) {
      try {
        out.add(holder(ring));
      } catch (PGPException | RuntimeException e) {
        // Anybody can add to a public key: such a key must not make the others useless.
        continue;
      }
    }
    return out;
  }

  static @Nullable Signer signer(List<Holder> holders, PGPSignature signature) {
    for (Holder h : holders) {
      if (isBy(signature, h.primary()) && (h.about() == null || maySign(h.about()))) {
        return new Signer(h, null);
      }
      for (Subkey s : h.subkeys()) {
        if (isBy(signature, s.key()) && maySign(s.binding())) {
          return new Signer(h, s);
        }
      }
    }
    return null;
  }

  /** Why a right signature does not count at {@code now}; null when it does. */
  static @Nullable String objection(Signer signer, PGPSignature signature, Instant now) {
    Holder h = signer.holder();
    PGPSignature about = h.about();
    if (about == null) {
      return "the key is of a kind that is not accepted";
    }
    List<PGPSignature> all = new ArrayList<>(List.of(signature, about));
    Subkey sub = signer.subkey();
    if (sub != null) {
      all.add(sub.binding());
      if (sub.cross() != null) {
        all.add(sub.cross());
      }
      if (isRevoked(sub.revocations(), now)) {
        return "the signing subkey is revoked";
      }
      if (isKeyOver(sub.key(), sub.binding(), now)) {
        return "the signing subkey is expired or not valid yet";
      }
    }
    if (isRevoked(h.revocations(), now)) {
      return "the key is revoked";
    }
    if (isKeyOver(h.primary(), about, now)) {
      return "the key is expired or not valid yet";
    }
    for (PGPSignature s : all) {
      for (NotationData n : s.getHashedSubPackets().getNotationDataOccurrences()) {
        if (n.isCritical()) {
          return "a signature has a critical notation that is not known here";
        }
      }
      if (isOver(s, now)) {
        return "a signature is expired or not valid yet";
      }
    }
    return null;
  }

  static PGPSignature started(PGPSignature signature, PGPPublicKey key) throws PGPException {
    signature.init(new JcaPGPContentVerifierBuilderProvider().setProvider(BC), key);
    return signature;
  }

  /** Whether everything critical that a signature says is understood, and it is meant for others. */
  static boolean isReadable(PGPSignature signature) {
    PGPSignatureSubpacketVector hashed = signature.getHashedSubPackets();
    if (hashed == null) {
      return false; // version 3
    }
    for (int tag : hashed.getCriticalTags()) {
      if (!UNDERSTOOD.contains(tag)) {
        return false;
      }
    }
    Exportable exportable = hashed.getExportable();
    return exportable == null || exportable.isExportable();
  }

  private static Holder holder(PGPPublicKeyRing ring) throws PGPException {
    PGPPublicKey primary = ring.getPublicKey();
    if (!isUsable(primary)) {
      List<String> names = new ArrayList<>();
      primary.getRawUserIDs().forEachRemaining(id -> names.add(text(id)));
      return new Holder(primary, names, null, List.of(), List.of());
    }
    List<PGPSignature> revocations = new ArrayList<>();
    PGPSignature direct = null;
    for (PGPSignature s : readable(primary.getKeySignatures())) {
      if (s.getSignatureType() == PGPSignature.KEY_REVOCATION) {
        require(started(s, primary).verifyCertification(primary), "a revocation");
        revocations.add(s);
      } else if (s.getSignatureType() == PGPSignature.DIRECT_KEY
          && isBy(s, primary)
          && isNewer(s, direct)) {
        direct = s;
      }
    }

    List<Name> names = new ArrayList<>();
    for (Iterator<byte[]> ids = primary.getRawUserIDs(); ids.hasNext(); ) {
      Name name = name(primary, ids.next());
      if (name != null) {
        names.add(name);
      }
    }
    List<Subkey> subkeys = new ArrayList<>();
    for (PGPPublicKey key : ring) {
      if (!Arrays.equals(key.getFingerprint(), primary.getFingerprint())) {
        subkeys.add(subkey(primary, key));
      }
    }

    PGPSignature about = null;
    if (primary.getVersion() == 6) {
      if (direct != null && started(direct, primary).verifyCertification(primary)) {
        about = direct;
      }
    } else {
      Name speaker = null;
      for (Name n : names) {
        if (speaker == null || n.isBefore(speaker)) {
          speaker = n;
        }
      }
      if (speaker != null) {
        about = speaker.about();
        revocations.addAll(speaker.revocations());
      }
    }
    if (about == null) {
      throw new PGPException("the key says nothing about itself");
    }
    return new Holder(
        primary, names.stream().map(Name::text).toList(), about, revocations, subkeys);
  }

  private record Name(
      String text, @Nullable PGPSignature about, List<PGPSignature> revocations) {
    /** Of several names, one that is not revoked speaks for the key, then the primary, then the newest. */
    boolean isBefore(Name other) {
      if (revocations.size() != other.revocations.size()) {
        return revocations.size() < other.revocations.size();
      }
      if (about == null || other.about == null) {
        return about != null;
      }
      boolean mine = about.getHashedSubPackets().isPrimaryUserID();
      boolean theirs = other.about.getHashedSubPackets().isPrimaryUserID();
      return mine == theirs ? isNewer(about, other.about) : mine;
    }
  }

  private static @Nullable Name name(PGPPublicKey primary, byte[] id) throws PGPException {
    PGPSignature about = null;
    List<PGPSignature> revocations = new ArrayList<>();
    for (PGPSignature s : readable(primary.getSignaturesForID(id))) {
      if (!isBy(s, primary)) {
        continue; // what others say about this person
      }
      require(started(s, primary).verifyCertification(id, primary), "a user id");
      if (s.getSignatureType() == PGPSignature.CERTIFICATION_REVOCATION) {
        revocations.add(s);
      } else if (isNewer(s, about)) {
        about = s;
      }
    }
    return about == null && revocations.isEmpty() ? null : new Name(text(id), about, revocations);
  }

  private static Subkey subkey(PGPPublicKey primary, PGPPublicKey key) throws PGPException {
    PGPSignature binding = null;
    PGPSignature bindingCross = null;
    List<PGPSignature> revocations = new ArrayList<>();
    for (PGPSignature s : readable(key.getKeySignatures())) {
      require(started(s, primary).verifyCertification(primary, key), "a subkey");
      PGPSignature cross = null;
      if (maySign(s) && isUsable(key)) {
        // Otherwise a key could claim somebody else's subkey, and with it their signatures.
        cross = cross(s);
        require(
            cross != null && started(cross, key).verifyCertification(primary, key),
            "the cross-signature of a subkey");
      }
      if (s.getSignatureType() == PGPSignature.SUBKEY_REVOCATION) {
        revocations.add(s);
      } else if (isNewer(s, binding)) {
        binding = s;
        bindingCross = cross;
      }
    }
    if (binding == null) {
      throw new PGPException("a subkey is not signed by its key");
    }
    return new Subkey(key, binding, bindingCross, revocations);
  }

  private static @Nullable PGPSignature cross(PGPSignature binding) throws PGPException {
    for (PGPSignatureSubpacketVector v :
        List.of(binding.getHashedSubPackets(), binding.getUnhashedSubPackets())) {
      PGPSignatureList list = v.getEmbeddedSignatures();
      if (!list.isEmpty()) {
        PGPSignature s = list.get(0);
        return s.getSignatureType() == PGPSignature.PRIMARYKEY_BINDING && isReadable(s) ? s : null;
      }
    }
    return null;
  }

  private static List<PGPSignature> readable(@Nullable Iterator<PGPSignature> signatures) {
    List<PGPSignature> out = new ArrayList<>();
    while (signatures != null && signatures.hasNext()) {
      PGPSignature s = signatures.next();
      int hash = s.getHashAlgorithm();
      if (isReadable(s) && hash != HashAlgorithmTags.MD5 && hash != HashAlgorithmTags.RIPEMD160) {
        out.add(s);
      }
    }
    return out;
  }

  private static void require(boolean good, String what) throws PGPException {
    if (!good) {
      throw new PGPException(what + " is not signed by its key");
    }
  }

  private static boolean isUsable(PGPPublicKey key) {
    return switch (key.getAlgorithm()) {
      case PublicKeyAlgorithmTags.RSA_GENERAL, PublicKeyAlgorithmTags.RSA_SIGN ->
          key.getBitStrength() >= MIN_RSA_BITS;
      case PublicKeyAlgorithmTags.ECDSA,
              PublicKeyAlgorithmTags.EDDSA_LEGACY,
              PublicKeyAlgorithmTags.Ed25519 ->
          true;
      default -> false;
    };
  }

  /** Whether a signature names this key; the fingerprint counts where there is one. */
  private static boolean isBy(PGPSignature s, PGPPublicKey key) {
    for (PGPSignatureSubpacketVector v :
        List.of(s.getHashedSubPackets(), s.getUnhashedSubPackets())) {
      IssuerFingerprint f = v.getIssuerFingerprint();
      if (f != null) {
        return Arrays.equals(f.getFingerprint(), key.getFingerprint());
      }
    }
    return s.getKeyID() == key.getKeyID();
  }

  private static boolean maySign(PGPSignature s) {
    // Without key flags the answer is 0: such a key may not sign.
    return (s.getHashedSubPackets().getKeyFlags() & KeyFlags.SIGN_DATA) != 0;
  }

  private static boolean isNewer(PGPSignature s, @Nullable PGPSignature than) {
    return than == null || s.getCreationTime().after(than.getCreationTime());
  }

  private static boolean isOver(PGPSignature s, Instant now) {
    PGPSignatureSubpacketVector hashed = s.getHashedSubPackets();
    if (!hashed.hasSubpacket(SignatureSubpacketTags.CREATION_TIME)) {
      return false;
    }
    Instant from = s.getCreationTime().toInstant();
    long lasts = hashed.getSignatureExpirationTime();
    return from.isAfter(now) || (lasts != 0 && now.isAfter(from.plusSeconds(lasts)));
  }

  private static boolean isKeyOver(PGPPublicKey key, PGPSignature about, Instant now) {
    Instant from = key.getCreationTime().toInstant();
    long lasts = about.getHashedSubPackets().getKeyExpirationTime();
    return from.isAfter(now) || (lasts != 0 && now.isAfter(from.plusSeconds(lasts)));
  }

  private static boolean isRevoked(List<PGPSignature> revocations, Instant now) {
    for (PGPSignature s : revocations) {
      RevocationReason reason = s.getHashedSubPackets().getRevocationReason();
      // A key whose secret became known may have been misused before anybody noticed.
      if ((reason != null
              && reason.getRevocationReason() == RevocationReasonTags.KEY_COMPROMISED)
          || !isOver(s, now)) {
        return true;
      }
    }
    return false;
  }

  private static String text(byte[] id) {
    return new String(id, StandardCharsets.UTF_8);
  }
}
