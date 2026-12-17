@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.TableToolbar p
@param gg.jte.Content filters = null
@param gg.jte.Content actions = null
@if(actions != null)<div class="fc-toolbar-row">
@template.kit.table_toolbar_form(p = p, filters = filters)
<div class="fc-toolbar-actions">${actions}</div>
</div>@else@template.kit.table_toolbar_form(p = p, filters = filters)@endif
