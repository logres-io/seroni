@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.EmptyState p
<div class="fc-empty" role="${p.status() ? "status" : null}">
@template.kit.icon(name = or(p.icon(), "inbox"), cls = "size-12")
<span>${p.message()}</span>
@if(nz(p.clearHref()) != null)<a href="${url(p.clearHref())}" class="fc-btn fc-btn-text-primary">${Kit.t("kit.empty_state.clear_filters")}</a>@endif
</div>
