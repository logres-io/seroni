package io.logres.seroni.longrun;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.io.TempDir;

/** A test class that starts rigs: each is closed after its test. */
abstract class Rigs {

  @TempDir Path dir;

  private final List<Rig> started = new ArrayList<>();
  private int next;

  Rig rig(Rig.Options options) throws Exception {
    Rig r = Rig.start(options, dir.resolve("app" + next++));
    started.add(r);
    return r;
  }

  Rig rig() throws Exception {
    return rig(Rig.Options.defaults());
  }

  List<String> refused(Rig.Options options) throws Exception {
    return Rig.refused(options, dir.resolve("app" + next++));
  }

  @AfterEach
  void closeRigs() {
    for (Rig r : started.reversed()) {
      r.close();
    }
    started.clear();
  }
}
