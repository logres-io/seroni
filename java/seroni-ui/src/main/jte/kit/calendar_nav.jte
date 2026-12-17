@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param String href = null
@param String label
@param String icon
@param java.util.Map<String, Object> attrs = null
@if(nz(href) != null)<a class="fc-icon-btn" href="${url(href)}" aria-label="${label}"$unsafe{attrs(attrs)}>@template.kit.icon(name = icon, cls = "size-4")</a>@else<button type="button" class="fc-icon-btn" aria-disabled="true" aria-label="${label}">@template.kit.icon(name = icon, cls = "size-4")</button>@endif
