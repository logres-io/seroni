@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.ContextMenu p
!{var items = p.itemList();}
<div id="${id(p.id())}" popover class="fc-row-menu" role="${nz(p.label()) != null ? "group" : null}" aria-label="${nz(p.label())}">
@for(int i = 0; i < items.size(); i++)!{var a = items.get(i); var item = a.destructive() ? "fc-menu-item danger" : "fc-menu-item";}
@if(p.separatorBefore(i))<div role="separator" class="fc-menu-separator"></div>@endif
@if(nz(a.disabledReason()) != null)<button type="button" class="${item}" aria-disabled="true" aria-label="${a.label()}" aria-describedby="${p.hintId(i)}">@template.kit.icon(name = a.icon(), cls = "size-[1rem]")<span>${a.label()}<span id="${p.hintId(i)}" class="fc-menu-hint">${a.disabledReason()}</span></span></button>
@elseif(nz(a.href()) != null)<a href="${url(a.href())}" class="${item}" data-on:click__capture="${CLOSE_MENU}"$unsafe{attrs(a.attrs())}>@template.kit.icon(name = a.icon(), cls = "size-[1rem]")<span>${a.label()}</span></a>
@else<button type="button" class="${item}" data-on:click__capture="${CLOSE_MENU}"$unsafe{attrs(a.attrs())}>@template.kit.icon(name = a.icon(), cls = "size-[1rem]")<span>${a.label()}</span></button>
@endif
@endfor
</div>
