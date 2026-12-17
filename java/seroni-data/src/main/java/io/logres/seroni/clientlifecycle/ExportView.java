package io.logres.seroni.clientlifecycle;

import io.logres.seroni.longrun.RunView;
import java.util.List;

/**
 * The latest export of a client: its run and, once it succeeded, its files.
 *
 * @param run the export's run
 * @param files the files of the manifest; empty until the run succeeded
 */
public record ExportView(RunView run, List<ExportFile> files) {

  /** Copies the list. */
  public ExportView {
    files = List.copyOf(files);
  }
}
