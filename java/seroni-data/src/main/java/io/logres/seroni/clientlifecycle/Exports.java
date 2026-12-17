package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import java.util.ArrayList;
import java.util.List;

/** Where an export's files are: {@code clients/{client}/exports/{run}/...}. */
final class Exports {

  private Exports() {}

  /** The prefix of every export of a client. */
  static String prefix(ClientId client) {
    return "clients/" + client.value() + "/exports/";
  }

  /** The key of an export's manifest. */
  static String manifestKey(ClientId client, String run) {
    return prefix(client) + run + "/manifest.json";
  }

  /** The files of {@code into} with {@code more} added; a file written again replaces the one with its key. */
  static List<ExportFile> merge(List<ExportFile> into, List<ExportFile> more) {
    List<ExportFile> out = new ArrayList<>(into);
    for (ExportFile f : more) {
      out.removeIf(e -> e.key().equals(f.key()));
      out.add(f);
    }
    return out;
  }
}
