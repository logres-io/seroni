package io.logres.seroni.ui.kit;

import static org.assertj.core.api.Assertions.assertThat;

import gg.jte.Content;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * The calls the docs site shows for the components added on 2026-12-03 (framework/ui/forms,
 * framework/ui/charts, framework/ui/server-rendered) are compiled and rendered here, so a record
 * whose components change breaks this test before it breaks a reader.
 */
class DocumentedCallsTest {

  private record BookingForm(String due, String today, String start, String qty, String pickupDate, List<String> labels) {}

  private record Order(String id) {}

  private final BookingForm f = new BookingForm("2026-12-24", "2026-12-03", "09:30", "3", "2026-12-12", List.of("urgent"));
  private final Order o = new Order("7");
  private final String month = "2026-12";
  private final List<String> fullDays = List.of("2026-12-25");

  @Test
  void theFormControlsOfTheFormsPageRender() {
    Map<String, Content> calls = new LinkedHashMap<>();
    calls.put("date", Kit.dateInput(new Props.DateInput("due", "due", f.due(), f.today(), null, true, false, false, null, null, null)));
    calls.put("time", Kit.timeInput(new Props.TimeInput("start", "start", f.start(), "08:00", "17:00", "900", false, false, false, null, null, null)));
    calls.put("number", Kit.numberInput(new Props.NumberInput("qty", "qty", f.qty(), "1", "99", null, null, false, false, false, null, null, null)));
    calls.put(
        "calendar, form",
        Kit.calendar(
            new Props.Calendar(
                "pickup", month, f.pickupDate(), null, f.today(), null, fullDays, null, null,
                "pickupDate", null,
                "/book?month=" + Kit.shiftMonth(month, -1),
                "/book?month=" + Kit.shiftMonth(month, 1),
                Map.of("data-on:click__prevent", "@get(el.href)"), null,
                true, false, null)));
    calls.put(
        "calendar, links",
        Kit.calendar(
            new Props.Calendar(
                "cal", month, f.pickupDate(), f.today(), null, null, null, null, null,
                null, date -> "/schedule?day=" + date,
                "/schedule?month=" + Kit.shiftMonth(month, -1),
                "/schedule?month=" + Kit.shiftMonth(month, 1),
                null, null,
                false, false, null)));
    calls.put("tags", Kit.tagInput(new Props.TagInput("labels", "labels", f.labels(), "Add a label", 5, 24, false, false, null, null, null)));
    calls.put(
        "upload",
        Kit.fileUpload(new Props.FileUpload("doc", "doc", null, "PDF, up to 10 MB", ".pdf,application/pdf", false, true, false, false, null, 10L << 20, null, null)));
    rendersAll(calls);

    List<String> posted = List.of("urgent", "cold, fragile");
    List<String> labels = Kit.tagValues(posted);
    assertThat(labels).containsExactly("urgent", "cold", "fragile");
    assertThat(Kit.validMonth(month)).isTrue();
    assertThat(Kit.validMonth("2026-13")).isFalse();
  }

  @Test
  void theChartsOfTheChartsPageRender() {
    Map<String, Content> calls = new LinkedHashMap<>();
    calls.put(
        "bar chart",
        Kit.barChart(
            new Props.BarChart(
                "Orders by channel", false, "channel-chart",
                List.of("Q1", "Q2", "Q3", "Q4"),
                List.of(
                    new Props.ChartSeries("Web", List.of(1250.0, 1410.0, 1380.0, 1720.0)),
                    new Props.ChartSeries("Phone", List.of(640.0, 590.0, 505.5, 480.0))),
                false, 0, 0, null, "Quarter", null)));
    calls.put(
        "line chart",
        Kit.lineChart(
            new Props.LineChart(
                "Open tickets", false, null,
                List.of("Oct", "Nov", "Dec"),
                List.of(new Props.ChartSeries("Support", List.of(41.0, 37.0, 52.0))),
                true, 0, 0, null, "Month", null)));
    calls.put(
        "sparkline",
        Kit.sparkline(
            new Props.Sparkline(
                List.of(12.0, 18.0, 9.0, 24.0, 31.0, 7.0, 14.0, 22.0, 19.0, 27.0, 31.0, 18.0, 15.0, 29.0),
                "Orders, last 14 days", 0, 0, null)));
    rendersAll(calls);
  }

  @Test
  void theNavigationComponentsOfTheServerRenderedPageRender() {
    Map<String, Content> calls = new LinkedHashMap<>();
    Content cells = Kit.tableCell(new Props.TD(0, null, null), Markup.text("Acme"));
    calls.put("row", Kit.tableRow(new Props.TR(false, false, "row-" + o.id(), null, Markup.openContextMenu("order-" + o.id() + "-ctx")), cells));
    calls.put(
        "context menu",
        Kit.contextMenu(
            new Props.ContextMenu(
                "order-" + o.id() + "-ctx", "Actions for order " + o.id(),
                List.of(
                    new Props.RowAction("eye", "Open", "/orders/" + o.id(), null, false, null),
                    new Props.RowAction("trash-2", "Cancel order…", null, Markup.openModal("cancel-" + o.id()), true, null)))));
    calls.put(
        "palette",
        Kit.commandPalette(
            new Props.CommandPalette(
                "cmd", "cmdQuery", null, null,
                List.of(
                    new Props.CommandGroup("Go to", List.of(new Props.CommandItem("Orders", "/orders", "box", null, "sales", null))),
                    new Props.CommandGroup(
                        "Actions",
                        List.of(new Props.CommandItem("Sign out", null, "log-out", null, null, Map.of("data-on:click", "@post('/auth/logout', {retryMaxCount: 0})"))))),
                null, false, null)));
    calls.put("palette button", Kit.button(new Props.Button("outline", null, null, null, false, "search", null, Markup.openModal("cmd")), Markup.text("Search")));
    calls.put(
        "stepper",
        Kit.stepper(
            new Props.Stepper(
                "Checkout",
                List.of(
                    new Props.Step("cart", "Cart", null, "/checkout/cart"),
                    new Props.Step("delivery", "Delivery", null, null),
                    new Props.Step("payment", "Payment", null, null)),
                "delivery", false, null, null)));
    calls.put(
        "tree",
        Kit.tree(
            new Props.Tree(
                null, "Categories",
                List.of(
                    new Props.TreeNode(
                        "Beverages", null, null, false, false, null, true, "cat-7-children",
                        Map.of("data-on:toggle__once", "el.open && @get('/ui/categories/7/children')")),
                    new Props.TreeNode("Snacks", "/categories/9", null, true, false, null, false, null, null)),
                null)));
    calls.put(
        "tree items",
        Kit.treeItems(List.of(new Props.TreeNode("Cola", "/categories/71", null, false, false, null, false, null, null))));
    calls.put(
        "timeline",
        Kit.timeline(
            new Props.Timeline(
                "Order history",
                List.of(
                    new Props.TimelineItem("delivered", "Delivered", Instant.parse("2026-12-03T09:15:00Z"), false, "Thabo N.", null, "check", "success"),
                    new Props.TimelineItem(null, "Order placed", Instant.parse("2026-12-02T14:01:00Z"), false, null, null, null, null)),
                null),
            Map.of("delivered", Markup.text("Signed for at reception."))));
    rendersAll(calls);
  }

  private static void rendersAll(Map<String, Content> calls) {
    calls.forEach((name, call) -> assertThat(Markup.render(call)).as(name).isNotBlank());
  }
}
