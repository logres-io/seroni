# Command palette

**Source:** new (2026-12-03)  
**Mechanism:** (b) Datastar opens a native modal `<dialog>`, filters the list and moves between items; (a) the items are links and buttons; (c) optionally, a list searched on the server  

## Purpose

A keyboard-first way to go somewhere or start something: Ctrl+K (⌘K on a Mac) opens a search box over the page, the user types a few letters and presses Enter. It lists the application's destinations and its few global actions. It is a shortcut: everything in it is also reachable through the navigation.

## Structure

```html
<dialog id="cmd" data-preserve-attr="open" class="fc-command" aria-label="Command palette" data-signals:cmd-query="''" data-on:keydown__window="…" data-on:keydown="…" data-on:click="(evt.target === el || evt.target.closest('.fc-command-item')) && el.close()" data-on:close="$cmdQuery = ''">
  <div class="fc-command-panel">
    <div class="fc-command-search"><svg width="1em" height="1em" class="size-4" aria-hidden="true"><use href="/icons/lucide-sprite.svg#i-search"/></svg><input type="search" class="fc-command-input" placeholder="Search commands" aria-label="Search commands" autocomplete="off" autofocus data-bind:cmd-query></div>
    <div id="cmd-list" class="fc-command-list">
      <div role="group" aria-labelledby="cmd-g0">
        <p id="cmd-g0" class="fc-command-heading" data-show="…">Go to</p>
        <a href="/orders" class="fc-command-item" data-filter-text="orders sales purchases" data-show="…"><svg …#i-box/><span class="fc-command-label">Orders</span></a>
        <a href="/settings" class="fc-command-item" data-filter-text="settings" data-show="…"><svg …#i-settings/><span class="fc-command-label">Settings</span><span class="fc-command-hint">Admin</span></a>
      </div>
      <div role="group" aria-labelledby="cmd-g1">
        <p id="cmd-g1" class="fc-command-heading" data-show="…">Actions</p>
        <button type="button" class="fc-command-item" data-filter-text="sign out log out" data-show="…" data-on:click="@post('/auth/logout', {retryMaxCount: 0})"><svg …#i-log-out/><span class="fc-command-label">Sign out</span></button>
      </div>
      <p class="fc-command-empty" style="display: none" data-show="…">No matches</p>
    </div>
  </div>
</dialog>
```

## Parts

| Part | Element | Classes / attributes | Role |
|---|---|---|---|
| Root | `<dialog id="{id}" data-preserve-attr="open" class="fc-command">` | `aria-label` = `label`; `data-signals:{kebab-signal}="''"`; the handlers under Behaviour | a modal dialog near the top of the page; its backdrop is the mask |
| Panel | `<div class="fc-command-panel">` | covers the dialog's box, so a click on the dialog element itself is a click on the mask | |
| Search | `<div class="fc-command-search">` with the icon `search` and `<input type="search" class="fc-command-input" autocomplete="off" autofocus data-bind:{kebab-signal}>` | `placeholder` and `aria-label` = `placeholder`; `inputAttrs` | no `name`: never submitted |
| List | `<div id="{id}-list" class="fc-command-list">` | scrolls | a patch target for a server search |
| Group | `<div role="group" aria-labelledby="{id}-g{n}">` with `<p id="{id}-g{n}" class="fc-command-heading" data-show>`; a group without a label is a plain `<div>` with no heading | `n` is the group's index from 0 | the heading hides while none of its items match |
| Item | `<a href class="fc-command-item">` with `href`, else `<button type="button" class="fc-command-item">` | `data-filter-text`, `data-show`, the item's `attrs`; inside: the icon (optional), `<span class="fc-command-label">`, `<span class="fc-command-hint">` (optional) | |
| No matches | `<p class="fc-command-empty" style="display: none" data-show>` | `emptyText`, else `No matches` (catalog `kit.command.no_matches`) | last in the list, always present |

## Props

Language-neutral parameters (see `_conventions.md`, Props). Fixtures, from the ui-kit root: `fixtures/command-palette`.

| Prop | Type | Default | Notes |
|---|---|---|---|
| `id` | string | - | required; validated; `{id}-list` and `{id}-g{n}` derive from it |
| `signal` | string | - | required; the search text's signal (camelCase, unique per page) |
| `label` | string | `Command palette` | the dialog's accessible name (catalog `kit.command.label`) |
| `placeholder` | string | `Search commands` | the search box's placeholder and accessible name (`kit.command.placeholder`) |
| `groups` | list<group> | [] | in the order given |
| `emptyText` | string | `No matches` | |
| `noShortcut` | boolean | false | leaves out the Ctrl+K / ⌘K listener (a second palette on the page, or a shortcut of the application's own) |
| `inputAttrs` | attrs | - | on the search input (a server search, see Behaviour) |

**group:** `label` (string, optional), `items` (list<item>).  
**item:** `label` (string), `href` (string: a link; without it a button), `icon` (Lucide name, optional), `hint` (string, optional: a short note at the right, such as the section or a shortcut), `keywords` (string, optional: further words the item is found by), `attrs` (attrs: on the link or button, such as a button's action).

`data-filter-text` is the label lower-cased, then, when there are keywords, a space and the keywords lower-cased.

## Accessibility

- A modal `<dialog>`: focus moves into it (to the search box, by `autofocus`), Tab stays inside, Escape closes it and focus returns to where it was.
- The items are ordinary links and buttons in the Tab order. Arrow Down and Arrow Up also move through the visible items (Up from the first returns to the search box), and Enter in the search box activates the first visible item. Focus moves to the item, so a screen reader reads it; there is no `aria-activedescendant` emulation.
- Groups are named by their headings. Filtering hides items with `display: none`, which removes them from the accessibility tree; "No matches" is shown as text.
- Give the page a visible way to open the palette as well (a button in the top bar, with the helper that opens a dialog by id): a shortcut alone is not discoverable.

## Behaviour

**(b) Opening and closing.** Unless `noShortcut`, the dialog listens on the window:

`if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === 'k') { evt.preventDefault(); el.open ? el.close() : el.showModal() }`

A click on the mask or on any item closes it (`(evt.target === el || evt.target.closest('.fc-command-item')) && el.close()`): an item's own link or action still runs. Closing clears the search text (`data-on:close="${signal} = ''"`).

**(b) Filtering.** As `search-select.md`: an item shows while the search text is empty or its `data-filter-text` includes it (lower-cased, trimmed):

`!${signal}.trim() || el.dataset.filterText.includes(${signal}.trim().toLowerCase())`

A heading shows while the text is empty or an item of its group matches, and "No matches" while the text is not empty and nothing matches:

`!${signal}.trim() || [...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes(${signal}.trim().toLowerCase()))`

`${signal}.trim() && ![...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes(${signal}.trim().toLowerCase()))`

The typed text is a signal value and the items' text a data attribute; neither is code.

**(b) Keys.** One handler on the dialog:

`const items = [...el.querySelectorAll('.fc-command-item')].filter(i => i.style.display !== 'none'); const at = items.indexOf(document.activeElement); if (evt.key === 'ArrowDown') { evt.preventDefault(); (items[at + 1] || items[0])?.focus() } else if (evt.key === 'ArrowUp') { evt.preventDefault(); (at > 0 ? items[at - 1] : el.querySelector('.fc-command-input')).focus() } else if (evt.key === 'Enter' && evt.target.matches('.fc-command-input')) { evt.preventDefault(); items[0]?.click() }`

**(c) A list searched on the server** (records, not a fixed set of commands): put the request in `inputAttrs`, `{"data-on:input__debounce.200ms": "@get('/ui/commands')"}`; the search text arrives as the signal, and the answer patches `{id}-list` with groups and items rendered by the same component code. The page's own filter still applies to what arrives, so the server should match at least as loosely as the page does.

## Notes for a template author

- Render one palette per page, in the layout, outside any form.
- Labels, hints and keywords are text and attribute values, escaped; `href` passes the URL check.
- List what the user may open: an item the user has no permission for is left out, as the route would refuse it.
- A mutating item is a button whose action is a POST with `{retryMaxCount: 0}`, never a link.
- Not built: recently used items, nested pages of commands, per-item keyboard shortcuts (a `hint` can show one the application implements itself).
