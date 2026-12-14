@import io.logres.tarva.ui.kit.*
@import static io.logres.tarva.ui.kit.Markup.*
@param Props.AutocompleteOptions p
<datalist id="${id(p.id())}">@if(p.options() != null)@for(var o : p.options())<option value="${o.value()}">${o.label()}</option>@endfor@endif</datalist>
