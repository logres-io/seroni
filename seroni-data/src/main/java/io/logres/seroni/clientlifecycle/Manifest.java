package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import java.util.List;

/**
 * The export's {@code manifest.json}: each file's key, size and SHA-256.
 *
 * @param client the client's code
 * @param run the export's run
 * @param createdAt when the manifest was written
 * @param files the files
 */
public record Manifest(String client, String run, Instant createdAt, List<ExportFile> files) {

  /** Copies the list. */
  public Manifest {
    files = List.copyOf(files);
  }
}
