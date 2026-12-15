package io.logres.seroni.protect;

import com.google.errorprone.annotations.CheckReturnValue;
import io.logres.seroni.config.Secret;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.LockStoreUnavailableException;
import io.logres.seroni.locks.WithLockResult;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.secrets.SecretRef;
import io.logres.seroni.secrets.SecretResolver;
import io.logres.seroni.secrets.SecretResult;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Seals and opens the protected fields of an application (data-protection contract), provided by
 * {@link ProtectModule}. Thread-safe. It holds no key: every operation reads the client's key ring
 * through the secrets resolver, whose cache decides how long a replica works with a ring after it
 * changed. The client of every call is {@link Context#client()}, never anything in a stored text.
 *
 * <pre>{@code
 * String sealed = protector.seal(cx, IDENTITY_NUMBER, ProtectedValue.of(number)); // a text column
 * String index = protector.index(cx, IDENTITY_NUMBER, ProtectedValue.of(number)); // an indexed column beside it
 *
 * switch (protector.open(cx, IDENTITY_NUMBER, sealed)) {
 *   case Opening.Opened o -> view.identityNumber(o.value().reveal()); // after the permission check
 *   case Opening.Erased e -> view.identityNumberErased();             // the client's key is gone
 * }
 * }</pre>
 *
 * <p>A failure is a {@link ProtectException}: {@code NO_KEY} (no key and a store that cannot be
 * written to), {@code ERASED} (a write for a client whose key was destroyed), {@code UNAVAILABLE}
 * (the key could not be read or made now), {@code MALFORMED} (a stored text that is not a sealed
 * text of this field and client), {@code READ_ONLY} (destroying a key in a store that cannot be
 * written to). Nothing is ever stored or returned in plaintext instead.
 */
public final class Protector {

  /**
   * How long after a key was destroyed a copy of it can still exist: the platform's backups of a key
   * it stored age out in 30 days, and a secret deleted in AWS Secrets Manager stays recoverable for
   * at most as long (data-protection contract section 8).
   */
  public static final Duration ERASURE_WAIT = Duration.ofDays(30);

  /** The most keys a client's key ring may hold. */
  public static final int MAX_KEYS = KeyRing.MAX_KEYS;

  /** How long the lock a key is created or destroyed under is held without renewing. */
  static final Duration KEY_LOCK_LEASE = Duration.ofSeconds(30);

  /** How long a replica waits for another that holds the lock. */
  static final Duration KEY_LOCK_WAIT = Duration.ofSeconds(10);

  private static final Logger LOG = LoggerFactory.getLogger(Protector.class);

  private static final String OP_SEAL = "seal";
  private static final String OP_OPEN = "open";
  private static final String OP_INDEX = "index";

  /** Fills a nonce, a new key and a new key id: {@link SecureRandom} outside the module's tests. */
  @FunctionalInterface
  interface Randomness {
    void fill(byte[] bytes) throws Exception;
  }

  /** What the client's secret holds. */
  private sealed interface Keys {
    /** The store's definite answer that there is no such secret. */
    record None() implements Keys {}

    /** A key ring. */
    record Ring(List<RingKey> keys) implements Keys {}

    /** The marker of a destroyed key. */
    record Erased(@Nullable Instant at) implements Keys {}

    /** Something that is neither a ring nor a marker. */
    record Broken() implements Keys {}
  }

  private record Provisioning(List<RingKey> ring, boolean created) {}

  /** Work done under the client's lock. */
  @FunctionalInterface
  private interface Held<T> {
    T run();
  }

  private final SecretResolver resolver;
  private final SecretRef ref;
  private final @Nullable LockStore lock;
  private final boolean writable;
  private final InstantSource clock;
  private final Map<String, ProtectedField> fields;
  private final Counter ops;
  private volatile Randomness random;
  private volatile Duration lockLease = KEY_LOCK_LEASE;
  private volatile Duration lockWait = KEY_LOCK_WAIT;

  Protector(
      SecretResolver resolver,
      SecretRef ref,
      @Nullable LockStore lock,
      boolean writable,
      InstantSource clock,
      Map<String, ProtectedField> fields,
      Counter ops) {
    this.resolver = resolver;
    this.ref = ref;
    this.lock = lock;
    this.writable = writable;
    this.clock = clock;
    this.fields = Map.copyOf(fields);
    this.ops = ops;
    SecureRandom secure = new SecureRandom();
    this.random = secure::nextBytes;
  }

  /** Test hook: replaces the source of nonces, keys and key ids (the vectors seal with a fixed nonce). */
  void random(Randomness value) {
    this.random = value;
  }

  /** Test hook: shortens the lease and the wait of the key's lock. */
  void lockTimes(Duration lease, Duration wait) {
    this.lockLease = lease;
    this.lockWait = wait;
  }

  /** The name of the client-scoped lock a key is created and destroyed under. */
  static String lockName(SecretRef ref) {
    return "fw-protect:" + ref;
  }

  // ---- the operations ------------------------------------------------------------------------------

  /**
   * Encrypts a value of a field for the client of {@code cx} and returns the sealed text {@code
   * fwp1.<kid>.<data>}, to store in a text column (or to put in an event: contract section 9). It is
   * 28 bytes longer than the plaintext before its base64url encoding. Sealing the same value twice
   * gives two different texts.
   *
   * <p>The first protected write of a client creates its key when the secret store can be written
   * to.
   *
   * @param cx the caller's context; its client is the one the value is sealed for
   * @param field a field declared to the module
   * @param value the plaintext
   * @return the sealed text
   * @throws ProtectException {@code NO_KEY}, {@code ERASED} or {@code UNAVAILABLE}; nothing was
   *     sealed and the caller stores nothing, never the plaintext instead
   * @throws IllegalArgumentException for a field that was not declared or a value that is not text
   */
  public String seal(Context cx, ProtectedField field, ProtectedValue value) {
    ProtectedField f = declared(field);
    String plaintext = text(value.reveal());
    ClientId client = cx.client();
    try {
      List<RingKey> ring = writeKeys(client).ring();
      byte[] nonce = new byte[Crypt.NONCE_SIZE];
      fill(client, nonce, "a nonce");
      String sealed;
      try {
        sealed = Crypt.seal(ring.getFirst(), client.value(), f.label(), nonce, plaintext.getBytes(StandardCharsets.UTF_8));
      } catch (GeneralSecurityException e) {
        throw unavailable(client, "the field's key could not be derived", e);
      }
      count(OP_SEAL, "ok");
      return sealed;
    } catch (ProtectException e) {
      count(OP_SEAL, outcomeOf(e));
      throw e;
    }
  }

  /**
   * Decrypts a sealed text of a field for the client of {@code cx}. The client and the field come
   * from the caller, never from the text: a text sealed for another client or another field does not
   * open. It never creates a key.
   *
   * @param cx the caller's context
   * @param field a field declared to the module
   * @param sealed the stored text
   * @return {@link Opening.Opened} with the value, or {@link Opening.Erased} when the client's key is
   *     gone or the key the text was sealed under is no longer in the ring: an expected outcome
   * @throws ProtectException {@code UNAVAILABLE} (answer {@code 503} or retry) or {@code MALFORMED}
   *     (not a sealed text of this field and client, or altered; nothing of it is returned)
   * @throws IllegalArgumentException for a field that was not declared
   */
  @CheckReturnValue
  public Opening open(Context cx, ProtectedField field, String sealed) {
    ProtectedField f = declared(field);
    ClientId client = cx.client();
    try {
      Opening opening = open(client, f, sealed);
      count(OP_OPEN, opening instanceof Opening.Opened ? "ok" : "erased");
      return opening;
    } catch (ProtectException e) {
      count(OP_OPEN, outcomeOf(e));
      throw e;
    }
  }

  private Opening open(ClientId client, ProtectedField f, String sealed) {
    Optional<Crypt.Parsed> parsed = Crypt.parse(sealed);
    if (parsed.isEmpty()) {
      throw malformed(client, f, "the text is not fwp1.<kid>.<data>");
    }
    List<RingKey> ring = readKeys(client);
    Optional<RingKey> key = KeyRing.byKid(ring, parsed.get().kid());
    if (key.isEmpty()) {
      return new Opening.Erased(); // no key at all, a destroyed key, or a key retired from the ring
    }
    Optional<byte[]> plaintext;
    try {
      plaintext = Crypt.open(key.get(), client.value(), f.label(), parsed.get().data());
    } catch (GeneralSecurityException e) {
      throw unavailable(client, "the field's key could not be derived", e);
    }
    if (plaintext.isEmpty()) {
      throw malformed(client, f, "the text does not open for this client and field under its key");
    }
    try {
      String text =
          StandardCharsets.UTF_8
              .newDecoder()
              .onMalformedInput(CodingErrorAction.REPORT)
              .onUnmappableCharacter(CodingErrorAction.REPORT)
              .decode(ByteBuffer.wrap(plaintext.get()))
              .toString();
      return new Opening.Opened(ProtectedValue.of(text));
    } catch (CharacterCodingException e) {
      throw malformed(client, f, "the opened value is not UTF-8");
    }
  }

  /**
   * The equality-index value of a value of a field for the client of {@code cx}, to store in an
   * indexed column of its own beside the sealed text: {@code <kid>.<base64url of HMAC-SHA-256>} of
   * the normalised value under the field's index key of the client's current key.
   *
   * <p>Within one client two rows with the same value have the same index value, so anyone who can
   * read the column can count how often a value occurs: index values that are close to unique, never
   * values with few possibilities. Like {@link #seal} it is a write: it creates the client's key when
   * there is none, and fails in the same ways.
   *
   * @param cx the caller's context
   * @param field a field declared to the module
   * @param value the plaintext; the field's normalising is applied
   * @return the index value under the current key
   * @throws ProtectException {@code NO_KEY}, {@code ERASED} or {@code UNAVAILABLE}
   * @throws IllegalArgumentException for a field that was not declared or a value that is not text
   */
  public String index(Context cx, ProtectedField field, ProtectedValue value) {
    ProtectedField f = declared(field);
    String normalised = text(f.normalise(value.reveal()));
    ClientId client = cx.client();
    try {
      RingKey current = writeKeys(client).ring().getFirst();
      String out;
      try {
        out = Crypt.index(current, f.label(), normalised);
      } catch (GeneralSecurityException e) {
        throw unavailable(client, "the field's index key could not be derived", e);
      }
      count(OP_INDEX, "ok");
      return out;
    } catch (ProtectException e) {
      count(OP_INDEX, outcomeOf(e));
      throw e;
    }
  }

  /**
   * The index values a search for a value of a field matches, for the client of {@code cx}: one
   * under every key of the ring, the current key's first, so that a search keeps working while a
   * rotation is under way. Match the index column against any of them ({@code WHERE identity_index =
   * ANY(?)}). It never creates a key.
   *
   * @param cx the caller's context
   * @param field a field declared to the module
   * @param value the plaintext; the field's normalising is applied
   * @return the values; empty when the client has no key or its key was destroyed: nothing can match
   * @throws ProtectException {@code UNAVAILABLE}
   * @throws IllegalArgumentException for a field that was not declared or a value that is not text
   */
  public List<String> searchValues(Context cx, ProtectedField field, ProtectedValue value) {
    ProtectedField f = declared(field);
    String normalised = text(f.normalise(value.reveal()));
    ClientId client = cx.client();
    try {
      List<RingKey> ring = readKeys(client);
      List<String> out = new ArrayList<>(ring.size());
      for (RingKey k : ring) {
        try {
          out.add(Crypt.index(k, f.label(), normalised));
        } catch (GeneralSecurityException e) {
          throw unavailable(client, "the field's index key could not be derived", e);
        }
      }
      count(OP_INDEX, out.isEmpty() ? "erased" : "ok");
      return List.copyOf(out);
    } catch (ProtectException e) {
      count(OP_INDEX, outcomeOf(e));
      throw e;
    }
  }

  /**
   * Whether a sealed text of the client of {@code cx} was sealed under a key that is still in the
   * ring but is no longer the current one: a rotation sweep opens and seals each such row again (and
   * recomputes its index value). False for a text under the current key, and for a text that can no
   * longer be opened (its key was retired or destroyed): there is nothing to re-seal.
   *
   * @param cx the caller's context
   * @param sealed the stored text
   * @return true when the text should be sealed again
   * @throws ProtectException {@code MALFORMED} for a text that is not {@code fwp1.<kid>.<data>}, or
   *     {@code UNAVAILABLE}
   */
  public boolean needsReseal(Context cx, String sealed) {
    ClientId client = cx.client();
    Optional<Crypt.Parsed> parsed = Crypt.parse(sealed);
    if (parsed.isEmpty()) {
      throw new ProtectException(ProtectException.Kind.MALFORMED, "client " + client + ": the text is not fwp1.<kid>.<data>");
    }
    List<RingKey> ring = readKeys(client);
    if (ring.isEmpty() || ring.getFirst().kid().equals(parsed.get().kid())) {
      return false;
    }
    return KeyRing.byKid(ring, parsed.get().kid()).isPresent();
  }

  /**
   * Makes sure the client of {@code cx} has a key, ahead of its first protected write (tenant
   * onboarding). Calling it is never required: the first {@link #seal} does the same.
   *
   * @param cx the caller's context; its client is the one whose key is made
   * @return the current key's id, and whether this call made it
   * @throws ProtectException {@code NO_KEY}, {@code ERASED} or {@code UNAVAILABLE}, as for {@link
   *     #seal}
   */
  public Provisioned provision(Context cx) {
    Provisioning p = writeKeys(cx.client());
    return new Provisioned(p.ring().getFirst().kid(), p.created());
  }

  /**
   * Destroys the key of the client of {@code cx}: replaces the client's secret with the marker
   * {@code erased:<instant>} and drops the key from this process's cache. Every protected value of
   * the client then reads as {@link Opening.Erased}, here at once and on other replicas when their
   * secret cache lets go of the ring, without a row being touched; and nothing can be written for the
   * client ({@code ERASED}) until an operator removes the marker. Export what must be kept before
   * calling it.
   *
   * <p>Calling it again changes nothing and returns the first instant with {@code already} set. A
   * client that never had a key gets the marker too. When the key is an AWS reference the marker
   * replaces the reference, not the secret in AWS: an operator deletes that.
   *
   * @param cx the caller's context; its client is the one whose key is destroyed
   * @return the two instants of an erasure record
   * @throws ProtectException {@code READ_ONLY} when the secret store cannot be written to (the key is
   *     then removed by hand) or {@code UNAVAILABLE}
   */
  public Destroyed destroy(Context cx) {
    ClientId client = cx.client();
    if (!writable || lock == null) {
      throw new ProtectException(ProtectException.Kind.READ_ONLY, "client " + client + ", secret " + ref);
    }
    return held(
        client,
        () -> {
          // decide on what the store holds, not on what this process remembers
          try {
            resolver.evict(client, ref);
          } catch (RuntimeException e) {
            throw unavailable(client, "the secret store could not be read", e);
          }
          Keys keys = keys(client);
          if (keys instanceof Keys.Erased(Instant erasedAt) && erasedAt != null) {
            return new Destroyed(erasedAt, erasedAt.plus(ERASURE_WAIT), true);
          }
          stopIfInterrupted(client);
          Instant at = clock.instant().truncatedTo(ChronoUnit.SECONDS);
          try {
            resolver.put(client, ref, Secret.of(KeyRing.formatMarker(at)));
          } catch (RuntimeException e) {
            throw unavailable(client, "the erasure marker could not be stored", e);
          }
          List<String> kids =
              keys instanceof Keys.Ring(List<RingKey> ring) ? ring.stream().map(RingKey::kid).toList() : List.of();
          LOG.info(
              "protect: destroyed the data key of a client: client={} kids={} destroyed_at={} complete_after={}",
              client,
              kids,
              at,
              at.plus(ERASURE_WAIT));
          return new Destroyed(at, at.plus(ERASURE_WAIT), false);
        });
  }

  // ---- keys ----------------------------------------------------------------------------------------

  /** What the client's secret holds. Fails only as {@code UNAVAILABLE}. */
  private Keys keys(ClientId client) {
    SecretResult result;
    try {
      result = resolver.resolve(client, ref);
    } catch (RuntimeException e) {
      throw unavailable(client, "the secret store could not be read", e);
    }
    return switch (result) {
      case SecretResult.NotFound _ -> new Keys.None();
      // not a definite "no such secret": nothing is created and nothing reads as erased
      case SecretResult.Refused r ->
          throw unavailable(client, "the secret store refused the key's secret (" + r.reason() + ")", null);
      case SecretResult.Found found -> {
        String text = found.secret().reveal();
        Optional<KeyRing.Marker> marker = KeyRing.parseMarker(text);
        if (marker.isPresent()) {
          yield new Keys.Erased(marker.get().at());
        }
        try {
          yield new Keys.Ring(KeyRing.parse(text));
        } catch (IllegalArgumentException e) {
          // the reason names a kid at most, never key material
          LOG.error(
              "protect: the secret of a client's data key is neither a key ring nor an erasure marker: client={} secret={} reason={}",
              client,
              ref,
              e.getMessage());
          yield new Keys.Broken();
        }
      }
    };
  }

  /** The ring for a read: empty for no key and for a destroyed one (the client reads as erased). */
  private List<RingKey> readKeys(ClientId client) {
    return switch (keys(client)) {
      case Keys.Ring(List<RingKey> ring) -> ring;
      case Keys.None _ -> List.of();
      case Keys.Erased _ -> List.of();
      case Keys.Broken _ -> throw unavailable(client, "the key ring cannot be read: the secret is not a key ring", null);
    };
  }

  /** The ring for a write, made when the client has none and the store can be written to. */
  private Provisioning writeKeys(ClientId client) {
    switch (keys(client)) {
      case Keys.Ring(List<RingKey> ring) -> {
        return new Provisioning(ring, false);
      }
      case Keys.Erased _ -> throw new ProtectException(ProtectException.Kind.ERASED, "client " + client);
      case Keys.Broken _ -> throw unavailable(client, "the key ring cannot be read: the secret is not a key ring", null);
      case Keys.None _ -> {
        if (!writable || lock == null) {
          throw new ProtectException(ProtectException.Kind.NO_KEY, "client " + client + ", secret " + ref);
        }
        return provision(client);
      }
    }
  }

  /**
   * Makes the client's key when there is still none, under the client's lock (contract section 7):
   * reveal again inside the lock, write only on the store's definite answer that the secret does not
   * exist, then read back what the store holds and work with that.
   */
  private Provisioning provision(ClientId client) {
    return held(
        client,
        () -> {
          switch (keys(client)) {
            case Keys.Ring(List<RingKey> ring) -> {
              return new Provisioning(ring, false); // another replica made it meanwhile
            }
            case Keys.Erased _ -> throw new ProtectException(ProtectException.Kind.ERASED, "client " + client);
            case Keys.Broken _ -> throw unavailable(client, "the key ring cannot be read: the secret is not a key ring", null);
            case Keys.None _ -> {}
          }
          RingKey fresh = newKey(client);
          stopIfInterrupted(client); // the lock was lost: write nothing
          try {
            resolver.put(client, ref, Secret.of(KeyRing.format(List.of(fresh))));
          } catch (RuntimeException e) {
            throw unavailable(client, "the new key could not be stored", e);
          }
          if (!(keys(client) instanceof Keys.Ring(List<RingKey> stored))) {
            throw unavailable(client, "the secret store does not hold the key it was given", null);
          }
          boolean created = stored.getFirst().kid().equals(fresh.kid());
          if (created) {
            LOG.info("protect: created the data key of a client: client={} kid={}", client, fresh.kid());
          }
          return new Provisioning(stored, created);
        });
  }

  /**
   * A key of 32 random bytes with a random id of 12 hexadecimal digits. The id is random so that a
   * key made after an erasure never shares the id of the destroyed one: what was sealed under the old
   * key then reads as erased, not as malformed.
   */
  private RingKey newKey(ClientId client) {
    byte[] id = new byte[6];
    fill(client, id, "a new key id");
    byte[] key = new byte[KeyRing.KEY_LENGTH];
    fill(client, key, "a new key");
    return new RingKey(HexFormat.of().formatHex(id), key);
  }

  private void fill(ClientId client, byte[] bytes, String what) {
    try {
      random.fill(bytes);
    } catch (Exception e) {
      throw unavailable(client, "no random bytes for " + what, e);
    }
  }

  /** Runs work under the fleet-wide lock of the client's key. */
  private <T> T held(ClientId client, Held<T> work) {
    LockStore store = lock;
    if (store == null) {
      throw new IllegalStateException("no lock: a writable store was refused at start-up without one");
    }
    LockKey key;
    try {
      key = LockKey.client(client, lockName(ref));
    } catch (IllegalArgumentException e) {
      throw unavailable(client, "the key's lock cannot be named", e);
    }
    WithLockResult<T> result;
    try {
      result = store.withLock(key, lockLease, lockWait, lease -> work.run());
    } catch (ProtectException e) {
      throw e;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw unavailable(client, "interrupted while waiting for the key's lock", e);
    } catch (LockStoreUnavailableException e) {
      throw unavailable(client, "the key's lock store failed", e);
    } catch (RuntimeException e) {
      throw unavailable(client, "the key's lock or the secret store failed", e);
    }
    return switch (result) {
      case WithLockResult.Completed<T> c -> c.value();
      case WithLockResult.NotAcquired<T> _ -> throw unavailable(client, "another replica holds the key's lock", null);
      // the work ran without exclusion: the caller tries again and reads what the store holds
      case WithLockResult.Lost<T> _ -> throw unavailable(client, "the key's lock was lost", null);
    };
  }

  /** A lost lock interrupts the thread that holds it: then nothing is written. */
  private static void stopIfInterrupted(ClientId client) {
    if (Thread.currentThread().isInterrupted()) {
      throw unavailable(client, "the key's lock was lost before the secret was written", null);
    }
  }

  // ---- checks, outcomes, metrics --------------------------------------------------------------------

  /** The declared field itself: a field is known by its identity, not its label. */
  private ProtectedField declared(ProtectedField field) {
    if (fields.get(field.label()) != field) {
      throw new IllegalArgumentException(
          "not a declared protected field: '" + field.label() + "' was not given to ProtectModule.builder().field(...)");
    }
    return field;
  }

  /** The plaintext of a value, which must be text: no unpaired surrogate, so it has a UTF-8 form. */
  private static String text(String value) {
    try {
      StandardCharsets.UTF_8
          .newEncoder()
          .onMalformedInput(CodingErrorAction.REPORT)
          .onUnmappableCharacter(CodingErrorAction.REPORT)
          .encode(CharBuffer.wrap(value));
    } catch (CharacterCodingException e) {
      throw new IllegalArgumentException(
          "a protected value must be text with a UTF-8 form (no unpaired surrogate), so that a Go replica reads what a Java replica sealed");
    }
    return value;
  }

  private ProtectException malformed(ClientId client, ProtectedField f, String reason) {
    LOG.error(
        "protect: a stored text is not a sealed text of this field and client: client={} field={} reason={}",
        client,
        f.label(),
        reason);
    return new ProtectException(ProtectException.Kind.MALFORMED, "client " + client + ", field " + f.label() + ": " + reason);
  }

  private static ProtectException unavailable(ClientId client, String what, @Nullable Throwable cause) {
    if (cause == null) {
      return new ProtectException(ProtectException.Kind.UNAVAILABLE, "client " + client + ": " + what);
    }
    String m = cause.getMessage();
    return new ProtectException(
        ProtectException.Kind.UNAVAILABLE, "client " + client + ": " + what + (m == null ? "" : ": " + m), cause);
  }

  private void count(String op, String outcome) {
    ops.labels(op, outcome).inc();
  }

  /** The metric's outcome label of a failure. */
  private static String outcomeOf(ProtectException e) {
    return switch (e.kind()) {
      case ERASED -> "erased";
      case NO_KEY -> "no_key";
      case MALFORMED -> "malformed";
      case UNAVAILABLE, READ_ONLY -> "unavailable";
    };
  }

  /** The module id. */
  public static final String ID = "protect";

  /** The default secret name holding a client's key ring. */
  public static final String DEFAULT_KEY_NAME = "data-key";

  private static final int MAX_LOCK_NAME = 200;

  /** Declares the {@code protect} component on an application. */
  public static void declare(App app) {
    app.module(ID).claimComponent(ID);
  }

  /** Starts a linear builder for {@link Protector}. */
  public static Builder builder(Boot boot, SecretResolver secrets) {
    return new Builder(boot, secrets);
  }

  /** Linear builder for {@link Protector}. */
  public static final class Builder {
    private final Boot boot;
    private final SecretResolver secrets;
    private final List<ProtectedField> fields = new ArrayList<>();
    private SecretRef keyRef = SecretRef.of(DEFAULT_KEY_NAME);
    private @Nullable LockStore lockStore;

    private Builder(Boot boot, SecretResolver secrets) {
      this.boot = boot;
      this.secrets = secrets;
    }

    public Builder field(ProtectedField field) {
      fields.add(field);
      return this;
    }

    public Builder fields(ProtectedField... values) {
      fields.addAll(List.of(values));
      return this;
    }

    public Builder keyRef(SecretRef value) {
      this.keyRef = value;
      return this;
    }

    public Builder locks(LockStore lockStore) {
      this.lockStore = lockStore;
      return this;
    }

    public Protector build() {
      List<Problem> problems = new ArrayList<>();
      Map<String, ProtectedField> declared = new LinkedHashMap<>();
      for (ProtectedField f : fields) {
        String problem = f.problem();
        if (problem == null && declared.containsKey(f.label())) {
          problem = "two protected fields have the label '" + f.label() + "'";
        }
        if (problem != null) {
          problems.add(Problem.of(ID, "field " + f.label(), problem));
          continue;
        }
        declared.put(f.label(), f);
      }
      String secretKey = "secret " + keyRef;
      boolean writable = false;
      if (Protector.lockName(keyRef).length() > MAX_LOCK_NAME) {
        problems.add(
            Problem.of(
                ID,
                secretKey,
                "the store and the name of the key's secret are too long together to name the key's lock"));
      } else {
        try {
          writable = secrets.writable(keyRef);
        } catch (RuntimeException e) {
          problems.add(Problem.of(ID, secretKey, "no secrets store for the clients' keys: " + e.getMessage()));
        }
      }
      if (lockStore == null && writable) {
        problems.add(
            Problem.of(
                ID,
                secretKey,
                "the secret store of the clients' keys can be written to, so a client's key is created on its first protected"
                    + " write, and that needs a lock every replica shares: Protector.builder(...).locks(lockStore)"));
      }
      Counter ops =
          boot.metrics()
              .counter(
                  "fw_protect_operations_total",
                  "Seals, opens and index values of protected fields, by operation and outcome.",
                  "op",
                  "outcome");
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }
      return new Protector(secrets, keyRef, lockStore, writable, boot.clock(), declared, ops);
    }
  }

  @Override
  public String toString() {
    return "Protector[" + fields.size() + " fields, secret " + ref + "]";
  }
}
