@import io.logres.tarva.ui.kit.*
@import static io.logres.tarva.ui.kit.Markup.*
@param Props.EmptyRow p
<tr><td colspan="${p.colspan()}">@template.kit.empty_state(p = p.empty())</td></tr>
