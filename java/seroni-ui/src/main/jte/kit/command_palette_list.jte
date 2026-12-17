@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.CommandPalette p
!{var groups = p.groupList();}
<div id="${id(p.id()) + "-list"}" class="fc-command-list">
@for(int i = 0; i < groups.size(); i++)!{var g = groups.get(i);}
@if(nz(g.label()) != null)<div role="group" aria-labelledby="${p.groupId(i)}">
<p id="${p.groupId(i)}" class="fc-command-heading" data-show="${p.groupShow()}">${g.label()}</p>
@template.kit.command_items(p = p, items = g.itemList())
</div>
@else<div>
@template.kit.command_items(p = p, items = g.itemList())
</div>
@endif
@endfor
<p class="fc-command-empty" style="display: none" data-show="${p.emptyShow()}">${p.emptyLabel()}</p>
</div>
