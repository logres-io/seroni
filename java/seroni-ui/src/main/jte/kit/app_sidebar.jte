@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.AppShell p
<aside id="fc-sidebar" class="fc-sidebar">
<div class="fc-sidebar-header">
!{var b = p.brand(); var h = ShellBrand.height(b);}<a href="${url(p.logoHref())}" class="fc-sidebar-logo" style="height: ${h}px">@if(b != null && ShellBrand.hasImage(b))<img src="${ShellBrand.imageSrc(b)}" alt="${ShellBrand.imageAlt(b)}" style="${ShellBrand.sidebarImageStyle(b)}">@else<span style="width: ${h}px; height: ${h}px">@template.kit.logo(label = ShellBrand.boltLabel(b))</span>@endif</a>
<button type="button" id="fc-sidebar-close" class="fc-sidebar-close" aria-label="${Kit.t("kit.appshell.close_nav")}" data-on:click="${AppShells.MOBILE_CLOSE}">@template.kit.icon(name = "x", cls = "size-[1.25rem]")</button>
<button type="button" class="fc-collapse-btn" aria-label="${Kit.t("kit.appshell.collapse")}" aria-expanded="true" data-attr:aria-expanded="$sidebarCollapsed ? 'false' : 'true'" data-on:click="${AppShells.COLLAPSE}">@template.kit.icon(name = "chevron-left", cls = "size-[1rem]")</button>
</div>
!{var open = Nav.initialOpen(p.nav(), p.navOpen());}<nav class="fc-sidebar-nav" aria-label="${Kit.t("kit.appshell.main")}" data-signals="${Nav.sections(p.nav()).isEmpty() ? null : Nav.signalsJson(p.nav(), p.navOpen())}" data-init="${Nav.SCROLL_INIT}" data-on:click="${Nav.SCROLL_SAVE}" data-on:scroll__debounce.100ms="${Nav.SCROLL_SAVE}" style="${Nav.scrollStyle(p.navScroll())}">
@if(p.nav() != null)@for(var g : p.nav())@if(!Nav.isSection(g))@if(g.items() != null)@for(var it : g.items())@template.kit.nav_link(it = it, cls = "fc-nav-item")@endfor@endif@else@template.kit.nav_section(g = g, open = Nav.key(g).equals(open))@endif@endfor@endif
</nav>
<div class="fc-sidebar-footer">
<button type="button" class="fc-user-trigger" popovertarget="fc-user-menu" aria-label="${Kit.t("kit.appshell.account_menu")}">
<span class="fc-avatar">${p.user().initials()}</span>
<span class="fc-user-text min-w-0 flex-1"><span class="fc-user-name">${p.user().name()}</span><span class="fc-user-email">${p.user().email()}</span></span>
@template.kit.icon(name = "chevron-up", cls = "shrink-0 text-white/50 fc-user-text size-[11px]")
</button>
</div>
</aside>
