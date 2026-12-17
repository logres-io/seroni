@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.Tree p
<ul class="${cx("fc-tree", p.cls())}" id="${nz(p.id()) == null ? null : id(p.id())}" aria-label="${nz(p.label())}">
@template.kit.tree_items(nodes = p.nodeList())
</ul>
