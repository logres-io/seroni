package io.logres.seroni.ui.kit;

import gg.jte.Content;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.BiFunction;
import org.jspecify.annotations.Nullable;

/** Fixture directory name to the kit function that renders it (the Go test's {@code renderers}). */
final class Renderers {

  /** The slots a fixture fills; asking for one marks it used so unused slots can be reported. */
  static final class Slots {
    private final Map<String, String> html;
    final Set<String> used = new HashSet<>();

    Slots(Map<String, String> html) {
      this.html = html;
    }

    @Nullable Content get(String name) {
      String s = html.get(name);
      if (s == null) {
        return null;
      }
      used.add(name);
      return Markup.raw(s);
    }
  }

  record Renderer(Class<?> props, BiFunction<Object, Slots, Content> fn) {}

  static final Map<String, Renderer> ALL = new LinkedHashMap<>();

  @SuppressWarnings("unchecked")
  private static <P> void r(String name, Class<P> props, BiFunction<P, Slots, Content> fn) {
    ALL.put(name, new Renderer(props, (p, s) -> fn.apply((P) p, s)));
  }

  /** search-select fixtures: {@code href} is a string with {@code {value}} (search-select.md, Props). */
  record SearchSelectFixture(
      String id,
      @Nullable String label,
      @Nullable List<Props.Option> options,
      @Nullable String selected,
      String href,
      @Nullable String placeholder,
      String signal,
      @Nullable String emptyText,
      @Nullable Map<String, Object> optionAttrs,
      @Nullable String name,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      boolean embedded,
      @Nullable String cls) {}

  /** calendar fixtures: {@code href} is a string with {@code {date}} (calendar.md, Props). */
  record CalendarFixture(
      String id,
      String month,
      @Nullable String selected,
      @Nullable String today,
      @Nullable String min,
      @Nullable String max,
      @Nullable List<String> disabledDates,
      @Nullable List<Props.CalendarMark> marks,
      @Nullable String weekStart,
      @Nullable String name,
      @Nullable String href,
      @Nullable String prevHref,
      @Nullable String nextHref,
      @Nullable Map<String, Object> navAttrs,
      @Nullable Map<String, Object> dayAttrs,
      boolean required,
      boolean disabled,
      @Nullable String cls) {}

  static {
    r(
        "search-select",
        SearchSelectFixture.class,
        (f, s) ->
            Kit.searchSelect(
                new Props.SearchSelect(
                    f.id(),
                    f.label(),
                    f.options(),
                    f.selected(),
                    v -> f.href() == null ? "" : f.href().replace("{value}", v),
                    f.placeholder(),
                    f.signal(),
                    f.emptyText(),
                    f.optionAttrs(),
                    f.name(),
                    f.required(),
                    f.disabled(),
                    f.invalid(),
                    f.describedBy(),
                    f.embedded(),
                    f.cls())));
    r("badge", Props.Badge.class, (p, s) -> Kit.badge(p, nn(s.get("default"))));
    r("tag", Props.Tag.class, (p, s) -> Kit.tag(p));
    r("alert", Props.Alert.class, (p, s) -> Kit.alert(p, s.get("default")));
    r("flash-banner", Props.FlashBanner.class, (p, s) -> Kit.flashBanner(p));
    r("flash-message", Props.FlashMessage.class, (p, s) -> Kit.flashMessage(p));
    r("flash-stack", Props.FlashStack.class, (p, s) -> Kit.flashStack(p, s.get("default")));
    r("spinner", Props.Spinner.class, (p, s) -> Kit.spinner(p));
    r("skeleton", Props.Skeleton.class, (p, s) -> Kit.skeleton(p));
    r("breadcrumb", Props.Breadcrumb.class, (p, s) -> Kit.breadcrumb(p));
    r("empty-state", Props.EmptyState.class, (p, s) -> Kit.emptyState(p));
    r("page-header", Props.PageHeader.class, (p, s) -> Kit.pageHeader(p, s.get("actions")));
    r("button", Props.Button.class, (p, s) -> Kit.button(p, s.get("default")));
    r("legacy-button", Props.LegacyButton.class, (p, s) -> Kit.legacyButton(p, s.get("default")));
    r("icon-button", Props.IconButton.class, (p, s) -> Kit.iconButton(p));
    r("input", Props.Input.class, (p, s) -> Kit.input(p));
    r("textarea", Props.Textarea.class, (p, s) -> Kit.textarea(p));
    r("select", Props.Select.class, (p, s) -> Kit.select(p));
    r("checkbox", Props.Checkbox.class, (p, s) -> Kit.checkbox(p));
    r("switch", Props.Switch.class, (p, s) -> Kit.switchControl(p));
    r("label", Props.Label.class, (p, s) -> Kit.label(p, s.get("default")));
    r("field", Props.Field.class, (p, s) -> Kit.field(p, s.get("default")));
    r("field-group", Props.FieldGroup.class, (p, s) -> Kit.fieldGroup(p, s.get("default")));
    r("form-field", Props.FormField.class, (p, s) -> Kit.formField(p, s.get("default")));
    r("search-input", Props.SearchInput.class, (p, s) -> Kit.searchInput(p));
    r("filter-select", Props.FilterSelect.class, (p, s) -> Kit.filterSelect(p));
    r("toggle-group", Props.ToggleGroup.class, (p, s) -> Kit.toggleGroup(p));
    r("table", Props.Table.class, (p, s) -> Kit.table(p, s.get("default")));
    r("table-row", Props.TR.class, (p, s) -> Kit.tableRow(p, s.get("default")));
    r("table-head", Props.TH.class, (p, s) -> Kit.tableHead(p, s.get("default")));
    r("table-cell", Props.TD.class, (p, s) -> Kit.tableCell(p, s.get("default")));
    r("sortable-header", Props.SortableHeader.class, (p, s) -> Kit.sortableHeader(p));
    r("empty-row", Props.EmptyRow.class, (p, s) -> Kit.emptyRow(p));
    r("data-table", Props.DataTable.class, (p, s) -> Kit.dataTable(p, s.get("default")));
    r("row-actions", Props.RowActions.class, (p, s) -> Kit.rowActions(p));
    r("table-toolbar", Props.TableToolbar.class, (p, s) -> Kit.tableToolbar(p, s.get("filters"), s.get("actions")));
    r("table-toolbar-state", Props.TableToolbarState.class, (p, s) -> Kit.tableToolbarState(p));
    r("pagination", Props.Pagination.class, (p, s) -> Kit.pagination(p));
    r("cursor-pager", Props.CursorPager.class, (p, s) -> Kit.cursorPager(p));
    r("paginator", Props.Paginator.class, (p, s) -> Kit.paginator(p));
    r("local-time", Props.LocalTime.class, (p, s) -> Kit.localTime(p));
    r("local-number", Props.LocalNumber.class, (p, s) -> Kit.localNumber(p));
    r("local-money", Props.LocalMoney.class, (p, s) -> Kit.localMoney(p));
    r("local-quantity", Props.LocalQuantity.class, (p, s) -> Kit.localQuantity(p));
    r("date-range", Props.DateRange.class, (p, s) -> Kit.dateRange(p));
    r(
        "tabs",
        Props.Tabs.class,
        (p, s) -> {
          Map<String, Content> panels = new HashMap<>();
          for (Props.TabItem t : p.tabs()) {
            Content c = s.get(t.value());
            if (c != null) {
              panels.put(t.value(), c);
            }
          }
          return Kit.tabs(p, panels);
        });
    r("dialog", Props.Dialog.class, (p, s) -> Kit.dialog(p, s.get("default"), s.get("footer")));
    r("confirm-dialog", Props.ConfirmDialog.class, (p, s) -> Kit.confirmDialog(p));
    r("sheet", Props.Sheet.class, (p, s) -> Kit.sheet(p, s.get("default"), s.get("footer")));
    r(
        "drawer",
        Props.Drawer.class,
        (p, s) -> Kit.drawer(p, s.get("default"), s.get("extras"), s.get("footer")));
    r(
        "drawer-content",
        Props.Drawer.class,
        (p, s) -> Kit.drawerContent(p, s.get("default"), s.get("extras"), s.get("footer")));
    r("form-dialog", Props.FormDialog.class, (p, s) -> Kit.formDialog(p, s.get("default")));
    r(
        "form-section",
        Props.FormSection.class,
        (p, s) -> Kit.formSection(p, s.get("default"), s.get("actions")));
    r("detail-field", Props.DetailField.class, (p, s) -> Kit.detailField(p, s.get("default")));
    r("autocomplete", Props.Autocomplete.class, (p, s) -> Kit.autocomplete(p));
    r(
        "autocomplete-options",
        Props.AutocompleteOptions.class,
        (p, s) -> Kit.autocompleteOptions(p));
    r("pick-list", Props.PickList.class, (p, s) -> Kit.pickList(p));
    r("multi-select", Props.MultiSelect.class, (p, s) -> Kit.multiSelect(p));
    r("code-chips", Props.CodeChips.class, (p, s) -> Kit.codeChips(p));
    r("code-block", Props.CodeBlock.class, (p, s) -> Kit.codeBlock(p, s.get("default")));
    r("code-editor", Props.CodeEditor.class, (p, s) -> Kit.codeEditor(p));
    r("diagram", Props.Diagram.class, (p, s) -> Kit.diagram(p, s.get("default")));
    r("markdown", Props.Markdown.class, (p, s) -> Kit.markdown(p));
    r("password-input", Props.PasswordInput.class, (p, s) -> Kit.passwordInput(p));
    r("secret-ref-input", Props.SecretRefInput.class, (p, s) -> Kit.secretRefInput(p));
    r("permission-denied-dialog", Props.PermissionDeniedDialog.class, (p, s) -> Kit.permissionDeniedDialog(p));
    r(
        "tab-list",
        Props.TabList.class,
        (p, s) -> {
          Map<String, Content> panels = new HashMap<>();
          for (Props.TabItem t : p.tabs()) {
            Content c = s.get(t.value());
            if (c != null) {
              panels.put(t.value(), c);
            }
          }
          return Kit.tabList(p, panels);
        });
    r(
        "accordion",
        Props.Accordion.class,
        (p, s) -> {
          Map<String, Content> panels = new HashMap<>();
          for (Props.AccordionItem it : p.itemList()) {
            Content c = s.get(it.value());
            if (c != null) {
              panels.put(it.value(), c);
            }
          }
          return Kit.accordion(p, panels);
        });
    r("alert-dialog", Props.AlertDialog.class, (p, s) -> Kit.alertDialog(p));
    r("avatar", Props.Avatar.class, (p, s) -> Kit.avatar(p));
    r("card", Props.Card.class, (p, s) -> Kit.card(p, s.get("default"), s.get("footer")));
    r("dirty-form", Props.DirtyForm.class, (p, s) -> Kit.dirtyForm(p, s.get("default")));
    r("dropdown-menu", Props.DropdownMenu.class, (p, s) -> Kit.dropdownMenu(p, s.get("trigger"), s.get("items")));
    r("hover-card", Props.HoverCard.class, (p, s) -> Kit.hoverCard(p, s.get("trigger"), s.get("default")));
    r("json-block", Props.JsonBlock.class, (p, s) -> Kit.jsonBlock(p));
    r("kbd", Props.Kbd.class, (p, s) -> Kit.kbd(p));
    r("progress", Props.Progress.class, (p, s) -> Kit.progress(p));
    r("radio-group", Props.RadioGroup.class, (p, s) -> Kit.radioGroup(p));
    r("separator", Props.Separator.class, (p, s) -> Kit.separator(p));
    r("tooltip", Props.Tooltip.class, (p, s) -> Kit.tooltip(p, s.get("trigger")));
    r("app-shell", Props.AppShell.class, (p, s) -> Kit.appShell(p, s.get("default")));
    r("app-sidebar", Props.AppShell.class, (p, s) -> Kit.appSidebar(p));
    r("nav-flyouts", Props.AppShell.class, (p, s) -> Kit.navFlyouts(p));
    r("user-menu", Props.AppShell.class, (p, s) -> Kit.userMenu(p));
    r("date-input", Props.DateInput.class, (p, s) -> Kit.dateInput(p));
    r("time-input", Props.TimeInput.class, (p, s) -> Kit.timeInput(p));
    r("number-input", Props.NumberInput.class, (p, s) -> Kit.numberInput(p));
    r("tag-input", Props.TagInput.class, (p, s) -> Kit.tagInput(p));
    r("file-upload", Props.FileUpload.class, (p, s) -> Kit.fileUpload(p));
    r("stepper", Props.Stepper.class, (p, s) -> Kit.stepper(p));
    r("tree", Props.Tree.class, (p, s) -> Kit.tree(p));
    r("context-menu", Props.ContextMenu.class, (p, s) -> Kit.contextMenu(p));
    r("context-region", Props.ContextRegion.class, (p, s) -> Kit.contextRegion(p, s.get("default")));
    r("command-palette", Props.CommandPalette.class, (p, s) -> Kit.commandPalette(p));
    r(
        "timeline",
        Props.Timeline.class,
        (p, s) -> {
          Map<String, Content> bodies = new HashMap<>();
          for (Props.TimelineItem it : p.itemList()) {
            Content c = it.value() == null ? null : s.get(it.value());
            if (c != null) {
              bodies.put(it.value(), c);
            }
          }
          return Kit.timeline(p, bodies);
        });
    r(
        "calendar",
        CalendarFixture.class,
        (f, s) ->
            Kit.calendar(
                new Props.Calendar(
                    f.id(),
                    f.month(),
                    f.selected(),
                    f.today(),
                    f.min(),
                    f.max(),
                    f.disabledDates(),
                    f.marks(),
                    f.weekStart(),
                    f.name(),
                    f.href() == null ? null : date -> f.href().replace("{date}", date),
                    f.prevHref(),
                    f.nextHref(),
                    f.navAttrs(),
                    f.dayAttrs(),
                    f.required(),
                    f.disabled(),
                    f.cls())));
    r("bar-chart", Props.BarChart.class, (p, s) -> Kit.barChart(p));
    r("line-chart", Props.LineChart.class, (p, s) -> Kit.lineChart(p));
    r("sparkline", Props.Sparkline.class, (p, s) -> Kit.sparkline(p));
    r("long-run", Props.LongRun.class, (p, s) -> Kit.longRun(p));
    r("long-run-push", Props.LongRun.class, (p, s) -> Kit.longRun(p));
    r("push-listener", Props.PushListener.class, (p, s) -> Kit.pushListener(p));
  }

  private static Content nn(@Nullable Content c) {
    if (c == null) {
      throw new IllegalArgumentException("the fixture must fill the default slot");
    }
    return c;
  }

  private Renderers() {}

  static Map<String, String> noSlots() {
    return new HashMap<>();
  }
}
