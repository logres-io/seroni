@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.NavGroup g
@param boolean open
!{var key = Nav.key(g); var icon = Nav.icon(g);}<div class="${Nav.hasCurrent(g) ? "fc-nav-section fc-nav-section-current" : "fc-nav-section"}">
<button type="button" id="${Nav.buttonId(key)}" class="fc-nav-section-btn" aria-controls="${Nav.sectionId(key)}" aria-expanded="${open ? "true" : "false"}" data-attr:aria-expanded="${Nav.expandedExpr(key)}" data-on:click="${Nav.toggleExpr(key)}">@template.kit.icon(name = icon, cls = "fc-nav-icon")<span class="fc-nav-label">${g.label()}</span>@template.kit.icon(name = "chevron-down", cls = "fc-nav-chevron fc-nav-chevron-open")@template.kit.icon(name = "chevron-right", cls = "fc-nav-chevron fc-nav-chevron-closed")</button>
<button type="button" class="fc-nav-rail-btn" popovertarget="${Nav.flyoutId(key)}" title="${g.label()}">@template.kit.icon(name = icon, cls = "fc-nav-icon")<span class="fc-nav-label">${g.label()}</span></button>
<div id="${Nav.sectionId(key)}" class="fc-nav-section-items" role="group" aria-labelledby="${Nav.buttonId(key)}" data-show="${Nav.openExpr(key)}" style="${open ? null : "display: none"}">
@if(g.items() != null)@for(var it : g.items())@template.kit.nav_link(it = it, cls = "fc-nav-item")@endfor@endif
</div>
</div>
