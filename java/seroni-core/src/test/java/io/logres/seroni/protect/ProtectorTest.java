package io.logres.seroni.protect;

import static io.logres.seroni.protect.Fleet.ACME;
import static io.logres.seroni.protect.Fleet.EMAIL;
import static io.logres.seroni.protect.Fleet.GLOBEX;
import static io.logres.seroni.protect.Fleet.IDENTITY_NUMBER;
import static io.logres.seroni.protect.Fleet.KEY_NAME;
import static io.logres.seroni.protect.Fleet.NAME;
import static io.logres.seroni.protect.Fleet.TEST_KEY_0;
import static io.logres.seroni.protect.Fleet.TEST_KEY_1;
import static io.logres.seroni.protect.Fleet.TEST_KEY_2;
import static io.logres.seroni.protect.Fleet.kidOf;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.locks.AcquireResult;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.secrets.CachePolicy;
import io.logres.seroni.secrets.MemorySecretStore;
import io.logres.seroni.secrets.SecretRef;
import io.logres.seroni.secrets.SecretResolver;
import io.logres.seroni.secrets.SecretStores;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The data-protection contract, through the built protector: sealing, keys, erasure, rotation, search, start-up. */
class ProtectorTest {

  static final String NUMBER = "8001015009087";
  static final String ADDRESS = "zoe@example.com";

  @TempDir Path dir;

  Fleet f;
  LogCapture logs;

  @BeforeEach
  void start() {
    f = new Fleet(dir);
    logs = LogCapture.start();
  }

  @AfterEach
  void stop() {
    f.close();
    logs.close();
  }

  /** Fails when the log holds any of the texts: a plaintext, a key, a sealed text. */
  void noLeak(String... texts) {
    String text = logs.text();
    for (String t : texts) {
      if (!t.isEmpty()) {
        assertThat(text).doesNotContain(t);
      }
    }
  }

  static ProtectException.Kind kindOf(Runnable call) {
    ProtectException e = catchThrowableOfType(ProtectException.class, call::run);
    assertThat(e).as("a ProtectException").isNotNull();
    return e.kind();
  }

  static Context cx(ClientId client) {
    return Context.of(client);
  }

  // ---- sealing and opening ------------------------------------------------------------------------

  @Test
  void aValueIsSealedForItsClientAndFieldAndOpensAgain() {
    Fleet.Replica r = f.replica();
    String sealed = r.p.seal(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER));
    assertThat(r.p.open(cx(ACME), IDENTITY_NUMBER, sealed))
        .isInstanceOfSatisfying(Opening.Opened.class, o -> assertThat(o.value().reveal()).isEqualTo(NUMBER));

    // the stored form: fwp1.<kid>.<base64url of nonce, ciphertext and tag>, 28 bytes longer
    String[] parts = sealed.split("\\.");
    assertThat(parts).hasSize(3);
    assertThat(parts[0]).isEqualTo("fwp1");
    byte[] data = Base64.getUrlDecoder().decode(parts[2]);
    assertThat(data).hasSize(NUMBER.length() + 28);
    assertThat(sealed).doesNotContain(NUMBER);
    assertThat(new String(data, java.nio.charset.StandardCharsets.ISO_8859_1)).doesNotContain(NUMBER);
    // a random nonce: the same value sealed twice gives two texts, and both open
    String again = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    assertThat(again).isNotEqualTo(sealed);
    r.mustOpen(ACME, IDENTITY_NUMBER, again, "opened:" + NUMBER);
    noLeak(NUMBER, sealed, parts[2]);
    assertThat(r.count("seal", "ok")).isEqualTo(2);
    assertThat(r.count("open", "ok")).isEqualTo(2);
  }

  @Test
  void aSealedTextMovedToAnotherClientOrFieldDoesNotOpen() {
    Fleet.Replica r = f.replica();
    String sealed = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    // the other client has a key of its own, under another key id: the text names a key that client
    // does not have, so it reads as erased there. Nothing of the plaintext comes back.
    r.seal(GLOBEX, IDENTITY_NUMBER, "7506125800086");
    r.mustOpen(GLOBEX, IDENTITY_NUMBER, sealed, "erased");
    // even when the other client holds the very same key the text does not open: the client and the
    // field are bound into it
    record Case(String name, ClientId client, ProtectedField field, boolean sameKey) {}
    for (Case c :
        List.of(
            new Case("another field of the same client", ACME, EMAIL, false),
            new Case("another client holding the same key", GLOBEX, IDENTITY_NUMBER, true),
            new Case("another field of another client holding the same key", GLOBEX, NAME, true))) {
      if (c.sameKey()) {
        f.keys.set(c.client(), f.keys.ring(ACME));
      }
      ProtectException e = catchThrowableOfType(ProtectException.class, () -> r.open(c.client(), c.field(), sealed));
      assertThat(e).as(c.name()).isNotNull();
      assertThat(e.kind()).as(c.name()).isEqualTo(ProtectException.Kind.MALFORMED);
      assertThat(e.getMessage()).as(c.name()).doesNotContain(sealed).doesNotContain(NUMBER);
    }
    // logged at ERROR, with the client and the field, without the text
    assertThat(logs.text()).contains("ERROR").contains("field=customer.email").contains("client=globex");
    noLeak(NUMBER, sealed, sealed.split("\\.")[2]);
    assertThat(r.count("open", "malformed")).isEqualTo(3);
    // and it still opens where it belongs
    r.mustOpen(ACME, IDENTITY_NUMBER, sealed, "opened:" + NUMBER);
  }

  @Test
  void anAlteredTextDoesNotOpen() {
    Fleet.Replica r = f.replica();
    String sealed = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    String[] parts = sealed.split("\\.");
    byte[] data = Base64.getUrlDecoder().decode(parts[2]);
    for (int i = 0; i < data.length; i++) { // every byte: the nonce, the ciphertext and the tag
      byte[] altered = data.clone();
      altered[i] ^= (byte) 0x80;
      String text = parts[0] + "." + parts[1] + "." + Base64.getUrlEncoder().withoutPadding().encodeToString(altered);
      assertThat(kindOf(() -> r.open(ACME, IDENTITY_NUMBER, text))).as("byte " + i).isEqualTo(ProtectException.Kind.MALFORMED);
    }
    for (String text :
        List.of(
            "",
            NUMBER,
            "fwp1." + parts[1],
            sealed + ".x",
            "fwp2." + parts[1] + "." + parts[2],
            sealed + "=",
            parts[0] + "." + parts[1] + "." + parts[2].substring(0, parts[2].length() - 4))) {
      assertThat(kindOf(() -> r.open(ACME, IDENTITY_NUMBER, text))).as(text).isEqualTo(ProtectException.Kind.MALFORMED);
    }
    noLeak(NUMBER);
  }

  @Test
  void whatIsNotADeclaredFieldOrTextIsRefusedBeforeTheStoreIsAsked() {
    Fleet.Replica r = f.replica();
    ProtectedField undeclared = ProtectedField.of("customer.undeclared");
    // a second field with a declared label is still not the declared field
    ProtectedField lookalike = ProtectedField.of("customer.email");
    for (ProtectedField field : List.of(undeclared, lookalike)) {
      assertThatIllegalArgumentException()
          .isThrownBy(() -> r.p.seal(cx(ACME), field, ProtectedValue.of(NUMBER)))
          .withMessageContaining("not a declared protected field");
      assertThatIllegalArgumentException().isThrownBy(() -> r.p.open(cx(ACME), field, "fwp1.k1.AAAA"));
      assertThatIllegalArgumentException().isThrownBy(() -> r.p.index(cx(ACME), field, ProtectedValue.of(NUMBER)));
      assertThatIllegalArgumentException().isThrownBy(() -> r.p.searchValues(cx(ACME), field, ProtectedValue.of(NUMBER)));
    }
    // a Java string with an unpaired surrogate has no UTF-8 form
    ProtectedValue notText = ProtectedValue.of("caf\uD800");
    assertThatIllegalArgumentException().isThrownBy(() -> r.p.seal(cx(ACME), NAME, notText)).withMessageContaining("UTF-8");
    assertThatIllegalArgumentException().isThrownBy(() -> r.p.index(cx(ACME), NAME, notText));
    assertThatIllegalArgumentException().isThrownBy(() -> r.p.searchValues(cx(ACME), NAME, notText));
    // none of it reached the secret store or made a key
    assertThat(f.keys.finds.get()).isZero();
    assertThat(f.keys.puts.get()).isZero();
  }

  // ---- keys: provisioning ----------------------------------------------------------------------------

  @Test
  void theFirstProtectedWriteCreatesTheClientsKeyAndNeverOverwritesIt() {
    Fleet.Replica r = f.replica();
    assertThat(f.keys.ring(ACME)).isEmpty();
    // an open never creates a key: a value that cannot be opened is erased
    r.mustOpen(ACME, IDENTITY_NUMBER, "fwp1.k1." + "A".repeat(40), "erased");
    assertThat(r.p.searchValues(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER))).isEmpty();
    assertThat(f.keys.puts.get()).isZero();
    assertThat(f.keys.ring(ACME)).isEmpty();

    String sealed = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    String ring = f.keys.ring(ACME);
    List<RingKey> keys = KeyRing.parse(ring);
    assertThat(keys).hasSize(1);
    String kid = keys.getFirst().kid();
    assertThat(kid).isEqualTo(kidOf(sealed)).matches("[0-9a-f]{12}");
    String material = ring.substring(kid.length() + 1);
    assertThat(Base64.getUrlDecoder().decode(material)).hasSize(32);
    // logged at INFO with the client and the kid, never the key
    assertThat(logs.text()).contains("INFO").contains("created the data key").contains("client=acme").contains("kid=" + kid);
    noLeak(material, ring, NUMBER);

    // every later write works with that key; nothing is written again
    r.seal(ACME, EMAIL, ADDRESS);
    r.seal(ACME, IDENTITY_NUMBER, "7506125800086");
    assertThat(r.p.provision(cx(ACME))).isEqualTo(new Provisioned(kid, false));
    assertThat(f.keys.puts.get()).isEqualTo(1);
    assertThat(f.keys.ring(ACME)).isEqualTo(ring);
    // each client has its own
    r.seal(GLOBEX, IDENTITY_NUMBER, NUMBER);
    assertThat(f.keys.ring(GLOBEX)).isNotEmpty().isNotEqualTo(ring);
  }

  @Test
  void aKeyCanBeMadeAheadOfTheFirstWrite() {
    Fleet.Replica r = f.replica();
    Provisioned made = r.p.provision(cx(ACME));
    assertThat(made.created()).isTrue();
    assertThat(made.keyId()).isNotEmpty();
    assertThat(r.p.provision(cx(ACME))).isEqualTo(new Provisioned(made.keyId(), false));
    assertThat(kidOf(r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(made.keyId());
    assertThat(f.keys.puts.get()).isEqualTo(1);
  }

  @Test
  void aStoreThatCannotBeReachedCreatesNoKeyAndIsUnavailable() {
    Fleet.Replica r = f.replica();
    String sealed = r.seal(GLOBEX, IDENTITY_NUMBER, NUMBER);
    f.keys.failFind.set(true);

    // a client without a key: "no key" is not certain, so nothing is created
    var unavailable = ProtectException.Kind.UNAVAILABLE;
    assertThat(kindOf(() -> r.p.seal(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER)))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.p.index(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER)))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.p.provision(cx(ACME)))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.p.destroy(cx(ACME)))).isEqualTo(unavailable);
    assertThat(f.keys.puts.get()).as("the one put is globex's key, before the failure").isEqualTo(1);
    assertThat(f.keys.ring(ACME)).isEmpty();
    // a client with a key: unavailable, never erased, never a fallback
    assertThat(kindOf(() -> r.open(GLOBEX, IDENTITY_NUMBER, sealed))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.p.searchValues(cx(GLOBEX), IDENTITY_NUMBER, ProtectedValue.of(NUMBER)))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.p.needsReseal(cx(GLOBEX), sealed))).isEqualTo(unavailable);
    assertThat(r.count("seal", "unavailable")).isEqualTo(1);
    assertThat(r.count("open", "unavailable")).isEqualTo(1);
    assertThat(r.count("index", "unavailable")).isEqualTo(2);

    // the store is back: everything works again, and the client's first write makes its key
    f.keys.failFind.set(false);
    r.mustOpen(GLOBEX, IDENTITY_NUMBER, sealed, "opened:" + NUMBER);
    r.mustOpen(ACME, IDENTITY_NUMBER, r.seal(ACME, IDENTITY_NUMBER, NUMBER), "opened:" + NUMBER);
  }

  @Test
  void aStoreThatRefusesOrCannotBeWrittenIsUnavailable() {
    Fleet.Replica r = f.replica();
    var unavailable = ProtectException.Kind.UNAVAILABLE;
    // a refusal (the property is not a secret) is not "no such secret": nothing is created, and
    // nothing reads as erased
    f.keys.refuse.set(true);
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.open(ACME, IDENTITY_NUMBER, "fwp1.k1." + "A".repeat(40)))).isEqualTo(unavailable);
    f.keys.refuse.set(false);

    // the write of the new key fails: the value is not sealed, and not stored in any other form
    f.keys.failPut.set(true);
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(unavailable);
    assertThat(f.keys.ring(ACME)).isEmpty();
    f.keys.failPut.set(false);
    r.mustOpen(ACME, IDENTITY_NUMBER, r.seal(ACME, IDENTITY_NUMBER, NUMBER), "opened:" + NUMBER);
    noLeak(NUMBER);
  }

  @Test
  void twoConcurrentFirstWritesEndWithOneKey() throws Exception {
    List<Fleet.Replica> replicas = List.of(f.replica(), f.replica(), f.replica());
    int perReplica = 8;
    CountDownLatch start = new CountDownLatch(1);
    List<Future<String>> results = new ArrayList<>();
    try (ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor()) {
      for (Fleet.Replica r : replicas) {
        for (int j = 0; j < perReplica; j++) {
          results.add(
              pool.submit(
                  () -> {
                    start.await();
                    return r.seal(ACME, IDENTITY_NUMBER, NUMBER);
                  }));
        }
      }
      start.countDown();
      List<RingKey> keys = null;
      for (int i = 0; i < results.size(); i++) {
        String text = results.get(i).get();
        if (keys == null) {
          keys = KeyRing.parse(f.keys.ring(ACME));
          assertThat(keys).hasSize(1);
        }
        assertThat(kidOf(text)).as("write " + i).isEqualTo(keys.getFirst().kid());
        // every replica opens what any replica sealed
        replicas.get((i + 1) % replicas.size()).mustOpen(ACME, IDENTITY_NUMBER, text, "opened:" + NUMBER);
      }
    }
    assertThat(f.keys.puts.get()).as("the key was written once").isEqualTo(1);
    assertThat(logs.text().split("created the data key", -1)).as("one replica says it created the key").hasSize(2);
  }

  @Test
  void withoutTheLockNoKeyIsCreated() throws Exception {
    Fleet.Replica r = f.replica();
    var unavailable = ProtectException.Kind.UNAVAILABLE;
    // the lock store is down
    f.lockDriver.fail.set(true);
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.p.destroy(cx(ACME)))).isEqualTo(unavailable);
    f.lockDriver.fail.set(false);

    // another replica holds the client's lock and does not let go in time
    LockKey key = LockKey.client(ACME, "fw-protect:" + KEY_NAME);
    AcquireResult acq = f.locks.tryAcquire(key, Duration.ofMinutes(1));
    assertThat(acq).isInstanceOf(AcquireResult.Acquired.class);
    r.p.lockTimes(Duration.ofSeconds(1), Duration.ZERO);
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(unavailable);
    assertThat(f.keys.puts.get()).isZero();
    assertThat(f.keys.ring(ACME)).isEmpty();
    // another client is not held up
    r.seal(GLOBEX, IDENTITY_NUMBER, NUMBER);
    f.locks.release(((AcquireResult.Acquired) acq).lease());
    r.mustOpen(ACME, IDENTITY_NUMBER, r.seal(ACME, IDENTITY_NUMBER, NUMBER), "opened:" + NUMBER);
  }

  @Test
  void aSecretThatIsNotAKeyRingIsUnavailableAndIsNotOverwritten() {
    Fleet.Replica r = f.replica();
    String broken = "k1:" + TEST_KEY_1 + ",k1:" + TEST_KEY_0; // one kid twice
    f.keys.set(ACME, broken);
    var unavailable = ProtectException.Kind.UNAVAILABLE;
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(unavailable);
    assertThat(kindOf(() -> r.open(ACME, IDENTITY_NUMBER, "fwp1.k1." + "A".repeat(40)))).isEqualTo(unavailable);
    assertThat(f.keys.ring(ACME)).isEqualTo(broken);
    assertThat(f.keys.puts.get()).isZero();
    assertThat(logs.text()).contains("ERROR").contains("neither a key ring nor an erasure marker");
    noLeak(TEST_KEY_0, TEST_KEY_1, broken);
    // the reason an operator reads names a kid at most
    for (String text : List.of(broken, "k1:" + TEST_KEY_1.substring(0, 20), "nonsense", "k1:" + TEST_KEY_1 + ",")) {
      assertThatIllegalArgumentException()
          .isThrownBy(() -> KeyRing.parse(text))
          .withMessageNotContaining(TEST_KEY_1.substring(0, 20))
          .withMessageNotContaining(TEST_KEY_0);
    }
  }

  @Test
  void aStoreThatCannotBeWrittenToIsProvisionedByHand() {
    Fleet.Setup s = new Fleet.Setup();
    s.env.put("CLIENT_SECRET_GLOBEX__DATA_KEY", "k1:" + TEST_KEY_1);
    s.store = SecretStores.env("CLIENT_SECRET_")::create;
    s.lock = false; // no lock is needed: nothing is ever created
    Fleet.Replica r = f.replica(s);

    // a client the operator gave a key
    String sealed = r.seal(GLOBEX, IDENTITY_NUMBER, NUMBER);
    assertThat(kidOf(sealed)).isEqualTo("k1");
    r.mustOpen(GLOBEX, IDENTITY_NUMBER, sealed, "opened:" + NUMBER);

    // a client without one: NO_KEY on a write, erased on a read, and nothing in plaintext
    var noKey = ProtectException.Kind.NO_KEY;
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(noKey);
    assertThat(kindOf(() -> r.p.index(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER)))).isEqualTo(noKey);
    assertThat(kindOf(() -> r.p.provision(cx(ACME)))).isEqualTo(noKey);
    r.mustOpen(ACME, IDENTITY_NUMBER, sealed, "erased");
    assertThat(r.count("seal", "no_key")).isEqualTo(1);
    assertThat(r.count("index", "no_key")).isEqualTo(1);
    // the key cannot be destroyed through the framework either
    assertThat(kindOf(() -> r.p.destroy(cx(GLOBEX)))).isEqualTo(ProtectException.Kind.READ_ONLY);
    r.mustOpen(GLOBEX, IDENTITY_NUMBER, sealed, "opened:" + NUMBER);
    noLeak(TEST_KEY_1, NUMBER);
  }

  // ---- erasure --------------------------------------------------------------------------------------

  @Test
  void destroyingAClientsKeyErasesItsValuesAndRefusesWrites() {
    Fleet.Replica r = f.replica();
    String sealed = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    r.p.index(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER));
    String theirs = r.seal(GLOBEX, IDENTITY_NUMBER, NUMBER);
    String oldRing = f.keys.ring(ACME);

    Destroyed destroyed = r.p.destroy(cx(ACME));
    // the two instants of an erasure record: when the key was destroyed here, and the date after
    // which no copy of it can exist
    Instant at = Instant.parse("2026-12-03T10:15:30Z");
    assertThat(destroyed).isEqualTo(new Destroyed(at, at.plus(Duration.ofDays(30)), false));
    assertThat(Duration.between(destroyed.at(), destroyed.completeAfter())).isEqualTo(Protector.ERASURE_WAIT);
    // the key is gone from the store; the marker is in its place
    assertThat(f.keys.ring(ACME)).isEqualTo("erased:2026-12-03T10:15:30Z");

    // reading: erased, an expected outcome and not an error
    assertThat(r.p.open(cx(ACME), IDENTITY_NUMBER, sealed)).isInstanceOf(Opening.Erased.class);
    assertThat(r.p.searchValues(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER))).isEmpty();
    assertThat(r.p.needsReseal(cx(ACME), sealed)).isFalse();

    // writing: ERASED; the client is not started again under a fresh key
    var erased = ProtectException.Kind.ERASED;
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(erased);
    assertThat(kindOf(() -> r.p.index(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER)))).isEqualTo(erased);
    assertThat(kindOf(() -> r.p.provision(cx(ACME)))).isEqualTo(erased);
    assertThat(f.keys.ring(ACME)).isEqualTo("erased:2026-12-03T10:15:30Z");
    assertThat(r.count("open", "erased")).isEqualTo(1);
    assertThat(r.count("seal", "erased")).isEqualTo(1);
    assertThat(r.count("index", "erased")).isEqualTo(2);

    // destroying again changes nothing and returns the first instant
    f.advance(Duration.ofHours(48));
    assertThat(r.p.destroy(cx(ACME))).isEqualTo(new Destroyed(at, destroyed.completeAfter(), true));
    // the other client is untouched
    r.mustOpen(GLOBEX, IDENTITY_NUMBER, theirs, "opened:" + NUMBER);

    // logged at INFO with the client and the kid, never the key
    assertThat(logs.text()).contains("destroyed the data key").contains("client=acme").contains(kidOf(sealed));
    noLeak(oldRing, oldRing.split(":", 2)[1], NUMBER);

    // taking the client back is an operator's act: the marker is removed, the next write makes a new
    // key, and what was sealed under the destroyed key stays erased
    f.keys.memory.delete(ACME, KEY_NAME);
    String fresh = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    assertThat(kidOf(fresh)).isNotEqualTo(kidOf(sealed));
    r.mustOpen(ACME, IDENTITY_NUMBER, fresh, "opened:" + NUMBER);
    r.mustOpen(ACME, IDENTITY_NUMBER, sealed, "erased");
  }

  @Test
  void aClientWithoutAKeyAndABrokenSecretCanBeErasedToo() {
    Fleet.Replica r = f.replica();
    // a client that never wrote a protected value: the marker still keeps a later write out
    assertThat(r.p.destroy(cx(ACME)).already()).isFalse();
    assertThat(kindOf(() -> r.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(ProtectException.Kind.ERASED);
    // a secret that is not a key ring is replaced by the marker
    f.keys.set(GLOBEX, "nonsense");
    assertThat(r.p.destroy(cx(GLOBEX)).already()).isFalse();
    // a marker an operator wrote without an instant is given one
    f.keys.set(GLOBEX, "erased:");
    f.advance(Duration.ofHours(1));
    assertThat(r.p.destroy(cx(GLOBEX)).already()).isFalse();
    assertThat(f.keys.ring(GLOBEX)).isEqualTo("erased:2026-12-03T11:15:30Z");
    // a marker that could not be stored is a failure, not an erasure
    f.keys.set(GLOBEX, "k1:" + TEST_KEY_1);
    f.keys.failPut.set(true);
    assertThat(kindOf(() -> r.p.destroy(cx(GLOBEX)))).isEqualTo(ProtectException.Kind.UNAVAILABLE);
  }

  @Test
  void anotherReplicaStopsOpeningWithinItsCacheTime() {
    Fleet.Setup s = new Fleet.Setup();
    s.cache = CachePolicy.defaults(); // five minutes, as the platform driver has by default
    Fleet.Replica here = f.replica(s);
    Fleet.Replica there = f.replica(s);
    String sealed = here.seal(ACME, IDENTITY_NUMBER, NUMBER);
    there.mustOpen(ACME, IDENTITY_NUMBER, sealed, "opened:" + NUMBER); // the other replica now holds the ring

    here.p.destroy(cx(ACME));
    // here the key is dropped from the cache at once
    here.mustOpen(ACME, IDENTITY_NUMBER, sealed, "erased");
    assertThat(kindOf(() -> here.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(ProtectException.Kind.ERASED);
    // the other replica still holds the ring until its cache lets go of it
    there.mustOpen(ACME, IDENTITY_NUMBER, sealed, "opened:" + NUMBER);
    f.advance(Duration.ofMinutes(5).plusSeconds(1));
    there.mustOpen(ACME, IDENTITY_NUMBER, sealed, "erased");
    assertThat(kindOf(() -> there.seal(ACME, IDENTITY_NUMBER, NUMBER))).isEqualTo(ProtectException.Kind.ERASED);
  }

  // ---- rotation and the equality index -----------------------------------------------------------------

  @Test
  void rotationKeepsOldValuesReadableAndRetiringAKeyErasesThem() {
    Fleet.Replica r = f.replica();
    f.keys.set(ACME, "k1:" + TEST_KEY_1);
    String old = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    String oldIndex = r.p.index(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER));

    // the operator puts a new key first in the ring; the old one stays
    f.keys.set(ACME, "k2:" + TEST_KEY_2 + ",k1:" + TEST_KEY_1);
    String fresh = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    assertThat(kidOf(old)).isEqualTo("k1");
    assertThat(kidOf(fresh)).isEqualTo("k2");
    r.mustOpen(ACME, IDENTITY_NUMBER, old, "opened:" + NUMBER);
    r.mustOpen(ACME, IDENTITY_NUMBER, fresh, "opened:" + NUMBER);

    // a search matches rows indexed under either key while the rotation is under way
    List<String> values = r.p.searchValues(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER));
    assertThat(values).hasSize(2);
    assertThat(kidOf(values.get(0))).isEqualTo("k2");
    assertThat(values.get(1)).isEqualTo(oldIndex);

    // the sweep: the framework says which sealed texts need sealing again
    assertThat(r.p.needsReseal(cx(ACME), old)).isTrue();
    assertThat(r.p.needsReseal(cx(ACME), fresh)).isFalse();
    Opening opening = r.p.open(cx(ACME), IDENTITY_NUMBER, old);
    assertThat(opening).isInstanceOf(Opening.Opened.class);
    ProtectedValue value = ((Opening.Opened) opening).value();
    String resealed = r.p.seal(cx(ACME), IDENTITY_NUMBER, value);
    String reindexed = r.p.index(cx(ACME), IDENTITY_NUMBER, value);
    assertThat(reindexed).isEqualTo(values.get(0));
    assertThat(kidOf(resealed)).isEqualTo("k2");
    assertThat(kindOf(() -> r.p.needsReseal(cx(ACME), "not a sealed text"))).isEqualTo(ProtectException.Kind.MALFORMED);

    // retiring the old key: what is still sealed under it reads as erased, the rest stays
    f.keys.set(ACME, "k2:" + TEST_KEY_2);
    r.mustOpen(ACME, IDENTITY_NUMBER, old, "erased");
    r.mustOpen(ACME, IDENTITY_NUMBER, resealed, "opened:" + NUMBER);
    assertThat(r.p.needsReseal(cx(ACME), old)).isFalse();
    assertThat(r.p.searchValues(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(NUMBER))).containsExactly(reindexed);
    noLeak(TEST_KEY_1, TEST_KEY_2, NUMBER);
  }

  @Test
  void equalitySearchFindsARowWithoutThePlaintext() {
    Fleet.Replica r = f.replica();
    // what a row stores beside the sealed text
    String stored = r.p.index(cx(ACME), EMAIL, ProtectedValue.of("Zoe@Example.com "));
    // what a search matches the column against: WHERE email_index = ANY(?)
    assertThat(r.p.searchValues(cx(ACME), EMAIL, ProtectedValue.of(ADDRESS))).contains(stored);

    // the field's normalising decides what is equal
    assertThat(r.p.searchValues(cx(ACME), EMAIL, ProtectedValue.of("someone-else@example.com"))).doesNotContain(stored);
    String exact = r.p.index(cx(ACME), NAME, ProtectedValue.of("Zoe"));
    assertThat(r.p.index(cx(ACME), NAME, ProtectedValue.of("zoe"))).as("a field without normalising").isNotEqualTo(exact);
    // the same text in another field, or for another client, has another index value
    assertThat(r.p.index(cx(ACME), IDENTITY_NUMBER, ProtectedValue.of(ADDRESS))).isNotEqualTo(stored);
    String theirs = r.p.index(cx(GLOBEX), EMAIL, ProtectedValue.of(ADDRESS));
    assertThat(theirs.split("\\.")[1]).isNotEqualTo(stored.split("\\.")[1]);
    // <kid>.<base64url of 32 bytes>, and nothing of the value
    String[] parts = stored.split("\\.");
    assertThat(parts).hasSize(2);
    assertThat(Base64.getUrlDecoder().decode(parts[1])).hasSize(32);
    assertThat(r.count("index", "ok")).isEqualTo(7);
    noLeak(ADDRESS, "Zoe@Example.com");
  }

  // ---- start-up --------------------------------------------------------------------------------------

  @Test
  void startUpProblemsAreReportedTogether() {
    Fleet.Setup s = new Fleet.Setup();
    s.lock = false;
    s.fields =
        List.of(
            IDENTITY_NUMBER,
            ProtectedField.of("customer.identity-number"), // one label twice
            ProtectedField.of("Customer.Name"),
            ProtectedField.of("customer"),
            ProtectedField.of("customer..name"),
            ProtectedField.of("customer." + "n".repeat(100)));
    StartupException e = catchThrowableOfType(StartupException.class, () -> f.start(s));
    assertThat(e).isNotNull();
    assertThat(e.getMessage())
        .contains("two protected fields have the label 'customer.identity-number'")
        .contains("the label 'Customer.Name' must match")
        .contains("the label 'customer' must match")
        .contains("the label 'customer..name' must match")
        .contains("at most 100 characters")
        .contains("can be written to")
        .contains("Protector.builder(...).locks(lockStore)");
    assertThat(e.problems()).filteredOn(p -> "protect".equals(p.module())).hasSize(6);

    // a key reference that names a store the resolver does not have
    Fleet.Setup vault = new Fleet.Setup();
    vault.options = b -> b.keyRef(SecretRef.parse("vault:data-key"));
    assertThatThrownBy(() -> f.start(vault))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("no secrets store for the clients' keys")
        .hasMessageContaining("vault");
    // no secret store configured at all
    Fleet.Setup none = new Fleet.Setup();
    none.secrets = false;
    assertThatThrownBy(() -> f.start(none))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("no secrets store");
  }

  @Test
  void anotherSecretNameHoldsTheKeyWhenTold() {
    Fleet.Setup s = new Fleet.Setup();
    s.options = b -> b.keyRef(SecretRef.parse("keys:customer-data-key"));
    Fleet.Replica r = f.replica(s);
    String sealed = r.seal(ACME, IDENTITY_NUMBER, NUMBER);
    assertThat(f.keys.memory.lookup(ACME, "customer-data-key")).isPresent();
    assertThat(f.keys.ring(ACME)).isEmpty();
    r.mustOpen(ACME, IDENTITY_NUMBER, sealed, "opened:" + NUMBER);
    assertThat(r.p.toString()).contains("3 fields").contains("keys:customer-data-key");
  }

  // ---- an application's own tests ----------------------------------------------------------------------

  /**
   * How an application tests code that seals and opens: the memory secret store and the memory lock
   * store, given where the service gives the platform driver and a shared lock store.
   */
  @Test
  void anApplicationTestsItsProtectedFieldsWithTheMemoryStores() {
    MemorySecretStore keys = new MemorySecretStore();
    App app =
        App.create(
            "app-protect",
            AppOptions.builder().configDirectory(dir).environment(Map.of("APP_ENV", "test")).build());
    SecretResolver.declare(app);
    Locks.declare(app);
    Protector.declare(app);
    try (Running<Protector> running =
        app.start(
            b -> {
              SecretResolver resolver = SecretResolver.builder(b).store("keys", SecretStores.memory(keys)).build();
              Locks locks = Locks.of(Locks.memory(b));
              return Protector.builder(b, resolver)
                  .field(IDENTITY_NUMBER)
                  .field(EMAIL)
                  .locks(locks.defaultInstance())
                  .build();
            })) {
      Protector protector = running.services();
      Context cx = Context.of(ACME);

      String sealed = protector.seal(cx, IDENTITY_NUMBER, ProtectedValue.of(NUMBER));
      // the test reads what the code under test stored: one key for the client
      assertThat(keys.lookup(ACME, Protector.DEFAULT_KEY_NAME)).isPresent();
      // and plays the operator: a client whose key is gone reads as erased
      keys.delete(ACME, Protector.DEFAULT_KEY_NAME);
      assertThat(protector.open(cx, IDENTITY_NUMBER, sealed)).isInstanceOf(Opening.Erased.class);
    }
  }
}
