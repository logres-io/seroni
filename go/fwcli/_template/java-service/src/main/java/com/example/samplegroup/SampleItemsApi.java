package com.example.samplegroup;

import static io.logres.seroni.validate.Rules.maxLength;
import static io.logres.seroni.validate.Rules.notBlank;

import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.QueryParam;
import io.logres.seroni.http.TypeRef;
import io.logres.seroni.validate.Validator;
import java.time.Instant;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * Typed HTTP operations, wire records, permissions and admin section for {@link SampleItem}.
 * Declared in {@link Application} so both the router and {@code web/openapi.json} read one source
 * of truth.
 */
public final class SampleItemsApi {

  private SampleItemsApi() {}

  /** Who may list and read sample items. */
  public static final String READ = "sample-app:sample-domain:sample-item:read";

  /** Who may open and close sample items. */
  public static final String MANAGE = "sample-app:sample-domain:sample-item:manage";

  /** Who may read the sample items admin overview. */
  public static final String ADMIN_VIEW = "sample-app:admin:sample-items:view";

  // ---- wire types -------------------------------------------------------------------------------

  /**
   * Wire representation of a sample item.
   *
   * @param id the sample item id
   * @param title the display title
   * @param status open or closed
   * @param version optimistic-locking version
   * @param createdAt when it was opened
   * @param updatedAt when it last changed
   */
  public record SampleItemView(
      String id,
      String title,
      SampleItemStatus status,
      long version,
      Instant createdAt,
      Instant updatedAt) {

    static SampleItemView of(SampleItem item) {
      return new SampleItemView(
          item.id().value(),
          item.title(),
          item.status(),
          item.version(),
          item.createdAt(),
          item.updatedAt());
    }
  }

  /**
   * One page of a cursor-paginated list.
   *
   * @param <T> the item type
   * @param items the items on this page
   * @param nextCursor pass as {@code after} for the next page; absent on the last page
   */
  public record Page<T>(List<T> items, @Nullable String nextCursor) {}

  /**
   * Request body to open a sample item.
   *
   * @param title the display title
   */
  public record OpenSampleItemBody(String title) {
    static final Validator<OpenSampleItemBody> V =
        Validator.of(OpenSampleItemBody.class)
            .field("title", OpenSampleItemBody::title, notBlank(), maxLength(200));
  }

  /**
   * Counts shown in the admin overview section.
   *
   * @param open number of open sample items
   * @param closed number of closed sample items
   */
  public record SampleItemsOverview(int open, int closed) {}

  // ---- parameters and operations ----------------------------------------------------------------

  /** The sample item id in the path. */
  public static final PathParam<String> SAMPLE_ITEM_ID = PathParam.string("sampleItemId");

  /** Optional status filter. */
  public static final QueryParam<@Nullable SampleItemStatus> STATUS =
      QueryParam.enumOf("status", SampleItemStatus.class).optional();

  /** Maximum number of items returned per page. */
  public static final QueryParam<Integer> LIMIT = QueryParam.integer("limit").defaultValue(50);

  /** Cursor from the previous page's {@code nextCursor}. */
  public static final QueryParam<@Nullable String> AFTER = QueryParam.string("after").optional();

  /** {@code GET /api/sample-items}. */
  public static final Operation<NoBody, Page<SampleItemView>> LIST =
      Operation.get("/api/sample-items", new TypeRef<Page<SampleItemView>>() {})
          .id("listSampleItems")
          .summary("List the client's sample items, newest first")
          .tag("sample-items")
          .query(STATUS, LIMIT, AFTER)
          .permission(READ)
          .build();

  /** {@code GET /api/sample-items/{sampleItemId}}. */
  public static final Operation<NoBody, SampleItemView> GET =
      Operation.get("/api/sample-items/{sampleItemId}", SampleItemView.class)
          .id("getSampleItem")
          .summary("Read a sample item")
          .tag("sample-items")
          .path(SAMPLE_ITEM_ID)
          .permission(READ)
          .error(404, "SAMPLE_ITEM_NOT_FOUND", "there is no such sample item")
          .build();

  /** {@code POST /api/sample-items}. */
  public static final Operation<OpenSampleItemBody, SampleItemView> OPEN =
      Operation.post("/api/sample-items", OpenSampleItemBody.V, SampleItemView.class)
          .id("openSampleItem")
          .summary("Open a sample item")
          .tag("sample-items")
          .status(201)
          .permission(MANAGE)
          .build();

  /** {@code POST /api/sample-items/{sampleItemId}/close}. */
  public static final Operation<NoBody, SampleItemView> CLOSE =
      Operation.post("/api/sample-items/{sampleItemId}/close", SampleItemView.class)
          .id("closeSampleItem")
          .summary("Close a sample item")
          .tag("sample-items")
          .path(SAMPLE_ITEM_ID)
          .permission(MANAGE)
          .error(404, "SAMPLE_ITEM_NOT_FOUND", "there is no such sample item")
          .error(
              409,
              "STALE_AGGREGATE",
              "the sample item was changed by someone else; reload it and try again")
          .build();

  /** {@code GET /api/admin/sample-items/overview}. */
  public static final Operation<NoBody, SampleItemsOverview> ADMIN_OVERVIEW =
      Operation.get("/api/admin/sample-items/overview", SampleItemsOverview.class)
          .id("getAdminSampleItemsOverview")
          .summary("Count the client's sample items by status")
          .tag("admin")
          .permission(ADMIN_VIEW)
          .build();

  /** Admin section mounted under {@code /admin/sample-items}. */
  public static final AdminSection ADMIN_SECTION =
      AdminSection.of("sample-items", "Sample items", "/admin/sample-items", ADMIN_VIEW)
          .icon("i-lucide-layers")
          .description("Overview of open and closed sample items.")
          .serving(ADMIN_OVERVIEW);
}
