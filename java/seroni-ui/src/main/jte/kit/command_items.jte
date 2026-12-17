@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.CommandPalette p
@param java.util.List<Props.CommandItem> items
@for(var it : items)@if(nz(it.href()) != null)<a href="${url(it.href())}" class="fc-command-item" data-filter-text="${it.filterText()}" data-show="${p.itemShow()}"$unsafe{attrs(it.attrs())}>@if(nz(it.icon()) != null)@template.kit.icon(name = it.icon(), cls = "size-4")@endif<span class="fc-command-label">${it.label()}</span>@if(nz(it.hint()) != null)<span class="fc-command-hint">${it.hint()}</span>@endif</a>
@else<button type="button" class="fc-command-item" data-filter-text="${it.filterText()}" data-show="${p.itemShow()}"$unsafe{attrs(it.attrs())}>@if(nz(it.icon()) != null)@template.kit.icon(name = it.icon(), cls = "size-4")@endif<span class="fc-command-label">${it.label()}</span>@if(nz(it.hint()) != null)<span class="fc-command-hint">${it.hint()}</span>@endif</button>
@endif
@endfor
