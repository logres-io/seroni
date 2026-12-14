@import io.logres.tarva.ui.kit.*
@import static io.logres.tarva.ui.kit.Markup.*
@param Props.TR p
@param gg.jte.Content body = null
<tr id="${nz(p.id())}" class="${cx("border-b border-border transition-colors hover:bg-foreground/5" + (p.isStatic() ? " hover:bg-transparent" : "") + (p.clickable() ? " cursor-pointer" : ""), p.cls())}"$unsafe{attrs(p.attrs())}>@if(body != null)${body}@endif</tr>
