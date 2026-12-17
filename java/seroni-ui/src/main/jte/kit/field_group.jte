@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.FieldGroup p
@param gg.jte.Content body = null
<div class="${cx("@container/field-group flex flex-col gap-5", p.cls())}">@if(body != null)${body}@endif</div>
