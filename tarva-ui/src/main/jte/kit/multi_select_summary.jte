@import io.logres.tarva.ui.kit.*
@import static io.logres.tarva.ui.kit.Markup.*
@param Props.MultiSelect p
<span id="${Props.MultiSelect.summaryId(p.id())}" class="fc-multiselect-summary">${p.summary()}</span>
