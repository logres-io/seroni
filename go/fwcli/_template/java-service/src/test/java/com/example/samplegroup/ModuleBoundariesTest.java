package com.example.samplegroup;

import io.logres.seroni.modules.ModuleBoundaries;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;

/** The modules reach each other only as {@code modules.yaml} says. */
class ModuleBoundariesTest {

  @Test
  void theModuleBoundariesHold() {
    ModuleBoundaries.verify(Path.of(""));
  }
}
