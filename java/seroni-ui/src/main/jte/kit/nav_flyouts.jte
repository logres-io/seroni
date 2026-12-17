@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.AppShell p
@for(var g : Nav.sections(p.nav()))!{var key = Nav.key(g); var icon = Nav.icon(g);}<div id="${Nav.flyoutId(key)}" popover class="fc-nav-flyout" role="group" aria-label="${g.label()}" data-on:beforetoggle="${Nav.FLYOUT_BEFORE_TOGGLE}" data-on:toggle="${Nav.FLYOUT_TOGGLE}">
<div class="fc-nav-flyout-head" aria-hidden="true">@template.kit.icon(name = icon, cls = "fc-nav-icon")<span class="fc-nav-label">${g.label()}</span></div>
@if(g.items() != null)@for(var it : g.items())@template.kit.nav_link(it = it, cls = "fc-nav-flyout-item")@endfor@endif
</div>
@endfor
