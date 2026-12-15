@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Timeline p
@param java.util.Map<String, gg.jte.Content> bodies
<ol class="${cx("fc-timeline", p.cls())}" aria-label="${nz(p.label())}">
@for(var it : p.itemList())!{var body = nz(it.value()) == null ? null : bodies.get(it.value());}
<li class="fc-timeline-item" data-tone="${it.toneAttr()}">
<span class="fc-timeline-marker" aria-hidden="true">@if(nz(it.icon()) != null)@template.kit.icon(name = it.icon(), cls = "size-4")@endif</span>
<div class="fc-timeline-content">
<p class="fc-timeline-title">${it.title()}</p>
@if(it.at() != null || nz(it.meta()) != null)<p class="fc-timeline-meta">@if(it.at() != null)@template.kit.local_time(p = new Props.LocalTime(it.at(), it.dateOnly(), null))@endif@if(it.at() != null && nz(it.meta()) != null)${" · "}@endif${it.meta()}</p>@endif
@if(nz(it.description()) != null)<p class="fc-timeline-description">${it.description()}</p>@endif
@if(body != null)<div class="fc-timeline-body">${body}</div>@endif
</div>
</li>
@endfor
</ol>
