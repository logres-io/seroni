@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param java.util.List<Props.TreeNode> nodes
@for(var n : nodes)<li>@if(n.isBranch())<details class="fc-tree-branch" open="${n.startsOpen()}"$unsafe{attrs(n.attrs())}><summary class="fc-tree-row">@template.kit.icon(name = "chevron-right", cls = "fc-tree-chevron")@if(nz(n.icon()) != null)@template.kit.icon(name = n.icon(), cls = "fc-tree-icon")@endif@if(nz(n.href()) != null)<a class="fc-tree-label" href="${url(n.href())}" aria-current="${n.current() ? "page" : null}">${n.label()}</a>@else<span class="fc-tree-label" aria-current="${n.current() ? "page" : null}">${n.label()}</span>@endif</summary>
<ul class="fc-tree-group" id="${nz(n.id()) == null ? null : id(n.id())}">
@template.kit.tree_items(nodes = n.childList())
</ul>
</details>@elseif(nz(n.href()) != null)<a class="fc-tree-row fc-tree-leaf" href="${url(n.href())}" aria-current="${n.current() ? "page" : null}"$unsafe{attrs(n.attrs())}>@if(nz(n.icon()) != null)@template.kit.icon(name = n.icon(), cls = "fc-tree-icon")@endif<span class="fc-tree-label">${n.label()}</span></a>@else<span class="fc-tree-row fc-tree-leaf" aria-current="${n.current() ? "page" : null}"$unsafe{attrs(n.attrs())}>@if(nz(n.icon()) != null)@template.kit.icon(name = n.icon(), cls = "fc-tree-icon")@endif<span class="fc-tree-label">${n.label()}</span></span>@endif</li>
@endfor
