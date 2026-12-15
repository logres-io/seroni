@import io.logres.seroni.ui.kit.*
@import static io.logres.seroni.ui.kit.Markup.*
@param Props.MultiSelect p
<span id="${Props.MultiSelect.summaryId(p.id())}" class="fc-multiselect-summary">${p.summary()}</span>
