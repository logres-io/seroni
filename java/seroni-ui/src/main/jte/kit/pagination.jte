@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Pagination p
!{var ghost = Classes.button("ghost", "md"); var ghostIcon = Classes.button("ghost", "icon"); var current = Classes.button("outline", "icon") + (p.primaryCurrent() ? " [&]:border-primary [&]:bg-primary [&]:text-primary-foreground" : "");}
<nav aria-label="${Kit.t("kit.pagination.label")}" class="@container mx-auto flex w-full justify-center">
<ul class="flex flex-row flex-wrap items-center justify-center gap-1">
<li>@if(nz(p.prevHref()) != null)<a href="${url(p.prevHref())}" class="${ghost}"$unsafe{attrs(p.linkAttrs())}>@template.kit.icon(name = "chevron-left")<span class="sr-only @xs:not-sr-only">${Kit.t("kit.pagination.previous")}</span></a>@else<a aria-disabled="true" class="${cx(ghost, "pointer-events-none opacity-50")}">@template.kit.icon(name = "chevron-left")<span class="sr-only @xs:not-sr-only">${Kit.t("kit.pagination.previous")}</span></a>@endif</li>
@if(p.items() != null)@for(var it : p.items())<li>@if(it.ellipsis())<span class="flex size-9 items-center justify-center text-muted-foreground">@template.kit.icon(name = "ellipsis", cls = "size-4")<span class="sr-only">${Kit.t("kit.pagination.more_pages")}</span></span>@elseif(it.page() == p.current())<a href="${url(it.href())}" aria-current="page" class="${current}"$unsafe{attrs(p.linkAttrs())}>${it.page()}</a>@else<a href="${url(it.href())}" class="${ghostIcon}"$unsafe{attrs(p.linkAttrs())}>${it.page()}</a>@endif</li>@endfor@endif
<li>@if(nz(p.nextHref()) != null)<a href="${url(p.nextHref())}" class="${ghost}"$unsafe{attrs(p.linkAttrs())}><span class="sr-only @xs:not-sr-only">${Kit.t("kit.pagination.next")}</span>@template.kit.icon(name = "chevron-right")</a>@else<a aria-disabled="true" class="${cx(ghost, "pointer-events-none opacity-50")}"><span class="sr-only @xs:not-sr-only">${Kit.t("kit.pagination.next")}</span>@template.kit.icon(name = "chevron-right")</a>@endif</li>
</ul>
</nav>
