package io.logres.seroni.ui.kit;

import io.logres.seroni.http.Json;
import io.logres.seroni.ui.i18n.Messages;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The props of the kit's components, one record per component, named as the specs' Props tables
 * ({@code class} is {@code cls}, a Java keyword). A null (or false) is "absent": the spec's default
 * applies. {@code attrs} are extra attributes for the part the spec names ({@link Markup#attrs}).
 */
public final class Props {

  private Props() {}

  /** A (value, label) pair. */
  public record Option(String value, String label) {}

  // ---- the thirteen components that were spec-only (GU4)

  /**
   * One accordion item: its slot name and its heading.
   *
   * @param value names the item's slot, {@code [A-Za-z][A-Za-z0-9_-]*}
   * @param title the heading text (escaped)
   */
  public record AccordionItem(String value, String title) {}

  /**
   * accordion.md.
   *
   * @param name when set the items share it and are exclusive; absent = independent items
   * @param items the items; the slots are named by their {@code value}
   * @param open the {@code value} of the initially open item, absent = all closed
   * @param cls extra classes for the root
   */
  public record Accordion(
      @Nullable String name,
      @Nullable List<AccordionItem> items,
      @Nullable String open,
      @Nullable String cls) {

    /**
     * The items, never null.
     *
     * @return the items
     */
    public List<AccordionItem> itemList() {
      return items == null ? List.of() : items;
    }
  }

  /**
   * alert-dialog.md.
   *
   * @param id the dialog id; {@code {id}-title} and {@code {id}-desc} derive from it
   * @param title the heading
   * @param message the question
   * @param cancelLabel the Cancel button's text, default Cancel
   * @param confirmLabel the Confirm button's text, default Confirm
   * @param confirmVariant destructive (default) or primary
   * @param action when set the footer sits in a POST form to this URL
   * @param hiddenFields hidden inputs, rendered only with {@code action}
   * @param cls extra classes for the dialog
   */
  public record AlertDialog(
      String id,
      @Nullable String title,
      @Nullable String message,
      @Nullable String cancelLabel,
      @Nullable String confirmLabel,
      @Nullable String confirmVariant,
      @Nullable String action,
      @Nullable List<NameValue> hiddenFields,
      @Nullable String cls) {}

  /**
   * A name and a value (a hidden input of the alert dialog).
   *
   * @param name the name
   * @param value the value
   */
  public record NameValue(@Nullable String name, @Nullable String value) {}

  /**
   * avatar.md.
   *
   * @param size sm, md (default) or lg
   * @param src the image URL, absent = initials only
   * @param alt the image's alt text, empty = decorative
   * @param initials the fallback text
   * @param cls extra classes for the root
   */
  public record Avatar(
      @Nullable String size,
      @Nullable String src,
      @Nullable String alt,
      @Nullable String initials,
      @Nullable String cls) {}

  /**
   * card.md.
   *
   * @param title the heading text
   * @param description the description text
   * @param headingLevel 1 to 6, default 3
   * @param cls extra classes for the root
   */
  public record Card(
      @Nullable String title,
      @Nullable String description,
      @Nullable Integer headingLevel,
      @Nullable String cls) {

    /**
     * The heading level.
     *
     * @return 1 to 6, 3 when absent
     * @throws IllegalArgumentException outside 1 to 6
     */
    public int level() {
      int n = headingLevel == null ? 3 : headingLevel;
      if (n < 1 || n > 6) {
        throw new IllegalArgumentException("card heading level must be 1 to 6");
      }
      return n;
    }
  }

  /**
   * dirty-form.md.
   *
   * @param id the form id
   * @param signal the camelCase signal name, unique per page
   * @param saveLabel default Save
   * @param discardLabel default Discard
   * @param attrs extra attributes for the form
   * @param cls extra classes for the form
   */
  public record DirtyForm(
      String id,
      String signal,
      @Nullable String saveLabel,
      @Nullable String discardLabel,
      @Nullable Map<String, Object> attrs,
      @Nullable String cls) {

    private static final String SNAPSHOT = "new URLSearchParams(new FormData(el)).toString()";

    /**
     * The form's attributes: the signal, the snapshot, the dirty check, the reset handler, then the
     * caller's own.
     *
     * @return attributes for {@link Markup#attrs}
     */
    public Map<String, Object> formAttrs() {
      String sig = Markup.signal(signal);
      Map<String, Object> m = new java.util.LinkedHashMap<>();
      m.put("data-signals:" + Markup.signalAttr(sig), "false");
      m.put("data-init", "el.dataset.snapshot = " + SNAPSHOT);
      m.put("data-on:input", "$" + sig + " = " + SNAPSHOT + " !== el.dataset.snapshot");
      m.put("data-on:reset", "setTimeout(() => $" + sig + " = false)");
      m.put("data-on:submit", "void 0");
      if (attrs != null) {
        m.putAll(attrs);
      }
      return m;
    }

    /**
     * The signal read in an expression.
     *
     * @return {@code $signal}
     */
    public String dirty() {
      return "$" + Markup.signal(signal);
    }
  }

  /**
   * dropdown-menu.md.
   *
   * @param id the {@code <details>} id
   * @param align left (default) or right
   * @param cls extra classes for the root
   */
  public record DropdownMenu(String id, @Nullable String align, @Nullable String cls) {}

  /**
   * hover-card.md.
   *
   * @param id the content span's id
   * @param cls extra classes for the wrapper
   */
  public record HoverCard(String id, @Nullable String cls) {}

  /**
   * json-block.md.
   *
   * @param value any JSON value; objects keep their key order
   * @param attrs extra attributes for the {@code <pre>}
   * @param cls extra classes, after {@code fc-json}
   */
  public record JsonBlock(
      tools.jackson.databind.@Nullable JsonNode value,
      @Nullable Map<String, Object> attrs,
      @Nullable String cls) {}

  /**
   * kbd.md.
   *
   * @param keys the key texts: one renders a bare {@code <kbd>}, two or more a group; none is refused
   * @param cls extra classes for the lone kbd or the group
   */
  public record Kbd(@Nullable List<String> keys, @Nullable String cls) {
    /** Refuses an empty key list: a key hint with no key is a programming error. */
    public Kbd {
      if (keys == null || keys.isEmpty()) {
        throw new IllegalArgumentException("kbd: keys must not be empty (kbd.md Props)");
      }
    }
  }

  /**
   * progress.md.
   *
   * @param id optional element id
   * @param value absent = indeterminate; zero is a value
   * @param max default 100
   * @param label the {@code aria-label}
   * @param cls extra classes
   */
  public record Progress(
      @Nullable String id,
      java.math.@Nullable BigDecimal value,
      java.math.@Nullable BigDecimal max,
      @Nullable String label,
      @Nullable String cls) {}

  /**
   * One radio of a radio group.
   *
   * @param id ties the radio to its label
   * @param value the value
   * @param label the label text
   * @param disabled whether the radio is disabled
   */
  public record RadioOption(String id, String value, String label, boolean disabled) {}

  /**
   * radio-group.md.
   *
   * @param name shared by all radios
   * @param label the group's {@code aria-label}
   * @param labelledBy the group's {@code aria-labelledby}
   * @param value the selected value, absent = nothing checked
   * @param options the radios
   * @param cls extra classes for the group
   */
  public record RadioGroup(
      String name,
      @Nullable String label,
      @Nullable String labelledBy,
      @Nullable String value,
      @Nullable List<RadioOption> options,
      @Nullable String cls) {

    /**
     * The options, never null.
     *
     * @return the options
     */
    public List<RadioOption> optionList() {
      return options == null ? List.of() : options;
    }
  }

  /**
   * separator.md.
   *
   * @param orientation horizontal (default) or vertical
   * @param cls extra classes
   */
  public record Separator(@Nullable String orientation, @Nullable String cls) {}

  /**
   * tooltip.md.
   *
   * @param id the bubble's id
   * @param text the bubble's text
   * @param cls extra classes for the wrapper
   */
  public record Tooltip(String id, @Nullable String text, @Nullable String cls) {}

  // ---- display

  /**
   * badge.md.
   *
   * @param variant primary, secondary, outline, destructive, success, info, warn (a status is a
   *     soft pill), or primary-solid, destructive-solid, success-solid, info-solid, warn-solid
   *     (the saturated fills)
   * @param href renders a link
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record Badge(
      @Nullable String variant,
      @Nullable String href,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * tag.md.
   *
   * @param severity success, info, warn, danger, secondary, primary
   * @param label the text
   */
  public record Tag(@Nullable String severity, @Nullable String label) {}

  /**
   * alert.md.
   *
   * @param variant neutral, destructive, warn
   * @param role alert or status, only for messages inserted during the visit
   * @param icon leading icon
   * @param title heading
   * @param description text
   * @param id element id
   * @param cls extra classes
   */
  public record Alert(
      @Nullable String variant,
      @Nullable String role,
      @Nullable String icon,
      @Nullable String title,
      @Nullable String description,
      @Nullable String id,
      @Nullable String cls) {}

  /**
   * flash-banner.md.
   *
   * @param kind success or error
   * @param message the text
   * @param role defaults to status
   * @param autoDismiss removes the banner after five seconds
   */
  public record FlashBanner(
      @Nullable String kind, @Nullable String message, @Nullable String role, boolean autoDismiss) {}

  /**
   * flash-stack.md, flash message.
   *
   * @param kind success, info, warn, error
   * @param summary the headline
   * @param detail the second line
   * @param persistent keeps a success or info message
   * @param attrs extra attributes
   */
  public record FlashMessage(
      @Nullable String kind,
      @Nullable String summary,
      @Nullable String detail,
      boolean persistent,
      @Nullable Map<String, Object> attrs) {}

  /**
   * flash-stack.md, the live region.
   *
   * @param id the element id patches append to
   */
  public record FlashStack(String id) {}

  /**
   * spinner.md.
   *
   * @param size size class, default size-6
   * @param label accessible name, default Loading
   * @param decorative aria-hidden instead of labelled
   */
  public record Spinner(@Nullable String size, @Nullable String label, boolean decorative) {}

  /**
   * skeleton.md.
   *
   * @param cls size and shape classes
   */
  public record Skeleton(@Nullable String cls) {}

  /**
   * One breadcrumb item.
   *
   * @param label the text
   * @param href the link; the last item (or one without) is the current page
   */
  public record Crumb(String label, @Nullable String href) {}

  /**
   * breadcrumb.md.
   *
   * @param items the trail
   */
  public record Breadcrumb(List<Crumb> items) {}

  /**
   * empty-state.md.
   *
   * @param message the text
   * @param icon default inbox
   * @param clearHref renders a Clear filters link
   * @param status adds role status
   */
  public record EmptyState(
      @Nullable String message, @Nullable String icon, @Nullable String clearHref, boolean status) {}

  /**
   * page-header.md; the actions are a slot.
   *
   * @param title the heading
   * @param subtitle the line under it
   */
  public record PageHeader(@Nullable String title, @Nullable String subtitle) {}

  // ---- buttons

  /**
   * button.md.
   *
   * @param variant primary, secondary, outline, ghost, destructive, text, destructive-outline,
   *     success-outline
   * @param size sm, md, lg, icon
   * @param type the button type, default button
   * @param href renders a link with the same classes
   * @param disabled disabled
   * @param icon leading icon
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record Button(
      @Nullable String variant,
      @Nullable String size,
      @Nullable String type,
      @Nullable String href,
      boolean disabled,
      @Nullable String icon,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * legacy-fc-btn.md.
   *
   * @param variant primary, primary-outline, secondary, outline, warn-outline, danger-outline,
   *     danger, warn, text, text-primary, link
   * @param small small
   * @param block full width
   * @param type the button type, default button
   * @param href renders a link
   * @param disabled disabled
   * @param icon leading icon
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record LegacyButton(
      @Nullable String variant,
      boolean small,
      boolean block,
      @Nullable String type,
      @Nullable String href,
      boolean disabled,
      @Nullable String icon,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * The round ghost icon button.
   *
   * @param icon the icon
   * @param label the accessible name (required)
   * @param type the button type, default button
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record IconButton(
      String icon,
      String label,
      @Nullable String type,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  // ---- forms

  /**
   * input.md.
   *
   * @param id the id
   * @param name the name
   * @param type default text
   * @param value the value
   * @param placeholder the placeholder
   * @param required required
   * @param disabled disabled
   * @param invalid sets aria-invalid
   * @param describedBy the id of the error or help text
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record Input(
      @Nullable String id,
      @Nullable String name,
      @Nullable String type,
      @Nullable String value,
      @Nullable String placeholder,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * textarea.md.
   *
   * @param id the id
   * @param name the name
   * @param value the text
   * @param placeholder the placeholder
   * @param rows rows, 0 for the default
   * @param required required
   * @param disabled disabled
   * @param invalid sets aria-invalid
   * @param describedBy the id of the error or help text
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record Textarea(
      @Nullable String id,
      @Nullable String name,
      @Nullable String value,
      @Nullable String placeholder,
      int rows,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * select.md.
   *
   * @param id the id
   * @param name the name
   * @param options the options
   * @param selected the selected value
   * @param placeholder adds a first option with an empty value
   * @param required required
   * @param disabled disabled
   * @param invalid sets aria-invalid
   * @param describedBy the id of the error or help text
   * @param cls classes for the wrapper
   * @param attrs attributes for the select
   */
  public record Select(
      @Nullable String id,
      @Nullable String name,
      @Nullable List<Option> options,
      @Nullable String selected,
      @Nullable String placeholder,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * checkbox.md.
   *
   * @param id the id
   * @param name the name
   * @param value the value
   * @param checked checked
   * @param disabled disabled
   * @param label the sibling label text
   * @param cls classes for the wrapper
   * @param attrs attributes for the input
   */
  public record Checkbox(
      @Nullable String id,
      @Nullable String name,
      @Nullable String value,
      boolean checked,
      boolean disabled,
      @Nullable String label,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * switch.md.
   *
   * @param id the id
   * @param name the name
   * @param value the value
   * @param checked checked
   * @param disabled disabled
   * @param label the sibling label text
   * @param cls classes for the wrapper
   * @param attrs attributes for the input
   */
  public record Switch(
      @Nullable String id,
      @Nullable String name,
      @Nullable String value,
      boolean checked,
      boolean disabled,
      @Nullable String label,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * label.md.
   *
   * @param forId the control's id (the {@code for} prop)
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record Label(
      @Nullable String forId, @Nullable String cls, @Nullable Map<String, Object> attrs) {}

  /**
   * field.md.
   *
   * @param label the label text
   * @param forId the control's id (the {@code for} prop)
   * @param orientation vertical, horizontal, responsive
   * @param description help text
   * @param error the error text
   * @param errorId the error element id, default forId + -err
   * @param required shows the marker
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record Field(
      @Nullable String label,
      @Nullable String forId,
      @Nullable String orientation,
      @Nullable String description,
      @Nullable String error,
      @Nullable String errorId,
      boolean required,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * field.md, field group.
   *
   * @param cls extra classes
   */
  public record FieldGroup(@Nullable String cls) {}

  /**
   * form-field.md.
   *
   * @param label the label text
   * @param forId the control's id (the {@code for} prop)
   * @param required shows the marker
   * @param span spans both columns of the form grid
   * @param help help text
   * @param error replaces help
   */
  public record FormField(
      @Nullable String label,
      @Nullable String forId,
      boolean required,
      boolean span,
      @Nullable String help,
      @Nullable String error) {}

  /**
   * search-input.md.
   *
   * @param name default q
   * @param placeholder the placeholder
   * @param value the value
   * @param cls replaces the wrapper's width classes
   * @param attrs attributes for the input
   */
  public record SearchInput(
      @Nullable String name,
      @Nullable String placeholder,
      @Nullable String value,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * filter-select.md.
   *
   * @param name the name
   * @param label the label text
   * @param placeholder the empty option
   * @param options the options
   * @param selected the selected value
   * @param autoSubmit submits the form on change
   * @param attrs attributes for the select
   */
  public record FilterSelect(
      @Nullable String name,
      @Nullable String label,
      @Nullable String placeholder,
      @Nullable List<Option> options,
      @Nullable String selected,
      boolean autoSubmit,
      @Nullable Map<String, Object> attrs) {}

  /**
   * toggle.md, group.
   *
   * @param kind independent or exclusive
   * @param size sm, md, lg
   * @param name the input name
   * @param options the options
   * @param selected the selected values
   * @param attrs attributes for the group
   * @param inputAttrs attributes for each input
   */
  public record ToggleGroup(
      @Nullable String kind,
      @Nullable String size,
      @Nullable String name,
      @Nullable List<Option> options,
      @Nullable List<String> selected,
      @Nullable Map<String, Object> attrs,
      @Nullable Map<String, Object> inputAttrs) {}

  // ---- tables and lists

  /**
   * table.md: the scrolling container and the table.
   *
   * @param id the container id
   * @param caption the caption
   * @param dense the list-page cell padding
   * @param cls extra classes for the table
   * @param attrs extra attributes for the table
   */
  public record Table(
      @Nullable String id,
      @Nullable String caption,
      boolean dense,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * table.md, row.
   *
   * @param isStatic header row, no hover tint (the {@code static} prop)
   * @param clickable adds the pointer cursor
   * @param id the row id
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record TR(
      boolean isStatic,
      boolean clickable,
      @Nullable String id,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * table.md, head cell.
   *
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record TH(@Nullable String cls, @Nullable Map<String, Object> attrs) {}

  /**
   * table.md, cell.
   *
   * @param colspan column span, 0 for none
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record TD(int colspan, @Nullable String cls, @Nullable Map<String, Object> attrs) {}

  /**
   * data-table.md, server-sorted heading.
   *
   * @param label the text
   * @param href the URL that sorts by this column
   * @param direction asc or desc when this column is the sort, else null
   * @param cls extra classes
   * @param linkAttrs attributes for the link
   */
  public record SortableHeader(
      @Nullable String label,
      @Nullable String href,
      @Nullable String direction,
      @Nullable String cls,
      @Nullable Map<String, Object> linkAttrs) {}

  /**
   * table.md, the row shown instead of rows.
   *
   * @param colspan the column count
   * @param empty the empty state inside
   */
  public record EmptyRow(int colspan, EmptyState empty) {}

  /**
   * One action of a row (row-actions.md).
   *
   * @param icon the icon
   * @param label the visible menu text and the inline tooltip
   * @param href makes the action a link
   * @param attrs the handler of a button action
   * @param destructive red; asks for confirmation
   * @param disabledReason renders the action disabled with this reason
   */
  public record RowAction(
      @Nullable String icon,
      @Nullable String label,
      @Nullable String href,
      @Nullable Map<String, Object> attrs,
      boolean destructive,
      @Nullable String disabledReason) {}

  /**
   * row-actions.md.
   *
   * @param id prefix of the generated ids; required with a menu or a disabled action
   * @param rowLabel the row's name for accessible names
   * @param actions the inline actions
   * @param menu the overflow menu
   * @param attrs attributes for the cell
   */
  public record RowActions(
      @Nullable String id,
      @Nullable String rowLabel,
      @Nullable List<RowAction> actions,
      @Nullable List<RowAction> menu,
      @Nullable Map<String, Object> attrs) {

    /**
     * An accessible name with the row appended.
     *
     * @param label the action
     * @return the name
     */
    public String withRow(@Nullable String label) {
      String l = label == null ? "" : label;
      return Markup.nz(rowLabel) == null ? l : l + " " + rowLabel;
    }

    /**
     * The overflow button's label.
     *
     * @return the label
     */
    public String moreLabel() {
      return Markup.nz(rowLabel) == null ? Kit.t("kit.row_actions.more") : Kit.t("kit.row_actions.more_for", "row", rowLabel);
    }

    /**
     * A generated id.
     *
     * @param kind a or m
     * @param i the index
     * @return the id
     */
    public String partId(String kind, int i) {
      return Markup.id(id) + "-" + kind + i;
    }

    /**
     * The menu's id.
     *
     * @return the id
     */
    public String menuId() {
      return Markup.id(id) + "-menu";
    }

    /**
     * Whether menu item i is the first destructive one with a plain one before it.
     *
     * @param i the index
     * @return true when a separator goes before it
     */
    public boolean separatorBefore(int i) {
      List<RowAction> m = menu == null ? List.of() : menu;
      if (!m.get(i).destructive()) {
        return false;
      }
      boolean plain = false;
      for (RowAction a : m.subList(0, i)) {
        if (a.destructive()) {
          return false;
        }
        plain = true;
      }
      return plain;
    }
  }

  /**
   * One column of a data table.
   *
   * @param label the heading
   * @param href makes the column sortable (the URL that sorts by it)
   * @param direction asc or desc when it is the active sort
   * @param cls extra classes
   * @param linkAttrs attributes for the sort link
   */
  public record DataColumn(
      @Nullable String label,
      @Nullable String href,
      @Nullable String direction,
      @Nullable String cls,
      @Nullable Map<String, Object> linkAttrs) {}

  /**
   * data-table.md: the list-page table.
   *
   * @param id the container id
   * @param bodyId the tbody id, the rows' patch target
   * @param columns the columns
   * @param empty when set, replaces the rows with an empty row
   */
  public record DataTable(
      @Nullable String id,
      @Nullable String bodyId,
      @Nullable List<DataColumn> columns,
      @Nullable EmptyState empty) {}

  /**
   * A hidden input carried by a form.
   *
   * @param name the name
   * @param value the value
   * @param attrs extra attributes
   */
  public record HiddenField(
      @Nullable String name, @Nullable String value, @Nullable Map<String, Object> attrs) {}

  /**
   * The toolbar's result-size select.
   *
   * @param options the sizes
   * @param selected the chosen size
   */
  public record ResultSize(@Nullable List<Integer> options, int selected) {}

  /**
   * table-toolbar.md.
   *
   * @param id the form id
   * @param action the form action
   * @param searchPlaceholder the search placeholder
   * @param searchValue the search value
   * @param hideSearch omits the search box
   * @param size the result-size select
   * @param hideRefresh omits the refresh button
   * @param clearHref renders Clear All
   * @param clearAttrs attributes for Clear All
   * @param activeFilterCount the badge count
   * @param hidden hidden inputs
   * @param searchAttrs attributes for the search input
   * @param formAttrs attributes for the form
   */
  public record TableToolbar(
      String id,
      @Nullable String action,
      @Nullable String searchPlaceholder,
      @Nullable String searchValue,
      boolean hideSearch,
      @Nullable ResultSize size,
      boolean hideRefresh,
      @Nullable String clearHref,
      @Nullable Map<String, Object> clearAttrs,
      int activeFilterCount,
      @Nullable List<HiddenField> hidden,
      @Nullable Map<String, Object> searchAttrs,
      @Nullable Map<String, Object> formAttrs) {

    /**
     * The state part of this toolbar: render it alone (and patch it by id) after a live update.
     *
     * @param hasFilters whether the toolbar has a filters popover (the Filters button)
     * @return the state props
     */
    public TableToolbarState state(boolean hasFilters) {
      return new TableToolbarState(
          id, hidden, clearHref, clearAttrs, activeFilterCount, hasFilters);
    }
  }

  /**
   * table-toolbar.md, the state part.
   *
   * @param formId the toolbar form's id
   * @param hidden hidden inputs
   * @param clearHref renders Clear All
   * @param clearAttrs attributes for Clear All
   * @param activeFilterCount the badge count
   * @param filters renders the Filters button
   */
  public record TableToolbarState(
      String formId,
      @Nullable List<HiddenField> hidden,
      @Nullable String clearHref,
      @Nullable Map<String, Object> clearAttrs,
      int activeFilterCount,
      boolean filters) {}

  /**
   * One entry of a pagination.
   *
   * @param page the page number
   * @param href the link
   * @param ellipsis an ellipsis instead of a page
   */
  public record PageItem(int page, @Nullable String href, boolean ellipsis) {}

  /**
   * pagination.md.
   *
   * @param items the entries
   * @param current the current page
   * @param prevHref the previous link, null for the disabled form
   * @param nextHref the next link, null for the disabled form
   * @param primaryCurrent fills the current page with the primary colour
   * @param linkAttrs attributes for every page link
   */
  public record Pagination(
      @Nullable List<PageItem> items,
      int current,
      @Nullable String prevHref,
      @Nullable String nextHref,
      boolean primaryCurrent,
      @Nullable Map<String, Object> linkAttrs) {}

  /**
   * cursor-pager.md.
   *
   * @param id the footer id
   * @param summary the summary text
   * @param newestHref the Newest link, null for the disabled form
   * @param olderHref the Older link, null for the disabled form
   * @param linkAttrs attributes for the links
   */
  public record CursorPager(
      @Nullable String id,
      @Nullable String summary,
      @Nullable String newestHref,
      @Nullable String olderHref,
      @Nullable Map<String, Object> linkAttrs) {}

  /**
   * paginator.md.
   *
   * @param id the nav id
   * @param page the current page
   * @param pages the page count
   * @param total the row count
   * @param rows the rows per page
   * @param rowsOptions the choices, default 50, 100, 250, 500
   * @param noun the noun in the report
   * @param hrefPattern a page link with the placeholder {@code {page}}
   * @param formId the list's form, for the rows select; empty for none
   * @param linkAttrs attributes for the page links
   */
  public record Paginator(
      @Nullable String id,
      int page,
      int pages,
      int total,
      int rows,
      @Nullable List<Integer> rowsOptions,
      @Nullable String noun,
      @Nullable String hrefPattern,
      @Nullable String formId,
      @Nullable Map<String, Object> linkAttrs) {

    private static final List<Integer> DEFAULT_ROWS = List.of(50, 100, 250, 500);

    /**
     * The page count, at least one.
     *
     * @return the pages
     */
    public int pageCount() {
      return Math.max(pages, 1);
    }

    /**
     * The current page clamped to the range.
     *
     * @return the page
     */
    public int currentPage() {
      return Math.min(Math.max(page, 1), pageCount());
    }

    /**
     * The rows per page.
     *
     * @return rows, 50 when unset
     */
    public int rowCount() {
      return rows <= 0 ? DEFAULT_ROWS.get(0) : rows;
    }

    /**
     * The rows-per-page choices.
     *
     * @return the options
     */
    public List<Integer> rowChoices() {
      return rowsOptions == null || rowsOptions.isEmpty() ? DEFAULT_ROWS : rowsOptions;
    }

    /**
     * A page link.
     *
     * @param n the page
     * @return the pattern with the page filled in
     */
    public String href(int n) {
      return (hrefPattern == null ? "" : hrefPattern).replace("{page}", Integer.toString(n));
    }

    /**
     * The five page numbers around the current page.
     *
     * @return the window
     */
    public List<Integer> window() {
      int pg = pageCount();
      int cur = currentPage();
      int start = Math.max(1, Math.min(Math.max(cur - 2, 1), Math.max(pg - 4, 1)));
      int end = Math.min(start + 4, pg);
      List<Integer> out = new java.util.ArrayList<>();
      for (int n = start; n <= end; n++) {
        out.add(n);
      }
      return out;
    }

    /**
     * The "Showing a to b of c" text.
     *
     * @return the report
     */
    public String report() {
      int first = 0;
      int last = 0;
      if (total > 0) {
        first = (currentPage() - 1) * rowCount() + 1;
        last = Math.min(currentPage() * rowCount(), total);
      }
      return Messages.current().t("kit.paginator.showing", Map.of("from", first, "to", last, "total", total, "noun", noun == null ? "" : noun));
    }
  }

  /**
   * One trigger of tabs.
   *
   * @param value an id fragment, part of the panel id and of the trigger's expression
   * @param label the text
   */
  public record TabItem(String value, String label) {}

  /**
   * tabs.md: client tabs, one signal holds the selected value. The panels are slots by value.
   *
   * @param signal the signal name, camelCase
   * @param tabs the tabs
   * @param selected the initial tab, default the first
   * @param listClass extra classes for the trigger row
   * @param cls extra classes for the root
   */
  public record Tabs(
      String signal,
      List<TabItem> tabs,
      @Nullable String selected,
      @Nullable String listClass,
      @Nullable String cls) {

    /**
     * The initially selected value.
     *
     * @return the value, empty when there are no tabs
     */
    public String initial() {
      if (Markup.nz(selected) != null) {
        return Markup.id(selected);
      }
      return tabs.isEmpty() ? "" : Markup.id(tabs.get(0).value());
    }

    /**
     * A panel's id.
     *
     * @param value the tab value
     * @return the id
     */
    public String panelId(String value) {
      return Markup.signal(signal) + "-" + Markup.id(value);
    }

    /**
     * The expression that is true while the tab is selected.
     *
     * @param value the tab value
     * @return the expression
     */
    public String is(String value) {
      return "$" + Markup.signal(signal) + " === '" + Markup.id(value) + "'";
    }

    /**
     * The expression that selects the tab.
     *
     * @param value the tab value
     * @return the expression
     */
    public String select(String value) {
      return "$" + Markup.signal(signal) + " = '" + Markup.id(value) + "'";
    }
  }

  /**
   * local-time.md.
   *
   * @param at the instant; null renders the empty text
   * @param dateOnly the date without the time
   * @param empty the text for a null instant, default a dash
   */
  public record LocalTime(
      @Nullable Instant at, boolean dateOnly, @Nullable String empty) {}

  /** The language the browser formats with: the page's ({@code <html lang>}), else its default. */
  public static final String LOCALE_EXPR = "document.documentElement.lang || undefined";

  private static final java.util.regex.Pattern PLAIN_DECIMAL = java.util.regex.Pattern.compile("-?[0-9]+(\\.[0-9]+)?");
  private static final java.util.regex.Pattern CURRENCY_CODE = java.util.regex.Pattern.compile("[A-Z]{3}");
  private static final int MAX_FRACTION_DIGITS = 20;

  /**
   * The number of fraction digits of a plain decimal.
   *
   * @param component the component's name, for the refusal
   * @param value the text
   * @return the number of digits after the point
   * @throws IllegalArgumentException when the text is not {@code -?[0-9]+(.[0-9]+)?} or has more
   *     than 20 fraction digits
   */
  static int fractionDigits(String component, String value) {
    if (!PLAIN_DECIMAL.matcher(value).matches()) {
      throw new IllegalArgumentException("kit: " + component + ": \"" + Markup.escape(value) + "\" is not a plain decimal (-?[0-9]+(.[0-9]+)?)");
    }
    int dot = value.indexOf('.');
    int n = dot < 0 ? 0 : value.length() - dot - 1;
    if (n > MAX_FRACTION_DIGITS) {
      throw new IllegalArgumentException("kit: " + component + ": more than " + MAX_FRACTION_DIGITS + " fraction digits");
    }
    return n;
  }

  private static String digitsOptions(int n) {
    return "minimumFractionDigits: " + n + ", maximumFractionDigits: " + n;
  }

  /**
   * The Local* components' data-init target (local-time.md, Behaviour): the text is in a {@code
   * data-ignore-morph} span, and the expression names the value itself, so a morph that changes the
   * value re-runs it. Every value put in an expression is checked first, so it needs no escaping.
   */
  static final String LOCAL_TEXT_TARGET = "el.firstElementChild.textContent = ";

  private static String numberFormatExpr(String options, String value) {
    return LOCAL_TEXT_TARGET + "new Intl.NumberFormat(" + LOCALE_EXPR + ", {" + options + "}).format('" + value + "')";
  }

  /**
   * local-number.md: a decimal the browser writes in the page's language; the server-rendered text
   * is the plain value.
   *
   * @param value plain decimal text; null or empty renders the empty text
   * @param empty the text for no value, default a dash
   */
  public record LocalNumber(@Nullable String value, @Nullable String empty) {
    /**
     * The {@code data-init} expression.
     *
     * @return the expression
     */
    public String expr() {
      String v = Markup.or(value, "");
      return numberFormatExpr(digitsOptions(fractionDigits("LocalNumber", v)), v);
    }
  }

  /**
   * local-money.md: an amount in a currency, written by the browser in currency style in the page's
   * language; the server-rendered text is "amount CODE". Plain strings: no money type.
   *
   * @param amount plain decimal text; null or empty renders the empty text
   * @param currency the ISO 4217 code, three capital letters
   * @param digits the fraction digits shown, or null for the currency's own minor units
   * @param empty the text for no amount, default a dash
   */
  public record LocalMoney(
      @Nullable String amount, @Nullable String currency, @Nullable Integer digits, @Nullable String empty) {
    /**
     * The {@code data-init} expression.
     *
     * @return the expression
     */
    public String expr() {
      String a = Markup.or(amount, "");
      fractionDigits("LocalMoney", a);
      String opts = "style: 'currency', currency: '" + code() + "'";
      if (digits != null) {
        if (digits < 0 || digits > MAX_FRACTION_DIGITS) {
          throw new IllegalArgumentException("kit: LocalMoney: digits must be 0 to " + MAX_FRACTION_DIGITS);
        }
        opts += ", " + digitsOptions(digits);
      }
      return numberFormatExpr(opts, a);
    }

    /**
     * The currency code, checked.
     *
     * @return the code
     */
    public String code() {
      if (currency == null || !CURRENCY_CODE.matcher(currency).matches()) {
        throw new IllegalArgumentException("kit: LocalMoney: " + Markup.escape(String.valueOf(currency)) + " is not a currency code (three capital letters)");
      }
      return currency;
    }
  }

  /**
   * local-quantity.md: a measured value and its unit symbol; the browser writes the number in the
   * page's language, the symbol follows. Plain strings: no units type.
   *
   * @param value plain decimal text; null or empty renders the empty text
   * @param unit the unit symbol, shown after the number; null or empty shows the number alone
   * @param empty the text for no value, default a dash
   */
  public record LocalQuantity(@Nullable String value, @Nullable String unit, @Nullable String empty) {
    /**
     * The {@code data-init} expression: the number only; the unit is server text after the span.
     *
     * @return the expression
     */
    public String expr() {
      String v = Markup.or(value, "");
      return numberFormatExpr(digitsOptions(fractionDigits("LocalQuantity", v)), v);
    }
  }

  /**
   * date-range.md.
   *
   * @param id derives the parts: -label, -from, -to
   * @param label the group label
   * @param fromName default from
   * @param toName default to
   * @param from the start date
   * @param to the end date
   * @param fromLabel default From
   * @param toLabel default To
   * @param attrs attributes for both inputs
   */
  public record DateRange(
      String id,
      @Nullable String label,
      @Nullable String fromName,
      @Nullable String toName,
      @Nullable String from,
      @Nullable String to,
      @Nullable String fromLabel,
      @Nullable String toLabel,
      @Nullable Map<String, Object> attrs) {}

  // ---- overlays and dialogs

  /**
   * dialog.md: a full-viewport modal opened with {@code showModal()} from a Datastar handler
   * ({@link Markup#openModal}). The body is the default slot, the actions the {@code footer} slot.
   *
   * @param id the dialog id (required: the trigger and the aria ids use it)
   * @param title the heading
   * @param description the text under it
   * @param mask frosted (default) or dark
   * @param width default, narrow or wide
   * @param persistent turns light dismiss (mask click closes) off
   * @param closable renders the close button
   * @param role alertdialog for an alert dialog
   * @param attrs extra attributes for the dialog
   */
  public record Dialog(
      String id,
      @Nullable String title,
      @Nullable String description,
      @Nullable String mask,
      @Nullable String width,
      boolean persistent,
      boolean closable,
      @Nullable String role,
      @Nullable Map<String, Object> attrs) {}

  /**
   * confirm-dialog.md.
   *
   * @param id the dialog id
   * @param action the form's POST target
   * @param title the heading
   * @param message the question
   * @param confirmLabel the submit button's text
   * @param tone default, danger or warn
   * @param hidden fields posted with the form
   * @param formAttrs attributes for the form
   */
  public record ConfirmDialog(
      String id,
      @Nullable String action,
      @Nullable String title,
      @Nullable String message,
      @Nullable String confirmLabel,
      @Nullable String tone,
      @Nullable List<HiddenField> hidden,
      @Nullable Map<String, Object> formAttrs) {}

  /**
   * sheet.md: a modal with an edge panel.
   *
   * @param id the dialog id
   * @param side right (default), left, top, bottom
   * @param title the heading
   * @param description the text under it
   * @param cls extra classes for the panel
   */
  public record Sheet(
      String id,
      @Nullable String side,
      @Nullable String title,
      @Nullable String description,
      @Nullable String cls) {}

  /**
   * drawer.md: the non-modal record drawer over a list (also the props of its content part).
   *
   * @param id the frame id; makes the title focusable
   * @param signal holds the selected record id, empty is closed
   * @param label the aria label
   * @param size default, wide, two-thirds
   * @param title static title text
   * @param subtitle static subtitle text
   * @param titleSignal binds the title to a signal instead
   * @param subtitleSignal binds the subtitle to a signal instead
   * @param bodyId the body's patch target
   */
  public record Drawer(
      @Nullable String id,
      String signal,
      @Nullable String label,
      @Nullable String size,
      @Nullable String title,
      @Nullable String subtitle,
      @Nullable String titleSignal,
      @Nullable String subtitleSignal,
      @Nullable String bodyId) {

    /**
     * The expression true while a record is open.
     *
     * @return the expression
     */
    public String showExpr() {
      return "$" + Markup.signal(signal) + " !== ''";
    }

    /**
     * Escape closes the drawer unless a dialog or popover is open above it.
     *
     * @return the expression
     */
    public String escapeExpr() {
      String s = "$" + Markup.signal(signal);
      return "evt.key === 'Escape' && "
          + s
          + " !== '' && !document.querySelector('dialog[open]:not([data-drawer]), [popover]:popover-open') && ("
          + s
          + " = '')";
    }

    /**
     * The close button's expression.
     *
     * @return the expression
     */
    public String closeExpr() {
      return "$" + Markup.signal(signal) + " = ''";
    }
  }

  /**
   * form-dialog.md: a create or edit form in a modal that posts through Datastar (and natively
   * without it). The fields are the default slot.
   *
   * @param id the dialog id; the parts derive from it
   * @param title the heading
   * @param description the text under it
   * @param width default, narrow or wide
   * @param action the form's POST target
   * @param submitLabel the submit button's text
   * @param signal prefixes the form's two signals ({@code <signal>Dirty}, {@code <signal>Busy})
   * @param requireChange keeps Submit disabled until a value differs
   * @param open renders the dialog open and makes it modal on insert
   * @param error the form-level error
   * @param hidden hidden inputs
   */
  public record FormDialog(
      String id,
      @Nullable String title,
      @Nullable String description,
      @Nullable String width,
      @Nullable String action,
      @Nullable String submitLabel,
      String signal,
      boolean requireChange,
      boolean open,
      @Nullable String error,
      @Nullable List<HiddenField> hidden) {

    /** The expression that snapshots the form's values. */
    public static final String SNAPSHOT = "new URLSearchParams(new FormData(el)).toString()";

    /**
     * The id of a form dialog's form-level error region.
     *
     * @param dialogId the dialog id
     * @return the id
     */
    public static String errorId(String dialogId) {
      return Markup.id(dialogId) + "-error";
    }

    /**
     * The id of a form dialog's form.
     *
     * @param dialogId the dialog id
     * @return the id
     */
    public static String formId(String dialogId) {
      return Markup.id(dialogId) + "-form";
    }

    /**
     * The dirty signal reference.
     *
     * @return the expression
     */
    public String dirty() {
      return "$" + Markup.signal(signal) + "Dirty";
    }

    /**
     * The busy signal reference.
     *
     * @return the expression
     */
    public String busy() {
      return "$" + Markup.signal(signal) + "Busy";
    }

    /**
     * Closes the dialog, or asks first when the form has changes.
     *
     * @return the expression
     */
    public String dismissExpr() {
      return dirty()
          + " ? document.getElementById('"
          + Markup.id(id)
          + "-discard').showModal() : document.getElementById('"
          + Markup.id(id)
          + "').close()";
    }

    /**
     * The dialog's own attributes.
     *
     * @return the attributes
     */
    public Map<String, Object> dialogAttrs() {
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      a.put("data-on:click", "evt.target === el && (" + dismissExpr() + ")");
      a.put(
          "data-on:cancel",
          dirty()
              + " && (evt.preventDefault(), document.getElementById('"
              + Markup.id(id)
              + "-discard').showModal())");
      if (open) {
        a.put("open", true);
        // A dialog rendered open is non-modal; reopen it as a modal once Datastar processes it.
        // Not close(): that fires the close event, and a dialog that removes itself on close would
        // destroy itself at start-up.
        a.put("data-init", "el.removeAttribute('open'); el.showModal()");
      }
      return a;
    }

    /**
     * Declares the two signals (object form, so the attribute name is static).
     *
     * @return the expression
     */
    public String signalsExpr() {
      return "{" + Markup.signal(signal) + "Dirty: false, " + Markup.signal(signal) + "Busy: false}";
    }

    /**
     * The busy indicator's signal name.
     *
     * @return the name
     */
    public String busyName() {
      return Markup.signal(signal) + "Busy";
    }

    /**
     * Marks the form dirty when its values differ from the rendered ones.
     *
     * @return the expression
     */
    public String dirtyExpr() {
      return dirty() + " = " + SNAPSHOT + " !== el.dataset.snapshot";
    }

    /**
     * The aria-busy binding.
     *
     * @return the expression
     */
    public String ariaBusyExpr() {
      return busy() + " ? 'true' : 'false'";
    }

    /**
     * When the submit button is disabled.
     *
     * @return the expression
     */
    public String submitDisabledExpr() {
      return requireChange ? busy() + " || !" + dirty() : busy();
    }
  }

  /**
   * form-section.md: a titled block of a drawer or page.
   *
   * @param title the heading
   * @param description the text under it
   * @param danger colours the title red
   * @param card draws a bordered panel
   */
  public record FormSection(
      @Nullable String title, @Nullable String description, boolean danger, boolean card) {}

  /**
   * detail-field.md: a read-only labelled value.
   *
   * @param label the label
   * @param value escaped text; without it the default slot is the value, with neither a dash
   * @param span spans both columns of the detail grid
   */
  public record DetailField(@Nullable String label, @Nullable String value, boolean span) {}

  /**
   * autocomplete.md: an input with suggestions the server searches as the user types.
   *
   * @param id the input id
   * @param name the name
   * @param value the value
   * @param placeholder the placeholder
   * @param source the search endpoint, a local path without a query
   * @param options suggestions rendered with the page
   * @param required required
   * @param disabled disabled
   * @param invalid sets aria-invalid
   * @param describedBy the id of the error or help text
   * @param cls extra classes
   * @param attrs extra attributes
   */
  public record Autocomplete(
      String id,
      @Nullable String name,
      @Nullable String value,
      @Nullable String placeholder,
      @Nullable String source,
      @Nullable List<Option> options,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {

    /**
     * The datalist id of the autocomplete with this id.
     *
     * @param id the input id
     * @return the datalist id
     */
    public static String listId(String id) {
      return Markup.id(id) + "-options";
    }

    /**
     * The debounced search expression.
     *
     * @return the expression
     */
    public String searchExpr() {
      return "@get('"
          + Markup.path(source)
          + "?list="
          + listId(id)
          + "&q=' + encodeURIComponent(el.value))";
    }
  }

  /**
   * autocomplete.md, the datalist part.
   *
   * @param id the datalist id
   * @param options the suggestions
   */
  public record AutocompleteOptions(String id, @Nullable List<Option> options) {}

  /**
   * One entry of a pick list.
   *
   * @param value submitted; any text when there is a key, otherwise also the id token and id-safe
   * @param name the text
   * @param code the code line
   * @param note a small caption
   * @param checked picked
   * @param key the id-safe token of the checkbox id, for a value that is not; unique in the list
   * @param group the heading over a run of items; give the items sorted so each group is contiguous
   * @param description one truncated line under the code, also matched by the filter
   * @param locked always picked, cannot be changed, still submitted
   */
  public record PickItem(
      String value,
      @Nullable String name,
      @Nullable String code,
      @Nullable String note,
      boolean checked,
      @Nullable String key,
      @Nullable String group,
      @Nullable String description,
      boolean locked) {

    /**
     * An entry without the long-list parts.
     *
     * @param value submitted and the id token, so id-safe
     * @param name the text
     * @param code the code line
     * @param note a small caption
     * @param checked picked
     */
    public PickItem(
        String value,
        @Nullable String name,
        @Nullable String code,
        @Nullable String note,
        boolean checked) {
      this(value, name, code, note, checked, null, null, null, false);
    }

    /**
     * The token of the checkbox id.
     *
     * @return the key, or the value when there is none
     */
    public String token() {
      return Markup.or(key, value);
    }

    /**
     * Whether the entry shows as picked when rendered.
     *
     * @return checked or locked
     */
    public boolean picked() {
      return checked || locked;
    }
  }

  /**
   * A run of pick list items under one heading.
   *
   * @param group the heading, null for items without a group
   * @param items the run, in list order
   */
  public record PickRun(@Nullable String group, List<PickItem> items) {

    /**
     * What the filter matches the heading against, so it shows while any of its rows does.
     *
     * @return every row's filter text
     */
    public String filterText() {
      return String.join(" ", items.stream().map(PickList::filterText).toList());
    }

    /**
     * Whether a locked row keeps the heading in the right pane always shown.
     *
     * @return true when the run holds a locked item
     */
    public boolean hasLocked() {
      return items.stream().anyMatch(PickItem::locked);
    }

    /**
     * Whether the heading in the right pane shows when rendered.
     *
     * @return true when an item is picked
     */
    public boolean hasPick() {
      return items.stream().anyMatch(PickItem::picked);
    }

    /**
     * The unlocked values for {@code data-members}: JSON, so a value may hold any text.
     *
     * @return a JSON array
     */
    public String members() {
      return Json.mapper().writeValueAsString(
          items.stream().filter(it -> !it.locked()).map(PickItem::value).toList());
    }
  }

  /**
   * pick-list.md: the dual-pane picker that posts the picked values under one name.
   *
   * @param id the form id
   * @param signal the picked signal
   * @param filterSignal the filter text signal
   * @param name the submitted name
   * @param itemIdPrefix prefix of the checkbox ids
   * @param items the entries
   * @param availableTitle the left pane's heading
   * @param selectedTitle the right pane's heading, default Selected
   * @param filterPlaceholder the filter box's placeholder
   * @param emptyText the text when nothing is picked
   * @param saveLabel the save button's text
   * @param action the form's POST target
   * @param formAttrs extra attributes for the form
   * @param bulk adds Select shown and Clear under the filter
   * @param embedded the panes only, for a picker inside a form that already submits: no form, no
   *     snapshot and no Save, so saveLabel, action and formAttrs do not apply
   */
  public record PickList(
      String id,
      String signal,
      String filterSignal,
      @Nullable String name,
      @Nullable String itemIdPrefix,
      @Nullable List<PickItem> items,
      @Nullable String availableTitle,
      @Nullable String selectedTitle,
      @Nullable String filterPlaceholder,
      @Nullable String emptyText,
      @Nullable String saveLabel,
      @Nullable String action,
      @Nullable Map<String, Object> formAttrs,
      boolean bulk,
      boolean embedded) {

    /** Tells the surrounding form, once Datastar has updated the checkboxes (pick-list.md). */
    private static final String NOTIFY_INPUT =
        "; const f = el.closest('form'); queueMicrotask(() => f && f.dispatchEvent(new Event('input', {bubbles: true})))";

    /**
     * A picker with its own form and Save button and without the bulk buttons.
     *
     * @param id the form id
     * @param signal the picked signal
     * @param filterSignal the filter text signal
     * @param name the submitted name
     * @param itemIdPrefix prefix of the checkbox ids
     * @param items the entries
     * @param availableTitle the left pane's heading
     * @param selectedTitle the right pane's heading, default Selected
     * @param filterPlaceholder the filter box's placeholder
     * @param emptyText the text when nothing is picked
     * @param saveLabel the save button's text
     * @param action the form's POST target
     * @param formAttrs extra attributes for the form
     */
    public PickList(
        String id,
        String signal,
        String filterSignal,
        @Nullable String name,
        @Nullable String itemIdPrefix,
        @Nullable List<PickItem> items,
        @Nullable String availableTitle,
        @Nullable String selectedTitle,
        @Nullable String filterPlaceholder,
        @Nullable String emptyText,
        @Nullable String saveLabel,
        @Nullable String action,
        @Nullable Map<String, Object> formAttrs) {
      this(
          id,
          signal,
          filterSignal,
          name,
          itemIdPrefix,
          items,
          availableTitle,
          selectedTitle,
          filterPlaceholder,
          emptyText,
          saveLabel,
          action,
          formAttrs,
          false,
          false);
    }

    List<PickItem> list() {
      return items == null ? List.of() : items;
    }

    /**
     * The items as runs: a new run wherever the group changes.
     *
     * @return the runs, in list order
     */
    public List<PickRun> runs() {
      List<PickRun> runs = new java.util.ArrayList<>();
      for (PickItem it : list()) {
        String group = Markup.nz(it.group());
        if (runs.isEmpty() || !java.util.Objects.equals(runs.getLast().group(), group)) {
          runs.add(new PickRun(group, new java.util.ArrayList<>()));
        }
        runs.getLast().items().add(it);
      }
      return runs;
    }

    /**
     * A checkbox id.
     *
     * @param token the item's {@link PickItem#token()}
     * @return the id
     */
    public String itemId(String token) {
      return Markup.id((itemIdPrefix == null ? "" : itemIdPrefix) + token);
    }

    /**
     * The bind of an unlocked checkbox. A locked one is not bound.
     *
     * @param it the entry
     * @return the attributes
     */
    public Map<String, Object> bindAttrs(PickItem it) {
      return it.locked() ? Map.of() : Map.of("data-bind:" + Markup.signalAttr(signal), true);
    }

    /**
     * Declares the positional initial value of the picked signal: one slot per bound checkbox in
     * DOM order, the value when picked, the empty string when not. A locked item has no slot.
     *
     * @return the expression
     */
    public String signals() {
      List<String> slots = new java.util.ArrayList<>();
      for (PickItem it : list()) {
        if (!it.locked()) {
          slots.add(it.checked() ? quote(it.value()) : "''");
        }
      }
      String arr = slots.isEmpty() ? "[]" : "[" + String.join(", ", slots) + "]";
      return "{" + Markup.signal(signal) + ": " + arr + ", " + Markup.signal(filterSignal) + ": ''}";
    }

    /** A value as a single-quoted literal; {@code <} never reads as markup (pick-list.md, Quoting). */
    private static String quote(String v) {
      return "'"
          + v.replace("\\", "\\\\")
              .replace("'", "\\'")
              .replace("\r", "\\r")
              .replace("\n", "\\n")
              .replace("<", "\\x3c")
          + "'";
    }

    /**
     * The form's other attributes.
     *
     * @return the attributes
     */
    public Map<String, Object> formAttributes() {
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      if (Markup.nz(action) != null) {
        a.put("method", "post");
        a.put("action", action);
      }
      if (formAttrs != null) {
        a.putAll(formAttrs);
      }
      return a;
    }

    /**
     * Shows a row while it matches the filter text.
     *
     * @return the expression
     */
    public String filterExpr() {
      String q = "$" + Markup.signal(filterSignal);
      return "!" + q + ".trim() || el.dataset.filterText.includes(" + q + ".trim().toLowerCase())";
    }

    /**
     * How many entries start picked, locked ones included.
     *
     * @return the count
     */
    public int picked() {
      int n = 0;
      for (PickItem it : list()) {
        if (it.picked()) {
          n++;
        }
      }
      return n;
    }

    /**
     * The picked count's expression: the signal's picks plus the locked items, which have no slot.
     *
     * @return the expression
     */
    public String countExpr() {
      long locked = list().stream().filter(PickItem::locked).count();
      String n = "$" + Markup.signal(signal) + ".filter(Boolean).length";
      return locked == 0 ? n : n + " + " + locked;
    }

    /**
     * Shows a right-pane heading while one of its members is picked.
     *
     * @return the expression
     */
    public String groupPickedExpr() {
      return "JSON.parse(el.dataset.members).some(v => $" + Markup.signal(signal) + ".includes(v))";
    }

    /**
     * Ticks every row the filter shows and keeps the others: the enabled checkboxes of this picker,
     * in DOM order, are the signal's slots.
     *
     * @return the expression
     */
    public String selectShownExpr() {
      String s = "$" + Markup.signal(signal);
      return "const c = [...document.getElementById('"
          + Markup.id(id)
          + "').querySelectorAll('input[type=checkbox]:not(:disabled)')]; "
          + s
          + " = c.map((x, i) => x.closest('label').style.display === 'none' ? "
          + s
          + "[i] : x.value)"
          + NOTIFY_INPUT;
    }

    /**
     * Unticks every unlocked row, shown or not.
     *
     * @return the expression
     */
    public String clearExpr() {
      String s = "$" + Markup.signal(signal);
      return s + " = " + s + ".map(() => '')" + NOTIFY_INPUT;
    }

    /**
     * The lower-cased text a row is filtered by.
     *
     * @param it the entry
     * @return name, code and description
     */
    public static String filterText(PickItem it) {
      String text =
          Markup.or(it.name(), "")
              + " "
              + Markup.or(it.code(), "")
              + " "
              + Markup.or(it.description(), "");
      return text.strip().toLowerCase(java.util.Locale.ROOT);
    }
  }

  /**
   * multi-select.md: a checklist in a details element whose checkboxes share one name.
   *
   * @param id derives the parts: -field, -label, -summary, -options
   * @param name the shared checkbox name
   * @param label the label text
   * @param options the options
   * @param selected the chosen values
   * @param placeholder the summary when nothing is chosen
   * @param maxLabels how many chosen labels are listed, default 2
   * @param manyLabel the summary above that, {0} is the count, default {0} selected
   * @param search adds a search box bound to the signal
   * @param signal the search signal
   * @param emptyText shown without options
   * @param open starts open
   * @param optionAttrs attributes for every checkbox
   * @param describedBy the id of the help text
   * @param cls extra classes
   * @param chips lists the chosen options as removable chips under the trigger
   */
  public record MultiSelect(
      String id,
      @Nullable String name,
      @Nullable String label,
      @Nullable List<Option> options,
      @Nullable List<String> selected,
      @Nullable String placeholder,
      int maxLabels,
      @Nullable String manyLabel,
      boolean search,
      @Nullable String signal,
      @Nullable String emptyText,
      boolean open,
      @Nullable Map<String, Object> optionAttrs,
      @Nullable String describedBy,
      @Nullable String cls,
      boolean chips) {

    /** Recomputes the summary in the browser after any change. */
    public static final String SUMMARY_EXPR =
        "const c = [...el.querySelectorAll('.fc-multiselect-option input:checked')].map(i => i.nextElementSibling.textContent); el.querySelector('.fc-multiselect-summary').textContent = c.length === 0 ? el.dataset.placeholder : c.length <= +el.dataset.maxLabels ? c.join(', ') : el.dataset.manyLabel.replace('{0}', c.length)";

    /**
     * Rebuilds the chips from the checked options; the labels are text, never markup. The remove
     * button's label is the {@code kit.multiselect.remove} message of the current language.
     *
     * @return the expression
     */
    public static String chipsExpr() {
      return "; const ch = el.closest('.fc-form-field').querySelector('.fc-multiselect-chips'); ch.replaceChildren(...[...el.querySelectorAll('.fc-multiselect-option input:checked')].map(i => { const s = document.createElement('span'); s.className = 'fc-multiselect-chip'; s.dataset.value = i.value; const t = document.createElement('span'); t.textContent = i.nextElementSibling.textContent; const b = document.createElement('button'); b.type = 'button'; b.className = 'fc-multiselect-chip-remove'; b.setAttribute('aria-label', "
          + Kit.jsMessage("kit.multiselect.remove", "label", "t.textContent")
          + "); b.textContent = '\u00d7'; s.append(t, b); return s }))";
    }

    /** Unchecks a removed chip's option and fires its change, so the summary and chips update. */
    public static final String REMOVE_CHIP_EXPR =
        "const b = evt.target.closest('button'); if (b) { const d = el.closest('.fc-form-field').querySelector('details'); const i = [...d.querySelectorAll('input')].find(i => i.value === b.parentElement.dataset.value); i.checked = false; i.dispatchEvent(new Event('change', {bubbles: true})) }";

    /**
     * A multi-select without chips.
     *
     * @param id derives the parts: -field, -label, -summary, -options
     * @param name the shared checkbox name
     * @param label the label text
     * @param options the options
     * @param selected the chosen values
     * @param placeholder the summary when nothing is chosen
     * @param maxLabels how many chosen labels are listed, default 2
     * @param manyLabel the summary above that, {0} is the count, default {0} selected
     * @param search adds a search box bound to the signal
     * @param signal the search signal
     * @param emptyText shown without options
     * @param open starts open
     * @param optionAttrs attributes for every checkbox
     * @param describedBy the id of the help text
     * @param cls extra classes
     */
    public MultiSelect(
        String id,
        @Nullable String name,
        @Nullable String label,
        @Nullable List<Option> options,
        @Nullable List<String> selected,
        @Nullable String placeholder,
        int maxLabels,
        @Nullable String manyLabel,
        boolean search,
        @Nullable String signal,
        @Nullable String emptyText,
        boolean open,
        @Nullable Map<String, Object> optionAttrs,
        @Nullable String describedBy,
        @Nullable String cls) {
      this(
          id,
          name,
          label,
          options,
          selected,
          placeholder,
          maxLabels,
          manyLabel,
          search,
          signal,
          emptyText,
          open,
          optionAttrs,
          describedBy,
          cls,
          false);
    }

    /**
     * The id of the summary part.
     *
     * @param id the multi-select id
     * @return the id
     */
    public static String summaryId(String id) {
      return Markup.id(id) + "-summary";
    }

    /**
     * The id of the options part.
     *
     * @param id the multi-select id
     * @return the id
     */
    public static String optionsId(String id) {
      return Markup.id(id) + "-options";
    }

    List<Option> list() {
      return options == null ? List.of() : options;
    }

    boolean checked(String value) {
      return selected != null && selected.contains(value);
    }

    /**
     * The chosen options, in option order.
     *
     * @return the options
     */
    public List<Option> chosen() {
      return list().stream().filter(o -> checked(o.value())).toList();
    }

    int labelLimit() {
      return maxLabels <= 0 ? 2 : maxLabels;
    }

    /**
     * The trigger's text: the placeholder, the chosen labels in option order, or the many label.
     *
     * @return the summary
     */
    public String summary() {
      List<String> labels = chosen().stream().map(Option::label).toList();
      if (labels.isEmpty()) {
        return placeholder == null ? "" : placeholder;
      }
      if (labels.size() <= labelLimit()) {
        return String.join(", ", labels);
      }
      return Markup.or(manyLabel, Kit.t("kit.multiselect.selected", "count", "{0}")).replace("{0}", Integer.toString(labels.size()));
    }

    /**
     * The details element's attributes.
     *
     * @return the attributes
     */
    public Map<String, Object> detailsAttrs() {
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      a.put("data-placeholder", placeholder == null ? "" : placeholder);
      a.put("data-max-labels", Integer.toString(labelLimit()));
      a.put("data-many-label", Markup.or(manyLabel, Kit.t("kit.multiselect.selected", "count", "{0}")));
      a.put("data-on:change", chips ? SUMMARY_EXPR + chipsExpr() : SUMMARY_EXPR);
      if (open) {
        a.put("open", true);
      }
      return a;
    }

    /**
     * Shows an option while it matches the search text.
     *
     * @return the expression
     */
    public String filterExpr() {
      String s = "$" + Markup.signal(signal);
      return "!" + s + ".trim() || el.dataset.filterText.includes(" + s + ".trim().toLowerCase())";
    }

    /**
     * The attributes of one option's label.
     *
     * @param o the option
     * @return the attributes
     */
    public Map<String, Object> optionLabelAttrs(Option o) {
      if (!search) {
        return Map.of();
      }
      String text =
          o.label().equals(o.value())
              ? o.label().toLowerCase(java.util.Locale.ROOT)
              : (o.label() + " " + o.value()).toLowerCase(java.util.Locale.ROOT);
      return Map.of("data-filter-text", text, "data-show", filterExpr());
    }

    /**
     * The search box's bind and the panel's signal attributes.
     *
     * @param kind data-signals or data-bind
     * @return the attributes
     */
    public Map<String, Object> signalAttrs(String kind) {
      String key = kind + ":" + Markup.signalAttr(Markup.signal(signal));
      return kind.equals("data-bind") ? Map.of(key, true) : Map.of(key, "''");
    }
  }

  /**
   * code-chips.md: an event-type code as coloured segments.
   *
   * @param code split on colons; each segment is escaped
   * @param segmentAttrs attributes for the segment at the same position
   * @param cls extra classes
   */
  public record CodeChips(
      @Nullable String code,
      @Nullable List<Map<String, Object>> segmentAttrs,
      @Nullable String cls) {}

  /**
   * code-block.md: code on a dark, scrollable, focusable panel. The code is the default slot.
   *
   * @param id the element id
   * @param label the aria label
   * @param cls extra classes
   */
  public record CodeBlock(@Nullable String id, @Nullable String label, @Nullable String cls) {}

  /**
   * search-select.md: a single choice from a searchable list whose options are links, or with
   * {@code name} a form field whose options are radios.
   *
   * @param id derives the parts: -field, -label, -summary, -options; required
   * @param label the label text
   * @param options the options, shown in the order given
   * @param selected the chosen value; one that is not among the options is the same as none
   * @param href the address an option links to, from its value; required in link mode, unused in
   *     form mode
   * @param placeholder the summary when nothing is chosen
   * @param signal the search text's signal, required
   * @param emptyText shown without options, default {@code No options}
   * @param optionAttrs attributes for every option link (a live link's {@code @get} on click), or
   *     in form mode for every radio
   * @param name selects form mode: the options are radios of this name
   * @param required form mode: {@code required} on every radio
   * @param disabled form mode: the radios and the trigger are disabled
   * @param invalid form mode: {@code aria-invalid} on the trigger
   * @param describedBy form mode: {@code aria-describedby} on the trigger
   * @param embedded no root and no visible label (a Field supplies them); the label stays visually
   *     hidden and {@code cls} goes on the details
   * @param cls extra classes on the root
   */
  public record SearchSelect(
      String id,
      @Nullable String label,
      @Nullable List<Option> options,
      @Nullable String selected,
      java.util.function.Function<String, String> href,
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
      @Nullable String cls) {

    /** Focuses the search box when the disclosure opens. */
    public static final String TOGGLE_EXPR = "el.open && el.querySelector('.fc-multiselect-search').focus()";

    /** Opens the list when a required field is refused on submit (form mode). */
    public static final String INVALID_EXPR = "el.open = true";

    /** Runs when a radio changes (form mode): the trigger shows the choice; a pointer choice closes the list. */
    public static final String FORM_CHANGE_EXPR =
        "if (evt.target.matches('input[type=radio]')) { const r = el.querySelector('.fc-multiselect-options input:checked'); el.querySelector('.fc-multiselect-summary').textContent = r && r.value ? r.nextElementSibling.textContent : el.dataset.placeholder; if (!evt.target.matches(':focus-visible')) el.open = false }";

    /** Runs on an option's click: the trigger shows the choice and the list closes. */
    public static final String CHOOSE_EXPR =
        "const d = el.closest('details'); d.querySelector('.fc-multiselect-summary').textContent = el.textContent; d.querySelectorAll('[role=option]').forEach(o => o.setAttribute('aria-selected', o === el)); d.open = false";

    /**
     * The options, never null.
     *
     * @return the options
     */
    public List<Option> opts() {
      return options == null ? List.of() : options;
    }

    /**
     * The trigger's text: the chosen option's label, else the placeholder, else empty.
     *
     * @return the text
     */
    public String summary() {
      for (Option o : opts()) {
        if (o.value().equals(selected)) {
          return o.label();
        }
      }
      return placeholder == null ? "" : placeholder;
    }

    /**
     * The expression that shows an option while the search text matches it.
     *
     * @return the expression
     */
    public String filterExpr() {
      String s = "$" + Markup.signal(signal);
      return "!" + s + ".trim() || el.dataset.filterText.includes(" + s + ".trim().toLowerCase())";
    }

    /**
     * The expression that shows the "no matches" message: search text is set and no option's filter
     * text contains it.
     *
     * @return the expression
     */
    public String emptyExpr() {
      String s = "$" + Markup.signal(signal);
      return s
          + ".trim() && ![...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes("
          + s
          + ".trim().toLowerCase()))";
    }

    /**
     * Whether this is a form field (radios) rather than links.
     *
     * @return true when {@code name} is set
     */
    public boolean form() {
      return name != null && !name.isEmpty();
    }

    /**
     * Whether the selected value is among the options.
     *
     * @return true when one option is chosen
     */
    public boolean hasSelected() {
      return opts().stream().anyMatch(o -> o.value().equals(selected));
    }

    /**
     * Whether form mode leads with the none-radio (a placeholder on an optional field).
     *
     * @return true when the none-radio is rendered
     */
    public boolean showNone() {
      return form() && placeholder != null && !placeholder.isEmpty() && !required;
    }

    /**
     * The class of the disclosure.
     *
     * @return the class
     */
    public String detailsClass() {
      String c = form() && disabled ? "fc-multiselect fc-multiselect-disabled" : "fc-multiselect";
      return embedded ? Markup.cx(c, cls) : c;
    }

    /**
     * The class of the label span.
     *
     * @return the class
     */
    public String labelClass() {
      return embedded ? "fc-sr-only" : "fc-field-label";
    }

    /**
     * The attributes of the disclosure besides its class.
     *
     * @return attributes for {@code Markup.attrs}
     */
    public Map<String, Object> detailsAttributes() {
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      a.put("data-on:toggle", TOGGLE_EXPR);
      if (form()) {
        a.put("data-placeholder", placeholder == null ? "" : placeholder);
        a.put("data-on:change", FORM_CHANGE_EXPR);
        if (required) {
          a.put("data-on:invalid__capture", INVALID_EXPR);
        }
      }
      return a;
    }

    /**
     * The attributes of the trigger besides its class and aria-labelledby (form mode).
     *
     * @return attributes for {@code Markup.attrs}
     */
    public Map<String, Object> summaryAttributes() {
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      if (form()) {
        if (disabled) {
          a.put("aria-disabled", "true");
          a.put("tabindex", "-1");
        }
        if (invalid) {
          a.put("aria-invalid", "true");
        }
        if (describedBy != null && !describedBy.isEmpty()) {
          a.put("aria-describedby", describedBy);
        }
      }
      return a;
    }

    /**
     * The filter attributes of one form-mode option label.
     *
     * @param o the option
     * @return attributes for {@code Markup.attrs}
     */
    public Map<String, Object> optionLabelAttributes(Option o) {
      String label = o.label();
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      a.put(
          "data-filter-text",
          (label.equals(o.value()) ? label : label + " " + o.value()).toLowerCase(java.util.Locale.ROOT));
      a.put("data-show", filterExpr());
      return a;
    }

    /**
     * The attributes of one option link, besides class, role, href and aria-selected.
     *
     * @param o the option
     * @return attributes for {@code Markup.attrs}
     */
    public Map<String, Object> optionAttributes(Option o) {
      String label = o.label();
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      a.put(
          "data-filter-text",
          (label.equals(o.value()) ? label : label + " " + o.value()).toLowerCase(java.util.Locale.ROOT));
      a.put("data-show", filterExpr());
      a.put("data-on:click", CHOOSE_EXPR);
      if (optionAttrs != null) {
        for (Map.Entry<String, Object> e : optionAttrs.entrySet()) {
          if (e.getKey().equals("data-on:click__prevent")) {
            // A live link must not navigate; the choice is made first.
            a.put(e.getKey(), CHOOSE_EXPR + "; " + e.getValue());
            a.remove("data-on:click");
          } else {
            a.put(e.getKey(), e.getValue());
          }
        }
      }
      return a;
    }
  }

  // ---- code editor, diagram, markdown, password, secret reference, permission denied, tab list

  /**
   * code-editor.md: a textarea the {@code <fc-code-editor>} island replaces with CodeMirror (the
   * page lists {@code fc-code-editor.js}). Without the script the textarea is the control.
   *
   * @param id the textarea id
   * @param name the form field name
   * @param value the initial text
   * @param language json, yaml or none
   * @param readOnly read-only
   * @param label the aria-label of the textarea and the editor
   * @param rows height of the fallback textarea, 0 for the default
   * @param invalid sets aria-invalid
   * @param describedBy the id of the error or help text
   * @param cls extra classes on the root
   * @param attrs extra attributes on the textarea
   */
  public record CodeEditor(
      @Nullable String id,
      @Nullable String name,
      @Nullable String value,
      @Nullable String language,
      boolean readOnly,
      @Nullable String label,
      int rows,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * diagram.md: Mermaid source drawn by the {@code <fc-diagram>} island (the page lists {@code
   * fc-diagram.js}); the source is the slot, kept below the drawing.
   *
   * @param label the diagram's accessible name
   * @param bundle the URL of the Mermaid bundle ({@code UiAssets.url("mermaid.min.js")})
   * @param cls extra classes on the root
   */
  public record Diagram(@Nullable String label, @Nullable String bundle, @Nullable String cls) {}

  /**
   * markdown.md: Markdown rendered and sanitised on the server.
   *
   * @param source the Markdown text; it may come from user data, the output is sanitised
   * @param cls appended to {@code fc-markdown}
   */
  public record Markdown(@Nullable String source, @Nullable String cls) {}

  /**
   * password-input.md: a password field with a show/hide toggle and an optional advisory strength
   * meter.
   *
   * @param id the input id, required
   * @param name the field name
   * @param signal camelCase base of {@code <signal>Show} and {@code <signal>Score}, required
   * @param placeholder the placeholder
   * @param required required
   * @param disabled disabled
   * @param invalid sets aria-invalid
   * @param describedBy the id of the server's error text, listed after the strength line
   * @param autocomplete {@code new-password} (default) or {@code current-password}
   * @param meter adds the strength meter, text and help
   * @param cls extra classes on the root
   */
  public record PasswordInput(
      String id,
      @Nullable String name,
      String signal,
      @Nullable String placeholder,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String autocomplete,
      boolean meter,
      @Nullable String cls) {

    /**
     * The advisory strength rule, run on each input: empty is 0, under 8 characters 1, from 8 one
     * point plus one each for 12 and 16 characters, mixed case, a digit and a symbol, capped at 4.
     *
     * @return the expression
     */
    public String scoreExpr() {
      return "const v = el.value; $"
          + Markup.signal(signal)
          + "Score = !v ? 0 : v.length < 8 ? 1 : Math.min(4, 1 + (v.length >= 12) + (v.length >= 16) + (/[a-z]/.test(v) && /[A-Z]/.test(v)) + /\\d/.test(v) + /[^A-Za-z0-9]/.test(v))";
    }

    /**
     * The signals the control keeps.
     *
     * @return the {@code data-signals} value
     */
    public String signals() {
      return "{" + Markup.signal(signal) + "Show: false, " + Markup.signal(signal) + "Score: 0}";
    }

    /**
     * The expression that is true while the password is shown.
     *
     * @return the expression
     */
    public String shown() {
      return "$" + Markup.signal(signal) + "Show";
    }

    /**
     * The expression for the strength word.
     *
     * @return the expression
     */
    public String strengthText() {
      return "['', "
          + Kit.jsq(Kit.t("kit.password.weak"))
          + ", "
          + Kit.jsq(Kit.t("kit.password.fair"))
          + ", "
          + Kit.jsq(Kit.t("kit.password.good"))
          + ", "
          + Kit.jsq(Kit.t("kit.password.strong"))
          + "][$"
          + Markup.signal(signal)
          + "Score]";
    }

    /**
     * The expression for the meter's data-score.
     *
     * @return the expression
     */
    public String scoreAttr() {
      return "String($" + Markup.signal(signal) + "Score)";
    }

    /**
     * The input's aria-describedby: the strength line (with the meter), then the error.
     *
     * @return the ids, or null when there are none
     */
    public @Nullable String describedByIds() {
      String err = Markup.nz(describedBy);
      if (!meter) {
        return err;
      }
      return Markup.id(id) + "-strength" + (err == null ? "" : " " + err);
    }
  }

  /**
   * secret-ref-input.md: a text field for the name of a secret, never its value.
   *
   * @param id the input id, required
   * @param name the field name
   * @param value the saved reference
   * @param placeholder default {@code my-secret-name}
   * @param required required
   * @param disabled disabled
   * @param invalid sets aria-invalid
   * @param describedBy the id of the error text, listed after the help
   * @param cls extra classes on the root
   */
  public record SecretRefInput(
      String id,
      @Nullable String name,
      @Nullable String value,
      @Nullable String placeholder,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls) {

    /** The HTML pattern of a secret reference: a name, with an optional {@code store:} prefix. */
    public static final String PATTERN = "([a-z0-9]+(-[a-z0-9]+)*:)?[a-z0-9]+(-[a-z0-9]+)*";

    /**
     * The input's aria-describedby: the help, then the error.
     *
     * @return the ids
     */
    public String describedByIds() {
      String err = Markup.nz(describedBy);
      return Markup.id(id) + "-help" + (err == null ? "" : " " + err);
    }
  }

  /**
   * permission-denied-dialog.md: the modal shown after a 403 or an expired session. The kit names
   * no application path: {@code homeUrl} is required for {@code denied}, {@code loginUrl} for
   * {@code session}.
   *
   * @param id the dialog id, required
   * @param kind {@code denied} (default) or {@code session}
   * @param message the server's text
   * @param requiredPermission shown for the denied case when known
   * @param homeUrl the "Go to Dashboard" target
   * @param loginUrl the "Log In Again" target
   * @param open adds {@code data-init="el.showModal()"}
   */
  public record PermissionDeniedDialog(
      String id,
      @Nullable String kind,
      @Nullable String message,
      @Nullable String requiredPermission,
      @Nullable String homeUrl,
      @Nullable String loginUrl,
      boolean open) {

    /**
     * Picks the case from the server's message, as the SPA does: a message that mentions the
     * session, expiry or authentication is a session problem, anything else a missing permission.
     *
     * @param message the server's message
     * @return {@code session} or {@code denied}
     */
    public static String kindOf(String message) {
      String m = message.toLowerCase(java.util.Locale.ROOT);
      for (String w : List.of("session", "expired", "authenticated")) {
        if (m.contains(w)) {
          return "session";
        }
      }
      return "denied";
    }

    /**
     * Whether this is the session-expired case.
     *
     * @return true for {@code session}
     * @throws IllegalArgumentException for an unknown kind
     */
    public boolean expired() {
      return Classes.oneOf(kind, "denied", "permission-denied kind", "denied", "session").equals("session");
    }

    /**
     * A target the application must supply.
     *
     * @param rule the prop's name, for the message
     * @param value the value
     * @return the value
     * @throws IllegalArgumentException when it is empty (the kit names no application path)
     */
    static String required(String rule, @Nullable String value) {
      if (value == null || value.isEmpty()) {
        throw new IllegalArgumentException(rule + " (the kit names no application path; contract section 7)");
      }
      return value;
    }

    /**
     * The "Go to Dashboard" target.
     *
     * @return the URL
     */
    public String home() {
      return required("homeUrl is required when kind is denied", homeUrl);
    }

    /**
     * The "Log In Again" target.
     *
     * @return the URL
     */
    public String login() {
      return required("loginUrl is required when kind is session", loginUrl);
    }

    /**
     * The attributes of the dialog element that depend on the case.
     *
     * @return attributes for {@code Markup.attrs}
     */
    public Map<String, Object> dialogAttrs() {
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      if (expired()) {
        a.put("closedby", "none");
        a.put("data-on:cancel", "evt.preventDefault()");
      } else {
        a.put("closedby", "any");
        a.put("data-on:click", Markup.LIGHT_DISMISS);
      }
      if (open) {
        a.put("data-init", "el.showModal()");
      }
      return a;
    }
  }

  /**
   * tab-list.md: the ARIA tab pattern, the selected tab kept in the URL. The panels are slots by
   * value.
   *
   * @param id derives the tab and panel ids, required
   * @param signal holds the selected value, camelCase, required
   * @param label the tablist's aria-label
   * @param tabs the tabs
   * @param selected the initial tab, default the first
   * @param param the query parameter the tab is written to, default {@code tab}
   * @param listClass appended to the tablist's classes
   * @param cls extra classes on the root
   */
  public record TabList(
      String id,
      String signal,
      @Nullable String label,
      List<TabItem> tabs,
      @Nullable String selected,
      @Nullable String param,
      @Nullable String listClass,
      @Nullable String cls) {

    /** Moves focus and selection with the arrow keys, Home and End (automatic activation). */
    public static final String KEYS_EXPR =
        "const t = [...el.querySelectorAll('[role=tab]')]; const i = t.indexOf(document.activeElement); const k = evt.key; const n = k === 'ArrowRight' ? (i + 1) % t.length : k === 'ArrowLeft' ? (i - 1 + t.length) % t.length : k === 'Home' ? 0 : k === 'End' ? t.length - 1 : -1; if (i >= 0 && n >= 0) { evt.preventDefault(); t[n].focus(); t[n].click() }";

    /**
     * The initially selected value.
     *
     * @return the value, empty when there are no tabs
     */
    public String initial() {
      if (Markup.nz(selected) != null) {
        return Markup.id(selected);
      }
      return tabs.isEmpty() ? "" : Markup.id(tabs.get(0).value());
    }

    /**
     * The query parameter.
     *
     * @return the validated name
     */
    public String queryParam() {
      return Markup.id(Markup.or(param, "tab"));
    }

    /**
     * A tab's id.
     *
     * @param value the tab value
     * @return the id
     */
    public String tabId(String value) {
      return Markup.id(id) + "-tab-" + Markup.id(value);
    }

    /**
     * A panel's id.
     *
     * @param value the tab value
     * @return the id
     */
    public String panelId(String value) {
      return Markup.id(id) + "-panel-" + Markup.id(value);
    }

    /**
     * The expression that is true while the tab is selected.
     *
     * @param value the tab value
     * @return the expression
     */
    public String is(String value) {
      return "$" + Markup.signal(signal) + " === '" + Markup.id(value) + "'";
    }

    /**
     * The expression that selects the tab and writes it to the address bar without a navigation.
     *
     * @param value the tab value
     * @return the expression
     */
    public String select(String value) {
      return "$"
          + Markup.signal(signal)
          + " = '"
          + Markup.id(value)
          + "'; const u = new URL(location.href); u.searchParams.set('"
          + queryParam()
          + "', '"
          + Markup.id(value)
          + "'); history.replaceState(null, '', u)";
    }
  }

  // ---- app shell

  /**
   * One page of the sidebar: a row with its icon and label.
   *
   * @param label the text
   * @param href the link
   * @param icon the icon
   * @param current marks the page's own entry
   */
  public record NavItem(
      @Nullable String label, @Nullable String href, @Nullable String icon, boolean current) {}

  /**
   * A run of the sidebar's entries (app-shell.md, Navigation). Without a label its items are pages
   * at the top level. With one it is a section: a button with its own icon that opens and closes
   * its pages, one section open at a time, the one holding the current page open on load; on the
   * collapsed sidebar its icon opens a fly-out of its pages.
   *
   * @param label the section's heading; empty or null for top-level pages
   * @param key names a section in its element ids, the navOpen signal and the fc_nav cookie; empty
   *     is a slug of the label ({@link Nav#key}); unique among the sections
   * @param icon a section's icon (the collapsed sidebar shows only it); empty is {@code folder}
   * @param items the entries
   */
  public record NavGroup(
      @Nullable String label,
      @Nullable String key,
      @Nullable String icon,
      @Nullable List<NavItem> items) {

    /**
     * A group with no key (a slug of the label) and the default icon.
     *
     * @param label the section's heading; null for top-level pages
     * @param items the entries
     */
    public NavGroup(@Nullable String label, @Nullable List<NavItem> items) {
      this(label, null, null, items);
    }
  }

  /**
   * The signed-in user shown in the sidebar footer and the user menu.
   *
   * @param name the name
   * @param email the email
   * @param initials the avatar text
   */
  public record ShellUser(
      @Nullable String name, @Nullable String email, @Nullable String initials) {}

  /**
   * app-shell.md (also the props of its sidebar and user-menu parts).
   *
   * @param logoHref the logo's link
   * @param nav the navigation groups
   * @param navOpen the section the person last left open: the fc_nav cookie's value, a section's
   *     key or {@code -}; decides the open section only on a page that is in no section
   * @param navScroll the navigation's scroll offset to draw the page at, in CSS pixels (the
   *     fc_nav_scroll cookie's value); 0 draws it from the top
   * @param user the user
   * @param version the version text
   * @param profileHref the profile link
   * @param resetPasswordHref empty hides the item (IdP-managed users)
   * @param signOutAction the POST target of the Sign Out form
   * @param signOutAttrs attributes for the Sign Out form
   * @param theme system, light or dark; non-empty renders the theme picker
   * @param brand the application's logo in place of the FlowCatalyst bolt; null is the bolt
   */
  public record AppShell(
      @Nullable String logoHref,
      @Nullable List<NavGroup> nav,
      @Nullable String navOpen,
      int navScroll,
      @Nullable ShellUser user,
      @Nullable String version,
      @Nullable String profileHref,
      @Nullable String resetPasswordHref,
      @Nullable String signOutAction,
      @Nullable Map<String, Object> signOutAttrs,
      @Nullable String theme,
      @Nullable Brand brand) {

    /**
     * The shell with no stored navigation state (every section's initial state from the page, the
     * navigation drawn from the top).
     *
     * @param logoHref the logo's link
     * @param nav the navigation groups
     * @param user the user
     * @param version the version text
     * @param profileHref the profile link
     * @param resetPasswordHref empty hides the item (IdP-managed users)
     * @param signOutAction the POST target of the Sign Out form
     * @param signOutAttrs attributes for the Sign Out form
     * @param theme system, light or dark; non-empty renders the theme picker
     * @param brand the application's logo; null is the bolt
     */
    public AppShell(
        @Nullable String logoHref,
        @Nullable List<NavGroup> nav,
        @Nullable ShellUser user,
        @Nullable String version,
        @Nullable String profileHref,
        @Nullable String resetPasswordHref,
        @Nullable String signOutAction,
        @Nullable Map<String, Object> signOutAttrs,
        @Nullable String theme,
        @Nullable Brand brand) {
      this(
          logoHref,
          nav,
          null,
          0,
          user,
          version,
          profileHref,
          resetPasswordHref,
          signOutAction,
          signOutAttrs,
          theme,
          brand);
    }

    /**
     * The shell without a brand (the FlowCatalyst bolt), as before {@code brand} existed.
     *
     * @param logoHref the logo's link
     * @param nav the navigation groups
     * @param user the user
     * @param version the version text
     * @param profileHref the profile link
     * @param resetPasswordHref empty hides the item (IdP-managed users)
     * @param signOutAction the POST target of the Sign Out form
     * @param signOutAttrs attributes for the Sign Out form
     * @param theme system, light or dark; non-empty renders the theme picker
     */
    public AppShell(
        @Nullable String logoHref,
        @Nullable List<NavGroup> nav,
        @Nullable ShellUser user,
        @Nullable String version,
        @Nullable String profileHref,
        @Nullable String resetPasswordHref,
        @Nullable String signOutAction,
        @Nullable Map<String, Object> signOutAttrs,
        @Nullable String theme) {
      this(
          logoHref,
          nav,
          null,
          0,
          user,
          version,
          profileHref,
          resetPasswordHref,
          signOutAction,
          signOutAttrs,
          theme,
          null);
    }
  }

  /**
   * app-shell.md, Brand: the application's logo in the shell, in place of the FlowCatalyst bolt.
   * Every field is optional; with none set the shell renders the bolt at 32px.
   *
   * @param name the logo's accessible name (the image's alt, the bolt's aria-label); empty is
   *     "Logo" for an image, "FlowCatalyst" for the bolt
   * @param logoUrl an image URL for {@code <img src>}; passes {@link Markup#url} (data: is refused)
   * @param logoSvg SVG markup, used when {@code logoUrl} is empty: shown as an {@code <img>} with a
   *     {@code data:image/svg+xml;base64} URL the kit builds, never inline
   * @param logoHeight the logo height in the sidebar header in CSS pixels; 0 (or less) is 32
   */
  public record Brand(
      @Nullable String name, @Nullable String logoUrl, @Nullable String logoSvg, int logoHeight) {}

  // ---- document

  /**
   * The full HTML document around a page.
   *
   * @param title the page title
   * @param htmlAttrs attributes of the html element (theme and shell signals, the dark class)
   * @param cssUrl the stylesheet
   * @param jsUrl the Datastar script, loaded as a module
   * @param loginPath when set, a request answered 401 navigates there (with a return path); a local
   *     path
   * @param loginParam the query parameter that carries the return path, default {@code returnTo}
   * @param scripts the page's island scripts (URLs), each loaded as a module after Datastar
   * @param lang the {@code lang} of the html element: the request's resolved locale; null is the
   *     language of the messages being rendered ({@link Messages#current()}, English by default)
   * @param stylesheets further stylesheets (URLs), linked after {@code cssUrl} in this order: the
   *     application's theme, then a client's (contract server-rendered-ui.md section 18 rule 8)
   */
  public record Document(
      String title,
      @Nullable Map<String, Object> htmlAttrs,
      String cssUrl,
      String jsUrl,
      @Nullable String loginPath,
      @Nullable String loginParam,
      List<String> scripts,
      @Nullable String lang,
      List<String> stylesheets) {

    /**
     * A document without further stylesheets.
     *
     * @param title the page title
     * @param htmlAttrs attributes of the html element
     * @param cssUrl the stylesheet
     * @param jsUrl the Datastar script
     * @param loginPath when set, where a 401 sends the user
     * @param loginParam the query parameter that carries the return path
     * @param scripts the page's island scripts
     * @param lang the {@code lang} of the html element
     */
    public Document(
        String title,
        @Nullable Map<String, Object> htmlAttrs,
        String cssUrl,
        String jsUrl,
        @Nullable String loginPath,
        @Nullable String loginParam,
        List<String> scripts,
        @Nullable String lang) {
      this(title, htmlAttrs, cssUrl, jsUrl, loginPath, loginParam, scripts, lang, List.of());
    }

    /**
     * A document in the language of the current messages.
     *
     * @param title the page title
     * @param htmlAttrs attributes of the html element
     * @param cssUrl the stylesheet
     * @param jsUrl the Datastar script
     * @param loginPath when set, where a 401 sends the user
     * @param loginParam the query parameter that carries the return path
     * @param scripts the page's island scripts
     */
    public Document(
        String title,
        @Nullable Map<String, Object> htmlAttrs,
        String cssUrl,
        String jsUrl,
        @Nullable String loginPath,
        @Nullable String loginParam,
        List<String> scripts) {
      this(title, htmlAttrs, cssUrl, jsUrl, loginPath, loginParam, scripts, null, List.of());
    }

    /** The default name of the return-path parameter (sessions contract 4.1). */
    public static final String DEFAULT_LOGIN_PARAM = "returnTo";

    private static final java.util.regex.Pattern LOGIN_PARAM = java.util.regex.Pattern.compile("[A-Za-z][A-Za-z0-9_]*");

    /**
     * A document with the default return parameter and no island scripts.
     *
     * @param title the page title
     * @param htmlAttrs attributes of the html element
     * @param cssUrl the stylesheet
     * @param jsUrl the Datastar script
     * @param loginPath when set, where a 401 sends the user
     */
    public Document(
        String title,
        @Nullable Map<String, Object> htmlAttrs,
        String cssUrl,
        String jsUrl,
        @Nullable String loginPath) {
      this(title, htmlAttrs, cssUrl, jsUrl, loginPath, null, List.of(), null, List.of());
    }

    /**
     * Validates a login parameter name.
     *
     * @param param the name
     * @return the name
     * @throws IllegalArgumentException unless it matches {@code [A-Za-z][A-Za-z0-9_]*}
     */
    public static String loginParam(@Nullable String param) {
      if (param == null || !LOGIN_PARAM.matcher(param).matches()) {
        throw new IllegalArgumentException("invalid login parameter (want [A-Za-z][A-Za-z0-9_]*)");
      }
      return param;
    }

    /**
     * The handler that sends a user whose session expired to the sign-in page, which returns here
     * after.
     *
     * @return the expression, or null when no login path is set
     */
    public @Nullable String sessionExpiredExpr() {
      if (loginPath == null) {
        return null;
      }
      return "evt.detail.type === 'error' && evt.detail.argsRaw.status === '401' && window.location.assign('"
          + Markup.path(loginPath)
          + "?"
          + loginParam(Markup.or(loginParam, DEFAULT_LOGIN_PARAM))
          + "=' + encodeURIComponent(location.pathname + location.search))";
    }
  }

  // ---- date, time, number and tag inputs, file upload (2026-12-03)

  /**
   * date-input.md: the browser's own date input. The values are {@code YYYY-MM-DD} and are not
   * checked: the server parses what is submitted.
   *
   * @param id the id
   * @param name the field name
   * @param value the day; omitted when empty
   * @param min the first day the picker offers
   * @param max the last day the picker offers
   * @param required required
   * @param disabled disabled
   * @param invalid sets {@code aria-invalid="true"}
   * @param describedBy the id of the error or help text
   * @param cls extra classes
   * @param attrs attributes for the input
   */
  public record DateInput(
      @Nullable String id,
      @Nullable String name,
      @Nullable String value,
      @Nullable String min,
      @Nullable String max,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * time-input.md: the browser's own time input. The values are 24-hour {@code HH:MM} or {@code
   * HH:MM:SS} and are not checked.
   *
   * @param id the id
   * @param name the field name
   * @param value the time; omitted when empty
   * @param min the earliest time
   * @param max the latest time
   * @param step the seconds between allowed values ({@code 900} for quarter hours, {@code 1} to
   *     show and submit seconds); absent is whole minutes
   * @param required required
   * @param disabled disabled
   * @param invalid sets {@code aria-invalid="true"}
   * @param describedBy the id of the error or help text
   * @param cls extra classes
   * @param attrs attributes for the input
   */
  public record TimeInput(
      @Nullable String id,
      @Nullable String name,
      @Nullable String value,
      @Nullable String min,
      @Nullable String max,
      @Nullable String step,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {}

  /**
   * number-input.md: the native number input between a decrease and an increase button. The
   * numbers are strings, so what the server wrote is what the browser reads ({@code 2.50} stays
   * {@code 2.50}).
   *
   * @param id the input id, required
   * @param name the field name
   * @param value plain decimal text; omitted when empty
   * @param min the minimum
   * @param max the maximum
   * @param step the browser's step ({@code 0.5}); absent is 1; never {@code any} (the buttons
   *     cannot step it)
   * @param placeholder the placeholder
   * @param required required
   * @param disabled disables the input and both buttons
   * @param invalid sets {@code aria-invalid="true"} on the input
   * @param describedBy {@code aria-describedby} on the input
   * @param cls extra classes on the root
   * @param attrs attributes for the input
   */
  public record NumberInput(
      String id,
      @Nullable String name,
      @Nullable String value,
      @Nullable String min,
      @Nullable String max,
      @Nullable String step,
      @Nullable String placeholder,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {

    // Calls the input's own stepDown or stepUp (the step, the bounds and the rounding are the
    // browser's), then dispatches input and change from the input, as typing would.
    private static String stepExpr(String fn) {
      return "const i = el.parentElement.querySelector('input'); i." + fn + "(); i.dispatchEvent(new Event('input', {bubbles: true})); i.dispatchEvent(new Event('change', {bubbles: true}))";
    }

    /** The decrease button's handler. */
    public static final String STEP_DOWN_EXPR = stepExpr("stepDown");

    /** The increase button's handler. */
    public static final String STEP_UP_EXPR = stepExpr("stepUp");
  }

  /**
   * tag-input.md: free-text values under one name. The entry carries the same name, so the server
   * reads every value of {@code name} with {@link Kit#tagValues}.
   *
   * @param id required; the parts derive from it ({@code {id}-list}, {@code {id}-entry})
   * @param name required: every value posts under it
   * @param values the tags, in the order given
   * @param placeholder the entry's placeholder
   * @param max the most tags the page will add; 0 is no limit. The server enforces the limit
   * @param maxLength the entry's {@code maxlength}; 0 is none
   * @param disabled disables the entry, the hidden inputs and the remove buttons: nothing is posted
   * @param invalid sets {@code aria-invalid="true"} on the entry
   * @param describedBy {@code aria-describedby} on the entry
   * @param cls extra classes on the root
   * @param attrs attributes for the entry ({@code list}, {@code aria-label})
   */
  public record TagInput(
      String id,
      String name,
      @Nullable List<String> values,
      @Nullable String placeholder,
      int max,
      int maxLength,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {

    /** Serves every remove button, also those of tags added in the page, and focuses the entry. */
    public static final String CLICK_EXPR =
        "const b = evt.target.closest('.fc-tags-remove'); if (b) { b.closest('.fc-tags-item').remove(); el.dispatchEvent(new Event('input', {bubbles: true})) }; el.querySelector('.fc-tags-entry').focus()";

    /**
     * Turns Enter (with text) and a comma into a change event on the entry; Backspace in an empty
     * entry removes the last tag.
     */
    public static final String KEY_EXPR =
        "const t = evt.target; if (!evt.isComposing && t.matches('.fc-tags-entry')) { if (evt.key === ',' || (evt.key === 'Enter' && t.value.trim())) { evt.preventDefault(); t.dispatchEvent(new Event('change', {bubbles: true})) } else if (evt.key === 'Backspace' && !t.value) { const last = el.querySelector('.fc-tags-list > :last-child'); if (last) { last.remove(); el.dispatchEvent(new Event('input', {bubbles: true})) } } }";

    /**
     * The expression that adds what the entry holds: each part between commas, trimmed, unless it
     * is in the list already or the list is full. The typed text reaches the page only through
     * {@code textContent}, {@code value} and {@code setAttribute}.
     *
     * @return the expression
     */
    public String addExpr() {
      return "const t = evt.target; if (t.matches('.fc-tags-entry')) { const list = el.querySelector('.fc-tags-list'); t.value.split(',').map(v => v.trim()).filter(Boolean).forEach(v => { if ([...list.querySelectorAll('input')].some(i => i.value === v) || (el.dataset.max && list.children.length >= Number(el.dataset.max))) { return } const item = el.querySelector('.fc-tags-proto > li').cloneNode(true); item.querySelector('span').textContent = v; const i = item.querySelector('input'); i.disabled = false; i.value = v; item.querySelector('button').setAttribute('aria-label', "
          + Kit.jsMessage("kit.tags.remove", "label", "v")
          + "); list.append(item) }); t.value = ''; el.dispatchEvent(new Event('input', {bubbles: true})) }";
    }

    /**
     * The name every value posts under.
     *
     * @return the name
     * @throws IllegalArgumentException when it is empty
     */
    public String fieldName() {
      if (Markup.nz(name) == null) {
        throw new IllegalArgumentException("kit: tag input: name is required: every value posts under it (tag-input.md)");
      }
      return name;
    }

    /**
     * The tags, never null.
     *
     * @return the tags
     */
    public List<String> valueList() {
      return values == null ? List.of() : values;
    }
  }

  /**
   * file-upload.md: a drop zone around the browser's file input. The form is {@code
   * multipart/form-data} and its route a form route; everything the page checks, the server checks
   * again.
   *
   * @param id the input id, required
   * @param name the field name
   * @param title the zone's line of text, default from the catalog
   * @param hint what is accepted, in words ({@code PDF, up to 10 MB})
   * @param accept the input's {@code accept}
   * @param multiple several files
   * @param required required
   * @param disabled disabled
   * @param invalid sets {@code aria-invalid="true"}
   * @param describedBy the id of the error text, after the hint
   * @param maxBytes adds the early size check; 0 is none. With it the control sets the input's
   *     {@code data-on:change} itself
   * @param cls extra classes on the root
   * @param attrs attributes for the input
   */
  public record FileUpload(
      String id,
      @Nullable String name,
      @Nullable String title,
      @Nullable String hint,
      @Nullable String accept,
      boolean multiple,
      boolean required,
      boolean disabled,
      boolean invalid,
      @Nullable String describedBy,
      long maxBytes,
      @Nullable String cls,
      @Nullable Map<String, Object> attrs) {

    /** Marks the zone while a file is dragged over it. */
    public static final String OVER_EXPR = "el.classList.add('fc-upload-over')";

    /** Unmarks the zone when the pointer has left it. */
    public static final String LEAVE_EXPR = "el.contains(evt.relatedTarget) || el.classList.remove('fc-upload-over')";

    /**
     * Gives the dropped files to the input (the first one to a single-file input) and dispatches
     * change from it.
     */
    public static final String DROP_EXPR =
        "el.classList.remove('fc-upload-over'); const i = el.querySelector('.fc-upload-input'); const f = evt.dataTransfer.files; if (!i.disabled && f.length) { if (i.multiple) { i.files = f } else { const d = new DataTransfer(); d.items.add(f[0]); i.files = d.files }; i.dispatchEvent(new Event('change', {bubbles: true})) }";

    /** Refuses a chosen file above {@code data-max-bytes} with the message in {@code data-too-large}. */
    public static final String CHECK_EXPR =
        "const big = [...el.files].some(f => f.size > Number(el.dataset.maxBytes)); el.setCustomValidity(big ? el.dataset.tooLarge : ''); big && el.reportValidity()";

    /**
     * The zone's line of text: the prop, else the catalog's.
     *
     * @return the text
     */
    public String titleText() {
      if (title != null && !title.isEmpty()) {
        return title;
      }
      return Kit.t(multiple ? "kit.upload.title_multiple" : "kit.upload.title");
    }

    /**
     * The input's aria-describedby: the hint (when there is one), then the error.
     *
     * @return the ids, or null when there are none
     */
    public @Nullable String describedByIds() {
      if (Markup.nz(hint) == null) {
        return Markup.nz(describedBy);
      }
      return Markup.cx(Markup.id(id) + "-hint", describedBy);
    }
  }

  // ---- stepper, tree, context menu, command palette, timeline (2026-12-03)

  /**
   * One step of a stepper.
   *
   * @param value names the step; {@link Stepper#current} refers to it
   * @param title the title
   * @param description a line under the title
   * @param href where a completed step links to; the current and the upcoming steps are never
   *     links
   */
  public record Step(String value, String title, @Nullable String description, @Nullable String href) {}

  /**
   * stepper.md: where the user is in a fixed sequence of steps. The state of each step follows
   * from {@code current}: the steps before it are complete, those after it upcoming.
   *
   * @param label the list's {@code aria-label}
   * @param steps the steps, in order
   * @param current the value of the current step; absent, or a value no step has, leaves every
   *     step upcoming
   * @param complete marks every step complete (the page after the last step)
   * @param orientation horizontal (default) or vertical
   * @param cls extra classes on the root
   */
  public record Stepper(
      @Nullable String label,
      @Nullable List<Step> steps,
      @Nullable String current,
      boolean complete,
      @Nullable String orientation,
      @Nullable String cls) {

    /**
     * The steps, never null.
     *
     * @return the steps
     */
    public List<Step> stepList() {
      return steps == null ? List.of() : steps;
    }

    /**
     * The root's classes.
     *
     * @return the classes
     * @throws IllegalArgumentException for an unknown orientation
     */
    public String classes() {
      boolean vertical = Classes.oneOf(orientation, "horizontal", "orientation", "horizontal", "vertical").equals("vertical");
      return Markup.cx("fc-stepper", vertical ? "fc-stepper-vertical" : null, cls);
    }

    /**
     * The index of the current step.
     *
     * @return the index, or -1 when there is none
     */
    public int currentIndex() {
      if (current == null || current.isEmpty()) {
        return -1;
      }
      List<Step> all = stepList();
      for (int i = 0; i < all.size(); i++) {
        if (current.equals(all.get(i).value())) {
          return i;
        }
      }
      return -1;
    }

    /**
     * The state of step i.
     *
     * @param i the step's index
     * @param currentIndex the index of the current step, or -1
     * @return complete, current or upcoming
     */
    public String state(int i, int currentIndex) {
      if (complete || (currentIndex >= 0 && i < currentIndex)) {
        return "complete";
      }
      return i == currentIndex ? "current" : "upcoming";
    }
  }

  /**
   * One node of a tree.
   *
   * @param label the label
   * @param href makes the node's label a link
   * @param icon a Lucide icon name, shown before the label
   * @param current marks the node of the page being shown ({@code aria-current="page"}); every
   *     branch above it is rendered open
   * @param open renders the branch open
   * @param children the nodes below
   * @param branch renders a branch although there are no children, for children the server sends
   *     when the branch is first opened
   * @param id the id of the branch's group, a patch target
   * @param attrs attributes for the {@code <details>} of a branch, and for the row of a leaf
   */
  public record TreeNode(
      String label,
      @Nullable String href,
      @Nullable String icon,
      boolean current,
      boolean open,
      @Nullable List<TreeNode> children,
      boolean branch,
      @Nullable String id,
      @Nullable Map<String, Object> attrs) {

    /**
     * The children, never null.
     *
     * @return the children
     */
    public List<TreeNode> childList() {
      return children == null ? List.of() : children;
    }

    /**
     * Whether the node is rendered as a branch.
     *
     * @return true with children or with {@code branch}
     */
    public boolean isBranch() {
      return branch || !childList().isEmpty();
    }

    /**
     * Whether the node or a node below it is the current page's.
     *
     * @return true when it is
     */
    public boolean hasCurrent() {
      if (current) {
        return true;
      }
      for (TreeNode c : childList()) {
        if (c.hasCurrent()) {
          return true;
        }
      }
      return false;
    }

    /**
     * Whether the branch starts open: asked for, or above the current page's node.
     *
     * @return true when it does
     */
    public boolean startsOpen() {
      if (open) {
        return true;
      }
      for (TreeNode c : childList()) {
        if (c.hasCurrent()) {
          return true;
        }
      }
      return false;
    }
  }

  /**
   * tree.md: nested lists of native disclosures, for a hierarchy the user browses and navigates.
   *
   * @param id the root's id, validated when given
   * @param label the root's {@code aria-label}
   * @param nodes the top level, in the order given
   * @param cls extra classes on the root
   */
  public record Tree(
      @Nullable String id, @Nullable String label, @Nullable List<TreeNode> nodes, @Nullable String cls) {

    /**
     * The top level, never null.
     *
     * @return the nodes
     */
    public List<TreeNode> nodeList() {
      return nodes == null ? List.of() : nodes;
    }
  }

  /**
   * context-menu.md's menu: a popover of the actions for one record. A context menu is never the
   * only way to reach an action. Open it with a {@link ContextRegion}, or with {@link
   * Markup#openContextMenu} on an element of your own.
   *
   * @param id required; the region names it
   * @param label the menu's accessible name ({@code Actions for order 7})
   * @param items row-actions.md's actions, under its rules
   */
  public record ContextMenu(String id, @Nullable String label, @Nullable List<RowAction> items) {

    /**
     * The items, never null.
     *
     * @return the items
     */
    public List<RowAction> itemList() {
      return items == null ? List.of() : items;
    }

    /**
     * Whether item i is the first destructive item with an item before it.
     *
     * @param i the index
     * @return true when a separator goes before it
     */
    public boolean separatorBefore(int i) {
      List<RowAction> all = itemList();
      if (i == 0 || !all.get(i).destructive()) {
        return false;
      }
      for (RowAction a : all.subList(0, i)) {
        if (a.destructive()) {
          return false;
        }
      }
      return true;
    }

    /**
     * The id of a disabled item's reason.
     *
     * @param i the item's index
     * @return the id
     */
    public String hintId(int i) {
      return Markup.id(id) + "-m" + i;
    }
  }

  /**
   * context-menu.md's region: the content, in a {@code <div>} on which the secondary button (or
   * the context-menu key) opens the menu.
   *
   * @param menu the id of the {@link ContextMenu} to open, required
   * @param cls classes for the div
   * @param attrs attributes for the div
   */
  public record ContextRegion(String menu, @Nullable String cls, @Nullable Map<String, Object> attrs) {}

  /**
   * One item of a command palette.
   *
   * @param label the label
   * @param href makes the item a link; without it the item is a button whose action is in {@code
   *     attrs}
   * @param icon a Lucide icon name
   * @param hint a short note at the right (the section, a shortcut)
   * @param keywords further words the item is found by
   * @param attrs attributes for the link or button
   */
  public record CommandItem(
      String label,
      @Nullable String href,
      @Nullable String icon,
      @Nullable String hint,
      @Nullable String keywords,
      @Nullable Map<String, Object> attrs) {

    /**
     * What the search text is matched against: the label lower-cased, then, when there are
     * keywords, a space and the keywords lower-cased.
     *
     * @return the text
     */
    public String filterText() {
      String l = Markup.or(label, "").toLowerCase(java.util.Locale.ROOT);
      if (keywords == null || keywords.isEmpty()) {
        return l;
      }
      return l + " " + keywords.toLowerCase(java.util.Locale.ROOT);
    }
  }

  /**
   * A group of command palette items.
   *
   * @param label the heading; a group without one has no heading
   * @param items the items
   */
  public record CommandGroup(@Nullable String label, @Nullable List<CommandItem> items) {

    /**
     * The items, never null.
     *
     * @return the items
     */
    public List<CommandItem> itemList() {
      return items == null ? List.of() : items;
    }
  }

  /**
   * command-palette.md: a modal {@code <dialog>} with a search box over the application's
   * destinations and global actions. Render one per page, in the layout, outside any form; open it
   * from a visible button with {@link Markup#openModal} as well as by the shortcut.
   *
   * @param id required; {@code {id}-list} and {@code {id}-g{n}} derive from it
   * @param signal holds the search text (camelCase, unique per page), required
   * @param label the dialog's accessible name, default from the catalog
   * @param placeholder the search box's placeholder and accessible name, default from the catalog
   * @param groups the groups, in the order given
   * @param emptyText shown when nothing matches, default from the catalog
   * @param noShortcut leaves out the Ctrl+K listener
   * @param inputAttrs attributes for the search input (a server search)
   */
  public record CommandPalette(
      String id,
      String signal,
      @Nullable String label,
      @Nullable String placeholder,
      @Nullable List<CommandGroup> groups,
      @Nullable String emptyText,
      boolean noShortcut,
      @Nullable Map<String, Object> inputAttrs) {

    /** Opens and closes the palette on Ctrl+K or the Mac's command key with K. */
    public static final String SHORTCUT_EXPR =
        "if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === 'k') { evt.preventDefault(); el.open ? el.close() : el.showModal() }";

    /**
     * Moves between the visible items with the arrow keys and activates the first one on Enter in
     * the search box.
     */
    public static final String KEY_EXPR =
        "const items = [...el.querySelectorAll('.fc-command-item')].filter(i => i.style.display !== 'none'); const at = items.indexOf(document.activeElement); if (evt.key === 'ArrowDown') { evt.preventDefault(); (items[at + 1] || items[0])?.focus() } else if (evt.key === 'ArrowUp') { evt.preventDefault(); (at > 0 ? items[at - 1] : el.querySelector('.fc-command-input')).focus() } else if (evt.key === 'Enter' && evt.target.matches('.fc-command-input')) { evt.preventDefault(); items[0]?.click() }";

    /** Closes the palette on a click on the mask or on an item. */
    public static final String CLICK_EXPR = "(evt.target === el || evt.target.closest('.fc-command-item')) && el.close()";

    /**
     * The groups, never null.
     *
     * @return the groups
     */
    public List<CommandGroup> groupList() {
      return groups == null ? List.of() : groups;
    }

    private String query() {
      return "$" + Markup.signal(signal) + ".trim()";
    }

    private String anyMatch() {
      return "[...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes(" + query() + ".toLowerCase()))";
    }

    /**
     * The expression that shows an item while the search text matches it.
     *
     * @return the expression
     */
    public String itemShow() {
      return "!" + query() + " || el.dataset.filterText.includes(" + query() + ".toLowerCase())";
    }

    /**
     * The expression that shows a heading while an item of its group matches.
     *
     * @return the expression
     */
    public String groupShow() {
      return "!" + query() + " || " + anyMatch();
    }

    /**
     * The expression that shows the "no matches" text.
     *
     * @return the expression
     */
    public String emptyShow() {
      return query() + " && !" + anyMatch();
    }

    /**
     * The expression that clears the search text when the dialog closes.
     *
     * @return the expression
     */
    public String closeExpr() {
      return "$" + Markup.signal(signal) + " = ''";
    }

    /**
     * The dialog's signal and, unless {@code noShortcut}, its shortcut listener.
     *
     * @return the attributes
     */
    public Map<String, Object> dialogAttrs() {
      Map<String, Object> a = new java.util.LinkedHashMap<>();
      a.put("data-signals:" + Markup.signalAttr(signal), "''");
      if (!noShortcut) {
        a.put("data-on:keydown__window", SHORTCUT_EXPR);
      }
      return a;
    }

    /**
     * The attribute that binds the search box to the signal.
     *
     * @return the attributes
     */
    public Map<String, Object> bindAttrs() {
      return Map.of("data-bind:" + Markup.signalAttr(signal), true);
    }

    /**
     * The id of a group's heading.
     *
     * @param i the group's index
     * @return the id
     */
    public String groupId(int i) {
      return Markup.id(id) + "-g" + i;
    }

    /**
     * The search box's placeholder and accessible name.
     *
     * @return the text
     */
    public String placeholderText() {
      return Markup.or(placeholder, Kit.t("kit.command.placeholder"));
    }

    /**
     * The dialog's accessible name.
     *
     * @return the text
     */
    public String labelText() {
      return Markup.or(label, Kit.t("kit.command.label"));
    }

    /**
     * The text shown when nothing matches.
     *
     * @return the text
     */
    public String emptyLabel() {
      return Markup.or(emptyText, Kit.t("kit.command.no_matches"));
    }
  }

  /**
   * One entry of a timeline.
   *
   * @param value names the entry's body slot
   * @param title what happened
   * @param at when it happened; null shows no time
   * @param dateOnly the date without the time
   * @param meta who or what did it
   * @param description a sentence of detail
   * @param icon a Lucide icon name for the marker
   * @param tone default, success, info, warn or danger: the marker's colour
   */
  public record TimelineItem(
      @Nullable String value,
      String title,
      @Nullable Instant at,
      boolean dateOnly,
      @Nullable String meta,
      @Nullable String description,
      @Nullable String icon,
      @Nullable String tone) {

    /**
     * The {@code data-tone} value.
     *
     * @return the tone, or null for the default one
     * @throws IllegalArgumentException for an unknown tone
     */
    public @Nullable String toneAttr() {
      String t = Classes.oneOf(tone, "default", "tone", "default", "success", "info", "warn", "danger");
      return t.equals("default") ? null : t;
    }
  }

  /**
   * timeline.md: what happened to one record, in the order given. The bodies are slots by an
   * entry's value.
   *
   * @param label the list's {@code aria-label}
   * @param items the entries
   * @param cls extra classes on the root
   */
  public record Timeline(@Nullable String label, @Nullable List<TimelineItem> items, @Nullable String cls) {

    /**
     * The entries, never null.
     *
     * @return the entries
     */
    public List<TimelineItem> itemList() {
      return items == null ? List.of() : items;
    }
  }

  // ---- calendar (2026-12-03)

  /**
   * A dot on a calendar day.
   *
   * @param date {@code YYYY-MM-DD}
   * @param label read with the day ({@code 3 deliveries})
   */
  public record CalendarMark(String date, @Nullable String label) {}

  /**
   * calendar.md: one month as a grid the server renders. With {@code name} the days are radios of
   * a form (form mode); without it they are links built by {@code href} (link mode). Every date is
   * {@code YYYY-MM-DD} text; the kit reads no clock.
   *
   * @param id required: the root's id (the patch target of a month change) and the base of {@code
   *     {id}-caption}
   * @param month {@code YYYY-MM}, required; anything else is refused. Check a month taken from a
   *     request with {@link Kit#validMonth} first
   * @param selected the chosen day
   * @param today today for the viewer
   * @param min days before it cannot be chosen
   * @param max days after it cannot be chosen
   * @param disabledDates further days that cannot be chosen
   * @param marks days with a dot
   * @param weekStart monday (default), sunday or saturday: the first column
   * @param name selects form mode: the days are radios of this name whose value is the date
   * @param href the address of a day in link mode, from its {@code YYYY-MM-DD}; required unless
   *     {@code name} is set
   * @param prevHref the same page for the month before; absent renders the button disabled
   * @param nextHref the same page for the month after; absent renders the button disabled
   * @param navAttrs attributes for both month links
   * @param dayAttrs attributes for every day link (link mode) or every radio (form mode)
   * @param required form mode: {@code required} on every radio
   * @param disabled form mode: every radio disabled
   * @param cls extra classes on the root
   */
  public record Calendar(
      String id,
      String month,
      @Nullable String selected,
      @Nullable String today,
      @Nullable String min,
      @Nullable String max,
      @Nullable List<String> disabledDates,
      @Nullable List<CalendarMark> marks,
      @Nullable String weekStart,
      @Nullable String name,
      @Nullable Function<String, String> href,
      @Nullable String prevHref,
      @Nullable String nextHref,
      @Nullable Map<String, Object> navAttrs,
      @Nullable Map<String, Object> dayAttrs,
      boolean required,
      boolean disabled,
      @Nullable String cls) {

    // The catalog keys of the month names (January first) and of the weekday names (Sunday first).
    private static final List<String> MONTH_KEYS =
        List.of(
            "kit.calendar.month.january",
            "kit.calendar.month.february",
            "kit.calendar.month.march",
            "kit.calendar.month.april",
            "kit.calendar.month.may",
            "kit.calendar.month.june",
            "kit.calendar.month.july",
            "kit.calendar.month.august",
            "kit.calendar.month.september",
            "kit.calendar.month.october",
            "kit.calendar.month.november",
            "kit.calendar.month.december");
    private static final List<String> WEEKDAY_KEYS =
        List.of(
            "kit.calendar.weekday.sunday",
            "kit.calendar.weekday.monday",
            "kit.calendar.weekday.tuesday",
            "kit.calendar.weekday.wednesday",
            "kit.calendar.weekday.thursday",
            "kit.calendar.weekday.friday",
            "kit.calendar.weekday.saturday");
    private static final List<String> WEEKDAY_SHORT_KEYS =
        List.of(
            "kit.calendar.weekday_short.sunday",
            "kit.calendar.weekday_short.monday",
            "kit.calendar.weekday_short.tuesday",
            "kit.calendar.weekday_short.wednesday",
            "kit.calendar.weekday_short.thursday",
            "kit.calendar.weekday_short.friday",
            "kit.calendar.weekday_short.saturday");

    /**
     * One cell of the grid.
     *
     * @param day the day of the month; 0 is an empty cell
     * @param date {@code YYYY-MM-DD}
     * @param name the day's accessible name
     * @param classes the day's classes
     * @param selected the chosen day
     * @param disabled a day that cannot be chosen
     * @param marked a day with a dot
     */
    public record Day(int day, String date, String name, String classes, boolean selected, boolean disabled, boolean marked) {
      static final Day EMPTY = new Day(0, "", "", "", false, false, false);
    }

    /**
     * One weekday column.
     *
     * @param longName the full name
     * @param shortName the two letters
     */
    public record Head(String longName, String shortName) {}

    /**
     * What the template draws.
     *
     * @param caption the month and the year
     * @param heads the seven weekday columns
     * @param weeks the weeks that hold a day of the month, seven cells each
     */
    public record Model(String caption, List<Head> heads, List<List<Day>> weeks) {}

    /**
     * Whether the days are radios of a form.
     *
     * @return true with a name
     */
    public boolean form() {
      return name != null && !name.isEmpty();
    }

    /**
     * The address of a day in link mode.
     *
     * @param date {@code YYYY-MM-DD}
     * @return the URL
     * @throws IllegalArgumentException without the function
     */
    public @Nullable String dayHref(String date) {
      if (href == null) {
        throw new IllegalArgumentException("kit: calendar: href is required in link mode (set name for form mode) (calendar.md)");
      }
      return href.apply(date);
    }

    /**
     * Lays the month out.
     *
     * @return the model
     * @throws IllegalArgumentException for a month that is not {@code YYYY-MM}, an unknown week
     *     start, or link mode without {@code href}
     */
    public Model model() {
      if (!Kit.validMonth(month)) {
        throw new IllegalArgumentException(
            "kit: calendar: invalid month \""
                + Markup.escape(String.valueOf(month))
                + "\" (want YYYY-MM, year 0001 to 9999; check a request's value with Kit.validMonth)");
      }
      int start =
          switch (Classes.oneOf(weekStart, "monday", "week start", "monday", "sunday", "saturday")) {
            case "sunday" -> 0;
            case "saturday" -> 6;
            default -> 1;
          };
      boolean form = form();
      if (!form && href == null) {
        throw new IllegalArgumentException("kit: calendar: href is required in link mode (set name for form mode) (calendar.md)");
      }
      int year = Integer.parseInt(month.substring(0, 4));
      int mon = Integer.parseInt(month.substring(5));
      java.time.LocalDate first = java.time.LocalDate.of(year, mon, 1);
      int days = first.lengthOfMonth();
      int lead = (first.getDayOfWeek().getValue() % 7 - start + 7) % 7;
      Messages msg = Messages.current();
      String monthName = msg.t(MONTH_KEYS.get(mon - 1));
      String yearText = Integer.toString(year);

      List<Head> heads = new java.util.ArrayList<>();
      for (int i = 0; i < 7; i++) {
        int wd = (start + i) % 7;
        heads.add(new Head(msg.t(WEEKDAY_KEYS.get(wd)), msg.t(WEEKDAY_SHORT_KEYS.get(wd))));
      }
      Map<String, String> labels = new java.util.HashMap<>();
      if (marks != null) {
        for (CalendarMark mk : marks) {
          labels.put(mk.date(), Markup.or(mk.label(), ""));
        }
      }
      List<List<Day>> weeks = new java.util.ArrayList<>();
      Day[] week = emptyWeek();
      for (int d = 1; d <= days; d++) {
        int col = (lead + d - 1) % 7;
        String date = String.format(java.util.Locale.ROOT, "%04d-%02d-%02d", year, mon, d);
        boolean off =
            (min != null && !min.isEmpty() && date.compareTo(min) < 0)
                || (max != null && !max.isEmpty() && date.compareTo(max) > 0)
                || (disabledDates != null && disabledDates.contains(date));
        String dayName =
            msg.t(
                "kit.calendar.day",
                Map.of("weekday", heads.get(col).longName(), "day", Integer.toString(d), "month", monthName, "year", yearText));
        String classes = "fc-calendar-day";
        if (date.equals(today)) {
          classes = "fc-calendar-day fc-calendar-today";
          dayName += ", " + msg.t("kit.calendar.today");
        }
        String label = labels.get(date);
        if (label != null) {
          dayName += ", " + label;
        }
        if (off && !form) {
          dayName += ", " + msg.t("kit.calendar.unavailable");
        }
        week[col] = new Day(d, date, dayName, classes, date.equals(selected), off, label != null);
        if (col == 6 || d == days) {
          weeks.add(List.of(week));
          week = emptyWeek();
        }
      }
      return new Model(
          msg.t("kit.calendar.caption", Map.of("month", monthName, "year", yearText)), List.copyOf(heads), List.copyOf(weeks));
    }

    private static Day[] emptyWeek() {
      Day[] week = new Day[7];
      java.util.Arrays.fill(week, Day.EMPTY);
      return week;
    }
  }

  // ---- charts (2026-12-03)

  /**
   * One series of a chart: a value per category.
   *
   * @param label the series' name (the legend and the table's column heading)
   * @param values one number per category
   */
  public record ChartSeries(@Nullable String label, @Nullable List<Double> values) {

    /**
     * The values, never null.
     *
     * @return the values
     */
    public List<Double> valueList() {
      return values == null ? List.of() : values;
    }
  }

  /** What the bar chart and the line chart share around the plot (chart.md). */
  public sealed interface Chart permits BarChart, LineChart {

    /**
     * The caption and the plot's accessible name.
     *
     * @return the title
     */
    String title();

    /**
     * Whether the caption is left out.
     *
     * @return true without a caption
     */
    boolean hideTitle();

    /**
     * The root's id.
     *
     * @return the id, or null
     */
    @Nullable String id();

    /**
     * The series.
     *
     * @return the series, or null
     */
    @Nullable List<ChartSeries> series();

    /**
     * The summary of the data table.
     *
     * @return the text, or null for the catalog's
     */
    @Nullable String dataLabel();

    /**
     * The data table's first column heading.
     *
     * @return the text, or null for the catalog's
     */
    @Nullable String categoryLabel();

    /**
     * Extra classes on the root.
     *
     * @return the classes, or null
     */
    @Nullable String cls();

    /**
     * Lays the chart out.
     *
     * @return the drawing
     * @throws IllegalArgumentException for what chart.md refuses
     */
    ChartGeometry.Plot plot();

    /**
     * The title, which is required: it names the plot.
     *
     * @return the title
     * @throws IllegalArgumentException when it is empty
     */
    default String chartTitle() {
      String t = title();
      if (Markup.nz(t) == null) {
        throw new IllegalArgumentException("kit: chart: title is required: it names the plot (chart.md)");
      }
      return t;
    }

    /**
     * The series, never null.
     *
     * @return the series
     */
    default List<ChartSeries> seriesList() {
      List<ChartSeries> s = series();
      return s == null ? List.of() : s;
    }
  }

  /**
   * chart.md's bar chart: amounts per category, drawn by the server as SVG, with a legend and the
   * numbers in a table.
   *
   * @param title required: the caption and the plot's accessible name
   * @param hideTitle leaves the caption out (the page has a heading for it)
   * @param id the root's id, validated when given
   * @param categories the labels of the category axis, in order
   * @param series at most 8, each with a value per category; a series keeps the colour of its
   *     position
   * @param stacked stacks the series of a category; negative values are refused
   * @param width the width of the drawing's coordinate space, 160 to 2000; 0 is 480
   * @param height the height, 100 to 2000; 0 is 200
   * @param dataLabel the summary of the data table, default from the catalog
   * @param categoryLabel the table's first column heading, default from the catalog
   * @param cls extra classes on the root
   */
  public record BarChart(
      String title,
      boolean hideTitle,
      @Nullable String id,
      @Nullable List<String> categories,
      @Nullable List<ChartSeries> series,
      boolean stacked,
      int width,
      int height,
      @Nullable String dataLabel,
      @Nullable String categoryLabel,
      @Nullable String cls)
      implements Chart {

    @Override
    public ChartGeometry.Plot plot() {
      return ChartGeometry.barPlot(categories, series, stacked, width, height);
    }
  }

  /**
   * chart.md's line chart: change over an ordered axis.
   *
   * @param title required: the caption and the plot's accessible name
   * @param hideTitle leaves the caption out
   * @param id the root's id, validated when given
   * @param categories the labels of the category axis, in order
   * @param series at most 8, each with a value per category
   * @param area fills between each line and zero
   * @param width the width of the drawing's coordinate space, 160 to 2000; 0 is 480
   * @param height the height, 100 to 2000; 0 is 200
   * @param dataLabel the summary of the data table, default from the catalog
   * @param categoryLabel the table's first column heading, default from the catalog
   * @param cls extra classes on the root
   */
  public record LineChart(
      String title,
      boolean hideTitle,
      @Nullable String id,
      @Nullable List<String> categories,
      @Nullable List<ChartSeries> series,
      boolean area,
      int width,
      int height,
      @Nullable String dataLabel,
      @Nullable String categoryLabel,
      @Nullable String cls)
      implements Chart {

    @Override
    public ChartGeometry.Plot plot() {
      return ChartGeometry.linePlot(categories, series, area, width, height);
    }
  }

  /**
   * chart.md's sparkline: the shape of a trend beside a number, with no axes.
   *
   * @param values drawn in order; with none, nothing is rendered
   * @param label the accessible name; without it the sparkline is hidden from assistive technology
   * @param width the element's width in CSS pixels, 16 to 2000; 0 is 96
   * @param height the element's height, 8 to 2000; 0 is 24
   * @param cls extra classes on the svg
   */
  public record Sparkline(
      @Nullable List<Double> values, @Nullable String label, int width, int height, @Nullable String cls) {

    /**
     * Lays the sparkline out.
     *
     * @return the drawing, or null without values
     * @throws IllegalArgumentException for what chart.md refuses
     */
    public ChartGeometry.@Nullable Spark plot() {
      if (values == null || values.isEmpty()) {
        return null;
      }
      return ChartGeometry.sparkline(values, width, height);
    }
  }

  // ---- push listener (2026-12-18; server-rendered-ui contract section 21)

  /**
   * push-listener.md: the {@code <fc-push>} element, which listens at the push gateway from the
   * browser and dispatches one DOM event when something the page shows has changed. It renders
   * nothing visible; the service holds no stream. The values are checked when the element is
   * rendered, and anything the spec's Checks table refuses is an {@link IllegalArgumentException}.
   *
   * @param id the element id; a patch keeps an element it finds by id, so its stream stays open
   * @param gateway the gateway's base URL, {@code {platform}/api}: {@code https://host[:port]} and
   *     path segments; with {@code allowLoopback} also plain {@code http} on {@code localhost} or
   *     {@code 127.0.0.1}
   * @param topics 1 to 100 concrete push topics, each once
   * @param ticketUrl the local path of the service's ticket route
   * @param event the DOM event's name; absent is {@code fc-push}
   * @param refresh the local path a Datastar {@code @get} fetches when the event arrives; absent
   *     leaves the element dispatching its event for an owner that listens for it
   * @param allowLoopback also accepts a plain-{@code http} {@code gateway} on {@code localhost} or
   *     {@code 127.0.0.1}: a platform on the developer's own machine. The application's wiring sets
   *     it from its environment, in local and test only; the kit does not read the environment and
   *     a template never sets it from request input. It changes nothing in the markup
   */
  public record PushListener(
      String id,
      String gateway,
      List<String> topics,
      String ticketUrl,
      @Nullable String event,
      @Nullable String refresh,
      boolean allowLoopback) {

    /** The name of the DOM event unless the props name another. */
    public static final String DEFAULT_EVENT = "fc-push";

    /** The Datastar expression the event runs; the path is read from {@code data-refresh-url}. */
    public static final String REFRESH_EXPRESSION = "@get(el.dataset.refreshUrl)";

    /** The most topics one listener may name: the most a ticket grants. */
    public static final int MAX_TOPICS = 100;

    private static final java.util.regex.Pattern GATEWAY =
        java.util.regex.Pattern.compile("(https://[a-z0-9-]+(?:\\.[a-z0-9-]+)*(?::([1-9][0-9]{0,4}))?)(?:/[A-Za-z0-9_-]+)*");

    /**
     * A platform on the developer's own machine. There is no {@code [::1]}: a page policy cannot
     * name an IPv6 address, so the browser would refuse the element's requests.
     */
    private static final java.util.regex.Pattern LOOPBACK_GATEWAY =
        java.util.regex.Pattern.compile("(http://(?:localhost|127\\.0\\.0\\.1)(?::([1-9][0-9]{0,4}))?)(?:/[A-Za-z0-9_-]+)*");

    private static final java.util.regex.Pattern TOPIC =
        java.util.regex.Pattern.compile("[a-z][a-z0-9-]*(?::[0-9A-Za-z_.-]+)+");
    private static final java.util.regex.Pattern EVENT =
        java.util.regex.Pattern.compile("[a-z][a-z0-9]*(?:-[a-z0-9]+)+");

    private static @Nullable String origin(java.util.regex.Pattern pattern, @Nullable String gateway) {
      if (gateway == null) {
        return null;
      }
      java.util.regex.Matcher m = pattern.matcher(gateway);
      if (!m.matches()) {
        return null;
      }
      String port = m.group(2);
      if (port != null && Integer.parseInt(port) > 65535) {
        return null;
      }
      return m.group(1);
    }

    /**
     * Checks a push gateway's base URL and answers its origin, the source the page policy needs in
     * {@code connect-src}: {@code https://platform.example.com} for {@code
     * https://platform.example.com/api}. The URL is {@code https://host} or {@code
     * https://host:port} (lower case, a port of 1 to 65535) followed by path segments of letters,
     * digits, {@code _} and {@code -}, with nothing else: no wildcard, user-info, query, fragment
     * or trailing slash.
     *
     * @param gateway the URL
     * @return the origin, or null when the URL is not acceptable
     */
    public static @Nullable String gatewayOrigin(@Nullable String gateway) {
      return origin(GATEWAY, gateway);
    }

    /**
     * {@link #gatewayOrigin} for a platform on the developer's own machine: plain {@code http} on
     * the host {@code localhost} or {@code 127.0.0.1}, with any port and the same path segments,
     * {@code http://localhost:8080} for {@code http://localhost:8080/api}. Nothing else is a
     * loopback gateway: not another host over plain {@code http}, and not {@code [::1]}, which a
     * page policy cannot name (reach such a platform as {@code localhost}). It is for an application
     * running in local or test only; the application's wiring says so with {@code allowLoopback}.
     *
     * @param gateway the URL
     * @return the origin, or null when the URL is not a loopback gateway
     */
    public static @Nullable String loopbackGatewayOrigin(@Nullable String gateway) {
      return origin(LOOPBACK_GATEWAY, gateway);
    }

    /**
     * Checks a gateway's base URL.
     *
     * @param gateway the URL
     * @param allowLoopback whether a loopback gateway ({@link #loopbackGatewayOrigin}) is taken
     * @return the URL
     * @throws IllegalArgumentException when {@link #gatewayOrigin} refuses it (and, with {@code
     *     allowLoopback}, {@link #loopbackGatewayOrigin} too); a loopback gateway without {@code
     *     allowLoopback} is refused with a message that says so
     */
    public static String checkedGateway(@Nullable String gateway, boolean allowLoopback) {
      if (gatewayOrigin(gateway) != null) {
        return java.util.Objects.requireNonNull(gateway);
      }
      boolean loopback = loopbackGatewayOrigin(gateway) != null;
      if (loopback && allowLoopback) {
        return java.util.Objects.requireNonNull(gateway);
      }
      if (loopback) {
        throw new IllegalArgumentException(
            "invalid push gateway: plain http on a loopback host is taken only with allowLoopback (local and test)");
      }
      if (allowLoopback) {
        throw new IllegalArgumentException(
            "invalid push gateway (want https://host[:port] and path segments, or with allowLoopback http://localhost[:port]"
                + " or http://127.0.0.1[:port] and path segments)");
      }
      throw new IllegalArgumentException(
          "invalid push gateway (want https://host[:port] and path segments, for example https://platform.example.com/api)");
    }

    /**
     * Whether the text is a push topic (push contract section 1): an application code and one or
     * more segments, at most 255 characters, never a pattern.
     *
     * @param topic the text
     * @return true for a concrete topic
     */
    public static boolean validTopic(@Nullable String topic) {
      return topic != null && topic.length() <= 255 && TOPIC.matcher(topic).matches();
    }

    /**
     * The name of the DOM event: lower-case words joined by hyphens, at least one hyphen (so it is
     * never a browser event's name), at most 64 characters, not starting with {@code datastar-}.
     *
     * @return the name, {@link #DEFAULT_EVENT} when absent
     * @throws IllegalArgumentException when it is not acceptable
     */
    public String eventName() {
      String name = Markup.nz(event) == null ? DEFAULT_EVENT : java.util.Objects.requireNonNull(event);
      if (name.length() > 64 || !EVENT.matcher(name).matches() || name.startsWith("datastar-")) {
        throw new IllegalArgumentException(
            "invalid push event name (want [a-z][a-z0-9]*(-[a-z0-9]+)+, at most 64 characters, not datastar-...)");
      }
      return name;
    }

    /**
     * The {@code data-topics} value: the topics joined by one space.
     *
     * @return the text
     * @throws IllegalArgumentException for no topic, more than 100, a text that is not a push topic
     *     or a topic named twice
     */
    public String topicsText() {
      if (topics.isEmpty() || topics.size() > MAX_TOPICS) {
        throw new IllegalArgumentException("a push listener names 1 to " + MAX_TOPICS + " topics, not " + topics.size());
      }
      for (int i = 0; i < topics.size(); i++) {
        String topic = topics.get(i);
        if (!validTopic(topic)) {
          throw new IllegalArgumentException("invalid push topic (want {application}:{segment}(:{segment})*, push contract section 1)");
        }
        if (topics.subList(0, i).contains(topic)) {
          throw new IllegalArgumentException("a push topic is named twice");
        }
      }
      return String.join(" ", topics);
    }

    /**
     * The gateway, checked.
     *
     * @return the URL
     * @throws IllegalArgumentException when it is refused
     */
    public String gatewayUrl() {
      return checkedGateway(gateway, allowLoopback);
    }

    /**
     * The ticket route's path, checked.
     *
     * @return the path
     * @throws IllegalArgumentException when it is not a plain local path
     */
    public String ticketPath() {
      return Markup.path(ticketUrl);
    }

    /**
     * The refresh hook: the path as a plain attribute and the Datastar attribute that reads it when
     * the event arrives. Empty without {@code refresh}.
     *
     * @return the attributes, in the order they are written
     * @throws IllegalArgumentException when the path is not a plain local path
     */
    public Map<String, Object> refreshAttrs() {
      if (Markup.nz(refresh) == null) {
        return Map.of();
      }
      Map<String, Object> attrs = new java.util.LinkedHashMap<>();
      attrs.put("data-refresh-url", Markup.path(refresh));
      attrs.put("data-on:" + eventName(), REFRESH_EXPRESSION);
      return attrs;
    }

    /**
     * The listener a component that is live in one of two ways holds in gateway mode
     * (long-run.md, "Two ways to stay live"): {@code gateway}, {@code topic}, {@code ticketUrl}
     * and {@code refresh} are given together or not at all, and not together with {@code live}. Its
     * id is the component's id with {@code -push}. Its values are checked in every state, though
     * the component renders it only while active.
     *
     * @param id the component's id
     * @param live the stream path, or absent
     * @param gateway the gateway's base URL, or absent
     * @param topic the run's push topic, or absent
     * @param ticketUrl the ticket route's path, or absent
     * @param refresh the refresh route's path, or absent
     * @param allowLoopback the listener's {@code allowLoopback}; read only with a gateway
     * @return the listener, or null when none of the four is given (stream mode)
     * @throws IllegalArgumentException when some of the four are given without the others, when any
     *     is given with {@code live}, or when a value is refused
     */
    public static @Nullable PushListener forComponent(
        String id,
        @Nullable String live,
        @Nullable String gateway,
        @Nullable String topic,
        @Nullable String ticketUrl,
        @Nullable String refresh,
        boolean allowLoopback) {
      int given = 0;
      for (String v : new String[] {gateway, topic, ticketUrl, refresh}) {
        if (Markup.nz(v) != null) {
          given++;
        }
      }
      if (given == 0) {
        return null;
      }
      if (given != 4) {
        throw new IllegalArgumentException(
            "gateway, topic, ticketUrl and refresh are given together or not at all (long-run.md, Two ways to stay live)");
      }
      if (Markup.nz(live) != null) {
        throw new IllegalArgumentException(
            "a component is live through its stream (live) or through the push gateway, not both (long-run.md, Two ways to stay live)");
      }
      PushListener listener =
          new PushListener(
              Markup.id(id) + "-push",
              checkedGateway(gateway, allowLoopback),
              List.of(java.util.Objects.requireNonNull(topic)),
              Markup.path(ticketUrl),
              null,
              Markup.path(refresh),
              allowLoopback);
      listener.topicsText(); // the topic is checked in every state
      return listener;
    }
  }

  // ---- long run (2026-12-04; long-running-operations contract section 18)

  /**
   * long-run.md: one long-running operation, as its view (contract long-running-operations section
   * 12.1) shows it. {@code LongRunViews} maps a view to these props.
   *
   * @param id the element id a patch replaces (required)
   * @param title what the run is, for the reader; absent is the catalog's {@code kit.long_run.title}
   * @param state QUEUED, RUNNING, SUCCEEDED, FAILED or CANCELLED
   * @param done the view's progress done
   * @param total the view's progress total; 0 is unknown
   * @param retrying a failed step waits to be tried again
   * @param cancelRequested the view's cancelRequested
   * @param errorMessage the view's error message, shown for FAILED
   * @param resultHref the result route (never a signed URL), shown for SUCCEEDED
   * @param resultName the result's file name
   * @param cancelAction the path the cancel button posts to; absent when the viewer may not cancel
   * @param live stream mode: the path of the stream that patches the component while the run is
   *     active; not given together with the four gateway-mode props
   * @param gateway gateway mode: the push gateway's base URL
   * @param topic gateway mode: the run's push topic, the view's {@code topic}
   * @param ticketUrl gateway mode: the local path of the service's ticket route
   * @param refresh gateway mode: the local path that answers one render of the component
   * @param allowLoopback gateway mode: the push listener's {@code allowLoopback} ({@link
   *     PushListener}): {@code gateway} may be plain {@code http} on {@code localhost} or {@code
   *     127.0.0.1}; set by the application's wiring in local and test only, read only in gateway mode
   * @param cls extra classes on the root
   */
  public record LongRun(
      String id,
      @Nullable String title,
      String state,
      long done,
      long total,
      boolean retrying,
      boolean cancelRequested,
      @Nullable String errorMessage,
      @Nullable String resultHref,
      @Nullable String resultName,
      @Nullable String cancelAction,
      @Nullable String live,
      @Nullable String gateway,
      @Nullable String topic,
      @Nullable String ticketUrl,
      @Nullable String refresh,
      boolean allowLoopback,
      @Nullable String cls) {

    private static final java.util.List<String> STATES = java.util.List.of("QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED");

    /**
     * The validated state.
     *
     * @return the state
     * @throws IllegalArgumentException for an unknown state or a negative count
     */
    public String checkedState() {
      if (!STATES.contains(state)) {
        throw new IllegalArgumentException("unknown long-run state (contract section 3 rule 5: an unknown variant or size is refused)");
      }
      if (done < 0 || total < 0) {
        throw new IllegalArgumentException("long-run counts must not be negative");
      }
      return state;
    }

    /**
     * Whether the run can still leave its state: the bar, the stream and the cancel button are shown.
     *
     * @return true for QUEUED and RUNNING
     */
    public boolean active() {
      String s = checkedState();
      return s.equals("QUEUED") || s.equals("RUNNING");
    }

    /**
     * The {@code data-state} value.
     *
     * @return the state in lower case
     */
    public String stateAttr() {
      return checkedState().toLowerCase(java.util.Locale.ROOT);
    }

    /**
     * The tag's severity for the state.
     *
     * @return the severity
     */
    public String severity() {
      return switch (checkedState()) {
        case "QUEUED" -> "secondary";
        case "RUNNING" -> "info";
        case "SUCCEEDED" -> "success";
        case "FAILED" -> "danger";
        default -> "warn";
      };
    }

    /**
     * The state's word in the current language.
     *
     * @return the text
     */
    public String stateText() {
      return switch (checkedState()) {
        case "QUEUED" -> Kit.t("kit.long_run.state.queued");
        case "RUNNING" -> Kit.t("kit.long_run.state.running");
        case "SUCCEEDED" -> Kit.t("kit.long_run.state.succeeded");
        case "FAILED" -> Kit.t("kit.long_run.state.failed");
        default -> Kit.t("kit.long_run.state.cancelled");
      };
    }

    /**
     * The title's id.
     *
     * @return the root's id + {@code -title}
     */
    public String titleId() {
      return Markup.id(id) + "-title";
    }

    /**
     * The title's text.
     *
     * @return the title, or the catalog's
     */
    public String titleText() {
      String t = Markup.nz(title);
      return t == null ? Kit.t("kit.long_run.title") : t;
    }

    /**
     * The path of the stream, while the run is active.
     *
     * @return the path, or null
     * @throws IllegalArgumentException when it is not a plain local path
     */
    public @Nullable String livePath() {
      pushListener(); // the two modes are checked in every state
      return Markup.nz(live) == null || !active() ? null : Markup.path(live);
    }

    /**
     * The live hook's Datastar expression, given exactly when {@link #livePath()} is; the URL is
     * read from {@code data-live-url}, never written into the expression.
     *
     * @return the expression, or null
     */
    public @Nullable String liveInit() {
      return livePath() == null ? null : "@get(el.dataset.liveUrl, {retry: 'always', retryMaxCount: Infinity})";
    }

    /**
     * The push listener of gateway mode (long-run.md, "Two ways to stay live"): the root's first
     * child while the run is active. The gateway-mode props are checked in every state.
     *
     * @return the listener, or null in stream mode and in a final state
     * @throws IllegalArgumentException when only some of the four gateway-mode props are given,
     *     when any is given with {@code live}, or when a value is refused
     */
    public @Nullable PushListener pushListener() {
      PushListener listener = PushListener.forComponent(id, live, gateway, topic, ticketUrl, refresh, allowLoopback);
      return listener != null && active() ? listener : null;
    }

    /**
     * The path the cancel button posts to, while it is shown.
     *
     * @return the path, or null
     * @throws IllegalArgumentException when it is not a plain local path
     */
    public @Nullable String cancelPath() {
      return Markup.nz(cancelAction) == null || !active() || cancelRequested ? null : Markup.path(cancelAction);
    }

    /**
     * The result link, for a run that succeeded.
     *
     * @return the href, or null
     */
    public @Nullable String resultLink() {
      return checkedState().equals("SUCCEEDED") ? Markup.nz(resultHref) : null;
    }

    /**
     * The bar's props: indeterminate while queued or while the whole is unknown.
     *
     * @return the props
     */
    public Progress bar() {
      if (checkedState().equals("RUNNING") && total > 0) {
        return new Progress(
            null, java.math.BigDecimal.valueOf(Math.min(done, total)), java.math.BigDecimal.valueOf(total), titleText(), null);
      }
      return new Progress(null, null, null, titleText(), null);
    }

    /**
     * The count's text.
     *
     * @return the text, or null for none
     */
    public @Nullable String countText() {
      if (total > 0) {
        return Messages.current().t("kit.long_run.count", Map.of("done", Long.toString(done), "total", Long.toString(total)));
      }
      if (done > 0) {
        return Kit.t("kit.long_run.count_unknown", "done", Long.toString(done));
      }
      return null;
    }

    /**
     * The result link's button.
     *
     * @return the props
     */
    public Button resultButton() {
      return new Button("outline", "sm", null, resultLink(), false, "download", null, null);
    }

    /**
     * The cancel button.
     *
     * @return the props
     */
    public Button cancelButton() {
      Map<String, Object> attrs = new java.util.LinkedHashMap<>();
      attrs.put("data-action", java.util.Objects.requireNonNull(cancelPath()));
      attrs.put("data-on:click", "@post(el.dataset.action, {retryMaxCount: 0})");
      return new Button("outline", "sm", null, null, false, "ban", null, attrs);
    }
  }

  /**
   * One business-facing milestone in {@link WorkflowProgress}.
   *
   * @param key stable stage key
   * @param label human-readable milestone label
   * @param status {@code done}, {@code current}, {@code failed}, or {@code pending}
   */
  public record WorkflowStage(String key, String label, String status) {
    /**
     * Badge variant for this stage's status.
     *
     * @return badge variant
     */
    public String badgeVariant() {
      return switch (status) {
        case "done" -> "success";
        case "current" -> "info";
        case "failed" -> "destructive";
        default -> "outline";
      };
    }
  }

  /**
   * Business-facing milestone progress component for a durable workflow run.
   *
   * @param id root element id
   * @param title optional title (falls back to {@code kit.workflow.title})
   * @param state workflow run state ({@code QUEUED}, {@code RUNNING}, {@code SLEEPING},
   *     {@code WAITING}, {@code RETRYING}, {@code COMPLETED}, {@code FAILED}, or {@code CANCELLED})
   * @param stages ordered business milestones
   * @param waitLabel optional human-readable wait description shown while {@code WAITING}
   * @param errorMessage optional error summary shown when {@code FAILED}
   * @param live optional local SSE path that patches the component while active (stream mode)
   * @param gateway gateway mode: the push gateway's base URL, as for {@link LongRun}
   * @param topic gateway mode: the run's push topic
   * @param ticketUrl gateway mode: the local path of the service's ticket route
   * @param refresh gateway mode: the local path that answers one render of the component
   * @param allowLoopback gateway mode: the push listener's {@code allowLoopback}, as for {@link LongRun}
   * @param cls optional extra CSS classes
   */
  public record WorkflowProgress(
      String id,
      @Nullable String title,
      String state,
      @Nullable List<WorkflowStage> stages,
      @Nullable String waitLabel,
      @Nullable String errorMessage,
      @Nullable String live,
      @Nullable String gateway,
      @Nullable String topic,
      @Nullable String ticketUrl,
      @Nullable String refresh,
      boolean allowLoopback,
      @Nullable String cls) {

    private static final java.util.List<String> STATES =
        java.util.List.of(
            "QUEUED", "RUNNING", "SLEEPING", "WAITING", "RETRYING", "COMPLETED", "FAILED", "CANCELLED");

    /**
     * Validated workflow state.
     *
     * @return the state
     */
    public String checkedState() {
      if (!STATES.contains(state)) {
        throw new IllegalArgumentException("unknown workflow state: " + state);
      }
      return state;
    }

    /**
     * Whether the workflow run is still active (non-terminal).
     *
     * @return true when not COMPLETED, FAILED, or CANCELLED
     */
    public boolean active() {
      String s = checkedState();
      return !s.equals("COMPLETED") && !s.equals("FAILED") && !s.equals("CANCELLED");
    }

    /**
     * Lowercase {@code data-state} attribute value.
     *
     * @return state in lower case
     */
    public String stateAttr() {
      return checkedState().toLowerCase(java.util.Locale.ROOT);
    }

    /**
     * Tag severity for the workflow state.
     *
     * @return tag severity
     */
    public String severity() {
      return switch (checkedState()) {
        case "RUNNING" -> "info";
        case "WAITING", "RETRYING" -> "warn";
        case "COMPLETED" -> "success";
        case "FAILED" -> "danger";
        default -> "secondary";
      };
    }

    /**
     * Localised state label.
     *
     * @return state text
     */
    public String stateText() {
      return switch (checkedState()) {
        case "QUEUED" -> Kit.t("kit.workflow.state.queued");
        case "RUNNING" -> Kit.t("kit.workflow.state.running");
        case "SLEEPING" -> Kit.t("kit.workflow.state.sleeping");
        case "WAITING" -> Kit.t("kit.workflow.state.waiting");
        case "RETRYING" -> Kit.t("kit.workflow.state.retrying");
        case "COMPLETED" -> Kit.t("kit.workflow.state.completed");
        case "FAILED" -> Kit.t("kit.workflow.state.failed");
        default -> Kit.t("kit.workflow.state.cancelled");
      };
    }

    /**
     * Element id for the title span.
     *
     * @return root id + {@code -title}
     */
    public String titleId() {
      return Markup.id(id) + "-title";
    }

    /**
     * Title text, falling back to {@code kit.workflow.title}.
     *
     * @return title text
     */
    public String titleText() {
      String t = Markup.nz(title);
      return t == null ? Kit.t("kit.workflow.title") : t;
    }

    /**
     * Local SSE path while active.
     *
     * @return path or null
     */
    public @Nullable String livePath() {
      pushListener(); // the two modes are checked in every state
      return Markup.nz(live) == null || !active() ? null : Markup.path(live);
    }

    /**
     * The push listener of gateway mode, the root's first child while the run is active; the
     * gateway-mode props are checked in every state, as for {@link LongRun#pushListener()}.
     *
     * @return the listener, or null in stream mode and in a final state
     * @throws IllegalArgumentException for what {@link LongRun#pushListener()} refuses
     */
    public @Nullable PushListener pushListener() {
      PushListener listener = PushListener.forComponent(id, live, gateway, topic, ticketUrl, refresh, allowLoopback);
      return listener != null && active() ? listener : null;
    }

    /**
     * Datastar live init expression when {@link #livePath()} is present.
     *
     * @return expression or null
     */
    public @Nullable String liveInit() {
      return livePath() == null ? null : "@get(el.dataset.liveUrl, {retry: 'always', retryMaxCount: Infinity})";
    }

    /**
     * Non-null list of stages.
     *
     * @return stages list
     */
    public java.util.List<WorkflowStage> stageList() {
      return stages == null ? java.util.List.of() : stages;
    }
  }
}
