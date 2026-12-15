package io.logres.seroni.partitions.admin;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminApi.Page;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.App;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import io.logres.seroni.partitions.ArchiveRecord;
import io.logres.seroni.partitions.EnsureResult;
import io.logres.seroni.partitions.PartitionRefusedException;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.TableStatus;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionArchive;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionEnsureBody;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionEnsureResult;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionPassBody;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionPassResult;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionPassResults;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionTable;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionTableList;
import io.logres.seroni.partitions.admin.PartitionsAdminApi.AdminPartitionTableSummary;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/** Linear Declare &rarr; Build entry point for the operators-only partitions admin section. */
public final class PartitionsAdmin {

  /** The module id. */
  public static final String ID = "admin-partitions";

  /** The id of the section. */
  public static final String SECTION_ID = "partitions";

  private static final String ABSENT_TABLE_PREFIX = "no declared table is named '";

  private PartitionsAdmin() {}

  /**
   * The permission that opens the section and reads it: {@code {app}:admin:partitions:view}.
   *
   * @param application the application code
   * @return the permission
   */
  public static String view(ApplicationCode application) {
    return application.value() + ":admin:partitions:view";
  }

  /**
   * The permission of the two actions (run a pass, ensure a range): {@code
   * {app}:admin:partitions:manage}.
   *
   * @param application the application code
   * @return the permission
   */
  public static String manage(ApplicationCode application) {
    return application.value() + ":admin:partitions:manage";
  }

  /**
   * The declared section, without handlers: what the registry, the OpenAPI document and a
   * permission check see. A test of the operators-only rules uses it without a database.
   *
   * @param application the application code
   * @return the section
   */
  public static AdminSection section(ApplicationCode application) {
    PartitionsAdminApi.Operations ops =
        new PartitionsAdminApi.Operations(view(application), manage(application));
    return buildSection(application, ops);
  }

  private static AdminSection buildSection(
      ApplicationCode application, PartitionsAdminApi.Operations ops) {
    return AdminSection.of(SECTION_ID, "Partitions", "/admin/partitions", view(application))
        .icon("i-lucide-database")
        .description(
            "The partitioned tables: their partitions, retention and archives, for platform operators.")
        .operatorsOnly()
        .serving(ops.list, ops.get, ops.archives, ops.pass, ops.ensure);
  }

  /** Declares the operators-only partitions admin section and its OpenAPI operations. */
  public static Declared declare(App app, ApplicationCode application) {
    PartitionsAdminApi.Operations ops =
        new PartitionsAdminApi.Operations(view(application), manage(application));
    AdminSection section = buildSection(application, ops);
    Admin.section(app.module(ID), section);
    return new Declared(ops, section);
  }

  /** Declared partitions admin section; call {@link #mount(Routes, Partitions)} during build. */
  public static final class Declared {
    private final PartitionsAdminApi.Operations operations;
    private final AdminSection section;

    private Declared(PartitionsAdminApi.Operations operations, AdminSection section) {
      this.operations = operations;
      this.section = section;
    }

    public AdminSection section() {
      return section;
    }

    /** Mounts {@code /api/admin/partitions/*} routes backed by {@code partitions}. */
    public void mount(Routes routes, Partitions partitions) {
      Routes own = routes.forModule(ID);
      own.bind(
          operations.list,
          r -> {
            List<AdminPartitionTableSummary> tables = new ArrayList<>();
            for (TableStatus st : partitions.status()) {
              tables.add(PartitionsAdminApi.summaryOf(st));
            }
            return Outcome.ok(new AdminPartitionTableList(List.copyOf(tables)));
          });

      own.bind(
          operations.get,
          r -> {
            String table = r.path(PartitionsAdminApi.TABLE);
            AdminPartitionTable found =
                partitions
                    .tableStatus(table)
                    .map(PartitionsAdminApi::tableOf)
                    .orElseThrow(() -> notFound(table));
            return Outcome.ok(found);
          });

      own.bind(
          operations.archives,
          r -> {
            String table = r.path(PartitionsAdminApi.TABLE);
            int limit =
                Math.max(1, Math.min(Partitions.MAX_ARCHIVE_PAGE, r.query(PartitionsAdminApi.LIMIT)));
            String after = r.query(PartitionsAdminApi.AFTER);
            String from = after == null ? "" : after;
            List<ArchiveRecord> records;
            try {
              records = partitions.archives(table, from, limit + 1);
            } catch (PartitionRefusedException e) {
              throw refused(e, table);
            }
            boolean more = records.size() > limit;
            if (!more && records.size() == limit && limit == Partitions.MAX_ARCHIVE_PAGE) {
              more = !partitions.archives(table, records.get(limit - 1).partition(), 1).isEmpty();
            }
            List<AdminPartitionArchive> items = new ArrayList<>();
            for (int i = 0; i < Math.min(limit, records.size()); i++) {
              items.add(PartitionsAdminApi.archiveOf(records.get(i)));
            }
            String cursor = more ? records.get(limit - 1).partition() : null;
            return Outcome.ok(new Page<>(List.copyOf(items), cursor));
          });

      own.bind(
          operations.pass,
          r -> {
            AdminPartitionPassBody body = r.body();
            String table = body.table() == null ? "" : body.table();
            List<io.logres.seroni.partitions.PassResult> results;
            try {
              results = partitions.runPass(r.context(), table);
            } catch (PartitionRefusedException e) {
              throw refused(e, table);
            }
            List<AdminPartitionPassResult> out = new ArrayList<>();
            for (io.logres.seroni.partitions.PassResult res : results) {
              out.add(PartitionsAdminApi.passResultOf(res));
            }
            return Outcome.ok(new AdminPartitionPassResults(List.copyOf(out)));
          });

      own.bind(
          operations.ensure,
          r -> {
            String table = r.path(PartitionsAdminApi.TABLE);
            AdminPartitionEnsureBody body = r.body();
            Instant from = Objects.requireNonNull(body.from());
            Instant to = Objects.requireNonNull(body.to());
            EnsureResult res;
            try {
              res = partitions.ensureAs(r.context(), table, from, to);
            } catch (PartitionRefusedException e) {
              throw refused(e, table);
            }
            return Outcome.ok(new AdminPartitionEnsureResult(res.created(), res.alreadyDue()));
          });
    }
  }

  private static HttpException notFound(String table) {
    return new HttpException(404, "PARTITION_TABLE_NOT_FOUND", ABSENT_TABLE_PREFIX + table + "'");
  }

  private static HttpException refused(PartitionRefusedException e, String table) {
    return switch (e.reason()) {
      case TABLE_NOT_DECLARED -> notFound(table);
      case PASS_RUNNING ->
          new HttpException(
              409, "PARTITION_PASS_RUNNING", "another pass is running; try again when it has ended");
      case RANGE_INVALID ->
          new HttpException(400, "PARTITION_RANGE_INVALID", withoutPrefix(e, "range is invalid: "));
      case RANGE_TOO_LARGE ->
          new HttpException(
              400,
              "PARTITION_RANGE_TOO_LARGE",
              withoutPrefix(e, "range needs too many partitions: "));
      case DETACHED_LEFTOVER ->
          new HttpException(
              409,
              "PARTITION_DETACHED_LEFTOVER",
              withoutPrefix(e, "a detached table has the name of a partition: "));
    };
  }

  private static String withoutPrefix(PartitionRefusedException e, String prefix) {
    @Nullable String text = e.getMessage();
    if (text == null) {
      return "";
    }
    return text.startsWith(prefix) ? text.substring(prefix.length()) : text;
  }
}
